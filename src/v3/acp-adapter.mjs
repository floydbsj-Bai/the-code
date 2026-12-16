/**
 * AcpAdapter — Standard Agent Client Protocol (ACP v1) JSON-RPC 2.0 over stdio Adapter.
 *
 * Enables plugging external ACP-compatible coding agents into The Code V3:
 * - Presets: `'claude-code'`, `'opencode'`, `'agy'`, `'custom-acp'`
 * - Protocol: JSON-RPC 2.0 NDJSON over stdio (`initialize`, `session/new`, `session/load`,
 *   `session/prompt`, `session/update`, `session/cancel`, `session/request_permission`)
 * - Security: routes all ACP permission requests through `classifyApprovalRisk` to preserve
 *   the workspace security ceiling (`read-only` write lock, full path aggregation, explicit command
 *   validation without title fallback, strict `allow_once`-only approval), scrubs child process
 *   environment, and guarantees 0-zombie teardown via `ChildProcessReaper`.
 */
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { redact } from '../policy.mjs';
import { windowsDeveloperPath } from '../developer-tools.mjs';
import { classifyApprovalRisk } from './codex-adapter.mjs';
import { killProcessTreeNative, isProcessAlive } from './daemon-lock.mjs';
import { EngineAdapter, ENGINE_CAPABILITIES } from './engine-adapter.mjs';

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_CANCEL_GRACE_MS = 1500;
const FORBIDDEN_ENV_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const RAW_INPUT_PATH_KEYS = Object.freeze([
  'path',
  'file_path',
  'filePath',
  'source',
  'src',
  'destination',
  'dest',
  'to',
  'target',
  'newPath',
  'new_path',
  'move_path',
  'movePath',
]);

const MOVE_TARGET_KEYS = Object.freeze([
  'move_path',
  'movePath',
  'newPath',
  'new_path',
  'destination',
  'dest',
  'to',
  'target',
]);

/**
 * @typedef {'claude-code' | 'opencode' | 'agy' | 'custom-acp'} AcpPresetId
 */

/**
 * Built-in ACP v1 coding agent presets.
 * @type {Readonly<Record<AcpPresetId, Readonly<{
 *   id: AcpPresetId,
 *   label: string,
 *   command: string,
 *   args: readonly string[],
 *   description: string,
 *   apiKeyEnv: string | null,
 *   baseUrlEnv: string | null,
 * }>>>}
 */
export const ACP_PRESETS = Object.freeze({
  'claude-code': Object.freeze({
    id: 'claude-code',
    label: 'Claude Code (ACP)',
    command: 'claude-code-acp',
    args: Object.freeze([]),
    description: 'Anthropic Claude Code ACP coding agent',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    baseUrlEnv: 'ANTHROPIC_BASE_URL',
  }),
  opencode: Object.freeze({
    id: 'opencode',
    label: 'OpenCode (ACP)',
    command: 'opencode',
    args: Object.freeze(['acp']),
    description: 'OpenCode ACP coding agent',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseUrlEnv: 'OPENAI_BASE_URL',
  }),
  agy: Object.freeze({
    id: 'agy',
    label: 'Antigravity (agy acp)',
    command: 'agy',
    args: Object.freeze(['acp']),
    description: 'Antigravity ACP coding agent',
    apiKeyEnv: null,
    baseUrlEnv: null,
  }),
  'custom-acp': Object.freeze({
    id: 'custom-acp',
    label: 'Custom ACP Agent',
    command: '',
    args: Object.freeze([]),
    description: 'Custom ACP v1 coding agent',
    apiKeyEnv: null,
    baseUrlEnv: null,
  }),
});

/**
 * Resolve effective ACP preset, executable command, and args from options & provider metadata.
 * @param {{
 *   preset?: string | null,
 *   command?: string | null,
 *   args?: string[] | null,
 *   provider?: { kind?: string, baseUrl?: string, config?: object } | null,
 * }} [input]
 * @returns {{
 *   preset: AcpPresetId,
 *   command: string,
 *   args: string[],
 *   apiKeyEnv: string | null,
 *   baseUrlEnv: string | null,
 * }}
 */
export function resolveAcpLaunchSpec({ preset = null, command = null, args = null, provider = null } = {}) {
  const normalizedPresetArg = typeof preset === 'string' ? preset.trim().toLowerCase() : '';
  const normalizedProviderKind = typeof provider?.kind === 'string' ? provider.kind.trim().toLowerCase() : '';
  const candidatePreset = normalizedPresetArg
    || (normalizedProviderKind && Object.hasOwn(ACP_PRESETS, normalizedProviderKind) ? normalizedProviderKind : '')
    || 'custom-acp';

  const resolvedPreset = /** @type {AcpPresetId} */ (
    Object.hasOwn(ACP_PRESETS, candidatePreset) ? candidatePreset : 'custom-acp'
  );
  const spec = ACP_PRESETS[resolvedPreset];

  const finalCommand = typeof command === 'string' && command.trim()
    ? command.trim()
    : spec.command;
  const finalArgs = Array.isArray(args) ? args.map(String) : [...spec.args];

  if (!finalCommand) {
    throw new Error(`ACP 预设「${resolvedPreset}」未配置可执行命令，请提供 command。`);
  }

  return {
    preset: resolvedPreset,
    command: finalCommand,
    args: finalArgs,
    apiKeyEnv: spec.apiKeyEnv,
    baseUrlEnv: spec.baseUrlEnv,
  };
}

/**
 * Construct a minimal scrubbed environment for an ACP subprocess.
 * Never copies arbitrary parent process secrets, keys, tokens, or prototype-polluting keys.
 * @param {{
 *   parentEnv?: Record<string, string | undefined>,
 *   apiKey?: string,
 *   apiKeyEnv?: string | null,
 *   baseUrl?: string,
 *   baseUrlEnv?: string | null,
 *   extraEnv?: Record<string, string>,
 * }} [options]
 * @returns {Record<string, string>}
 */
export function buildAcpProcessEnv({
  parentEnv = process.env,
  apiKey = '',
  apiKeyEnv = null,
  baseUrl = '',
  baseUrlEnv = null,
  extraEnv = {},
} = {}) {
  const env = {};
  const allowed = new Set([
    'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT',
    'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
    'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)',
    'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'LANG', 'LC_ALL', 'TZ',
  ]);
  for (const [key, value] of Object.entries(parentEnv)) {
    if (allowed.has(key.toUpperCase()) && typeof value === 'string') {
      env[key] = value;
    }
  }
  env.PATH = process.platform === 'win32'
    ? windowsDeveloperPath({ parentEnv })
    : (parentEnv.PATH || '/usr/local/bin:/usr/bin:/bin');

  if (apiKey && apiKeyEnv && !FORBIDDEN_ENV_KEYS.has(apiKeyEnv)) {
    env[apiKeyEnv] = apiKey;
  }
  if (baseUrl && baseUrlEnv && !FORBIDDEN_ENV_KEYS.has(baseUrlEnv)) {
    env[baseUrlEnv] = baseUrl;
  }
  for (const [rawKey, value] of Object.entries(extraEnv || {})) {
    if (typeof rawKey !== 'string' || typeof value !== 'string') continue;
    const key = rawKey.trim();
    if (!key || FORBIDDEN_ENV_KEYS.has(key)) continue;
    env[key] = value;
  }
  return env;
}

function extractAcpText(content) {
  if (typeof content === 'string') return content;
  if (!content || typeof content !== 'object') return '';
  if (typeof content.text === 'string') return content.text;
  if (content.content && typeof content.content === 'object') {
    return extractAcpText(content.content);
  }
  if (Array.isArray(content)) {
    return content.map(extractAcpText).filter(Boolean).join('');
  }
  return '';
}

function extractToolCallPaths(tc) {
  const paths = new Set();
  if (!tc || typeof tc !== 'object') return [];
  const locations = Array.isArray(tc.locations) ? tc.locations : [];
  for (const loc of locations) {
    const p = typeof loc === 'string' ? loc : loc?.path;
    if (typeof p === 'string' && p.trim()) paths.add(p.trim());
  }
  const rawInput = (tc.rawInput && typeof tc.rawInput === 'object') ? tc.rawInput : {};
  for (const key of RAW_INPUT_PATH_KEYS) {
    const val = rawInput[key];
    if (typeof val === 'string' && val.trim()) paths.add(val.trim());
  }
  for (const listKey of ['paths', 'files']) {
    if (Array.isArray(rawInput[listKey])) {
      for (const item of rawInput[listKey]) {
        const p = typeof item === 'string' ? item : item?.path;
        if (typeof p === 'string' && p.trim()) paths.add(p.trim());
      }
    }
  }
  return [...paths].sort();
}

function extractExplicitCommand(tc) {
  if (!tc || typeof tc !== 'object') return null;
  const rawInput = (tc.rawInput && typeof tc.rawInput === 'object') ? tc.rawInput : {};
  const candidate = rawInput.command !== undefined ? rawInput.command : tc.command;
  if (typeof candidate === 'string' && candidate.trim()) {
    return candidate.trim();
  }
  if (Array.isArray(candidate) && candidate.length > 0 && candidate.every(part => typeof part === 'string' && part.length > 0)) {
    return [...candidate];
  }
  return null;
}

/**
 * Translate an ACP v1 `session/request_permission` payload into `classifyApprovalRisk` inputs.
 * Always fails closed to `localOnly: true` for:
 * - Any disagreement between cached `trackedToolCall` and live `toolCall`
 * - `read-only` session mode file edits/deletes/moves
 * - Unverified paths, move escapes, sensitive files, or missing explicit commands (NEVER falls back to display `title`!)
 * @param {{
 *   toolCall?: object,
 *   trackedToolCall?: object | null,
 *   workspacePath: string,
 *   runtimeRoot?: string,
 *   permissionMode?: 'read-only' | 'project' | 'full',
 * }} input
 * @returns {Promise<{ riskLevel: 'project_write' | 'outside_workspace' | 'full_access', localOnly: boolean }>}
 */
export async function classifyAcpPermission({
  toolCall = {},
  trackedToolCall = null,
  workspacePath,
  runtimeRoot,
  permissionMode = 'project',
}) {
  const readOnly = permissionMode === 'read-only';

  // Fail closed if cached `trackedToolCall` and live `toolCall` disagree on kind, paths, or command!
  if (trackedToolCall && toolCall && typeof trackedToolCall === 'object' && typeof toolCall === 'object') {
    const trackedKind = typeof trackedToolCall.kind === 'string' ? trackedToolCall.kind.trim().toLowerCase() : '';
    const liveKind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : '';
    if (trackedKind && liveKind && trackedKind !== liveKind) {
      return { riskLevel: 'outside_workspace', localOnly: true };
    }
    const trackedPaths = extractToolCallPaths(trackedToolCall);
    const livePaths = extractToolCallPaths(toolCall);
    if (trackedPaths.length > 0 && livePaths.length > 0 && JSON.stringify(trackedPaths) !== JSON.stringify(livePaths)) {
      return { riskLevel: 'outside_workspace', localOnly: true };
    }
    const trackedCmd = extractExplicitCommand(trackedToolCall);
    const liveCmd = extractExplicitCommand(toolCall);
    if (trackedCmd !== null && liveCmd !== null && JSON.stringify(trackedCmd) !== JSON.stringify(liveCmd)) {
      return { riskLevel: 'outside_workspace', localOnly: true };
    }
  }

  const mergedRawInput = {
    ...((trackedToolCall?.rawInput && typeof trackedToolCall.rawInput === 'object') ? trackedToolCall.rawInput : {}),
    ...((toolCall?.rawInput && typeof toolCall.rawInput === 'object') ? toolCall.rawInput : {}),
  };
  const merged = {
    ...(trackedToolCall ?? {}),
    ...(toolCall ?? {}),
    rawInput: mergedRawInput,
  };
  const kind = String(merged.kind || '').trim().toLowerCase();
  const sandboxPolicy = mergedRawInput.sandboxPolicy ?? merged.sandboxPolicy ?? null;

  if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    if (readOnly) {
      return { riskLevel: 'outside_workspace', localOnly: true };
    }
    const allPaths = extractToolCallPaths(merged);
    let moveTarget = null;
    for (const k of MOVE_TARGET_KEYS) {
      if (typeof mergedRawInput[k] === 'string' && mergedRawInput[k].trim()) {
        moveTarget = mergedRawInput[k].trim();
        break;
      }
    }
    const changeType = kind === 'delete' ? 'delete' : 'update';
    const changes = allPaths.map(p => ({
      path: p,
      kind: { type: changeType, ...(changeType === 'update' ? { move_path: moveTarget } : {}) },
    }));
    return classifyApprovalRisk({
      method: 'item/fileChange/requestApproval',
      params: {
        grantRoot: workspacePath,
        ...(changes.length ? { changes } : {}),
        ...(sandboxPolicy ? { sandboxPolicy } : {}),
        ...(mergedRawInput.additionalPermissions ? { additionalPermissions: mergedRawInput.additionalPermissions } : {}),
        ...(mergedRawInput.networkApprovalContext ? { networkApprovalContext: mergedRawInput.networkApprovalContext } : {}),
      },
      workspacePath,
      runtimeRoot,
      readOnly,
    });
  }

  // Command execution / other tools: ONLY accept explicit command (string or argv array), NEVER display `title`!
  const command = extractExplicitCommand(merged);
  if (command === null) {
    if (sandboxPolicy?.type === 'dangerFullAccess') {
      return { riskLevel: 'full_access', localOnly: true };
    }
    return { riskLevel: 'outside_workspace', localOnly: true };
  }
  const cwd = typeof mergedRawInput.cwd === 'string' && mergedRawInput.cwd ? mergedRawInput.cwd : workspacePath;
  const networkApprovalContext = kind === 'fetch'
    ? (mergedRawInput.networkApprovalContext ?? { url: mergedRawInput.url ?? '' })
    : mergedRawInput.networkApprovalContext;

  return classifyApprovalRisk({
    method: 'item/commandExecution/requestApproval',
    params: {
      command,
      cwd,
      ...(networkApprovalContext ? { networkApprovalContext } : {}),
      ...(mergedRawInput.additionalPermissions ? { additionalPermissions: mergedRawInput.additionalPermissions } : {}),
      ...(sandboxPolicy ? { sandboxPolicy } : {}),
    },
    workspacePath,
    runtimeRoot,
    readOnly,
  });
}

export class AcpAdapter extends EngineAdapter {
  /**
   * @param {{
   *   id: string,
   *   workspacePath: string,
   *   dataRoot?: string,
   *   preset?: AcpPresetId | string | null,
   *   command?: string | null,
   *   args?: string[] | null,
   *   provider?: { baseUrl?: string, kind?: string, defaultModel?: string, config?: object } | null,
   *   apiKey?: string,
   *   apiKeyEnv?: string | null,
   *   baseUrlEnv?: string | null,
   *   executionMode?: 'read-only' | 'project' | 'full',
   *   mcpServers?: object[],
   *   extraEnv?: Record<string, string>,
   *   secrets?: string[],
   *   rpcTimeoutMs?: number,
   *   cancelGraceMs?: number,
   *   reaper?: import('./daemon-lock.mjs').ChildProcessReaper | null,
   *   transportFactory?: Function | null,
   * }} options
   */
  constructor(options) {
    super({
      id: options.id,
      kind: 'acp',
      capabilities: ENGINE_CAPABILITIES.acp,
    });
    this.workspacePath = path.resolve(options.workspacePath);
    this.dataRoot = options.dataRoot
      ? path.resolve(options.dataRoot)
      : path.resolve(this.workspacePath, '..', '.thecode-runtime-sentinel');
    this.provider = options.provider ?? null;
    this.apiKey = options.apiKey ?? '';
    this.executionMode = options.executionMode ?? 'project';
    this.mcpServers = Array.isArray(options.mcpServers) ? options.mcpServers : [];
    this.extraEnv = options.extraEnv ?? {};
    this.secrets = options.secrets ?? [];
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.cancelGraceMs = Number.isFinite(options.cancelGraceMs) && options.cancelGraceMs > 0
      ? options.cancelGraceMs
      : DEFAULT_CANCEL_GRACE_MS;
    this.reaper = options.reaper ?? null;
    this.transportFactory = options.transportFactory ?? null;

    this.launchSpec = resolveAcpLaunchSpec({
      preset: options.preset,
      command: options.command,
      args: options.args,
      provider: options.provider,
    });
    if (options.apiKeyEnv !== undefined) this.launchSpec.apiKeyEnv = options.apiKeyEnv;
    if (options.baseUrlEnv !== undefined) this.launchSpec.baseUrlEnv = options.baseUrlEnv;

    this.child = null;
    this.exitCloseTimer = null;
    this.starting = false;
    this.aborted = false;
    this.nextId = 1;
    /** @type {Map<number, { resolve: Function, reject: Function, timer: any }>} */
    this.pending = new Map();
    this.agentCapabilities = {};
    this.agentInfo = null;
    this.loadedSessions = new Set();
    /** @type {Map<string, 'read-only' | 'project' | 'full'>} */
    this.sessionPermissions = new Map();
    /** @type {Map<string, { engineTurnId: string, sessionId: string, cancelled: boolean, settled: boolean, cancelTimer: any }>} */
    this.activeTurnsBySession = new Map();
    /** @type {Map<string, object>} */
    this.trackedToolCalls = new Map();
    /** @type {Map<any, { options: Array<{ optionId: string, kind?: string, name?: string }>, sessionId: string }>} */
    this.pendingPermissions = new Map();
  }

  /**
   * Spawn the ACP subprocess and complete ACP v1 `initialize` handshake.
   * Rejects duplicate re-entrant start calls.
   * @returns {Promise<this>}
   */
  async start() {
    if (!this.closed || this.starting) {
      throw new Error('ACP 引擎适配器已启动或正在启动中。');
    }
    this.starting = true;
    this.aborted = false;
    try {
      const env = buildAcpProcessEnv({
        parentEnv: process.env,
        apiKey: this.apiKey,
        apiKeyEnv: this.launchSpec.apiKeyEnv,
        baseUrl: this.provider?.baseUrl ?? '',
        baseUrlEnv: this.launchSpec.baseUrlEnv,
        extraEnv: this.extraEnv,
      });

      const child = this.transportFactory
        ? await this.transportFactory({
          command: this.launchSpec.command,
          args: this.launchSpec.args,
          cwd: this.workspacePath,
          env,
          preset: this.launchSpec.preset,
        })
        : spawn(this.launchSpec.command, this.launchSpec.args, {
          cwd: this.workspacePath,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
          detached: process.platform !== 'win32',
        });

      if (this.aborted) {
        if (child?.pid && isProcessAlive(child.pid)) {
          await killProcessTreeNative(child.pid).catch(() => {});
        }
        throw new Error('ACP 引擎启动已在关闭期间取消。');
      }

      this.child = child;
      this.closed = false;
      this.reaper?.track(child, `acp:${this.launchSpec.preset}:${this.id}`);
      this.#attachStdio(child);

      try {
        const initRes = await this.#request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: 'thecode', title: 'The Code', version: '3.0.0' },
        });
        this.agentCapabilities = initRes?.agentCapabilities ?? {};
        this.agentInfo = initRes?.agentInfo ?? null;
      } catch (err) {
        await this.stop();
        throw err;
      }
      return this;
    } finally {
      this.starting = false;
    }
  }

  /**
   * Create a new ACP session (`session/new`) or resume an existing one (`session/load`).
   * @param {import('./engine-adapter.mjs').EnsureSessionParams} [params]
   * @returns {Promise<{ externalThreadId: string, raw?: any }>}
   */
  async ensureSession({ externalThreadId = null, permissionMode = undefined } = {}) {
    if (this.closed) throw new Error('ACP 引擎连接已关闭。');
    const effectiveMode = permissionMode ?? this.executionMode ?? 'project';
    if (externalThreadId && this.loadedSessions.has(externalThreadId)) {
      this.sessionPermissions.set(externalThreadId, effectiveMode);
      return { externalThreadId };
    }

    const acpMcp = this.#formatAcpMcpServers();
    if (externalThreadId && this.agentCapabilities?.loadSession) {
      try {
        const loaded = await this.#request('session/load', {
          sessionId: externalThreadId,
          cwd: this.workspacePath,
          mcpServers: acpMcp,
        });
        const sid = loaded?.sessionId || externalThreadId;
        this.loadedSessions.add(sid);
        this.sessionPermissions.set(sid, effectiveMode);
        return { externalThreadId: sid, raw: loaded };
      } catch (err) {
        if (err?.rpcCode !== -32601 && err?.rpcCode !== -32602) {
          throw err;
        }
      }
    }

    const created = await this.#request('session/new', {
      cwd: this.workspacePath,
      mcpServers: acpMcp,
    });
    const sid = created?.sessionId;
    if (typeof sid !== 'string' || !sid) {
      throw new Error('ACP 引擎未返回有效的 sessionId。');
    }
    this.loadedSessions.add(sid);
    this.sessionPermissions.set(sid, effectiveMode);
    return { externalThreadId: sid, raw: created };
  }

  /**
   * Dispatch ACP `session/prompt` asynchronously and return `{ engineTurnId }` immediately.
   * Rejects overlapping turns on the same session with `ACP_SESSION_BUSY`.
   * @param {import('./engine-adapter.mjs').StartTurnParams} params
   * @returns {Promise<{ engineTurnId: string }>}
   */
  async startTurn({ externalThreadId, text, attachments = [], permissionMode = undefined }) {
    if (this.closed) throw new Error('ACP 引擎连接已关闭。');
    const existing = this.activeTurnsBySession.get(externalThreadId);
    if (existing && !existing.settled) {
      throw Object.assign(
        new Error('当前 ACP 会话已有运行中的任务，请等待完成或先停止。'),
        { code: 'ACP_SESSION_BUSY' },
      );
    }
    if (permissionMode) {
      this.sessionPermissions.set(externalThreadId, permissionMode);
    } else if (!this.sessionPermissions.has(externalThreadId)) {
      this.sessionPermissions.set(externalThreadId, this.executionMode ?? 'project');
    }

    const engineTurnId = `acp-turn-${randomUUID().slice(0, 12)}`;
    const turnState = {
      engineTurnId,
      sessionId: externalThreadId,
      cancelled: false,
      settled: false,
      cancelTimer: null,
    };
    this.activeTurnsBySession.set(externalThreadId, turnState);

    this.emit('turnStarted', {
      threadId: externalThreadId,
      engineTurnId,
    });

    const prompt = [];
    if (typeof text === 'string' && text.length > 0) {
      prompt.push({ type: 'text', text });
    }
    for (const att of Array.isArray(attachments) ? attachments : []) {
      if (att && typeof att === 'object') {
        prompt.push(att);
      }
    }

    void this.#runPromptTurn(turnState, prompt);
    return { engineTurnId };
  }

  /**
   * Cancel the active ACP turn via standard `session/cancel` JSON-RPC notification.
   * Arms a bounded cancel grace timer so a hung ACP agent is force-settled and reaped cleanly.
   * @param {import('./engine-adapter.mjs').InterruptTurnParams} [params]
   */
  async interruptTurn({ externalThreadId = null, engineTurnId = null } = {}) {
    let target = externalThreadId ? this.activeTurnsBySession.get(externalThreadId) : null;
    if (!target && engineTurnId) {
      for (const state of this.activeTurnsBySession.values()) {
        if (state.engineTurnId === engineTurnId) {
          target = state;
          break;
        }
      }
    }
    if (!target || target.settled) return;
    target.cancelled = true;

    // Decline any open permission requests for this session so the ACP agent unblocks cleanly.
    for (const [serverId, perm] of [...this.pendingPermissions.entries()]) {
      if (perm.sessionId === target.sessionId) {
        this.respondApproval(serverId, 'denied');
      }
    }

    if (!this.closed) {
      try {
        this.#send({
          jsonrpc: '2.0',
          method: 'session/cancel',
          params: { sessionId: target.sessionId },
        });
      } catch {}
    }

    if (!target.cancelTimer && !target.settled) {
      target.cancelTimer = setTimeout(() => {
        target.cancelTimer = null;
        if (target.settled) return;
        this.#settleTurn(target, 'interrupted', null);
        if (!this.closed) {
          void this.stop().catch(() => {});
        }
      }, this.cancelGraceMs);
      target.cancelTimer.unref?.();
    }
  }

  /**
   * Respond to an ACP `session/request_permission` request.
   * Security: approvals strictly match `kind === 'allow_once'` ONLY — never escalate to
   * `allow_always` or fall back to arbitrary `options[0]`. Ignores unknown/stale `serverId`.
   * @param {any} serverId
   * @param {'approved' | 'denied' | 'accept' | 'decline'} decision
   */
  respondApproval(serverId, decision) {
    if (!this.pendingPermissions.has(serverId)) return;
    const entry = this.pendingPermissions.get(serverId);
    this.pendingPermissions.delete(serverId);
    if (this.closed) return;

    const approved = decision === 'approved' || decision === 'accept';
    const options = Array.isArray(entry?.options) ? entry.options : [];

    if (approved) {
      const allowOnce = options.find(o => o?.kind === 'allow_once');
      if (allowOnce?.optionId) {
        this.#send({
          jsonrpc: '2.0',
          id: serverId,
          result: { outcome: { outcome: 'selected', optionId: allowOnce.optionId } },
        });
        return;
      }
      this.#send({
        jsonrpc: '2.0',
        id: serverId,
        result: { outcome: { outcome: 'cancelled' } },
      });
      return;
    }

    const rejectOpt = options.find(o => o?.kind === 'reject_once')
      ?? options.find(o => typeof o?.kind === 'string' && o.kind.startsWith('reject'));
    if (rejectOpt?.optionId) {
      this.#send({
        jsonrpc: '2.0',
        id: serverId,
        result: { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } },
      });
      return;
    }
    this.#send({
      jsonrpc: '2.0',
      id: serverId,
      result: { outcome: { outcome: 'cancelled' } },
    });
  }

  /**
   * Cleanly terminate the ACP subprocess tree (0 zombies) and release reaper tracking.
   * @returns {Promise<void>}
   */
  async stop() {
    this.aborted = true;
    const child = this.child;
    const pid = child?.pid;
    this.child = null;

    for (const turn of this.activeTurnsBySession.values()) {
      if (turn.cancelTimer) {
        clearTimeout(turn.cancelTimer);
        turn.cancelTimer = null;
      }
    }

    this.#failPending(new Error('ACP 引擎连接已断开。'), 'stopped', { fromStop: true });
    this.loadedSessions.clear();
    this.sessionPermissions.clear();
    this.activeTurnsBySession.clear();
    this.trackedToolCalls.clear();
    this.pendingPermissions.clear();

    try { child?.stdin?.end?.(); } catch {}

    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 450);
        timer.unref?.();
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    if (pid && isProcessAlive(pid)) {
      await killProcessTreeNative(pid).catch(() => {});
    }
    if (pid && !isProcessAlive(pid)) {
      this.reaper?.untrack(pid);
    }
  }

  #allSecrets() {
    return [...this.secrets, this.apiKey].filter(Boolean);
  }

  #formatAcpMcpServers() {
    return this.mcpServers
      .filter(s => s && s.enabled !== false && s.transport === 'stdio' && s.command)
      .map(s => ({
        name: s.name || s.id,
        command: s.command,
        args: Array.isArray(s.args) ? s.args : [],
        env: [],
      }));
  }

  #settleTurn(turnState, status, error, raw = undefined) {
    if (turnState.settled) return;
    turnState.settled = true;
    if (turnState.cancelTimer) {
      clearTimeout(turnState.cancelTimer);
      turnState.cancelTimer = null;
    }
    if (this.activeTurnsBySession.get(turnState.sessionId) === turnState) {
      this.activeTurnsBySession.delete(turnState.sessionId);
    }
    if (this.closed) return;
    this.emit('turnCompleted', {
      threadId: turnState.sessionId,
      engineTurnId: turnState.engineTurnId,
      status,
      error: error ?? null,
      ...(raw !== undefined ? { raw } : {}),
    });
  }

  #attachStdio(child) {
    let buffer = '';
    let bufferedBytes = 0;
    let exitInfo = null;
    let tailFlushed = false;
    const decoder = new StringDecoder('utf8');

    const consumeLine = rawLine => {
      const line = rawLine.trim();
      if (!line) return true;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.#failPending(new Error('ACP 引擎返回了无效 JSON-RPC 数据。'));
        return false;
      }
      this.#receive(msg);
      return !this.closed;
    };

    const flushTail = () => {
      if (tailFlushed || this.closed) return;
      tailFlushed = true;
      const tail = decoder.end();
      if (tail) buffer += tail;
      if (buffer.trim()) {
        const line = buffer;
        buffer = '';
        bufferedBytes = 0;
        consumeLine(line);
      }
    };

    child.stdout?.on('data', chunk => {
      if (this.closed) return;
      const text = decoder.write(chunk);
      const parts = text.split('\n');
      for (let i = 0; i < parts.length; i++) {
        if (i > 0) {
          const line = buffer;
          buffer = '';
          bufferedBytes = 0;
          if (!consumeLine(line)) return;
        }
        bufferedBytes += Buffer.byteLength(parts[i], 'utf8');
        if (bufferedBytes > MAX_FRAME_BYTES) {
          this.#failPending(new Error('ACP 引擎输出超出单条消息上限。'));
          return;
        }
        buffer += parts[i];
      }
    });

    child.stdout?.on('end', () => {
      flushTail();
    });

    child.stderr?.on('data', chunk => {
      const clean = redact(chunk.toString('utf8'), this.#allSecrets()).slice(-4000);
      if (clean) this.emit('diagnostic', clean);
    });

    child.on('error', err => {
      this.#failPending(new Error(redact(err.message, this.#allSecrets())));
    });

    child.on('exit', (code, signal) => {
      exitInfo = { code, signal };
      if (this.closed) return;
      if (this.exitCloseTimer) clearTimeout(this.exitCloseTimer);
      // Fallback settle in case a grandchild keeps stdout/stderr open and delays `'close'` indefinitely.
      this.exitCloseTimer = setTimeout(() => {
        this.exitCloseTimer = null;
        if (this.closed) return;
        flushTail();
        if (this.closed) return;
        const finalSignal = exitInfo?.signal;
        const finalCode = exitInfo?.code;
        this.#failPending(new Error(`ACP 引擎已退出（${finalSignal || finalCode}）。`));
      }, 250);
      this.exitCloseTimer.unref?.();
    });

    child.on('close', (code, signal) => {
      if (this.exitCloseTimer) {
        clearTimeout(this.exitCloseTimer);
        this.exitCloseTimer = null;
      }
      flushTail();
      const finalSignal = signal ?? exitInfo?.signal;
      const finalCode = code ?? exitInfo?.code;
      this.#failPending(new Error(`ACP 引擎已退出（${finalSignal || finalCode}）。`));
    });

    child.stdin?.on('error', err => {
      this.#failPending(new Error(redact(err.message, this.#allSecrets())));
    });
  }

  #send(message) {
    if (this.closed || !this.child?.stdin?.writable) {
      throw new Error('ACP 引擎连接已关闭。');
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #request(method, params = {}, { timeoutMs = this.rpcTimeoutMs } = {}) {
    if (this.closed) return Promise.reject(new Error('ACP 引擎连接已关闭。'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`ACP 请求超时：${method}`));
        }, timeoutMs);
        timer.unref?.();
      }
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.#send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  #failPending(error, closeReason = null, { fromStop = false } = {}) {
    if (this.exitCloseTimer) {
      clearTimeout(this.exitCloseTimer);
      this.exitCloseTimer = null;
    }
    if (this.closed) return;
    this.closed = true;
    for (const turn of this.activeTurnsBySession.values()) {
      if (turn.cancelTimer) {
        clearTimeout(turn.cancelTimer);
        turn.cancelTimer = null;
      }
    }
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    this.emit('closed', closeReason || error.message);

    if (!fromStop && this.child?.pid && isProcessAlive(this.child.pid)) {
      void this.stop().catch(() => {});
    }
  }

  #receive(raw) {
    if (this.closed || !raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const msg = redact(raw, this.#allSecrets());

    if (typeof msg.method === 'string') {
      if (Object.hasOwn(msg, 'id') && msg.id !== undefined && msg.id !== null) {
        this.#handleServerRequest(msg);
      } else {
        this.#handleNotification(msg);
      }
      return;
    }

    if (Object.hasOwn(msg, 'id')) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      if (pending.timer) clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        pending.reject(Object.assign(
          new Error(msg.error.message || 'ACP 请求失败。'),
          { rpcCode: msg.error.code },
        ));
      } else {
        pending.resolve(msg.result);
      }
    }
  }

  #handleNotification(msg) {
    if (msg.method !== 'session/update') {
      this.emit('notification', msg);
      return;
    }

    const params = msg.params ?? {};
    const sessionId = params.sessionId ?? params.update?.sessionId ?? null;
    const update = (params.update && typeof params.update === 'object') ? params.update : params;
    const kind = update.sessionUpdate ?? update.type ?? '';
    const turn = sessionId ? this.activeTurnsBySession.get(sessionId) : null;
    const engineTurnId = turn?.engineTurnId ?? null;

    if (turn?.cancelled) return;

    if (kind === 'agent_message_chunk') {
      const delta = extractAcpText(update.content ?? update.text ?? update.delta);
      if (!delta) return;
      this.emit('delta', {
        threadId: sessionId,
        engineTurnId,
        itemId: `${engineTurnId || 'acp'}-assistant`,
        role: 'assistant',
        kind: 'agentMessage',
        field: 'text',
        delta,
      });
      return;
    }

    if (kind === 'thought_chunk' || kind === 'agent_thought_chunk') {
      const delta = extractAcpText(update.content ?? update.text ?? update.delta);
      if (!delta) return;
      this.emit('delta', {
        threadId: sessionId,
        engineTurnId,
        itemId: `${engineTurnId || 'acp'}-thought`,
        role: 'activity',
        kind: 'reasoning',
        field: 'text',
        delta,
      });
      return;
    }

    if (kind === 'tool_call') {
      const toolCallId = String(update.toolCallId || update.id || `tc-${randomUUID().slice(0, 8)}`);
      this.trackedToolCalls.set(toolCallId, update);
      if (this.trackedToolCalls.size > 500) {
        this.trackedToolCalls.delete(this.trackedToolCalls.keys().next().value);
      }
      this.emit('item', {
        threadId: sessionId,
        engineTurnId,
        phase: 'started',
        item: {
          id: toolCallId,
          type: 'toolCall',
          title: update.title ?? '',
          kind: update.kind ?? 'other',
          status: update.status ?? 'in_progress',
          locations: Array.isArray(update.locations) ? update.locations : [],
          rawInput: update.rawInput ?? null,
        },
      });
      return;
    }

    if (kind === 'tool_call_update') {
      const toolCallId = String(update.toolCallId || update.id || '');
      const previous = toolCallId ? this.trackedToolCalls.get(toolCallId) : null;
      const merged = { ...(previous ?? {}), ...update };
      if (toolCallId) {
        this.trackedToolCalls.set(toolCallId, merged);
      }

      const outputText = extractAcpText(update.content) || (typeof update.rawOutput === 'string' ? update.rawOutput : '');
      if (outputText) {
        this.emit('delta', {
          threadId: sessionId,
          engineTurnId,
          itemId: toolCallId || `${engineTurnId || 'acp'}-tool`,
          role: 'activity',
          kind: 'toolCall',
          field: 'output',
          delta: outputText,
        });
      }

      if (update.status === 'completed' || update.status === 'failed') {
        if (toolCallId) this.trackedToolCalls.delete(toolCallId);
        this.emit('item', {
          threadId: sessionId,
          engineTurnId,
          phase: 'completed',
          item: {
            id: toolCallId || `${engineTurnId || 'acp'}-tool`,
            type: 'toolCall',
            title: merged.title ?? '',
            kind: merged.kind ?? 'other',
            status: update.status,
            output: outputText || undefined,
          },
        });
      }
      return;
    }

    this.emit('notification', msg);
  }

  #handleServerRequest(msg) {
    if (msg.method === 'session/request_permission') {
      const params = msg.params ?? {};
      const sessionId = params.sessionId ?? null;
      const toolCall = params.toolCall ?? {};
      const toolCallId = toolCall.toolCallId ?? toolCall.id ?? null;
      const trackedToolCall = toolCallId ? (this.trackedToolCalls.get(toolCallId) ?? null) : null;
      const turn = sessionId ? this.activeTurnsBySession.get(sessionId) : null;
      const permissionMode = (sessionId && this.sessionPermissions.get(sessionId))
        || this.executionMode
        || 'project';

      if (turn?.cancelled || this.listenerCount('approvalRequest') === 0) {
        this.pendingPermissions.set(msg.id, { options: params.options ?? [], sessionId });
        this.respondApproval(msg.id, 'denied');
        return;
      }

      void classifyAcpPermission({
        toolCall,
        trackedToolCall,
        workspacePath: this.workspacePath,
        runtimeRoot: this.dataRoot,
        permissionMode,
      }).then(risk => {
        if (this.closed || turn?.cancelled) {
          this.pendingPermissions.set(msg.id, { options: params.options ?? [], sessionId });
          this.respondApproval(msg.id, 'denied');
          return;
        }
        this.pendingPermissions.set(msg.id, { options: params.options ?? [], sessionId });
        this.emit('approvalRequest', {
          serverId: msg.id,
          method: 'session/request_permission',
          threadId: sessionId,
          engineTurnId: turn?.engineTurnId ?? null,
          itemId: toolCallId,
          riskLevel: risk.riskLevel,
          localOnly: risk.localOnly,
          params,
        });
      }).catch(() => {
        if (!this.closed) {
          this.pendingPermissions.set(msg.id, { options: params.options ?? [], sessionId });
          this.respondApproval(msg.id, 'denied');
        }
      });
      return;
    }

    if (!this.closed) {
      try {
        this.#send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `当前 ACP 适配器未开放该方法：${msg.method}` },
        });
      } catch {}
    }
  }

  async #runPromptTurn(turnState, prompt) {
    // Yield one microtask so `startTurn()` returns `{ engineTurnId }` cleanly before completion.
    await Promise.resolve();
    if (this.closed || turnState.settled) return;

    // If cancelled before `session/prompt` was even dispatched, settle locally as `'interrupted'` immediately!
    if (turnState.cancelled) {
      this.#settleTurn(turnState, 'interrupted', null);
      return;
    }

    try {
      // Coding agent turns can run long; disable short RPC timeout for `session/prompt`.
      const res = await this.#request(
        'session/prompt',
        { sessionId: turnState.sessionId, prompt },
        { timeoutMs: 0 },
      );
      if (turnState.settled) return;
      const stopReason = typeof res?.stopReason === 'string' ? res.stopReason : 'end_turn';
      const status = (turnState.cancelled || stopReason === 'cancelled')
        ? 'interrupted'
        : 'completed';
      this.#settleTurn(turnState, status, null, res);
    } catch (err) {
      if (turnState.settled) return;
      const status = turnState.cancelled ? 'interrupted' : 'failed';
      const error = turnState.cancelled
        ? null
        : redact(err instanceof Error ? err.message : String(err), this.#allSecrets());
      this.#settleTurn(turnState, status, error);
    }
  }
}
