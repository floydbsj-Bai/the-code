/**
 * CodexAdapter — Engine Adapter #1 wrapping existing `AppServerRpc` (`src/rpc.mjs`)
 * and `CodexAppServerDriver` (`src/host/engine-driver.mjs`) behind the V3 standardized
 * Engine Adapter interface.
 *
 * Improvements over 2.x:
 * - Supports official OpenAI (`https://api.openai.com/v1`), HTTPS relays, and local HTTP
 *   endpoints (`http://localhost:11434/v1` / `127.0.0.1`) speaking `wire_api = "responses"`.
 * - Tracks child PIDs via `ChildProcessReaper` using native OS tree termination (no runtime C# compile).
 * - Translates raw Codex JSON-RPC notifications & approval requests into clean V3 domain events.
 */
import fs from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { AppServerRpc, APPROVAL_METHODS } from '../rpc.mjs';
import { OFFICIAL_ENTRY, OFFICIAL_VERSION, readEnginePackage, requireEngineSupport } from '../engine-support.mjs';
import { ENGINE_ID, executionPolicy, redact } from '../policy.mjs';
import { assertNoLinks, safeDirectory } from '../profile-store.mjs';
import { projectApprovalAllowed } from '../host/project-approval.mjs';
import { projectExecutionItem } from '../execution-items.mjs';
import { projectTokenUsage } from '../connection-status.mjs';
import {
  V3_CODEX_PROVIDER_KEY,
  validateProviderEndpoint,
  assertCodexWireApi,
  buildV3EngineEnv,
  renderV3CodexConfig,
} from './provider-policy.mjs';
import { killProcessTreeNative, isProcessAlive } from './daemon-lock.mjs';
import { ENGINE_CAPABILITIES } from './engine-adapter.mjs';

const USER_INPUT_METHOD = 'item/tool/requestUserInput';
const MCP_ELICITATION_METHOD = 'mcpServer/elicitation/request';

function isInsideAsar(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false;
  const normalized = path.normalize(filePath).toLowerCase();
  const sep = path.sep;
  return normalized.endsWith(`${sep}app.asar`) || normalized.includes(`${sep}app.asar${sep}`);
}

function asarParentDir(filePath) {
  if (typeof filePath !== 'string' || !filePath) return null;
  const normalized = path.normalize(filePath);
  const sep = path.sep;
  const lower = normalized.toLowerCase();
  const marker = `${sep}app.asar`;
  const idx = lower.indexOf(marker);
  if (idx <= 0) return null;
  return normalized.slice(0, idx);
}

function isExistingDirectory(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath || isInsideAsar(dirPath)) return false;
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Map a path inside an Electron `app.asar` archive to its sibling `app.asar.unpacked` location.
 * @param {string | null | undefined} filePath
 * @param {{ requireExists?: boolean }} [options]
 * @returns {string}
 */
export function resolveUnpackedPath(filePath, { requireExists = true } = {}) {
  if (typeof filePath !== 'string' || !filePath) return filePath ?? '';
  const normalized = path.normalize(filePath);
  const sep = path.sep;
  const lower = normalized.toLowerCase();
  const marker = `${sep}app.asar${sep}`;
  const idx = lower.indexOf(marker);
  if (idx >= 0) {
    const unpacked = `${normalized.slice(0, idx)}${sep}app.asar.unpacked${normalized.slice(idx + `${sep}app.asar`.length)}`;
    if (!requireExists || existsSync(unpacked)) return unpacked;
  } else if (lower.endsWith(`${sep}app.asar`)) {
    const unpacked = `${normalized}.unpacked`;
    if (!requireExists || existsSync(unpacked)) return unpacked;
  }
  return filePath;
}

/**
 * Resolve an OS-safe working directory for spawning native subprocesses,
 * guaranteeing `app.asar` (or any path inside it) is NEVER passed as `cwd`.
 * @param {string | null | undefined} preferredCwd
 * @param {string | null | undefined} [fallbackCwd]
 * @returns {string}
 */
export function resolveSafeSpawnCwd(preferredCwd, fallbackCwd = null) {
  const candidates = [];
  for (const raw of [preferredCwd, fallbackCwd]) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const mapped = resolveUnpackedPath(raw);
    candidates.push(mapped);
    if (isInsideAsar(raw)) {
      const parent = asarParentDir(raw);
      if (parent) candidates.push(parent);
    }
  }
  const procCwd = process.cwd();
  if (!isInsideAsar(procCwd)) candidates.push(procCwd);
  candidates.push(os.tmpdir());

  for (const candidate of candidates) {
    if (isExistingDirectory(candidate)) return candidate;
  }
  return os.tmpdir();
}

function isResumableFallbackError(err) {
  if (!err) return false;
  const msg = String(err.message || err);
  return /(?:rollout|not\s*found|no\s+such\s+file|does\s+not\s+exist|enoent|missing\s+thread|unknown\s+thread|thread\s+.*\s+not\s+found|provider\s+mismatch|model[_\s-]?provider|different\s+provider|provider.*changed|cannot\s+resume|unable\s+to\s+resume|failed\s+to\s+load\s+thread)/i.test(msg);
}

/**
 * Pure side-effect-free verifier for `codex-app-server` binary (does not parse `process.argv` at module import).
 * @param {string} binary
 * @param {{ profileRoot?: string }} [options]
 */
export async function verifyCodexBinary(binary, { profileRoot } = {}) {
  const resolvedBinary = resolveUnpackedPath(binary);
  await assertNoLinks(resolvedBinary);
  const info = await fs.lstat(resolvedBinary).catch(() => {
    throw new Error('专用引擎尚未构建或未安装，无法启动 CodexAdapter。');
  });
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('专用引擎路径无效。');
  await requireEngineSupport(resolvedBinary);
  const safeCwd = resolveSafeSpawnCwd(profileRoot, path.dirname(resolvedBinary));
  const env = buildV3EngineEnv({
    parentEnv: process.env,
    codexHome: profileRoot || path.dirname(resolvedBinary),
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'version-check-only',
    isLocal: true,
  });
  const child = spawn(resolvedBinary, ['--version'], {
    cwd: safeCwd,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  let output = '';
  child.stdout.on('data', d => { if (output.length < 2048) output += d.toString(); });
  child.stderr.resume();
  const timer = setTimeout(() => { try { child.kill(); } catch {} }, 5000);
  try {
    const [code] = await once(child, 'close');
    const identity = output.trim();
    const official = OFFICIAL_VERSION.exec(identity);
    if (code !== 0 || (!official && identity !== ENGINE_ID)) throw new Error('引擎身份无效。');
    const root = path.dirname(path.dirname(resolvedBinary));
    const manifest = path.join(root, 'codex-package.json');
    if (official && path.resolve(resolvedBinary) === path.resolve(root, OFFICIAL_ENTRY)
      && await fs.lstat(manifest).then(() => true, err => { if (err.code === 'ENOENT') return false; throw err; })) {
      const meta = await readEnginePackage(root);
      if (meta.version !== official[1]) throw new Error('官方引擎版本与套装清单不一致。');
      return {
        identity,
        version: official[1],
        packagePath: resolveUnpackedPath(path.join(root, meta.pathDir)),
      };
    }
    return { identity, version: official?.[1] ?? identity.split(' ').at(-1), packagePath: null };
  } finally {
    clearTimeout(timer);
  }
}

export const CODEX_ADAPTER_CAPABILITIES = Object.freeze({
  ...ENGINE_CAPABILITIES.codex,
  resume: true,
  read: true,
  steer: true,
  interrupt: true,
  compact: true,
  approvals: true,
  hotSwitchModel: true,
  hotSwitchExplicitEffort: true,
  hotSwitchPermission: true,
  clearEffortNeedsRotate: true, // Empirically verified in M0 on codex-app-server 0.177.4
});

/**
 * Strictly fail-closed approval risk classifier reusing `projectApprovalAllowed`.
 * Any missing file targets, move escapes, symlink traversals, sensitive files,
 * network approval contexts, additional permissions, or unverified commands are
 * locked to `localOnly: true` (computer-screen confirmation ONLY).
 * @param {{
 *   method: string,
 *   params?: object,
 *   workspacePath: string,
 *   runtimeRoot?: string,
 *   trackedItem?: object | null,
 *   readOnly?: boolean,
 * }} input
 * @returns {Promise<{ riskLevel: 'project_write' | 'outside_workspace' | 'full_access', localOnly: boolean }>}
 */
export async function classifyApprovalRisk({
  method,
  params = {},
  workspacePath,
  runtimeRoot,
  trackedItem = null,
  readOnly = false,
}) {
  if (params?.sandboxPolicy?.type === 'dangerFullAccess' || params?.approvalPolicy === 'never') {
    return { riskLevel: 'full_access', localOnly: true };
  }
  if (method === MCP_ELICITATION_METHOD) {
    return { riskLevel: 'outside_workspace', localOnly: true };
  }
  if (params?.networkApprovalContext || params?.additionalPermissions) {
    return { riskLevel: 'outside_workspace', localOnly: true };
  }
  if (!workspacePath || !path.isAbsolute(workspacePath)) {
    return { riskLevel: 'outside_workspace', localOnly: true };
  }
  const paramItem = Array.isArray(params?.changes)
    ? projectExecutionItem({ id: params.itemId || 'approval-item', type: 'fileChange', changes: params.changes })
    : null;
  let effectiveItem = paramItem ?? trackedItem;
  if (method === 'item/fileChange/requestApproval' && paramItem && trackedItem) {
    // If cached item and live approval params disagree, fail closed to localOnly!
    const norm = it => JSON.stringify((it.changes ?? []).map(c => ({ path: c.path, type: c.kind?.type, move: c.kind?.move_path ?? c.kind?.movePath ?? null })));
    if (norm(paramItem) !== norm(trackedItem)) {
      return { riskLevel: 'outside_workspace', localOnly: true };
    }
    effectiveItem = paramItem;
  }
  const allowed = await projectApprovalAllowed({
    method,
    params,
    item: effectiveItem,
    root: path.resolve(workspacePath),
    runtime: runtimeRoot ? path.resolve(runtimeRoot) : path.resolve(workspacePath, '..', '.thecode-runtime-sentinel'),
    readOnly: Boolean(readOnly),
  });
  if (allowed) {
    return { riskLevel: 'project_write', localOnly: false };
  }
  return { riskLevel: 'outside_workspace', localOnly: true };
}

export class CodexAdapter extends EventEmitter {
  kind = 'codex';
  capabilities = CODEX_ADAPTER_CAPABILITIES;

  /**
   * @param {{
   *   id: string,
   *   binary: string,
   *   codexHome: string,
   *   dataRoot?: string,
   *   workspacePath: string,
   *   provider: { baseUrl: string, wireApi?: string, defaultModel?: string, config?: object },
   *   apiKey?: string,
   *   executionMode?: 'read-only' | 'project' | 'full',
   *   mcpServers?: object[],
   *   extraEnv?: Record<string, string>,
   *   developerInstructions?: string,
   *   config?: Record<string, any> | null,
   *   secrets?: string[],
   *   reaper?: import('./daemon-lock.mjs').ChildProcessReaper | null,
   *   verify?: Function,
   *   transportFactory?: Function | null,
   * }} options
   */
  constructor(options) {
    super();
    this.id = options.id;
    this.binary = resolveUnpackedPath(options.binary);
    this.codexHome = path.resolve(options.codexHome);
    this.dataRoot = options.dataRoot ? path.resolve(options.dataRoot) : path.dirname(this.codexHome);
    this.workspacePath = path.resolve(options.workspacePath);
    this.provider = options.provider;
    this.apiKey = options.apiKey ?? '';
    this.executionMode = options.executionMode ?? 'project';
    this.mcpServers = Array.isArray(options.mcpServers) ? options.mcpServers : [];
    this.extraEnv = options.extraEnv && typeof options.extraEnv === 'object' ? { ...options.extraEnv } : {};
    this.developerInstructions = typeof options.developerInstructions === 'string' ? options.developerInstructions : '';
    this.config = options.config && typeof options.config === 'object' ? { ...options.config } : null;
    this.secrets = options.secrets ?? [];
    this.reaper = options.reaper ?? null;
    this.verify = options.verify ?? verifyCodexBinary;
    this.transportFactory = options.transportFactory ?? null;

    this.rpc = null;
    this.child = null;
    this.version = null;
    this.identity = null;
    this.closed = true;
    this.aborted = false;
    this.loadedThreads = new Set();
    /** @type {Map<string, object>} `${threadId}::${turnId}::${itemId}` -> normalized execution item for strict approval checks */
    this.trackedItems = new Map();
    /** @type {Map<any, { method: string, threadId: string | null }>} pending server requests keyed by JSON-RPC id */
    this.pendingServerRequests = new Map();
  }

  async start() {
    this.aborted = false;
    const endpoint = validateProviderEndpoint(this.provider.baseUrl);
    assertCodexWireApi(this.provider.wireApi ?? 'responses');
    const resolvedBinary = resolveUnpackedPath(this.binary);
    this.binary = resolvedBinary;

    const identity = this.transportFactory
      ? { identity: 'codex-app-server 0.177.4', version: '0.177.4', packagePath: null }
      : await this.verify(resolvedBinary, { profileRoot: this.codexHome });
    if (this.aborted) {
      throw new Error('引擎启动已在关闭期间取消。');
    }
    this.identity = identity?.identity ?? null;
    this.version = identity?.version ?? null;

    await safeDirectory(this.codexHome);
    const configToml = renderV3CodexConfig({
      baseUrl: endpoint.baseUrl,
      model: this.provider.defaultModel || 'gpt-5.4',
      workspacePath: this.workspacePath,
      executionMode: this.executionMode,
      contextWindow: this.provider.config?.contextWindow ?? null,
      autoCompactTokenLimit: this.provider.config?.autoCompactTokenLimit ?? null,
      wireApi: this.provider.wireApi ?? 'responses',
      mcpServers: this.mcpServers,
    });
    const cfgPath = path.join(this.codexHome, 'config.toml');
    const cfgTmp = path.join(this.codexHome, `.config-${randomUUID()}.tmp`);
    await fs.writeFile(cfgTmp, configToml, { flag: 'wx', mode: 0o600 });
    await fs.rename(cfgTmp, cfgPath);
    if (this.aborted) {
      throw new Error('引擎启动已在关闭期间取消。');
    }

    const resolvedPackagePath = identity?.packagePath ? resolveUnpackedPath(identity.packagePath) : null;
    const env = buildV3EngineEnv({
      parentEnv: process.env,
      codexHome: this.codexHome,
      baseUrl: endpoint.baseUrl,
      apiKey: this.apiKey,
      isLocal: endpoint.isLocal,
      packagePath: resolvedPackagePath,
      extraEnv: this.extraEnv,
    });

    const spawnCwd = resolveSafeSpawnCwd(this.workspacePath, this.codexHome);
    const child = this.transportFactory
      ? await this.transportFactory({ env, cwd: spawnCwd, codexHome: this.codexHome, binary: resolvedBinary, packagePath: resolvedPackagePath })
      : spawn(resolvedBinary, [], {
        cwd: spawnCwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

    this.child = child;
    this.reaper?.track(child, `codex:${this.id}`);
    const secrets = [...this.secrets, this.apiKey].filter(Boolean);
    this.rpc = new AppServerRpc(child, { secrets });
    this.closed = false;

    this.rpc.on('notification', msg => this.handleNotification(msg));
    this.rpc.on('serverRequest', msg => this.handleServerRequest(msg));
    this.rpc.on('diagnostic', text => this.emit('diagnostic', text));
    this.rpc.on('closed', message => {
      this.closed = true;
      this.loadedThreads.clear();
      this.pendingServerRequests.clear();
      this.emit('closed', message);
    });

    try {
      await this.rpc.request('initialize', {
        clientInfo: { name: 'thecode_v3_daemon', title: 'The Code', version: '3.0.0-alpha' },
        capabilities: { experimentalApi: false },
      });
      this.rpc.initialized();
    } catch (err) {
      await this.stop();
      throw err;
    }
    return this;
  }

  handleNotification(msg) {
    const { method, params = {} } = msg;
    const threadId = params.threadId ?? params.thread?.id ?? null;

    if (method === 'turn/started') {
      this.emit('turnStarted', { threadId, engineTurnId: params.turn?.id ?? params.turnId ?? null, raw: params });
      return;
    }
    if (method === 'turn/completed') {
      const turn = params.turn ?? {};
      this.emit('turnCompleted', {
        threadId,
        engineTurnId: turn.id ?? params.turnId ?? null,
        status: typeof turn.status === 'string' && turn.status ? turn.status : null,
        error: turn.error?.message ?? params.error?.message ?? null,
        raw: params,
      });
      return;
    }
    if (method === 'thread/tokenUsage/updated') {
      const engineTurnId = params.turnId ?? null;
      const projected = projectTokenUsage(params.tokenUsage, engineTurnId ?? '');
      this.emit('tokenUsage', {
        threadId,
        engineTurnId,
        tokenUsage: params.tokenUsage ?? null,
        usage: projected ?? params.tokenUsage ?? null,
        raw: params,
      });
      return;
    }
    if (method === 'serverRequest/resolved') {
      const requestId = params.requestId ?? null;
      if (requestId !== null) this.pendingServerRequests.delete(requestId);
      this.emit('serverRequestResolved', {
        threadId,
        requestId,
        raw: params,
      });
      return;
    }
    if (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const isReasoning = method.includes('reasoning');
      this.emit('delta', {
        threadId,
        engineTurnId: params.turnId ?? null,
        itemId: params.itemId ?? `${params.turnId || 't'}-${isReasoning ? 'reasoning' : 'assistant'}`,
        role: isReasoning ? 'activity' : 'assistant',
        kind: isReasoning ? 'reasoning' : 'agentMessage',
        field: 'text',
        delta: typeof params.delta === 'string' ? params.delta : '',
      });
      return;
    }
    if (method === 'item/plan/delta') {
      this.emit('delta', {
        threadId,
        engineTurnId: params.turnId ?? null,
        itemId: params.itemId ?? `${params.turnId || 't'}-plan`,
        role: 'assistant',
        kind: 'plan',
        field: 'text',
        delta: typeof params.delta === 'string' ? params.delta : '',
      });
      return;
    }
    if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') {
      this.emit('delta', {
        threadId,
        engineTurnId: params.turnId ?? null,
        itemId: params.itemId ?? `${params.turnId || 't'}-cmd`,
        role: 'activity',
        kind: method.includes('commandExecution') ? 'commandExecution' : 'fileChange',
        field: 'output',
        delta: typeof params.delta === 'string' ? params.delta : '',
      });
      return;
    }
    if (method === 'turn/diff/updated') {
      const engineTurnId = params.turnId ?? null;
      const diffText = typeof params.diff === 'string' ? params.diff : '';
      this.emit('item', {
        threadId,
        engineTurnId,
        phase: 'updated',
        item: {
          id: `turn:${engineTurnId || 't'}:diff`,
          turnId: engineTurnId,
          type: 'turnDiff',
          role: 'activity',
          text: '本轮文件差异',
          output: diffText,
          diff: diffText,
          status: 'inProgress',
        },
      });
      return;
    }
    if (method === 'turn/plan/updated') {
      const engineTurnId = params.turnId ?? null;
      const planSteps = Array.isArray(params.plan) ? params.plan : [];
      this.emit('item', {
        threadId,
        engineTurnId,
        phase: 'updated',
        item: {
          id: `turn:${engineTurnId || 't'}:plan`,
          turnId: engineTurnId,
          type: 'turnPlan',
          role: 'activity',
          text: '任务计划',
          plan: planSteps,
          ...(params.explanation !== undefined ? { explanation: params.explanation } : {}),
          status: 'inProgress',
        },
      });
      return;
    }
    if (method === 'item/fileChange/patchUpdated') {
      const turnId = params.turnId ?? '';
      const itemId = params.itemId ?? params.item?.id ?? null;
      const changes = Array.isArray(params.changes) ? params.changes : params.item?.changes;
      if (itemId && Array.isArray(changes)) {
        const key = `${threadId ?? ''}::${turnId}::${itemId}`;
        const projected = projectExecutionItem({ id: itemId, type: 'fileChange', changes }, { turnId: turnId || undefined, phase: 'started' });
        if (projected) this.trackedItems.set(key, projected);
      }
      this.emit('notification', msg);
      return;
    }
    if (method === 'item/started' || method === 'item/completed') {
      const phase = method === 'item/completed' ? 'completed' : 'started';
      const rawItem = params.item ?? params;
      const turnId = params.turnId ?? '';
      if (rawItem?.id) {
        const key = `${threadId ?? ''}::${turnId}::${rawItem.id}`;
        if (phase === 'started') {
          const projected = projectExecutionItem(rawItem, { turnId: turnId || undefined, phase });
          if (projected) this.trackedItems.set(key, projected);
          if (this.trackedItems.size > 500) this.trackedItems.delete(this.trackedItems.keys().next().value);
        } else {
          this.trackedItems.delete(key);
        }
      }
      this.emit('item', {
        threadId,
        engineTurnId: params.turnId ?? null,
        phase,
        item: rawItem,
      });
      return;
    }
    this.emit('notification', msg);
  }

  handleServerRequest(msg) {
    if (msg.method === USER_INPUT_METHOD) {
      if (this.listenerCount('userQuestionRequest') === 0) {
        if (!this.rpc?.closed) {
          this.rpc.reject(msg.id, '当前客户端未启用结构化提问。');
        }
        return;
      }
      const threadId = msg.params?.threadId ?? null;
      const engineTurnId = msg.params?.turnId ?? null;
      const itemId = msg.params?.itemId ?? null;
      let settled = false;
      this.pendingServerRequests.set(msg.id, { method: msg.method, threadId });
      const respond = result => {
        if (settled) return false;
        settled = true;
        this.pendingServerRequests.delete(msg.id);
        if (this.closed || !this.rpc || this.rpc.closed) return false;
        this.rpc.respond(msg.id, result);
        return true;
      };
      const reject = (reason = '用户已取消提问。') => {
        if (settled) return false;
        settled = true;
        this.pendingServerRequests.delete(msg.id);
        if (this.closed || !this.rpc || this.rpc.closed) return false;
        this.rpc.reject(msg.id, reason);
        return true;
      };
      this.emit('userQuestionRequest', {
        serverId: msg.id,
        method: msg.method,
        threadId,
        engineTurnId,
        itemId,
        params: msg.params ?? {},
        respond,
        reject,
      });
      return;
    }

    if (msg.method === MCP_ELICITATION_METHOD) {
      if (this.listenerCount('approvalRequest') === 0) {
        if (!this.rpc?.closed) {
          this.rpc.respond(msg.id, { action: 'decline', content: null, _meta: null });
        }
        return;
      }
      const threadId = msg.params?.threadId ?? null;
      const itemId = msg.params?.itemId ?? null;
      void classifyApprovalRisk({
        method: msg.method,
        params: msg.params ?? {},
        workspacePath: this.workspacePath,
        runtimeRoot: this.dataRoot,
        readOnly: this.executionMode === 'read-only',
      }).then(risk => {
        if (this.closed || !this.rpc || this.rpc.closed) return;
        this.pendingServerRequests.set(msg.id, { method: msg.method, threadId });
        this.emit('approvalRequest', {
          serverId: msg.id,
          method: msg.method,
          threadId,
          engineTurnId: msg.params?.turnId ?? null,
          itemId,
          riskLevel: risk.riskLevel,
          localOnly: true,
          params: msg.params ?? {},
        });
      }).catch(() => {
        if (!this.closed && this.rpc && !this.rpc.closed) {
          this.rpc.respond(msg.id, { action: 'decline', content: null, _meta: null });
        }
      });
      return;
    }

    if (APPROVAL_METHODS.has(msg.method)) {
      const threadId = msg.params?.threadId ?? null;
      const turnId = msg.params?.turnId ?? '';
      const itemId = msg.params?.itemId ?? null;
      const trackedItem = itemId
        ? (this.trackedItems.get(`${threadId ?? ''}::${turnId}::${itemId}`) ?? null)
        : null;
      void classifyApprovalRisk({
        method: msg.method,
        params: msg.params ?? {},
        workspacePath: this.workspacePath,
        runtimeRoot: this.dataRoot,
        trackedItem,
        readOnly: this.executionMode === 'read-only',
      }).then(risk => {
        if (this.closed || !this.rpc || this.rpc.closed) return;
        this.pendingServerRequests.set(msg.id, { method: msg.method, threadId });
        this.emit('approvalRequest', {
          serverId: msg.id,
          method: msg.method,
          threadId,
          engineTurnId: msg.params?.turnId ?? null,
          itemId,
          riskLevel: risk.riskLevel,
          localOnly: risk.localOnly,
          params: msg.params ?? {},
        });
      }).catch(() => {
        if (!this.closed && this.rpc && !this.rpc.closed) {
          this.rpc.respond(msg.id, { decision: 'decline' });
        }
      });
      return;
    }
    if (!this.rpc?.closed) {
      this.rpc.reject(msg.id, '当前适配器暂不支持该服务端请求。');
    }
  }

  /**
   * Ensure a Codex thread exists or is resumed.
   * Forwards `developerInstructions`, `mcpServers`, `extraEnv`, and `config` overrides
   * (e.g., `features.default_mode_request_user_input: true`), and safely degrades `thread/resume`
   * to a fresh `thread/start` when the legacy rollout is missing or the provider name changed.
   * @param {{
   *   externalThreadId?: string | null,
   *   model?: string | null,
   *   permissionMode?: 'read-only' | 'project' | 'full',
   *   developerInstructions?: string,
   *   mcpServers?: object[] | null,
   *   extraEnv?: Record<string, string> | null,
   *   config?: Record<string, any> | null,
   * }} [params]
   * @returns {Promise<{ externalThreadId: string, raw?: any, resumed?: boolean, fallbackFromThreadId?: string }>}
   */
  async ensureSession({
    externalThreadId = null,
    model = null,
    permissionMode = 'project',
    developerInstructions = '',
    mcpServers = null,
    extraEnv = null,
    config = null,
  } = {}) {
    const policy = executionPolicy({ workspacePath: this.workspacePath, executionMode: permissionMode });
    if (Array.isArray(mcpServers)) {
      this.mcpServers = mcpServers;
    }
    if (extraEnv && typeof extraEnv === 'object' && !Array.isArray(extraEnv)) {
      this.extraEnv = { ...this.extraEnv, ...extraEnv };
    }
    const effectiveInstructions = (typeof developerInstructions === 'string' && developerInstructions)
      ? developerInstructions
      : this.developerInstructions;
    const effectiveConfig = {
      ...(this.config && typeof this.config === 'object' ? this.config : {}),
      ...(config && typeof config === 'object' && !Array.isArray(config) ? config : {}),
    };
    if (Array.isArray(mcpServers) && mcpServers.length > 0) {
      for (const server of mcpServers) {
        if (!server || typeof server !== 'object' || typeof server.id !== 'string' || !server.id) continue;
        const key = `mcp_servers.${server.id}`;
        if (!Object.hasOwn(effectiveConfig, key)) {
          effectiveConfig[key] = {
            enabled: Boolean(server.enabled ?? true),
            required: false,
            startup_timeout_sec: 10,
            tool_timeout_sec: 60,
            default_tools_approval_mode: policy.mcp,
            ...(server.transport === 'stdio'
              ? { command: server.command, args: Array.isArray(server.args) ? server.args : [] }
              : { url: server.url, ...(server.tokenEnv ? { bearer_token_env_var: server.tokenEnv } : {}) }),
          };
        }
      }
    }
    const hasConfig = Object.keys(effectiveConfig).length > 0;

    if (externalThreadId && this.loadedThreads.has(externalThreadId)) {
      return { externalThreadId, resumed: true };
    }
    const commonParams = {
      model: model || this.provider.defaultModel || 'gpt-5.4',
      modelProvider: V3_CODEX_PROVIDER_KEY,
      cwd: this.workspacePath,
      approvalPolicy: policy.approval,
      sandbox: policy.sandbox,
      ...(effectiveInstructions ? { developerInstructions: effectiveInstructions } : {}),
      ...(hasConfig ? { config: effectiveConfig } : {}),
    };

    let fallbackFromThreadId = null;
    if (externalThreadId) {
      try {
        const res = await this.rpc.request('thread/resume', {
          threadId: externalThreadId,
          ...commonParams,
        });
        const tid = res.thread?.id ?? externalThreadId;
        this.loadedThreads.add(tid);
        return { externalThreadId: tid, raw: res, resumed: true };
      } catch (err) {
        if (this.closed || !this.rpc || this.rpc.closed || !isResumableFallbackError(err)) {
          throw err;
        }
        fallbackFromThreadId = externalThreadId;
        this.emit('diagnostic', `thread/resume 失败（${redact(err.message, [...this.secrets, this.apiKey])}），已安全降级开启新会话。`);
      }
    }

    const res = await this.rpc.request('thread/start', commonParams);
    const tid = res.thread?.id;
    if (!tid) throw new Error('引擎未返回有效会话 ID。');
    if (this.identity?.startsWith('codex-app-server ')) {
      await this.rpc.request('thread/inject_items', {
        threadId: tid,
        items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'The Code V3 session persistence marker.' }] }],
      }).catch(() => {});
    }
    this.loadedThreads.add(tid);
    return {
      externalThreadId: tid,
      raw: res,
      resumed: false,
      ...(fallbackFromThreadId ? { fallbackFromThreadId } : {}),
    };
  }

  async startTurn({ externalThreadId, text, attachments = [], model, reasoningEffort = null, permissionMode = 'project', clientRequestId }) {
    const policy = executionPolicy({ workspacePath: this.workspacePath, executionMode: permissionMode });
    const input = [];
    if (typeof text === 'string' && text.trim()) input.push({ type: 'text', text, text_elements: [] });
    if (Array.isArray(attachments)) input.push(...attachments);
    const params = {
      threadId: externalThreadId,
      model: model || this.provider.defaultModel || 'gpt-5.4',
      approvalPolicy: policy.approval,
      sandboxPolicy: policy.sandboxPolicy,
      input,
      ...(reasoningEffort ? { effort: reasoningEffort } : {}),
      ...(clientRequestId ? { clientUserMessageId: clientRequestId } : {}),
    };
    const res = await this.rpc.request('turn/start', params);
    return { engineTurnId: res?.turn?.id ?? res?.turnId ?? null, raw: res };
  }

  async steerTurn({ externalThreadId, expectedTurnId, text, attachments = [], clientRequestId }) {
    const input = [];
    if (typeof text === 'string' && text.trim()) input.push({ type: 'text', text, text_elements: [] });
    if (Array.isArray(attachments)) input.push(...attachments);
    return this.rpc.request('turn/steer', {
      threadId: externalThreadId,
      expectedTurnId,
      clientUserMessageId: clientRequestId,
      input,
    });
  }

  async interruptTurn({ externalThreadId, engineTurnId }) {
    if (this.closed || !this.rpc || this.rpc.closed) return;
    return this.rpc.request('turn/interrupt', {
      threadId: externalThreadId,
      ...(engineTurnId ? { turnId: engineTurnId } : {}),
    });
  }

  /**
   * Request native Codex context compaction (`thread/compact/start`).
   * @param {{ externalThreadId: string }} params
   */
  async compactThread({ externalThreadId }) {
    if (this.closed || !this.rpc || this.rpc.closed) throw new Error('引擎连接已关闭。');
    if (!externalThreadId) throw new Error('压缩会话需要有效的引擎会话 ID。');
    return this.rpc.request('thread/compact/start', { threadId: externalThreadId });
  }

  /**
   * Read persisted thread state and turns directly from Codex (`thread/read`).
   * @param {{ externalThreadId: string, includeTurns?: boolean }} params
   */
  async readThread({ externalThreadId, includeTurns = true }) {
    if (this.closed || !this.rpc || this.rpc.closed) throw new Error('引擎连接已关闭。');
    if (!externalThreadId) throw new Error('读取会话需要有效的引擎会话 ID。');
    return this.rpc.request('thread/read', { threadId: externalThreadId, includeTurns: Boolean(includeTurns) });
  }

  /**
   * List models exposed by the running Codex engine (`model/list`).
   * @param {{ cursor?: string | null, limit?: number, includeHidden?: boolean }} [params]
   */
  async listModels({ cursor = null, limit = 100, includeHidden = false } = {}) {
    if (this.closed || !this.rpc || this.rpc.closed) throw new Error('引擎连接已关闭。');
    return this.rpc.request('model/list', { cursor, limit, includeHidden: Boolean(includeHidden) });
  }

  /**
   * List skills discovered by Codex for the given working directories (`skills/list`).
   * @param {{ cwds?: string[], forceReload?: boolean }} [params]
   */
  async listSkills({ cwds = [this.workspacePath], forceReload = true } = {}) {
    if (this.closed || !this.rpc || this.rpc.closed) throw new Error('引擎连接已关闭。');
    const resolvedCwds = Array.isArray(cwds) && cwds.length ? cwds : [this.workspacePath];
    return this.rpc.request('skills/list', { cwds: resolvedCwds, forceReload: Boolean(forceReload) });
  }

  /**
   * Query MCP server connection/tool status from Codex (`mcpServerStatus/list`).
   * @param {{ threadId?: string | null, cursor?: string | null, limit?: number, detail?: string }} [params]
   */
  async listMcpServerStatus({ threadId = null, cursor = null, limit = 100, detail = 'full' } = {}) {
    if (this.closed || !this.rpc || this.rpc.closed) throw new Error('引擎连接已关闭。');
    return this.rpc.request('mcpServerStatus/list', {
      limit,
      cursor,
      detail,
      ...(threadId ? { threadId } : {}),
    });
  }

  respondApproval(serverId, decision) {
    const pending = this.pendingServerRequests.get(serverId);
    this.pendingServerRequests.delete(serverId);
    if (this.closed || !this.rpc || this.rpc.closed) return;
    const accepted = decision === 'approved' || decision === 'accept';
    if (pending?.method === MCP_ELICITATION_METHOD) {
      this.rpc.respond(serverId, { action: accepted ? 'accept' : 'decline', content: null, _meta: null });
      return;
    }
    this.rpc.respond(serverId, { decision: accepted ? 'accept' : 'decline' });
  }

  async stop() {
    this.aborted = true;
    this.closed = true;
    this.loadedThreads.clear();
    this.trackedItems.clear();
    this.pendingServerRequests.clear();
    const child = this.child;
    const pid = child?.pid;
    const rpc = this.rpc;
    this.rpc = null;
    this.child = null;

    if (rpc) {
      rpc.fail(new Error('引擎连接已断开。'));
      try { child?.stdin?.end?.(); } catch {}
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      // Wait briefly for clean self-exit on stdin EOF; NEVER call bare child.kill() on Windows (would orphan grandchildren!).
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 500);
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
}
