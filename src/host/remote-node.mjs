/**
 * Outbound-only Remote Control & Live Co-Viewing Node for The Code Desktop (M3).
 *
 * Connects outbound over WSS (or localhost WS in tests) to user's personal VPS gateway.
 *
 * Strict M3 guardrails:
 * - Zero inbound listening ports on the PC.
 * - No `ownedThreads` isolation wall: phone can view, follow live streaming deltas
 *   (monotonic seq + reconnect catch-up), send follow-ups, and resolve in-workspace approvals
 *   for ALL non-`full` PC sessions (even sessions created on PC or restored after PC restart).
 * - HARD SECURITY CEILING: remote/cloud callers can NEVER enable `'full'` permission mode,
 *   NEVER view/steer/resume/stop `'full'` sessions, NEVER enable `'acceptForSession'`,
 *   and NEVER approve `'outside_workspace'` / `'full_access'` / `localOnly` approvals.
 * - Atomic single-winner approval lock so simultaneous PC + Phone clicks only execute once.
 * - Never replays offline/interrupted write tasks upon reconnect.
 * - Never exposes raw `nodeToken` in `view()`, disk plaintext, or logs.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { optionalJson, writeJson } from '../profile-store.mjs';
import { redact } from '../policy.mjs';
import { projectApprovalAllowed } from './project-approval.mjs';
import { MAX_UNCLIPPED_REPLY_CHARS } from './background-sessions.mjs';
import { connectWebSocket, MAX_FRAME_BYTES } from '../../remote-gateway/ws-lite.mjs';

export const REMOTE_NODE_FILE = 'remote-node.json';
export const REMOTE_NODE_METHODS = new Set([
  'remoteNodeGetState',
  'remoteNodeConfigure',
  'remoteNodeSetEnabled',
  'remoteNodeDisconnect',
]);

const RECONNECT_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];
const ALLOWED_REMOTE_PERMISSIONS = new Set(['read-only', 'project']);
const MAX_PC_EVENT_LOG = 1000;
const MAX_RESOLVED_APPROVALS = 256;
// Keep serialized WS RPC response frames comfortably below the 1 MiB RFC6455 hard frame limit.
export const MAX_RPC_RESULT_BYTES = 768 * 1024;
const MAX_RPC_FRAME_BYTES = MAX_FRAME_BYTES - 32 * 1024;

/**
 * Truncate a UTF-8 string to fit within `maxBytes` without splitting UTF-16 surrogate pairs.
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string, truncated: boolean }}
 */
function trimUtf8Safe(text, maxBytes) {
  const str = String(text ?? '');
  if (maxBytes <= 0) return { text: '', truncated: str.length > 0 };
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return { text: str, truncated: false };
  // Binary search exact UTF-16 code unit length whose UTF-8 byte length <= maxBytes.
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    let end = mid;
    if (end > 0) {
      const code = str.charCodeAt(end - 1);
      if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
    }
    if (Buffer.byteLength(str.slice(0, end), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  if (end > 0) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
  }
  return { text: str.slice(0, Math.max(0, end)), truncated: true };
}

/**
 * Validate remote gateway WebSocket URL (`wss://` required in production; `ws://127.0.0.1` for local tests).
 * @param {string} rawUrl
 * @returns {string}
 */
export function validateGatewayUrl(rawUrl) {
  const text = String(rawUrl ?? '').trim();
  if (!text) return '';
  let parsed;
  try { parsed = new URL(text); } catch { throw new Error('远程网关地址格式无效。'); }
  if (parsed.username || parsed.password) throw new Error('远程网关地址不能内嵌账号或密码。');
  const isLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol === 'wss:') return parsed.toString();
  if (parsed.protocol === 'ws:' && isLocal) return parsed.toString();
  throw new Error('生产环境远程网关必须使用加密 wss:// 地址（仅本机调试允许 ws://127.0.0.1）。');
}

function remoteError(message, status = 400, code = 'REMOTE_ERROR') {
  return Object.assign(new Error(message), { status, code });
}

export class RemoteNode {
  /**
   * @param {any} host
   * @param {{ runtimeRoot: string, credentialCodec?: any, onChange?: () => void }} [options]
   */
  constructor(host, { runtimeRoot, credentialCodec = null, onChange = () => {} } = {}) {
    this.host = host;
    this.runtimeRoot = path.resolve(runtimeRoot);
    this.file = path.join(this.runtimeRoot, REMOTE_NODE_FILE);
    this.credentialCodec = credentialCodec;
    this.onChange = onChange;

    this.config = {
      schema: 1,
      enabled: false,
      gatewayUrl: '',
      nodeToken: '',
      deviceName: os.hostname() || 'The Code Desktop',
    };
    this.socket = null;
    this.connected = false;
    this.connecting = false;
    this.lastError = null;
    this.closed = false;
    this.sessionEpoch = 0;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.saveQueue = Promise.resolve();

    // Monotonic PC event buffer for live streaming deltas & reconnect catch-up.
    this.eventSeq = 0;
    this.eventLog = [];
    this._lastProfileId = null;

    // Atomic single-winner approval lock & resolution ledger.
    this.resolvingApprovals = new Set();
    this.resolvedApprovals = new Map();
    this._observedApprovalTokens = new Map(); // token -> { threadId }
    this._observedRunningThreads = new Map(); // threadId -> turnId

    this._onHostDelta = evt => this.handleHostDelta(evt);
    this._onHostState = () => this.handleHostState();
    this._hostListenersAttached = false;
  }

  syncProfileBoundary() {
    const currentId = this.host?.store?.selected?.id ?? null;
    if (this._lastProfileId !== null && currentId !== this._lastProfileId) {
      this.eventLog = [];
      this._observedApprovalTokens.clear();
      this._observedRunningThreads.clear();
    }
    this._lastProfileId = currentId;
  }

  attachHostListeners() {
    if (this._hostListenersAttached || !this.host?.on) return;
    this.syncProfileBoundary();
    this.host.on('delta', this._onHostDelta);
    this.host.on('state', this._onHostState);
    this._hostListenersAttached = true;
  }

  detachHostListeners() {
    if (!this._hostListenersAttached || !this.host?.off) return;
    this.host.off('delta', this._onHostDelta);
    this.host.off('state', this._onHostState);
    this._hostListenersAttached = false;
  }

  canEncrypt() {
    return Boolean(this.credentialCodec?.available?.());
  }

  encodeTokenForDisk(rawToken) {
    if (!rawToken) return { encryptedNodeToken: null };
    if (this.canEncrypt()) {
      const buf = this.credentialCodec.encrypt(rawToken);
      return { encryptedNodeToken: Buffer.from(buf).toString('base64') };
    }
    // Fail-closed: never write plaintext nodeToken to disk when secure storage is unavailable; keep in-memory only.
    return { encryptedNodeToken: null };
  }

  decodeTokenFromDisk(loaded) {
    if (typeof loaded?.encryptedNodeToken === 'string' && loaded.encryptedNodeToken && this.canEncrypt()) {
      try {
        return String(this.credentialCodec.decrypt(Buffer.from(loaded.encryptedNodeToken, 'base64')) ?? '').trim();
      } catch {
        return '';
      }
    }
    return '';
  }

  async init() {
    const loaded = await optionalJson(this.file, null).catch(() => null);
    if (loaded && typeof loaded === 'object' && loaded.schema === 1) {
      let gatewayUrl = '';
      try { gatewayUrl = validateGatewayUrl(loaded.gatewayUrl); } catch { gatewayUrl = ''; }
      const decodedToken = this.decodeTokenFromDisk(loaded);
      this.config = {
        schema: 1,
        enabled: loaded.enabled === true && Boolean(gatewayUrl) && Boolean(decodedToken),
        gatewayUrl,
        nodeToken: decodedToken,
        deviceName: typeof loaded.deviceName === 'string' && loaded.deviceName.trim()
          ? loaded.deviceName.trim().slice(0, 64)
          : (os.hostname() || 'The Code Desktop'),
      };
    }
    if (this.config.enabled && !this.closed) {
      void this.connectNow();
    }
    return this;
  }

  persist({ forgetBackup = false } = {}) {
    const { encryptedNodeToken } = this.encodeTokenForDisk(this.config.nodeToken);
    const snapshot = {
      schema: 1,
      enabled: Boolean(this.config.enabled && encryptedNodeToken),
      gatewayUrl: this.config.gatewayUrl,
      deviceName: this.config.deviceName,
      ...(encryptedNodeToken ? { encryptedNodeToken } : {}),
    };
    const clearBak = forgetBackup || (!encryptedNodeToken && !this.config.nodeToken);
    const run = this.saveQueue.then(async () => {
      await writeJson(this.file, snapshot);
      if (clearBak) {
        await fs.rm(`${this.file}.bak`, { force: true }).catch(() => {});
      }
    });
    this.saveQueue = run.catch(() => {});
    return run;
  }

  view() {
    const tok = this.config.nodeToken;
    return {
      enabled: Boolean(this.config.enabled),
      connected: Boolean(this.connected),
      connecting: Boolean(this.connecting),
      gatewayUrl: this.config.gatewayUrl,
      deviceName: this.config.deviceName,
      hasToken: Boolean(tok),
      tokenPreview: tok.length >= 8 ? `${tok.slice(0, 4)}••••${tok.slice(-4)}` : (tok ? '••••' : ''),
      lastError: this.lastError,
    };
  }

  async handleMethod(method, params = {}) {
    switch (method) {
      case 'remoteNodeGetState':
        return this.view();
      case 'remoteNodeConfigure':
        return this.configure(params);
      case 'remoteNodeSetEnabled':
        return this.setEnabled(params);
      case 'remoteNodeDisconnect':
        return this.disconnect(params);
      default:
        throw new Error('不支持的远程节点操作。');
    }
  }

  async configure({ gatewayUrl, nodeToken, deviceName, enabled, ...other } = {}) {
    if (Object.keys(other).length) throw new Error('远程节点配置包含不支持的字段。');
    const nextUrl = gatewayUrl !== undefined ? validateGatewayUrl(gatewayUrl) : this.config.gatewayUrl;
    const nextToken = nodeToken !== undefined ? String(nodeToken).trim() : this.config.nodeToken;
    if (nodeToken !== undefined && nextToken && nextToken.length < 16) {
      throw new Error('配对令牌至少需要 16 位字符。');
    }
    const nextName = deviceName !== undefined
      ? (String(deviceName).trim().slice(0, 64) || os.hostname() || 'The Code Desktop')
      : this.config.deviceName;
    const nextEnabled = enabled !== undefined ? Boolean(enabled) : this.config.enabled;
    if (nextEnabled && (!nextUrl || !nextToken)) {
      throw new Error('启用远程节点前，请填写有效的网关地址和配对令牌。');
    }
    this.sessionEpoch++;
    this.config = {
      schema: 1,
      enabled: nextEnabled,
      gatewayUrl: nextUrl,
      nodeToken: nextToken,
      deviceName: nextName,
    };
    this.lastError = null;
    await this.persist({ forgetBackup: !nextToken });
    this.teardownSocket('重新配置远程节点');
    if (this.config.enabled && !this.closed) {
      await this.connectNow();
    }
    this.onChange();
    return this.view();
  }

  async setEnabled({ enabled, ...other } = {}) {
    if (Object.keys(other).length || typeof enabled !== 'boolean') {
      throw new Error('远程节点开关参数无效。');
    }
    return this.configure({ enabled });
  }

  async disconnect({ forgetToken = false } = {}) {
    this.sessionEpoch++;
    this.config = {
      ...this.config,
      enabled: false,
      ...(forgetToken ? { nodeToken: '' } : {}),
    };
    this.lastError = null;
    this.teardownSocket('用户主动断开远程节点');
    await this.persist({ forgetBackup: Boolean(forgetToken) });
    this.onChange();
    return this.view();
  }

  teardownSocket(reason = '关闭连接') {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.connecting = false;
    this.connected = false;
    this.detachHostListeners();
    const sock = this.socket;
    this.socket = null;
    if (sock && !sock.closed) sock.close(1000, reason);
  }

  scheduleReconnect() {
    if (this.closed || !this.config.enabled || this.reconnectTimer) return;
    const delay = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectNow();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  async connectNow() {
    if (this.closed || !this.config.enabled || !this.config.gatewayUrl || !this.config.nodeToken) return;
    if (this.connecting || this.connected) return;
    this.connecting = true;
    this.lastError = null;
    this.onChange();
    try {
      const ws = await connectWebSocket(this.config.gatewayUrl, {
        headers: { Authorization: `Bearer ${this.config.nodeToken}` },
      });
      if (this.closed || !this.config.enabled) {
        ws.close(1000, '节点已停用');
        this.connecting = false;
        this.detachHostListeners();
        this.onChange();
        return;
      }
      this.socket = ws;
      this.connecting = false;
      this.connected = true;
      this.reconnectAttempt = 0;
      this.lastError = null;
      this.attachHostListeners();

      ws.on('text', text => { void this.handleGatewayMessage(ws, text); });
      ws.on('close', () => {
        if (this.socket === ws) {
          this.socket = null;
          this.connected = false;
          this.detachHostListeners();
          this.onChange();
          this.scheduleReconnect();
        }
      });
      ws.on('error', err => {
        if (this.socket === ws) {
          this.lastError = err?.message || '远程节点连接异常。';
          this.onChange();
        }
      });

      this.sendHello(ws);
      this.onChange();
    } catch (err) {
      this.connecting = false;
      this.connected = false;
      this.detachHostListeners();
      this.lastError = err?.message || '连接远程网关失败。';
      this.onChange();
      this.scheduleReconnect();
    }
  }

  sendHello(ws) {
    const projects = this.host?.store?.listProjectsView?.() ?? [];
    ws.sendJson({
      type: 'hello',
      deviceName: this.config.deviceName,
      version: '3.0.0',
      protocol: 'v3-co-view',
      projects: projects.map(p => ({ id: p.id, name: p.name, path: p.path })),
    });
  }

  // ---- Security & Classification Helpers ----

  /**
   * Resolve effective permission mode of a thread on the active profile.
   * @param {any} record
   * @param {string} threadId
   * @returns {string}
   */
  resolveThreadPermission(record, threadId) {
    const host = this.host;
    const runningExec = host?.runningExecution?.get?.(threadId);
    if (runningExec?.executionMode) return runningExec.executionMode;
    try {
      const eff = host?.effectiveSettings?.(record, threadId);
      if (eff?.executionMode) return eff.executionMode;
    } catch { /* fall back to thread/record settings */ }
    const thread = record?.threads?.find?.(t => t.id === threadId);
    return thread?.backgroundPermission ?? thread?.permission ?? record?.settings?.executionMode ?? 'project';
  }

  /**
   * Resolve the effective engine kind of a thread (`codex` | `light-chat` | `acp`).
   * @param {any} record
   * @param {string} threadId
   * @returns {string}
   */
  resolveThreadEngineKind(record, threadId) {
    const host = this.host;
    const db = host?.primaryDb;
    if (db?.db && !db.closed && threadId) {
      try {
        const sess = (record?.id ? db.findSessionByLegacy(record.id, threadId) : null)
          ?? db.findSessionByExternalThread(threadId)
          ?? db.getSession(threadId);
        if (sess?.engineKind) return String(sess.engineKind);
      } catch { /* ignore DB lookup failure */ }
    }
    if (host?.activeEngineMode === 'acp') return 'acp';
    return 'codex';
  }

  /**
   * Enforce M3 hard security ceiling for thread access:
   * Any non-archived PC thread is co-viewable EXCEPT `'full'` permission threads
   * and `'acp'` external agent threads (strict 403).
   * @param {string} threadId
   */
  requireRemoteThread(threadId) {
    const host = this.host;
    const record = host?.store?.selected;
    if (!record) throw remoteError('当前尚未连接可用的中转配置。', 503, 'NO_PROFILE');
    const thread = record.threads?.find?.(t => t.id === threadId);
    if (!thread || thread.archived) throw remoteError('当前连接中找不到可用的会话。', 404, 'THREAD_NOT_FOUND');
    const engineKind = this.resolveThreadEngineKind(record, threadId);
    if (engineKind === 'acp') {
      throw remoteError(
        '安全红线拦截：ACP 外部代理会话仅限电脑本机操作，禁止远程查看或控制。',
        403,
        'REMOTE_PERMISSION_FORBIDDEN',
      );
    }
    const permission = this.resolveThreadPermission(record, threadId);
    if (!ALLOWED_REMOTE_PERMISSIONS.has(permission)) {
      throw remoteError(
        '安全红线拦截：完全访问权限会话仅限电脑本机操作，禁止远程查看或控制。',
        403,
        'REMOTE_PERMISSION_FORBIDDEN',
      );
    }
    const projectContext = host.threadProjectContext?.(record, threadId) ?? {
      workspacePath: record.settings?.workspacePath ?? null,
      projectId: thread.projectId ?? record.projectId ?? null,
    };
    const project = host.store.listProjectsView?.().find(p => p.id === projectContext.projectId) ?? null;
    return { record, thread, permission, projectContext, project };
  }

  /**
   * Classify a pending approval against the M3 remote security ceiling.
   * @param {any} approval
   * @param {any} record
   * @returns {Promise<{ localOnly: boolean, risk: string, canRemoteApprove: boolean, lockReason: string | null }>}
   */
  async classifyApprovalForRemote(approval, record) {
    const host = this.host;
    if (!approval || !record) {
      return { localOnly: true, risk: 'unknown', canRemoteApprove: false, lockReason: '审批上下文无效，仅限电脑本机确认。' };
    }
    if (this.resolveThreadEngineKind(record, approval.threadId) === 'acp') {
      return {
        localOnly: true,
        risk: 'outside_workspace',
        canRemoteApprove: false,
        lockReason: 'ACP 外部代理会话的审批仅限电脑本机确认。',
      };
    }
    if (approval.daemonApprovalId && host?.primaryDb?.db && !host.primaryDb.closed) {
      try {
        const dbApproval = host.primaryDb.getApproval(approval.daemonApprovalId);
        if (dbApproval?.localOnly) {
          return {
            localOnly: true,
            risk: String(dbApproval.riskLevel || 'local_only'),
            canRemoteApprove: false,
            lockReason: '该审批在后台主程序中已标记仅限电脑本机确认。',
          };
        }
      } catch { /* fall through to standard checks */ }
    }
    const permission = this.resolveThreadPermission(record, approval.threadId);
    if (!ALLOWED_REMOTE_PERMISSIONS.has(permission)) {
      return {
        localOnly: true,
        risk: 'full_access',
        canRemoteApprove: false,
        lockReason: '完全访问权限会话的审批仅限电脑本机确认。',
      };
    }
    if (approval.localOnly === true) {
      return {
        localOnly: true,
        risk: String(approval.risk || 'local_only'),
        canRemoteApprove: false,
        lockReason: '该审批已标记仅限电脑本机确认。',
      };
    }
    if (approval.risk === 'outside_workspace' || approval.risk === 'full_access'
      || approval.scope === 'outside_workspace' || approval.scope === 'full_access') {
      return {
        localOnly: true,
        risk: String(approval.risk || approval.scope),
        canRemoteApprove: false,
        lockReason: '越出项目目录或完全访问审批严禁远程放行，请回到电脑确认。',
      };
    }
    if (approval.method === 'mcpServer/elicitation/request') {
      return {
        localOnly: true,
        risk: 'outside_workspace',
        canRemoteApprove: false,
        lockReason: '外部工具（MCP）审批仅限电脑本机确认。',
      };
    }
    if (approval.networkApprovalContext || approval.additionalPermissions) {
      return {
        localOnly: true,
        risk: 'outside_workspace',
        canRemoteApprove: false,
        lockReason: '涉及额外权限或网络访问的审批仅限电脑本机确认。',
      };
    }

    const { workspacePath } = host.threadProjectContext?.(record, approval.threadId) ?? {};
    if (!workspacePath) {
      return {
        localOnly: true,
        risk: 'outside_workspace',
        canRemoteApprove: false,
        lockReason: '无法确认项目目录边界，审批已锁定电脑本机。',
      };
    }

    const items = host.items?.get?.(approval.threadId) ?? [];
    const item = items.findLast(row =>
      row.id === approval.itemId
      && row.type === 'fileChange'
      && (!approval.turnId || row.turnId === approval.turnId)
    ) ?? (Array.isArray(approval.changes) ? { changes: approval.changes } : null);
    const allowed = await projectApprovalAllowed({
      method: approval.method,
      params: approval,
      item,
      root: workspacePath,
      runtime: host.store.root,
      readOnly: permission === 'read-only',
    });
    if (!allowed) {
      return {
        localOnly: true,
        risk: 'outside_workspace',
        canRemoteApprove: false,
        lockReason: '越出项目目录或高风险命令仅限电脑本机确认，严禁远程放行。',
      };
    }
    return {
      localOnly: false,
      risk: approval.method === 'item/fileChange/requestApproval' ? 'project_write' : 'project_read',
      canRemoteApprove: true,
      lockReason: null,
    };
  }

  /**
   * Serialize a pending approval for remote display (secrets scrubbed, localOnly annotated).
   * @param {any} approval
   * @param {any} record
   */
  async serializeApproval(approval, record) {
    const secrets = this.host?.secrets?.() ?? [];
    const cls = await this.classifyApprovalForRemote(approval, record);
    return {
      token: approval.token,
      threadId: approval.threadId,
      turnId: approval.turnId ?? null,
      itemId: approval.itemId ?? null,
      method: approval.method,
      command: approval.command ? redact(String(approval.command), secrets).slice(0, 2000) : null,
      cwd: approval.cwd ? redact(String(approval.cwd), secrets).slice(0, 500) : null,
      reason: approval.reason ? redact(String(approval.reason), secrets).slice(0, 500) : null,
      grantRoot: approval.grantRoot ? redact(String(approval.grantRoot), secrets).slice(0, 500) : null,
      localOnly: cls.localOnly,
      risk: cls.risk,
      canRemoteApprove: cls.canRemoteApprove,
      lockReason: cls.lockReason,
    };
  }

  // ---- Live Event Emission & Monotonic PC Event Log ----

  recordPcEvent(eventBody) {
    const event = {
      pcSeq: ++this.eventSeq,
      at: Date.now(),
      ...eventBody,
    };
    this.eventLog.push(event);
    if (this.eventLog.length > MAX_PC_EVENT_LOG) {
      this.eventLog.splice(0, this.eventLog.length - MAX_PC_EVENT_LOG);
    }
    if (this.connected && this.socket && !this.socket.closed) {
      this.socket.sendJson({ type: 'session_event', event });
    }
    return event;
  }

  handleHostDelta(evt) {
    if (this.closed || !this.connected || !this.host?.store?.selected || !evt?.threadId) return;
    this.syncProfileBoundary();
    const record = this.host.store.selected;
    if (evt.profileId && record.id && evt.profileId !== record.id) return;
    // Only forward streaming text item deltas (ignore item.upsert, turn.status, and reasoning/thinking streams).
    const isValidKind = evt.kind === 'item.delta' || (evt.kind === undefined && typeof evt.params?.delta === 'string');
    if (!isValidKind) return;
    const itemType = String(evt.itemType ?? '');
    const methodName = String(evt.method ?? 'delta');
    if (itemType === 'reasoning' || itemType === 'thinking' || /reasoning|thinking/i.test(methodName)) return;
    if (this.resolveThreadEngineKind(record, evt.threadId) === 'acp') return; // Never leak ACP session deltas remotely.
    const permission = this.resolveThreadPermission(record, evt.threadId);
    if (!ALLOWED_REMOTE_PERMISSIONS.has(permission)) return; // Never leak `'full'` session deltas remotely.
    const rawDelta = typeof evt.delta === 'string'
      ? evt.delta
      : (typeof evt.params?.delta === 'string' ? evt.params.delta : '');
    if (!rawDelta) return;
    const secrets = this.host.secrets?.() ?? [];
    const cleanDelta = redact(rawDelta, secrets);
    if (!cleanDelta) return;
    this.recordPcEvent({
      threadId: evt.threadId,
      kind: 'pc.delta',
      method: methodName,
      turnId: evt.turnId ?? evt.params?.turnId ?? null,
      itemId: evt.itemId ?? evt.params?.itemId ?? null,
      delta: cleanDelta,
    });
  }

  handleHostState() {
    if (this.closed || !this.connected || !this.host?.store?.selected) return;
    this.syncProfileBoundary();
    const host = this.host;
    const record = host.store.selected;

    // 1. Track newly arrived / resolved approvals (non-'full' and non-'acp' only)
    const currentTokens = new Set();
    for (const [token, approval] of host.approvals ?? []) {
      if (this.resolveThreadEngineKind(record, approval.threadId) === 'acp') continue;
      const perm = this.resolveThreadPermission(record, approval.threadId);
      if (!ALLOWED_REMOTE_PERMISSIONS.has(perm)) continue;
      currentTokens.add(token);
      if (!this._observedApprovalTokens.has(token)) {
        this._observedApprovalTokens.set(token, { threadId: approval.threadId });
        void this.serializeApproval(approval, record).then(serialized => {
          // Re-verify approval is still live on the same record before broadcasting.
          if (this.closed || !this.connected || host.store?.selected !== record || host.approvals?.get?.(token) !== approval) return;
          this.recordPcEvent({
            threadId: approval.threadId,
            kind: 'pc.approval_requested',
            approval: serialized,
          });
        }).catch(() => {});
      }
    }
    for (const [token, meta] of [...this._observedApprovalTokens.entries()]) {
      if (!currentTokens.has(token)) {
        this._observedApprovalTokens.delete(token);
        if (!this.resolvedApprovals.has(token)) {
          this.rememberResolvedApproval(token, { winner: 'local', decision: 'resolved_locally', resolvedAt: Date.now() });
          this.recordPcEvent({
            threadId: meta.threadId,
            kind: 'pc.approval_resolved',
            token,
            winner: 'local',
          });
        }
      }
    }

    // 2. Track running thread & turnId transitions (non-'full' and non-'acp' only)
    const nowRunning = new Map();
    for (const [threadId, turnId] of host.runningTurns?.entries?.() ?? []) {
      if (this.resolveThreadEngineKind(record, threadId) !== 'acp'
        && ALLOWED_REMOTE_PERMISSIONS.has(this.resolveThreadPermission(record, threadId))) {
        nowRunning.set(threadId, turnId ?? null);
      }
    }
    let runChanged = false;
    for (const [tid, turnId] of nowRunning.entries()) {
      const prevTurnId = this._observedRunningThreads.get(tid);
      if (!this._observedRunningThreads.has(tid) || prevTurnId !== turnId) {
        runChanged = true;
        this.recordPcEvent({ threadId: tid, kind: 'pc.turn_started', turnId });
      }
    }
    for (const tid of this._observedRunningThreads.keys()) {
      if (!nowRunning.has(tid)) {
        runChanged = true;
        this.recordPcEvent({ threadId: tid, kind: 'pc.turn_completed' });
      }
    }
    this._observedRunningThreads = nowRunning;
    if (runChanged && this.connected && this.socket && !this.socket.closed) {
      const projects = host.store?.listProjectsView?.() ?? [];
      this.socket.sendJson({
        type: 'status_update',
        projects: projects.map(p => ({ id: p.id, name: p.name, path: p.path })),
        activeThreads: [...nowRunning.keys()],
      });
    }
  }

  rememberResolvedApproval(token, record) {
    this.resolvedApprovals.set(token, record);
    if (this.resolvedApprovals.size > MAX_RESOLVED_APPROVALS) {
      const oldest = this.resolvedApprovals.keys().next().value;
      this.resolvedApprovals.delete(oldest);
    }
  }

  async loadThreadItems(record, threadId) {
    const host = this.host;
    if (host.items?.has?.(threadId)) return host.items.get(threadId) ?? [];
    // Prefer V3 SQLite primaryDb first, falling back cleanly to legacy localConversations cache.
    const db = host.primaryDb;
    if (db?.db && !db.closed && threadId) {
      try {
        const session = (record?.id ? db.findSessionByLegacy(record.id, threadId) : null)
          ?? db.findSessionByExternalThread(threadId)
          ?? db.getSession(threadId);
        if (session) {
          const rows = db.getSessionMessages(session.id, { limit: 500, hydrateBlobs: true });
          if (rows.length) {
            return rows.map(msg => ({
              ...(msg.meta && typeof msg.meta === 'object' ? msg.meta : {}),
              id: msg.meta?.originalId ?? msg.id,
              turnId: msg.turnId ?? null,
              type: msg.kind || (msg.role === 'user' ? 'userMessage' : 'agentMessage'),
              role: msg.role || (msg.kind === 'userMessage' ? 'user' : 'assistant'),
              status: msg.status ?? 'completed',
              text: msg.text ?? '',
            }));
          }
        }
      } catch { /* fall through to legacy cache */ }
    }
    const loaded = await host.localConversations?.load?.(record).catch(() => null);
    return loaded?.entries?.get?.(threadId)?.items ?? [];
  }

  sanitizeItemsForRemote(items, maxTotalBytes = MAX_RPC_RESULT_BYTES - 96 * 1024) {
    const secrets = this.host?.secrets?.() ?? [];
    const list = Array.isArray(items) ? items : [];
    const sliced = list.slice(-200);
    const packedReverse = [];
    let usedBytes = 0;
    let truncated = list.length > sliced.length;
    const perItemMaxBytes = Math.min(256 * 1024, Math.max(16 * 1024, Math.floor(maxTotalBytes / 2)));

    for (let i = sliced.length - 1; i >= 0; i--) {
      const item = sliced[i];
      const rawText = typeof item.text === 'string'
        ? redact(item.text, secrets).replace(/<(?:think|reasoning)\b[^>]*>[\s\S]*?(?:<\/(?:think|reasoning)>|$)/gi, '')
        : '';
      const trimmedText = trimUtf8Safe(rawText, perItemMaxBytes);
      if (trimmedText.truncated) truncated = true;
      const normalized = {
        id: item.id ?? null,
        turnId: item.turnId ?? null,
        type: item.type ?? (item.role === 'user' ? 'userMessage' : 'agentMessage'),
        role: item.role ?? (item.type === 'userMessage' ? 'user' : 'assistant'),
        status: item.status ?? null,
        text: trimmedText.text,
        ...(trimmedText.truncated ? { textTruncated: true } : {}),
        ...(item.command ? { command: redact(String(item.command), secrets).slice(0, 500) } : {}),
        ...(typeof item.exitCode === 'number' ? { exitCode: item.exitCode } : {}),
      };
      const entryBytes = Buffer.byteLength(JSON.stringify(normalized), 'utf8') + 2;
      if (packedReverse.length > 0 && usedBytes + entryBytes > maxTotalBytes) {
        truncated = true;
        break;
      }
      if (entryBytes > maxTotalBytes) {
        const budget = Math.max(1024, maxTotalBytes - 256);
        normalized.text = trimUtf8Safe(normalized.text, budget).text;
        normalized.textTruncated = true;
        truncated = true;
      }
      usedBytes += Buffer.byteLength(JSON.stringify(normalized), 'utf8') + 2;
      packedReverse.push(normalized);
    }
    return {
      items: packedReverse.reverse(),
      itemsTruncated: truncated,
      originalItemCount: list.length,
    };
  }

  // ---- Outbound RPC Handler ----

  async handleGatewayMessage(ws, rawText) {
    if (!this.config.enabled || this.closed || this.socket !== ws) return;
    let msg;
    try { msg = JSON.parse(rawText); } catch { return; }
    if (!msg || msg.type !== 'rpc_request' || typeof msg.id !== 'string') return;
    const epoch = this.sessionEpoch;
    const authorize = (ctx) => {
      if (this.closed || !this.config.enabled || !this.connected || this.socket !== ws || this.sessionEpoch !== epoch) {
        throw remoteError('远程节点已断开或已吊销，已终止该请求。', 403, 'NODE_REVOKED');
      }
      if (ctx?.permission && !ALLOWED_REMOTE_PERMISSIONS.has(ctx.permission)) {
        throw remoteError('远程控制禁止使用完全访问权限，仅允许 read-only 或 project。', 403, 'REMOTE_PERMISSION_FORBIDDEN');
      }
    };
    try {
      const result = await this.executeRpc(msg.method, msg.params ?? {}, authorize);
      const envelope = { type: 'rpc_response', id: msg.id, ok: true, result };
      const byteSize = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
      if (byteSize > MAX_RPC_FRAME_BYTES || !ws.sendJson(envelope)) {
        ws.sendJson({
          type: 'rpc_response',
          id: msg.id,
          ok: false,
          status: 413,
          code: 'RESPONSE_TOO_LARGE',
          error: '远程响应体积超出单帧安全上限，已保护连接不断开。',
        });
      }
    } catch (err) {
      ws.sendJson({
        type: 'rpc_response',
        id: msg.id,
        ok: false,
        status: err?.status || err?.httpStatus || 400,
        code: err?.code || 'REMOTE_ERROR',
        error: err?.message || '电脑节点执行失败。',
      });
    }
  }

  /**
   * Execute an inbound RPC from the VPS gateway under M3 security ceilings.
   * @param {string} method
   * @param {Record<string, any>} params
   * @param {(ctx?: object) => void} authorize
   */
  async executeRpc(method, params, authorize) {
    const host = this.host;
    if (!host) throw remoteError('宿主未就绪。', 503, 'HOST_UNAVAILABLE');
    this.syncProfileBoundary();
    authorize();

    if (method === 'status') {
      const record = host.store?.selected ?? null;
      const projects = host.store?.listProjectsView?.() ?? [];
      const running = [...(host.runningTurns?.keys?.() ?? [])].filter(id =>
        record ? ALLOWED_REMOTE_PERMISSIONS.has(this.resolveThreadPermission(record, id)) : true
      );
      let pendingApprovals = 0;
      if (record) {
        for (const approval of host.approvals?.values?.() ?? []) {
          if (ALLOWED_REMOTE_PERMISSIONS.has(this.resolveThreadPermission(record, approval.threadId))) {
            pendingApprovals++;
          }
        }
      }
      return {
        deviceName: this.config.deviceName,
        projects: projects.map(p => ({ id: p.id, name: p.name, path: p.path })),
        runningThreads: running,
        pendingApprovals,
        latestPcSeq: this.eventSeq,
      };
    }

    if (method === 'sessions_list') {
      const record = host.store?.selected ?? null;
      if (!record) return { sessions: [], latestPcSeq: this.eventSeq };
      const projectsById = new Map((host.store.listProjectsView?.() ?? []).map(p => [p.id, p]));
      const sessions = [];
      for (const thread of record.threads ?? []) {
        if (thread.archived) continue;
        const engineKind = this.resolveThreadEngineKind(record, thread.id);
        const permission = this.resolveThreadPermission(record, thread.id);
        const remoteControlAllowed = engineKind !== 'acp' && ALLOWED_REMOTE_PERMISSIONS.has(permission);
        const live = host.runningTurns?.has?.(thread.id) ?? false;
        const proj = thread.projectId ? projectsById.get(thread.projectId) : null;
        let pendingApprovals = 0;
        for (const a of host.approvals?.values?.() ?? []) {
          if (a.threadId === thread.id) pendingApprovals++;
        }
        sessions.push({
          id: thread.id,
          title: redact(String(thread.title || '新的会话'), host.secrets?.() ?? []),
          ownerHost: 'pc',
          engineKind,
          model: host.effectiveModel?.(record, thread.id) ?? thread.model ?? null,
          permission,
          remoteControlAllowed,
          remoteLockedReason: remoteControlAllowed
            ? null
            : (engineKind === 'acp' ? 'ACP 外部代理会话仅限电脑本机操作' : '完全访问权限会话仅限电脑本机操作'),
          status: live ? 'running' : 'idle',
          projectId: thread.projectId ?? null,
          projectName: proj?.name ?? null,
          pendingApprovals,
          createdAt: thread.createdAt ?? null,
        });
      }
      return { sessions, latestPcSeq: this.eventSeq };
    }

    if (method === 'dispatch') {
      const permission = params.permission ?? 'project';
      if (!ALLOWED_REMOTE_PERMISSIONS.has(permission)) {
        throw remoteError('远程控制禁止使用完全访问权限，仅允许 read-only 或 project。', 403, 'REMOTE_PERMISSION_FORBIDDEN');
      }
      if (params.engineKind === 'acp' || host.activeEngineKind?.() === 'acp') {
        throw remoteError('安全红线拦截：ACP 外部代理仅限电脑本机运行，禁止远程派发。', 403, 'REMOTE_PERMISSION_FORBIDDEN');
      }
      const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
      const projectPath = typeof params.projectPath === 'string' ? params.projectPath.trim() : '';
      if (!prompt || !projectPath) {
        throw remoteError('请提供有效的项目路径与指令内容。', 400, 'INVALID_PARAMS');
      }
      return host.background.dispatch({
        projectPath,
        prompt,
        permission,
        model: params.model,
        reasoningEffort: params.reasoningEffort,
        title: `手机遥控 · ${prompt.slice(0, 24)}`,
        caller: '手机遥控',
      }, authorize);
    }

    if (method === 'send') {
      const threadId = typeof params.threadId === 'string' ? params.threadId.trim() : '';
      const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
      if (!threadId || !prompt) throw remoteError('缺少会话 ID 或消息内容。', 400, 'INVALID_PARAMS');
      this.requireRemoteThread(threadId);
      return host.background.message(threadId, prompt, authorize);
    }

    if (method === 'steer') {
      const threadId = typeof params.threadId === 'string' ? params.threadId.trim() : '';
      const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
      if (!threadId || !prompt) throw remoteError('缺少会话 ID 或补充指令内容。', 400, 'INVALID_PARAMS');
      const { record, permission } = this.requireRemoteThread(threadId);
      if (host.sessionApprovals?.has?.(threadId)) {
        throw remoteError(
          '安全红线拦截：该会话已在本机开启本会话免审批，禁止远程追问。',
          403,
          'REMOTE_APPROVAL_SESSION_SCOPE_FORBIDDEN',
        );
      }
      const turnId = host.runningTurns?.get?.(threadId);
      if (!turnId || turnId === 'starting') {
        throw remoteError('该会话当前没有可追问的运行中回合。', 409, 'NO_RUNNING_TURN');
      }
      authorize({ permission });
      const res = await host.turnCoordinator.steer({
        profileId: record.id,
        threadId,
        expectedTurnId: turnId,
        text: prompt,
        requestId: randomUUID(),
        beforeDispatch: () => {
          authorize({ permission });
          if (host.sessionApprovals?.has?.(threadId)) {
            throw remoteError(
              '安全红线拦截：该会话已在本机开启本会话免审批，禁止远程追问。',
              403,
              'REMOTE_APPROVAL_SESSION_SCOPE_FORBIDDEN',
            );
          }
          return true;
        },
      });
      authorize({ permission });
      return res;
    }

    if (method === 'session_status') {
      const threadId = typeof params.threadId === 'string' ? params.threadId.trim() : '';
      if (!threadId) throw remoteError('缺少会话 ID。', 400, 'INVALID_PARAMS');
      const { record, thread, permission, projectContext, project } = this.requireRemoteThread(threadId);
      const replyByteCap = MAX_RPC_RESULT_BYTES - 32 * 1024;
      // Try full background.status when project is confirmed; otherwise serve clean co-view read status.
      try {
        const res = await host.background.status(threadId, authorize, { fullReply: true });
        const bounded = trimUtf8Safe(res.reply ?? '', replyByteCap);
        return {
          ...res,
          reply: bounded.text,
          replyTruncated: Boolean(res.replyTruncated || bounded.truncated),
          permission,
          ownerHost: 'pc',
          latestPcSeq: this.eventSeq,
        };
      } catch (err) {
        const st = err?.status ?? err?.httpStatus;
        const isUnconfirmedFallback = st === 403 && /已登记/.test(String(err?.message ?? ''));
        if (!isUnconfirmedFallback && (
          [401, 403, 404, 409, 503].includes(st)
          || err?.code === 'REMOTE_PERMISSION_FORBIDDEN'
          || err?.code === 'NODE_REVOKED'
        )) {
          throw err;
        }
        authorize();
        this.requireRemoteThread(threadId);
        const items = await this.loadThreadItems(record, threadId);
        const formatted = host.background.formatReply(items, MAX_UNCLIPPED_REPLY_CHARS);
        const bounded = trimUtf8Safe(formatted.text, replyByteCap);
        const live = host.runningTurns?.has?.(threadId) ?? false;
        const submissionEntry = Object.entries(record.submissions ?? {}).findLast(([, item]) => item.threadId === threadId && !item.kind);
        const submission = submissionEntry?.[1];
        return {
          threadId,
          profileId: record.id,
          title: redact(String(thread.title || '新的会话'), host.secrets?.() ?? []),
          projectPath: project?.path ?? projectContext.workspacePath ?? null,
          projectName: project?.name ?? null,
          permission,
          ownerHost: 'pc',
          status: live ? 'running' : !submission ? 'idle' : submission.status === 'completed' ? 'completed' : 'error',
          reply: bounded.text,
          replyTruncated: Boolean(formatted.truncated || bounded.truncated),
          replyTotalLength: formatted.totalLength,
          latestPcSeq: this.eventSeq,
        };
      }
    }

    if (method === 'session_get') {
      const threadId = typeof params.threadId === 'string' ? params.threadId.trim() : '';
      if (!threadId) throw remoteError('缺少会话 ID。', 400, 'INVALID_PARAMS');
      const { record, thread, permission, projectContext, project } = this.requireRemoteThread(threadId);
      const items = await this.loadThreadItems(record, threadId);
      const formatted = host.background.formatReply(items, MAX_UNCLIPPED_REPLY_CHARS);
      const live = host.runningTurns?.has?.(threadId) ?? false;
      const pendingApprovals = [];
      for (const approval of host.approvals?.values?.() ?? []) {
        if (approval.threadId === threadId) {
          pendingApprovals.push(await this.serializeApproval(approval, record));
        }
      }
      // Keep WS frame <= 768 KiB: pack latest items within byte budget and avoid duplicating huge reply text.
      const packed = this.sanitizeItemsForRemote(items, MAX_RPC_RESULT_BYTES - 96 * 1024);
      const replyPreview = trimUtf8Safe(formatted.text, 64 * 1024);
      return {
        session: {
          id: thread.id,
          title: redact(String(thread.title || '新的会话'), host.secrets?.() ?? []),
          ownerHost: 'pc',
          permission,
          model: host.effectiveModel?.(record, threadId) ?? thread.model ?? null,
          projectId: project?.id ?? projectContext.projectId ?? null,
          projectName: project?.name ?? null,
          status: live ? 'running' : 'idle',
          createdAt: thread.createdAt ?? null,
        },
        items: packed.items,
        itemsTruncated: packed.itemsTruncated,
        originalItemCount: packed.originalItemCount,
        reply: replyPreview.text,
        replyTruncated: Boolean(formatted.truncated || replyPreview.truncated),
        replyTotalLength: formatted.totalLength,
        approvals: pendingApprovals,
        running: live,
        latestPcSeq: this.eventSeq,
      };
    }

    if (method === 'session_events') {
      const record = host.store?.selected ?? null;
      if (!record) return { events: [], latestPcSeq: this.eventSeq };
      const threadId = typeof params.threadId === 'string' ? params.threadId.trim() : '';
      if (threadId) this.requireRemoteThread(threadId);
      const afterSeq = Number.isFinite(Number(params.afterSeq)) ? Math.max(0, Math.floor(Number(params.afterSeq))) : 0;
      const limit = Number.isFinite(Number(params.limit)) ? Math.max(1, Math.min(500, Math.floor(Number(params.limit)))) : 200;
      const allowedThreadIds = new Set(
        (record.threads ?? [])
          .filter(t => !t.archived && ALLOWED_REMOTE_PERMISSIONS.has(this.resolveThreadPermission(record, t.id)))
          .map(t => t.id),
      );
      const events = this.eventLog
        .filter(e =>
          e.pcSeq > afterSeq
          && allowedThreadIds.has(e.threadId)
          && (!threadId || e.threadId === threadId)
        )
        .slice(0, limit);
      return { events, latestPcSeq: this.eventSeq };
    }

    if (method === 'stop') {
      const threadId = typeof params.threadId === 'string' ? params.threadId.trim() : '';
      if (!threadId) throw remoteError('缺少会话 ID。', 400, 'INVALID_PARAMS');
      this.requireRemoteThread(threadId);
      authorize();
      const turnId = host.runningTurns?.get?.(threadId);
      if (!turnId) return { ok: true, threadId, stopped: false };
      if (turnId === 'starting') {
        host.pendingCancels?.add?.(threadId);
        return { ok: true, threadId, stopped: true };
      }
      const { rpc } = host.requireThreadConnection(threadId);
      for (const [token, approval] of host.approvals ?? []) {
        if (approval.threadId === threadId && (!approval.turnId || approval.turnId === turnId)) host.approvals.delete(token);
      }
      await rpc.interruptTurn({ threadId, turnId });
      return { ok: true, threadId, stopped: true };
    }

    if (method === 'approvals_list') {
      const record = host.store?.selected ?? null;
      if (!record) return { approvals: [] };
      const list = [];
      for (const approval of host.approvals?.values?.() ?? []) {
        const perm = this.resolveThreadPermission(record, approval.threadId);
        if (!ALLOWED_REMOTE_PERMISSIONS.has(perm)) {
          // Include minimal locked marker without exposing full-session command internals.
          list.push({
            token: approval.token,
            threadId: approval.threadId,
            method: approval.method,
            localOnly: true,
            risk: 'full_access',
            canRemoteApprove: false,
            lockReason: '完全访问权限会话的审批仅限电脑本机确认。',
          });
          continue;
        }
        list.push(await this.serializeApproval(approval, record));
      }
      return { approvals: list };
    }

    if (method === 'approval_resolve') {
      const token = typeof params.token === 'string' ? params.token.trim() : '';
      const decision = typeof params.decision === 'string' ? params.decision.trim() : '';
      if (!token) throw remoteError('缺少审批令牌。', 400, 'INVALID_PARAMS');
      if (decision === 'acceptForSession') {
        throw remoteError(
          '安全红线拦截：远程端禁止开启整会话自动批准，仅支持单次确认或拒绝。',
          403,
          'REMOTE_APPROVAL_SESSION_SCOPE_FORBIDDEN',
        );
      }
      if (decision !== 'accept' && decision !== 'decline') {
        throw remoteError('审批决策仅支持 accept 或 decline。', 400, 'INVALID_DECISION');
      }

      // Atomic single-winner lock checked synchronously before any await.
      const approval = host.approvals?.get?.(token);
      if (!approval) {
        const prior = this.resolvedApprovals.get(token);
        throw remoteError(
          prior ? `该审批已由${prior.winner === 'local' ? '电脑端' : '远程端'}处理。` : '审批已失效或已被处理。',
          409,
          'APPROVAL_ALREADY_RESOLVED',
        );
      }
      if (this.resolvingApprovals.has(token)) {
        throw remoteError('该审批正在被另一端处理，请勿重复提交。', 409, 'APPROVAL_ALREADY_RESOLVED');
      }
      this.resolvingApprovals.add(token);

      try {
        const record = host.store?.selected;
        if (!record) throw remoteError('当前尚未连接中转配置。', 503, 'NO_PROFILE');
        const perm = this.resolveThreadPermission(record, approval.threadId);
        if (!ALLOWED_REMOTE_PERMISSIONS.has(perm)) {
          throw remoteError(
            '安全红线拦截：完全访问权限会话的审批仅限电脑本机确认。',
            403,
            'REMOTE_PERMISSION_FORBIDDEN',
          );
        }

        const cls = await this.classifyApprovalForRemote(approval, record);
        if (cls.localOnly) {
          throw remoteError(
            cls.lockReason || '安全红线拦截：越界或高危审批仅限电脑本机确认。',
            403,
            'REMOTE_APPROVAL_LOCAL_ONLY',
          );
        }

        // Synchronous atomic re-verification right before deleting from host.approvals and responding.
        authorize();
        const latestRecord = host.store?.selected;
        const connValid = latestRecord
          && latestRecord === record
          && approval.epoch === host.connectionEpoch
          && (typeof host.isConnection === 'function'
            ? host.isConnection(approval.epoch, latestRecord, approval.rpc)
            : true);
        if (!connValid || host.approvals.get(token) !== approval) {
          throw remoteError('该审批已被电脑端抢先处理或连接已变化。', 409, 'APPROVAL_ALREADY_RESOLVED');
        }
        const latestPerm = this.resolveThreadPermission(latestRecord, approval.threadId);
        if (!ALLOWED_REMOTE_PERMISSIONS.has(latestPerm)) {
          throw remoteError(
            '安全红线拦截：会话权限已升级为完全访问，审批仅限电脑本机确认。',
            403,
            'REMOTE_PERMISSION_FORBIDDEN',
          );
        }
        if (approval.daemonApprovalId && host.daemon) {
          const daemonDecision = decision === 'accept' ? 'approved' : 'denied';
          const daemonRes = await host.daemon.invoke(
            'approval.resolve',
            { approvalId: approval.daemonApprovalId, decision: daemonDecision },
            { origin: 'remote' },
          );
          if (daemonRes && daemonRes.won === false) {
            host.approvals.delete(token);
            throw remoteError('该审批已被电脑端抢先处理。', 409, 'APPROVAL_ALREADY_RESOLVED');
          }
          host.approvals.delete(token);
          this.rememberResolvedApproval(token, { winner: 'remote', decision, resolvedAt: Date.now() });
        } else {
          host.approvals.delete(token);
          this.rememberResolvedApproval(token, { winner: 'remote', decision, resolvedAt: Date.now() });
          approval.rpc.respondApproval(approval.serverId, { decision });
        }
        host.publish?.();
        this.recordPcEvent({
          threadId: approval.threadId,
          kind: 'pc.approval_resolved',
          token,
          decision,
          winner: 'remote',
        });
        return { ok: true, token, threadId: approval.threadId, decision, winner: 'remote' };
      } finally {
        this.resolvingApprovals.delete(token);
      }
    }

    if (method === 'export_snapshot') {
      const threadId = typeof params.threadId === 'string' ? params.threadId.trim() : '';
      if (!threadId) throw remoteError('缺少会话 ID。', 400, 'INVALID_PARAMS');
      const { record, thread } = this.requireRemoteThread(threadId);
      const items = await this.loadThreadItems(record, threadId);
      const secrets = host.secrets?.() ?? [];
      const allMessages = [];
      for (const item of items) {
        if (item.type === 'userMessage' || item.role === 'user') {
          const text = redact(String(item.text ?? ''), secrets).trim();
          if (text) allMessages.push({ role: 'user', kind: 'message', content: text });
        } else if (item.type === 'agentMessage' || item.role === 'assistant') {
          const text = redact(String(item.text ?? ''), secrets)
            .replace(/<(?:think|reasoning)\b[^>]*>[\s\S]*?(?:<\/(?:think|reasoning)>|$)/gi, '')
            .trim();
          if (text) allMessages.push({ role: 'assistant', kind: 'message', content: text });
        }
      }
      const capCount = 200;
      const recentPool = allMessages.slice(-capCount);
      const budgetBytes = MAX_RPC_RESULT_BYTES - 32 * 1024;
      const packedReverse = [];
      let usedBytes = 0;
      let truncated = allMessages.length > recentPool.length;
      for (let i = recentPool.length - 1; i >= 0; i--) {
        const entry = { ...recentPool[i] };
        const singleTrim = trimUtf8Safe(entry.content, Math.min(256 * 1024, budgetBytes - 256));
        if (singleTrim.truncated) {
          entry.content = singleTrim.text;
          truncated = true;
        }
        const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 2;
        if (packedReverse.length > 0 && usedBytes + entryBytes > budgetBytes) {
          truncated = true;
          break;
        }
        usedBytes += entryBytes;
        packedReverse.push(entry);
      }
      const messages = packedReverse.reverse();
      return {
        schema: 'thecode.session-snapshot.v1',
        exportedAt: new Date().toISOString(),
        sourceHost: 'pc',
        sourceSessionId: threadId,
        ownerHost: 'pc',
        title: redact(String(thread.title || '电脑会话'), secrets),
        model: host.effectiveModel?.(record, threadId) ?? thread.model ?? null,
        truncated,
        originalCount: allMessages.length,
        exportedCount: messages.length,
        messages,
      };
    }

    if (method === 'import_snapshot') {
      const snapshot = params.snapshot;
      if (!snapshot || typeof snapshot !== 'object') throw remoteError('无效的会话快照。', 400, 'INVALID_SNAPSHOT');
      const permission = params.permission ?? 'project';
      if (!ALLOWED_REMOTE_PERMISSIONS.has(permission)) {
        throw remoteError('远程导入会话仅允许 read-only 或 project 权限，禁止完全访问。', 403, 'REMOTE_PERMISSION_FORBIDDEN');
      }
      const pinnedProfileId = typeof params.profileId === 'string' && params.profileId.trim()
        ? params.profileId.trim()
        : host.store?.selected?.id ?? null;
      if (!pinnedProfileId) throw remoteError('当前尚未连接可用的中转配置。', 503, 'NO_PROFILE');
      const requestedPath = typeof params.projectPath === 'string' ? params.projectPath.trim() : '';

      return host.background.enqueue(async () => {
        authorize({ permission });
        if (host.store?.selected?.id !== pinnedProfileId) {
          throw remoteError('导入会话快照期间当前连接已切换，已取消操作。', 409, 'PROFILE_CHANGED');
        }
        let project;
        if (requestedPath) {
          project = await host.background.project(undefined, requestedPath);
        } else {
          const confirmed = (host.store.listProjectsView?.() ?? []).find(p => host.store.index.projects[p.id]?.workspaceConfirmed);
          if (!confirmed) throw remoteError('电脑端尚未登记可用项目目录，无法导入快照。', 400, 'NO_CONFIRMED_PROJECT');
          project = await host.background.verifyProjectDir(confirmed);
        }
        authorize({ permission });
        if (host.store?.selected?.id !== pinnedProfileId) {
          throw remoteError('导入会话快照期间当前连接已切换，已取消操作。', 409, 'PROFILE_CHANGED');
        }
        const baseTitle = typeof snapshot.title === 'string' && snapshot.title.trim() ? snapshot.title.trim() : '云端会话';
        const title = baseTitle.includes('（来自云端）') ? baseTitle : `${baseTitle}（来自云端）`;
        const created = await host.turnCoordinator.newThread(
          { permission },
          { project, title: title.slice(0, 80) },
        );
        const secrets = host.secrets?.() ?? [];
        const allMessages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
        const rawMessages = allMessages.slice(-200);
        const truncated = allMessages.length > rawMessages.length;
        const importedItems = [];
        for (const msg of rawMessages) {
          if (!msg || typeof msg !== 'object') continue;
          const content = redact(String(msg.content ?? ''), secrets).trim();
          if (!content) continue;
          const isUser = msg.role === 'user';
          importedItems.push({
            id: `snap-${randomUUID().slice(0, 8)}`,
            type: isUser ? 'userMessage' : 'agentMessage',
            role: isUser ? 'user' : 'assistant',
            text: content,
          });
        }
        host.items.set(created.threadId, importedItems);
        host.localConversations.observe(host.store.selected, created.threadId, importedItems, secrets);
        host.publish?.();
        return {
          threadId: created.threadId,
          ownerHost: 'pc',
          sourceHost: snapshot.sourceHost === 'pc' ? 'pc' : 'cloud',
          sourceSessionId: typeof snapshot.sourceSessionId === 'string' ? snapshot.sourceSessionId : null,
          title: title.slice(0, 80),
          permission,
          projectPath: project.path,
          projectName: project.name,
          truncated,
          originalCount: allMessages.length,
          exportedCount: importedItems.length,
          messageCount: importedItems.length,
        };
      });
    }

    throw remoteError('不支持的远程节点动作。', 404, 'UNSUPPORTED_ACTION');
  }

  async close() {
    this.closed = true;
    this.detachHostListeners();
    this.teardownSocket('桌面端退出');
    await this.saveQueue.catch(() => {});
  }
}
