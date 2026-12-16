/**
 * The Code V3 (M3) · 24h Cloud Assistant & PC/Phone Live Co-Viewing VPS Gateway.
 * Zero external npm dependencies — built on Node 24 `node:http`, `node:sqlite`, `node:crypto`, and `ws-lite.mjs`.
 *
 * Guarantees:
 * - Mobile web UI authenticates with `mobileToken` (Bearer or X-Mobile-Token).
 * - Desktop The Code connects outbound-only over WebSocket (`/ws/node`) using `nodeToken`.
 * - 24h Cloud Assistant (`cloud-store.mjs` + `cloud-brain.mjs`) works even when PC is offline/powered off,
 *   persisting sessions, messages, monotonic events, schedules (never skipped when overdue), and daily budget in SQLite WAL.
 * - PC/Phone Live Co-Viewing streams real-time deltas + approvals with monotonic `seq` reconnect catch-up.
 * - Strictly single-owner copy-snapshot handoff (`POST /api/sessions/:id/copy-snapshot`), never dual-DB auto-merge.
 * - Hard security ceiling: remote/cloud callers can never enable `'full'` mode, approve `localOnly` / `'outside_workspace'`
 *   approvals, or execute shell tools on the VPS.
 * - When PC node is offline, PC-required commands persist to `pc_wait_queue` (zero raw prompts/paths),
 *   return `202 waiting_for_pc`, and are NEVER blindly replayed upon reconnect.
 */

import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import {
  normalizeAllowedOrigins,
  rejectUpgradeSocket,
  upgradeToWebSocket,
  validateWebSocketOrigin,
  validateWebSocketUpgradeHeaders,
} from './ws-lite.mjs';
import { CloudStore } from './cloud-store.mjs';
import { CloudBrain, DEFAULT_CLOUD_DAILY_LIMIT } from './cloud-brain.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOBILE_UI_PATH = path.join(HERE, 'mobile-ui.html');
const MAX_BODY_BYTES = 512 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const HEARTBEAT_TIMEOUT_MS = 35_000;
const DEFAULT_SCHEDULE_TICK_MS = 5_000;
const DEFAULT_SSE_HEARTBEAT_MS = 15_000;

function sha256Buf(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest();
}

function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) return false;
  return timingSafeEqual(sha256Buf(provided), sha256Buf(expected));
}

function readBearer(req) {
  const auth = String(req.headers.authorization ?? '');
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const alt = req.headers['x-mobile-token'];
  return typeof alt === 'string' ? alt.trim() : '';
}

function readNodeToken(req) {
  const auth = String(req.headers.authorization ?? '');
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const alt = req.headers['x-node-token'];
  return typeof alt === 'string' ? alt.trim() : '';
}

function normalizeHostValue(rawHost, protocol = 'http:') {
  if (typeof rawHost !== 'string') return '';
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/?#@\x00-\x1f\x7f]/.test(trimmed)) return '';
  try {
    const parsed = new URL(`${protocol}//${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return '';
    return parsed.host.toLowerCase();
  } catch {
    return '';
  }
}

function validateHttpApiOrigin(req, { allowedOrigins, trustProxy }) {
  const rawOrigin = req?.headers?.origin;
  if (rawOrigin === undefined) return true;
  if (typeof rawOrigin !== 'string') return false;
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null' || !/^https?:\/\/[^/?#,\\\s\x00-\x1f\x7f]+$/i.test(trimmed)) return false;
  let parsedOrigin;
  try {
    parsedOrigin = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsedOrigin.origin === 'null' || (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:')) return false;
  if (parsedOrigin.username || parsedOrigin.password || parsedOrigin.search || parsedOrigin.hash || parsedOrigin.pathname !== '/') return false;

  const normalizedOrigin = parsedOrigin.origin.toLowerCase();
  if (allowedOrigins && allowedOrigins.size > 0) {
    return allowedOrigins.has(normalizedOrigin);
  }

  const originHost = parsedOrigin.host.toLowerCase();
  let candidateHost = typeof req.headers.host === 'string' ? req.headers.host : '';
  if (trustProxy && typeof req.headers['x-forwarded-host'] === 'string') {
    const firstForwarded = req.headers['x-forwarded-host'].split(',')[0]?.trim() || '';
    if (normalizeHostValue(firstForwarded, parsedOrigin.protocol)) {
      candidateHost = firstForwarded;
    }
  }
  const expectedHost = normalizeHostValue(candidateHost, parsedOrigin.protocol);
  return Boolean(expectedHost && originHost === expectedHost);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(Object.assign(new Error('请求体超过大小限制。'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) { resolve({}); return; }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('请求体必须为 JSON 对象。'), { status: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('请求体不是有效 JSON。'), { status: 400 }));
      }
    });
    req.on('error', err => reject(err));
  });
}

function writeJson(res, status, data) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
  res.end(JSON.stringify(data));
}

function safeParseRequestUrl(req) {
  try {
    return new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    return null;
  }
}

function safeDecodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error('路径参数编码无效。'), { status: 400, code: 'INVALID_URI_ENCODING' });
  }
}

function sanitizeSseEventName(kind) {
  const clean = String(kind ?? 'message').replace(/[\r\n\x00-\x1f\x7f]/g, '').trim();
  return clean || 'message';
}

function formatSseFrame(event) {
  const eventName = sanitizeSseEventName(event?.kind);
  const idLine = Number.isSafeInteger(event?.seq) && event.seq > 0 ? `id: ${event.seq}\n` : '';
  return `${idLine}event: ${eventName}\ndata: ${JSON.stringify(event)}\n\n`;
}

export class RemoteGatewayServer {
  /**
   * @param {{
   *   host?: string,
   *   port?: number,
   *   mobileToken?: string,
   *   nodeToken?: string,
   *   rpcTimeoutMs?: number,
   *   dataDir?: string | null,
   *   dbPath?: string | null,
   *   cloudApiKey?: string,
   *   cloudBaseUrl?: string,
   *   cloudModel?: string,
   *   cloudWireApi?: 'responses' | 'chat',
   *   cloudDailyLimit?: number,
   *   cloudFetch?: typeof fetch | null,
   *   cloudDnsLookup?: ((hostname: string, opts: { all: true }) => Promise<Array<{ address: string, family?: number }>>) | null,
   *   allowLoopbackWebFetch?: boolean,
   *   allowedOrigins?: Set<string> | string[] | string | null,
   *   trustProxy?: boolean,
   *   scheduleTickMs?: number,
   *   sseHeartbeatMs?: number,
   *   clock?: () => number
   * }} [options]
   */
  constructor({
    host = '127.0.0.1',
    port = 8787,
    mobileToken = process.env.THECODE_GATEWAY_MOBILE_TOKEN || '',
    nodeToken = process.env.THECODE_GATEWAY_NODE_TOKEN || '',
    rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    dataDir = process.env.THECODE_GATEWAY_DATA_DIR || null,
    dbPath = process.env.THECODE_GATEWAY_DB_PATH || null,
    cloudApiKey = process.env.THECODE_CLOUD_API_KEY || '',
    cloudBaseUrl = process.env.THECODE_CLOUD_BASE_URL || '',
    cloudModel = process.env.THECODE_CLOUD_MODEL || 'gpt-4o-mini',
    cloudWireApi = process.env.THECODE_CLOUD_WIRE_API === 'chat' ? 'chat' : 'responses',
    cloudDailyLimit = Number(process.env.THECODE_CLOUD_DAILY_LIMIT || DEFAULT_CLOUD_DAILY_LIMIT),
    cloudFetch = null,
    cloudDnsLookup = null,
    allowLoopbackWebFetch = false,
    allowedOrigins = process.env.THECODE_GATEWAY_ALLOWED_ORIGINS || '',
    trustProxy = process.env.THECODE_GATEWAY_TRUST_PROXY === '1',
    scheduleTickMs = DEFAULT_SCHEDULE_TICK_MS,
    sseHeartbeatMs = DEFAULT_SSE_HEARTBEAT_MS,
    clock = Date.now,
  } = {}) {
    if (!mobileToken || mobileToken.length < 16) throw new Error('mobileToken 至少需要 16 位字符。');
    if (!nodeToken || nodeToken.length < 16) throw new Error('nodeToken 至少需要 16 位字符。');
    if (mobileToken === nodeToken) throw new Error('mobileToken 与 nodeToken 不能相同。');
    this.host = host;
    this.port = port;
    this.mobileToken = mobileToken;
    this.nodeToken = nodeToken;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.allowedOrigins = normalizeAllowedOrigins(allowedOrigins) ?? new Set();
    this.trustProxy = Boolean(trustProxy);
    this.scheduleTickMs = Math.max(25, Number(scheduleTickMs) || DEFAULT_SCHEDULE_TICK_MS);
    this.sseHeartbeatMs = Math.max(50, Number(sseHeartbeatMs) || DEFAULT_SSE_HEARTBEAT_MS);
    this.clock = clock;

    this.store = new CloudStore({
      dbPath,
      dataDir,
      knownSecrets: () => this.knownSecrets(),
      clock,
    });
    this.brain = new CloudBrain({
      store: this.store,
      apiKey: cloudApiKey,
      baseUrl: cloudBaseUrl,
      model: cloudModel,
      wireApi: cloudWireApi,
      dailyLimit: cloudDailyLimit,
      fetchImpl: cloudFetch,
      dnsLookup: cloudDnsLookup,
      allowLoopbackWebFetch,
    });

    this.server = null;
    this.actualPort = null;
    this.nodeSocket = null;
    this.nodeMeta = null;
    this.nodeLastSeenAt = 0;
    this.projectPathById = new Map(); // projectId -> real PC projectPath (server-side only)
    this.pendingRpc = new Map(); // id -> { resolve, reject, timer }
    this.sseClients = new Set(); // { res, sessionId, scope, minSeq }
    this.sessionLocks = new Map(); // sessionId -> Promise chain
    this.heartbeatTimer = null;
    this.scheduleTimer = null;
    this.sseHeartbeatTimer = null;
    this.scheduleRunning = false;
    this.mobileHtml = null;
  }

  knownSecrets() {
    return [this.mobileToken, this.nodeToken, ...this.brain.secrets()].filter(Boolean);
  }

  /**
   * Immediately revoke the current PC node token, drop any active node WebSocket,
   * and optionally install a replacement nodeToken.
   * @param {string | null} [nextNodeToken]
   */
  revokeNodeToken(nextNodeToken = null) {
    if (nextNodeToken !== null) {
      if (typeof nextNodeToken !== 'string' || nextNodeToken.length < 16 || nextNodeToken === this.mobileToken) {
        throw new Error('新的 nodeToken 至少需要 16 位字符且不能与 mobileToken 相同。');
      }
      this.nodeToken = nextNodeToken;
    } else {
      this.nodeToken = '';
    }
    if (this.nodeSocket) this.detachNode('节点令牌已吊销');
  }

  /**
   * Immediately revoke the current mobile token, terminate live SSE streams,
   * and optionally install a replacement mobileToken.
   * @param {string | null} [nextMobileToken]
   */
  revokeMobileToken(nextMobileToken = null) {
    if (nextMobileToken !== null) {
      if (typeof nextMobileToken !== 'string' || nextMobileToken.length < 16 || nextMobileToken === this.nodeToken) {
        throw new Error('新的 mobileToken 至少需要 16 位字符且不能与 nodeToken 相同。');
      }
      this.mobileToken = nextMobileToken;
    } else {
      this.mobileToken = '';
    }
    for (const client of [...this.sseClients]) {
      this.sseClients.delete(client);
      try { client.res.end(); } catch { /* ignore */ }
    }
  }

  /**
   * Append a persistent monotonic event and fan it out to matching live SSE subscribers.
   * @param {{ scope?: 'cloud' | 'pc' | 'gateway', sessionId?: string | null, kind: string, payload?: object }} input
   */
  emitEvent({ scope = 'gateway', sessionId = null, kind, payload = {} }) {
    if (!this.store.db || this.store.closed) return null;
    const event = this.store.appendEvent({ scope, sessionId, kind, payload });
    this.broadcastSse(event);
    return event;
  }

  broadcastSse(event) {
    if (!event || !this.sseClients.size) return;
    const frame = formatSseFrame(event);
    for (const client of [...this.sseClients]) {
      if (client.res.writableEnded || client.res.destroyed) {
        this.sseClients.delete(client);
        continue;
      }
      if (client.sessionId && event.sessionId !== client.sessionId) continue;
      if (client.scope && event.scope !== client.scope) continue;
      if (Number.isSafeInteger(event.seq) && Number.isSafeInteger(client.lastSentSeq) && event.seq <= client.lastSentSeq) {
        continue;
      }
      try {
        client.res.write(frame);
        if (Number.isSafeInteger(event.seq)) client.lastSentSeq = event.seq;
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  recordEvent(kind, detail) {
    this.emitEvent({
      scope: 'gateway',
      sessionId: null,
      kind,
      payload: { detail: String(detail ?? '').slice(0, 200) },
    });
  }

  recentEventsView(limit = 20) {
    if (!this.store.db || this.store.closed) return [];
    const latest = this.store.latestEventSeq();
    const afterSeq = Math.max(0, latest - limit);
    return this.store.eventsSince({ afterSeq, limit }).reverse().map(e => ({
      id: String(e.seq),
      seq: e.seq,
      at: new Date(e.createdAt).toISOString(),
      scope: e.scope,
      sessionId: e.sessionId,
      kind: e.kind,
      detail: typeof e.payload?.detail === 'string' ? e.payload.detail : e.kind,
    }));
  }

  isNodeOnline() {
    return Boolean(this.nodeSocket && !this.nodeSocket.closed);
  }

  detachNode(reason = '节点已断开') {
    const sock = this.nodeSocket;
    this.nodeSocket = null;
    this.nodeMeta = null;
    this.nodeLastSeenAt = 0;
    this.projectPathById.clear();
    for (const [id, pending] of this.pendingRpc) {
      clearTimeout(pending.timer);
      pending.reject(Object.assign(new Error(`电脑节点已离线：${reason}`), { status: 503, code: 'NODE_OFFLINE' }));
      this.pendingRpc.delete(id);
    }
    if (sock && !sock.closed) sock.close(1000, reason);
    this.recordEvent('node_offline', reason);
  }

  callNode(method, params = {}) {
    if (!this.isNodeOnline()) {
      return Promise.reject(Object.assign(new Error('电脑节点当前离线。'), { status: 503, code: 'NODE_OFFLINE' }));
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(Object.assign(new Error('等待电脑节点响应超时。'), { status: 504, code: 'NODE_TIMEOUT' }));
      }, this.rpcTimeoutMs);
      timer.unref?.();
      this.pendingRpc.set(id, { resolve, reject, timer });
      const sent = this.nodeSocket.sendJson({ type: 'rpc_request', id, method, params });
      if (!sent) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(Object.assign(new Error('电脑节点连接已中断。'), { status: 503, code: 'NODE_OFFLINE' }));
      }
    });
  }

  /**
   * Project raw PC node projects into order-invariant, path-free `{ id, projectId, name }` entries
   * for mobile clients, while maintaining the real `projectId -> path` mapping strictly in gateway memory.
   *
   * Stability rules:
   * - Entries with `path` ALWAYS derive a deterministic `proj_<12hex>` from the normalized path's SHA-256
   *   (immune to list reordering and disambiguating duplicate upstream IDs without traversal-index suffixes).
   * - Invalid entries with neither `path` nor a safe stable `id` are skipped rather than given index-based IDs.
   * - Duplicate normalized paths or duplicate pathless IDs are deduplicated cleanly.
   * @param {any[]} rawProjects
   * @returns {Array<{ id: string, projectId: string, name: string }>}
   */
  syncProjectProjection(rawProjects) {
    const list = Array.isArray(rawProjects) ? rawProjects.slice(0, 50) : [];
    const nextById = new Map();
    const projected = [];
    const usedIds = new Set();
    const seenNormPaths = new Set();
    const looksLikeAbsPath = value => /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || /^\\\\[^\\]/.test(value);
    const normalizePathKey = value => {
      const trimmed = String(value ?? '').trim();
      if (!trimmed) return '';
      const isWinDrive = /^[A-Za-z]:[\\/]/.test(trimmed);
      const isUnc = /^\\\\[^\\]/.test(trimmed);
      if (isWinDrive) {
        let normalized = trimmed.replace(/[\\/]+/g, '/').replace(/\/+$/, '');
        if (/^[A-Za-z]:$/.test(normalized)) normalized += '/';
        return normalized.toLowerCase();
      }
      if (isUnc) {
        const normalized = trimmed.replace(/[\\/]+/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
        return `//${normalized.toLowerCase()}`;
      }
      // POSIX path: preserve backslash characters as literal filename bytes; only collapse/trim `/`.
      let normalized = trimmed.replace(/\/+/g, '/');
      if (normalized.length > 1) {
        normalized = normalized.replace(/\/+$/, '');
      }
      return normalized;
    };

    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const realPath = typeof raw.path === 'string' ? raw.path.trim() : '';
      const normPath = normalizePathKey(realPath);
      const rawName = typeof raw.name === 'string' ? raw.name.trim() : '';
      const rawId = typeof raw.id === 'string'
        ? raw.id.trim()
        : (typeof raw.projectId === 'string' ? raw.projectId.trim() : '');
      const safeRawId = rawId && rawId.length <= 64 && !/[\\/:\r\n]/.test(rawId) ? rawId : '';

      let projectId = '';
      if (normPath) {
        if (seenNormPaths.has(normPath)) continue;
        seenNormPaths.add(normPath);
        const digest = createHash('sha256').update(normPath, 'utf8').digest('hex');
        projectId = `proj_${digest.slice(0, 12)}`;
        if (usedIds.has(projectId)) {
          projectId = `proj_${digest.slice(0, 16)}`;
        }
      } else if (safeRawId) {
        if (usedIds.has(safeRawId)) continue;
        projectId = safeRawId;
      } else {
        // Reject invalid entries that have neither a real path nor a stable safe ID.
        continue;
      }
      if (usedIds.has(projectId)) continue;
      usedIds.add(projectId);

      let safeName = rawName;
      if (!safeName || safeName === realPath || looksLikeAbsPath(safeName)) {
        const source = safeName || realPath;
        const isWin = /^[A-Za-z]:[\\/]/.test(source) || /^\\\\[^\\]/.test(source);
        const cleaned = isWin ? source.replace(/[\\/]+$/, '') : source.replace(/\/+$/, '');
        const segments = (isWin ? cleaned.split(/[\\/]/) : cleaned.split('/')).filter(Boolean);
        safeName = segments.at(-1) || '未命名项目';
      }
      safeName = safeName.slice(0, 80);

      if (realPath) nextById.set(projectId, realPath);
      projected.push({ id: projectId, projectId, name: safeName });
    }

    this.projectPathById = nextById;
    return projected;
  }

  /**
   * Resolve a mobile request's `projectId` (preferred, path-free) or legacy `projectPath`
   * into the real PC project path.
   * @param {Record<string, any>} body
   */
  async resolveProjectPathInput(body) {
    const projectId = typeof body?.projectId === 'string' ? body.projectId.trim() : '';
    const legacyPath = typeof body?.projectPath === 'string' ? body.projectPath.trim() : '';
    if (projectId) {
      let mapped = this.projectPathById.get(projectId) || '';
      if (!mapped && this.isNodeOnline()) {
        const live = await this.callNode('status', {}).catch(() => null);
        if (live && Array.isArray(live.projects)) {
          const projected = this.syncProjectProjection(live.projects);
          if (this.nodeMeta) this.nodeMeta.projects = projected;
          mapped = this.projectPathById.get(projectId) || '';
        }
      }
      if (!mapped) {
        return { ok: false, status: 400, code: 'UNKNOWN_PROJECT_ID', error: '找不到指定的项目，请刷新状态后重试。' };
      }
      return { ok: true, projectPath: mapped, projectId };
    }
    return { ok: true, projectPath: legacyPath, projectId: null };
  }

  handleNodeMessage(rawText) {
    try {
      this.nodeLastSeenAt = Date.now();
      let msg;
      try { msg = JSON.parse(rawText); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'hello') {
        const projects = this.syncProjectProjection(msg.projects);
        this.nodeMeta = {
          deviceName: String(msg.deviceName ?? 'The Code Desktop').slice(0, 64),
          version: String(msg.version ?? '').slice(0, 32),
          protocol: String(msg.protocol ?? 'batch3').slice(0, 32),
          projects,
          connectedAt: new Date().toISOString(),
        };
        this.recordEvent('node_online', `${this.nodeMeta.deviceName} 已连入`);
        return;
      }
      if (msg.type === 'status_update' && this.nodeMeta) {
        if (Array.isArray(msg.projects)) this.nodeMeta.projects = this.syncProjectProjection(msg.projects);
        if (Array.isArray(msg.activeThreads)) this.nodeMeta.activeThreads = msg.activeThreads.slice(0, 50);
        this.emitEvent({
          scope: 'pc',
          sessionId: null,
          kind: 'pc.status_update',
          payload: { activeThreads: this.nodeMeta.activeThreads ?? [] },
        });
        return;
      }
      if (msg.type === 'session_event' && msg.event && typeof msg.event === 'object') {
        const ev = msg.event;
        this.emitEvent({
          scope: 'pc',
          sessionId: typeof ev.threadId === 'string' ? ev.threadId : null,
          kind: typeof ev.kind === 'string' ? ev.kind : 'pc.delta',
          payload: ev,
        });
        return;
      }
      if (msg.type === 'rpc_response' && typeof msg.id === 'string') {
        const pending = this.pendingRpc.get(msg.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRpc.delete(msg.id);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(Object.assign(
          new Error(msg.error || '电脑节点拒绝了该请求。'),
          { status: msg.status || 400, code: msg.code || 'NODE_ERROR' },
        ));
      }
    } catch {
      // Malformed or unexpected node messages must never throw unhandled exceptions on the WebSocket listener.
    }
  }

  // ---- 24h Cloud Assistant Execution & Scheduler ----

  /**
   * Serialize turns per cloud `sessionId` so concurrent manual sends and scheduled jobs
   * never interleave message ordering or prematurely overwrite session status.
   * @template T
   * @param {string} sessionId
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  withSessionLock(sessionId, fn) {
    const prev = this.sessionLocks.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const release = () => {
      if (this.sessionLocks.get(sessionId) === cleanup) this.sessionLocks.delete(sessionId);
    };
    const cleanup = next.then(release, release);
    this.sessionLocks.set(sessionId, cleanup);
    return next;
  }

  /**
   * Send a user message into a cloud-owned session and stream the CloudBrain reply into SQLite + SSE.
   * @param {string} sessionId
   * @param {{ prompt: string, model?: string | null, webUrl?: string | null, tools?: any[] }} input
   */
  runCloudTurn(sessionId, { prompt, model = null, webUrl = null, tools = null }) {
    return this.withSessionLock(sessionId, async () => {
      const session = this.store.getSession(sessionId);
      if (!session) throw Object.assign(new Error('找不到指定的云端会话。'), { status: 404, code: 'SESSION_NOT_FOUND' });
      if (session.ownerHost !== 'cloud') {
        throw Object.assign(new Error('仅云端归属会话支持在云端直接续发消息。'), { status: 403, code: 'OWNER_HOST_MISMATCH' });
      }
      const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
      if (!cleanPrompt) throw Object.assign(new Error('消息内容不能为空。'), { status: 400, code: 'EMPTY_PROMPT' });

      // Validate tool safety before mutating DB so forbidden shell tools fail cleanly with 403.
      if (Array.isArray(tools) && tools.length > 0) {
        await this.brain.complete({ messages: [], tools });
      }

      const userMessage = this.store.appendMessage(sessionId, { role: 'user', kind: 'message', content: cleanPrompt });
      this.broadcastSse({
        seq: userMessage.eventSeq,
        scope: 'cloud',
        sessionId,
        kind: 'cloud.message.appended',
        payload: { id: userMessage.id, sessionId, role: 'user', content: userMessage.content },
        createdAt: userMessage.createdAt,
      });
      this.store.updateSession(sessionId, { status: 'running' });

      const history = this.store.listRecentMessages(sessionId, { limit: 40 }).map(m => ({ role: m.role, content: m.content }));
      try {
        const result = await this.brain.complete({
          messages: history,
          model: model || session.model,
          webUrl,
          extraSecrets: this.knownSecrets(),
          onDelta: delta => {
            if (!delta) return;
            // Stream live token deltas ephemerally over SSE without flooding SQLite `cloud_events`.
            this.broadcastSse({
              scope: 'cloud',
              sessionId,
              kind: 'cloud.message.delta',
              payload: { sessionId, delta },
              createdAt: this.clock(),
            });
          },
        });
        const assistantMessage = this.store.appendMessage(sessionId, {
          role: 'assistant',
          kind: 'message',
          content: result.text,
          meta: { model: result.model, usage: result.usage },
        });
        this.broadcastSse({
          seq: assistantMessage.eventSeq,
          scope: 'cloud',
          sessionId,
          kind: 'cloud.message.appended',
          payload: { id: assistantMessage.id, sessionId, role: 'assistant', content: assistantMessage.content },
          createdAt: assistantMessage.createdAt,
        });
        const updated = this.store.updateSession(sessionId, {
          status: 'idle',
          model: result.model,
          ...(session.title === '新云端对话' ? { title: cleanPrompt.slice(0, 32) } : {}),
        });
        this.emitEvent({
          scope: 'cloud',
          sessionId,
          kind: 'cloud.turn.completed',
          payload: { sessionId, messageId: assistantMessage.id, usage: result.usage },
        });
        return {
          session: updated,
          userMessage,
          assistantMessage,
          usage: result.usage,
          dailyUsage: result.dailyUsage,
          latestSeq: this.store.latestEventSeq(),
        };
      } catch (err) {
        this.store.updateSession(sessionId, { status: 'error' });
        this.emitEvent({
          scope: 'cloud',
          sessionId,
          kind: 'cloud.turn.error',
          payload: { sessionId, code: err?.code || 'CLOUD_ERROR', error: err?.message || '云端执行失败' },
        });
        throw err;
      }
    });
  }

  /**
   * Claim and execute ALL due/overdue 24h cloud schedules (works even when PC is offline!).
   * NEVER silently skips overdue jobs.
   */
  async runDueSchedules() {
    if (this.scheduleRunning || !this.store.db || this.store.closed) return [];
    this.scheduleRunning = true;
    const executed = [];
    try {
      const due = this.store.claimDueSchedules(this.clock());
      for (const job of due) {
        let targetSessionId = job.sessionId;
        if (!targetSessionId || !this.store.getSession(targetSessionId)) {
          const created = this.store.createSession({
            title: `定时 · ${job.name}`,
            ownerHost: 'cloud',
            model: job.model,
            meta: { scheduleId: job.id },
          });
          targetSessionId = created.id;
        }
        try {
          if (this.brain.isConfigured()) {
            const turn = await this.runCloudTurn(targetSessionId, { prompt: job.prompt, model: job.model });
            const finished = this.store.finishScheduleRun(job.id, {
              status: 'ok',
              result: turn.assistantMessage.content,
              sessionId: targetSessionId,
            });
            executed.push({ id: job.id, status: 'ok', sessionId: targetSessionId, overdueMs: job.overdueMs, schedule: finished });
          } else {
            // Even without an LLM key, scheduled reminders still fire, persist, and broadcast over SSE cleanly!
            const reminderText = `[定时提醒 · ${job.name}] ${job.prompt}`;
            const reminderMsg = this.store.appendMessage(targetSessionId, { role: 'assistant', kind: 'reminder', content: reminderText });
            this.broadcastSse({
              seq: reminderMsg.eventSeq,
              scope: 'cloud',
              sessionId: targetSessionId,
              kind: 'cloud.message.appended',
              payload: { id: reminderMsg.id, sessionId: targetSessionId, role: 'assistant', kind: 'reminder', content: reminderMsg.content },
              createdAt: reminderMsg.createdAt,
            });
            const finished = this.store.finishScheduleRun(job.id, {
              status: 'ok',
              result: reminderText,
              sessionId: targetSessionId,
            });
            executed.push({ id: job.id, status: 'ok', sessionId: targetSessionId, overdueMs: job.overdueMs, schedule: finished });
          }
        } catch (err) {
          const status = err?.code === 'CLOUD_DAILY_LIMIT_EXCEEDED' ? 'budget_limited' : 'error';
          const finished = this.store.finishScheduleRun(job.id, {
            status,
            result: err?.message || '定时任务执行失败。',
            sessionId: targetSessionId,
          });
          executed.push({ id: job.id, status, sessionId: targetSessionId, error: err?.message, schedule: finished });
        }
      }
    } finally {
      this.scheduleRunning = false;
    }
    return executed;
  }

  // ---- HTTP Request Router ----

  async handleHttp(req, res) {
    const parsed = safeParseRequestUrl(req);
    if (!parsed) {
      writeJson(res, 400, { ok: false, error: '请求路径无效。' });
      return;
    }
    const pathname = parsed.pathname;

    if (req.method === 'GET' && pathname === '/') {
      if (!this.mobileHtml) {
        this.mobileHtml = await fs.readFile(MOBILE_UI_PATH, 'utf8').catch(() => '<h1>The Code Mobile Remote</h1>');
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
      });
      res.end(this.mobileHtml);
      return;
    }

    if (req.method === 'GET' && pathname === '/healthz') {
      writeJson(res, 200, {
        ok: true,
        nodeOnline: this.isNodeOnline(),
        cloudConfigured: this.brain.isConfigured(),
        latestSeq: this.store.db && !this.store.closed ? this.store.latestEventSeq() : 0,
      });
      return;
    }

    // All /api/* endpoints enforce Origin protection and require valid mobileToken
    if (!pathname.startsWith('/api/')) {
      writeJson(res, 404, { ok: false, error: '未找到接口。' });
      return;
    }
    if (!validateHttpApiOrigin(req, { allowedOrigins: this.allowedOrigins, trustProxy: this.trustProxy })) {
      writeJson(res, 403, { ok: false, code: 'FORBIDDEN_ORIGIN', error: '拒绝来自未授权来源的跨站请求。' });
      return;
    }
    if (!safeTokenEqual(readBearer(req), this.mobileToken)) {
      writeJson(res, 401, { ok: false, error: '访问令牌无效。' });
      return;
    }
    if (req.method === 'POST') {
      const ct = String(req.headers['content-type'] ?? '').toLowerCase();
      if (!ct.includes('application/json')) {
        writeJson(res, 415, { ok: false, error: '仅接受 application/json 请求体。' });
        return;
      }
    }

    // ---- Status (Batch 3 + M3 Cloud Status + M4.5 Safe Project Projection) ----
    if (req.method === 'GET' && pathname === '/api/status') {
      let liveStatus = null;
      if (this.isNodeOnline()) {
        liveStatus = await this.callNode('status', {}).catch(() => null);
      }
      let safeLiveStatus = null;
      if (liveStatus && typeof liveStatus === 'object') {
        const liveProjects = Array.isArray(liveStatus.projects)
          ? this.syncProjectProjection(liveStatus.projects)
          : (this.nodeMeta?.projects ?? []);
        if (this.nodeMeta && Array.isArray(liveStatus.projects)) {
          this.nodeMeta.projects = liveProjects;
        }
        safeLiveStatus = { ...liveStatus, projects: liveProjects };
      }
      const mobileProjects = (safeLiveStatus?.projects ?? this.nodeMeta?.projects ?? []).map(p => ({
        id: p.id,
        projectId: p.projectId ?? p.id,
        name: p.name,
      }));
      writeJson(res, 200, {
        ok: true,
        nodeOnline: this.isNodeOnline(),
        node: this.nodeMeta,
        liveStatus: safeLiveStatus,
        mobileProjects,
        waitingTasks: this.store.listWaitingTasks(20),
        recentEvents: this.recentEventsView(20),
        cloud: this.brain.status(),
        latestSeq: this.store.latestEventSeq(),
      });
      return;
    }

    // ---- Unified Monotonic Event Replay & Live SSE Stream ----
    if (req.method === 'GET' && pathname === '/api/events') {
      const afterSeq = Number(parsed.searchParams.get('afterSeq') || 0);
      const sessionId = parsed.searchParams.get('sessionId') || null;
      const scope = parsed.searchParams.get('scope') || null;
      const limit = Number(parsed.searchParams.get('limit') || 200);
      const events = this.store.eventsSince({ afterSeq, sessionId, scope, limit });
      writeJson(res, 200, { ok: true, events, latestSeq: this.store.latestEventSeq() });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/events/stream') {
      const headerLastId = Number(req.headers['last-event-id'] || 0);
      const queryAfter = Number(parsed.searchParams.get('afterSeq') || 0);
      const afterSeq = Math.max(Number.isFinite(headerLastId) ? headerLastId : 0, Number.isFinite(queryAfter) ? queryAfter : 0);
      const sessionId = parsed.searchParams.get('sessionId') || null;
      const scope = parsed.searchParams.get('scope') || null;

      const snapshotLatest = this.store.latestEventSeq();
      const earliestSeq = this.store.earliestEventSeq();

      const closeAc = new AbortController();
      let closed = false;
      const client = { res, sessionId, scope, lastSentSeq: afterSeq };
      res.once('close', () => {
        closed = true;
        this.sseClients.delete(client);
        closeAc.abort();
      });

      const writeSse = async frame => {
        if (closed || res.writableEnded || res.destroyed) return false;
        if (!res.write(frame)) {
          await once(res, 'drain', { signal: closeAc.signal });
        }
        return !closed && !res.writableEnded && !res.destroyed;
      };

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
      });
      res.flushHeaders?.();

      try {
        if (!(await writeSse(`: connected latestSeq=${snapshotLatest}\n\n`))) return;

        // Notify client to perform a full state resync if requested afterSeq has been pruned from rolling retention.
        if (afterSeq > 0 && earliestSeq > 0 && afterSeq < earliestSeq - 1) {
          const resyncPayload = {
            kind: 'resync_required',
            requestedAfterSeq: afterSeq,
            earliestSeq,
            latestSeq: snapshotLatest,
          };
          if (!(await writeSse(`event: resync_required\ndata: ${JSON.stringify(resyncPayload)}\n\n`))) return;
        }

        // Paginated catch-up replay for all missed events strictly after `afterSeq` up to `snapshotLatest`.
        let cursor = afterSeq;
        let lastSentSeq = afterSeq;
        while (cursor < snapshotLatest) {
          const batch = this.store.eventsSince({ afterSeq: cursor, sessionId, scope, limit: 200 });
          if (!batch.length) break;
          for (const ev of batch) {
            if (ev.seq > snapshotLatest) {
              cursor = snapshotLatest;
              break;
            }
            if (!(await writeSse(formatSseFrame(ev)))) return;
            lastSentSeq = ev.seq;
            cursor = ev.seq;
          }
          if (batch.length < 200) break;
        }

        if (closed || res.writableEnded || res.destroyed) return;
        client.lastSentSeq = lastSentSeq;
        this.sseClients.add(client);
      } catch {
        // Socket closed or errored during catch-up replay.
      }
      return;
    }

    // ---- 24h Cloud Assistant Routes (always available even when PC is offline!) ----
    if (req.method === 'GET' && pathname === '/api/cloud/status') {
      writeJson(res, 200, {
        ok: true,
        cloud: this.brain.status(),
        sessionsCount: this.store.listSessions({ limit: 500 }).length,
        schedulesCount: this.store.listSchedules().length,
        latestSeq: this.store.latestEventSeq(),
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/cloud/sessions') {
      writeJson(res, 200, { ok: true, sessions: this.store.listSessions() });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/cloud/sessions') {
      let body;
      try { body = await readJsonBody(req); } catch (err) { writeJson(res, err.status || 400, { ok: false, error: err.message }); return; }
      try {
        const session = this.store.createSession({
          title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : '新云端对话',
          ownerHost: 'cloud',
          model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : this.brain.model,
        });
        writeJson(res, 201, { ok: true, session });
      } catch (err) {
        writeJson(res, err.status || 400, { ok: false, error: err.message });
      }
      return;
    }

    const cloudMsgMatch = pathname.match(/^\/api\/cloud\/sessions\/([^/]+)\/messages$/);
    if (req.method === 'POST' && cloudMsgMatch) {
      let sessionId;
      try { sessionId = safeDecodeSegment(cloudMsgMatch[1]); } catch (err) { writeJson(res, 400, { ok: false, error: err.message }); return; }
      let body;
      try { body = await readJsonBody(req); } catch (err) { writeJson(res, err.status || 400, { ok: false, error: err.message }); return; }
      try {
        const result = await this.runCloudTurn(sessionId, {
          prompt: body.prompt,
          model: typeof body.model === 'string' ? body.model : null,
          webUrl: typeof body.webUrl === 'string' ? body.webUrl : null,
          tools: body.tools ?? null,
        });
        writeJson(res, 200, { ok: true, ...result });
      } catch (err) {
        writeJson(res, err.status || 500, { ok: false, code: err.code || 'CLOUD_ERROR', error: err.message });
      }
      return;
    }

    const cloudSessionMatch = pathname.match(/^\/api\/cloud\/sessions\/([^/]+)$/);
    if (req.method === 'GET' && cloudSessionMatch) {
      let sessionId;
      try { sessionId = safeDecodeSegment(cloudSessionMatch[1]); } catch (err) { writeJson(res, 400, { ok: false, error: err.message }); return; }
      const session = this.store.getSession(sessionId);
      if (!session) { writeJson(res, 404, { ok: false, error: '找不到指定的云端会话。' }); return; }
      const limit = Math.max(1, Math.min(500, Number(parsed.searchParams.get('limit') || 200)));
      const messages = this.store.listRecentMessages(sessionId, { limit });
      const totalMessages = this.store.countMessages(sessionId);
      writeJson(res, 200, { ok: true, session, messages, totalMessages, truncated: totalMessages > messages.length });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/cloud/schedules') {
      writeJson(res, 200, { ok: true, schedules: this.store.listSchedules() });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/cloud/schedules/tick') {
      const executed = await this.runDueSchedules();
      writeJson(res, 200, { ok: true, executed });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/cloud/schedules') {
      let body;
      try { body = await readJsonBody(req); } catch (err) { writeJson(res, err.status || 400, { ok: false, error: err.message }); return; }
      try {
        const schedule = this.store.saveSchedule({
          ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
          name: body.name,
          prompt: body.prompt,
          schedule: body.schedule,
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : null,
          model: typeof body.model === 'string' ? body.model : null,
          enabled: body.enabled !== false,
          ...(Number.isSafeInteger(body.nextRunAt) ? { nextRunAt: body.nextRunAt } : {}),
        });
        writeJson(res, 201, { ok: true, schedule });
      } catch (err) {
        writeJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    const schedDeleteMatch = pathname.match(/^\/api\/cloud\/schedules\/([^/]+)$/);
    if (req.method === 'DELETE' && schedDeleteMatch) {
      let schedId;
      try { schedId = safeDecodeSegment(schedDeleteMatch[1]); } catch (err) { writeJson(res, 400, { ok: false, error: err.message }); return; }
      const deleted = this.store.deleteSchedule(schedId);
      writeJson(res, deleted ? 200 : 404, { ok: deleted, deleted, ...(deleted ? {} : { error: '定时任务不存在。' }) });
      return;
    }

    // ---- Single-Owner Copy-Snapshot Handoff (`cloud -> pc` and `pc -> cloud`) ----
    const copySnapshotMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/copy-snapshot$/);
    if (req.method === 'POST' && copySnapshotMatch) {
      let sessionId;
      try { sessionId = safeDecodeSegment(copySnapshotMatch[1]); } catch (err) { writeJson(res, 400, { ok: false, error: err.message }); return; }
      let body;
      try { body = await readJsonBody(req); } catch (err) { writeJson(res, err.status || 400, { ok: false, error: err.message }); return; }
      if (body.permission === 'full') {
        writeJson(res, 403, { ok: false, code: 'REMOTE_PERMISSION_FORBIDDEN', error: '远程导入会话禁止开启完全访问权限。' });
        return;
      }
      const existingCloud = this.store.getSession(sessionId);
      const direction = typeof body.direction === 'string' && body.direction.trim()
        ? body.direction.trim()
        : (existingCloud ? 'cloud_to_pc' : 'pc_to_cloud');

      if (direction === 'pc_to_cloud') {
        let snapshot = body.snapshot && typeof body.snapshot === 'object' ? body.snapshot : null;
        if (!snapshot) {
          if (!this.isNodeOnline()) {
            writeJson(res, 503, { ok: false, status: 'waiting_for_pc', error: '电脑当前离线，无法从电脑复制会话快照。' });
            return;
          }
          try {
            snapshot = await this.callNode('export_snapshot', { threadId: sessionId });
          } catch (err) {
            writeJson(res, err.status || 502, { ok: false, code: err.code, error: err.message });
            return;
          }
        }
        try {
          const imported = this.store.importSessionSnapshotToCloud(snapshot);
          writeJson(res, 201, {
            ok: true,
            direction: 'pc_to_cloud',
            ownerHost: 'cloud',
            session: imported.session,
            messages: imported.messages,
            snapshot,
          });
        } catch (err) {
          writeJson(res, 400, { ok: false, error: err.message });
        }
        return;
      }

      if (direction === 'cloud_to_pc') {
        const snapshot = this.store.exportSessionSnapshot(sessionId);
        if (!snapshot) { writeJson(res, 404, { ok: false, error: '找不到要复制的云端会话。' }); return; }
        if (!this.isNodeOnline()) {
          writeJson(res, 503, { ok: false, status: 'waiting_for_pc', error: '电脑当前离线，无法将会话副本导入到电脑。' });
          return;
        }
        const resolvedProject = await this.resolveProjectPathInput(body);
        if (!resolvedProject.ok) {
          writeJson(res, resolvedProject.status, { ok: false, code: resolvedProject.code, error: resolvedProject.error });
          return;
        }
        try {
          const pcSession = await this.callNode('import_snapshot', {
            snapshot,
            projectPath: resolvedProject.projectPath || undefined,
            permission: body.permission === 'read-only' ? 'read-only' : 'project',
          });
          writeJson(res, 201, {
            ok: true,
            direction: 'cloud_to_pc',
            ownerHost: 'pc',
            pcSession,
            snapshot,
          });
        } catch (err) {
          writeJson(res, err.status || 502, { ok: false, code: err.code, error: err.message });
        }
        return;
      }

      if (direction === 'export_only') {
        if (existingCloud) {
          const snapshot = this.store.exportSessionSnapshot(sessionId);
          writeJson(res, 200, { ok: true, direction: 'export_only', ownerHost: 'cloud', snapshot });
          return;
        }
        if (!this.isNodeOnline()) {
          writeJson(res, 503, { ok: false, status: 'waiting_for_pc', error: '电脑当前离线。' });
          return;
        }
        try {
          const snapshot = await this.callNode('export_snapshot', { threadId: sessionId });
          writeJson(res, 200, { ok: true, direction: 'export_only', ownerHost: 'pc', snapshot });
        } catch (err) {
          writeJson(res, err.status || 502, { ok: false, code: err.code, error: err.message });
        }
        return;
      }

      writeJson(res, 400, { ok: false, error: '无效的快照复制方向（仅支持 pc_to_cloud / cloud_to_pc / export_only）。' });
      return;
    }

    // ---- PC Live Co-Viewing & Approval Routes ----
    if (req.method === 'GET' && pathname === '/api/pc/sessions') {
      if (!this.isNodeOnline()) {
        writeJson(res, 503, { ok: false, status: 'waiting_for_pc', error: '电脑当前离线。' });
        return;
      }
      try {
        const result = await this.callNode('sessions_list', {});
        writeJson(res, 200, { ok: true, ...result });
      } catch (err) {
        writeJson(res, err.status || 502, { ok: false, code: err.code, error: err.message });
      }
      return;
    }

    const pcSessionActionMatch = pathname.match(/^\/api\/pc\/sessions\/([^/]+)\/(message|steer|stop)$/);
    if (req.method === 'POST' && pcSessionActionMatch) {
      let threadId;
      try { threadId = safeDecodeSegment(pcSessionActionMatch[1]); } catch (err) { writeJson(res, 400, { ok: false, error: err.message }); return; }
      const action = pcSessionActionMatch[2];
      let body;
      try { body = await readJsonBody(req); } catch (err) { writeJson(res, err.status || 400, { ok: false, error: err.message }); return; }
      if (!this.isNodeOnline()) {
        writeJson(res, 503, { ok: false, status: 'waiting_for_pc', error: '电脑当前离线。' });
        return;
      }
      try {
        const method = action === 'message' ? 'send' : action;
        const result = await this.callNode(method, { threadId, ...(action !== 'stop' ? { prompt: body.prompt } : {}) });
        writeJson(res, 200, { ok: true, result });
      } catch (err) {
        writeJson(res, err.status || 502, { ok: false, code: err.code, error: err.message });
      }
      return;
    }

    const pcSessionGetMatch = pathname.match(/^\/api\/pc\/sessions\/([^/]+)$/);
    if (req.method === 'GET' && pcSessionGetMatch) {
      let threadId;
      try { threadId = safeDecodeSegment(pcSessionGetMatch[1]); } catch (err) { writeJson(res, 400, { ok: false, error: err.message }); return; }
      if (!this.isNodeOnline()) {
        writeJson(res, 503, { ok: false, status: 'waiting_for_pc', error: '电脑当前离线。' });
        return;
      }
      try {
        const result = await this.callNode('session_get', { threadId });
        writeJson(res, 200, { ok: true, ...result });
      } catch (err) {
        writeJson(res, err.status || 502, { ok: false, code: err.code, error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/pc/approvals') {
      if (!this.isNodeOnline()) {
        writeJson(res, 503, { ok: false, status: 'waiting_for_pc', error: '电脑当前离线。' });
        return;
      }
      try {
        const result = await this.callNode('approvals_list', {});
        writeJson(res, 200, { ok: true, ...result });
      } catch (err) {
        writeJson(res, err.status || 502, { ok: false, code: err.code, error: err.message });
      }
      return;
    }

    const pcApproveMatch = pathname.match(/^\/api\/pc\/approvals\/([^/]+)\/resolve$/);
    if (req.method === 'POST' && pcApproveMatch) {
      let token;
      try { token = safeDecodeSegment(pcApproveMatch[1]); } catch (err) { writeJson(res, 400, { ok: false, error: err.message }); return; }
      let body;
      try { body = await readJsonBody(req); } catch (err) { writeJson(res, err.status || 400, { ok: false, error: err.message }); return; }
      if (body.decision === 'acceptForSession') {
        writeJson(res, 403, { ok: false, code: 'REMOTE_APPROVAL_SESSION_SCOPE_FORBIDDEN', error: '远程端禁止开启整会话免审批。' });
        return;
      }
      if (!this.isNodeOnline()) {
        writeJson(res, 503, { ok: false, status: 'waiting_for_pc', error: '电脑当前离线，无法处理电脑审批。' });
        return;
      }
      try {
        const result = await this.callNode('approval_resolve', { token, decision: body.decision });
        writeJson(res, 200, { ok: true, result });
      } catch (err) {
        writeJson(res, err.status || 502, { ok: false, code: err.code, error: err.message });
      }
      return;
    }

    // ---- Batch 3 Compatible PC Dispatch & Session Routes (M4.5 projectId projection) ----
    if (req.method === 'POST' && pathname === '/api/dispatch') {
      let body;
      try { body = await readJsonBody(req); } catch (err) { writeJson(res, err.status || 400, { ok: false, error: err.message }); return; }
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const permission = body.permission === 'read-only' ? 'read-only' : body.permission === 'project' ? 'project' : null;
      if (!prompt) { writeJson(res, 400, { ok: false, error: '指令内容不能为空。' }); return; }
      if (body.permission !== undefined && !permission) {
        writeJson(res, 403, { ok: false, error: '远程控制仅允许 read-only 或 project 权限，禁止远程提权。' });
        return;
      }

      // Hard rule: when PC is offline, persist non-sensitive marker to SQLite `pc_wait_queue`
      // (no raw prompt or local path retained on VPS) and NEVER auto-replay on reconnect.
      if (!this.isNodeOnline()) {
        const waiting = this.store.addWaitingTask({ permission: permission ?? 'project' });
        this.recordEvent('waiting_for_pc', `电脑离线，任务 ${waiting.id} 已暂停等待（不会自动重放）`);
        writeJson(res, 202, {
          ok: true,
          status: 'waiting_for_pc',
          message: '电脑当前离线，任务已记为等待。电脑上线后不会自动重放写入操作，需由你重新确认发起。',
          task: waiting,
        });
        return;
      }

      const resolvedProject = await this.resolveProjectPathInput(body);
      if (!resolvedProject.ok) {
        writeJson(res, resolvedProject.status, { ok: false, code: resolvedProject.code, error: resolvedProject.error });
        return;
      }

      try {
        const result = await this.callNode('dispatch', {
          projectPath: resolvedProject.projectPath,
          prompt,
          permission: permission ?? 'project',
          model: typeof body.model === 'string' ? body.model : undefined,
          reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined,
        });
        this.recordEvent('dispatch_ok', `已派发至电脑：${result?.threadId ?? ''}`);
        writeJson(res, 201, { ok: true, status: 'dispatched', result });
      } catch (err) {
        writeJson(res, err.status || 502, { ok: false, code: err.code, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/session/message') {
      let body;
      try { body = await readJsonBody(req); } catch (err) { writeJson(res, err.status || 400, { ok: false, error: err.message }); return; }
      if (!this.isNodeOnline()) {
        writeJson(res, 503, { ok: false, status: 'waiting_for_pc', error: '电脑当前离线，无法续发消息。' });
        return;
      }
      try {
        const result = await this.callNode('send', { threadId: body.threadId, prompt: body.prompt });
        writeJson(res, 200, { ok: true, result });
      } catch (err) {
        writeJson(res, err.status || 502, { ok: false, code: err.code, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/session/stop') {
      let body;
      try { body = await readJsonBody(req); } catch (err) { writeJson(res, err.status || 400, { ok: false, error: err.message }); return; }
      if (!this.isNodeOnline()) {
        writeJson(res, 503, { ok: false, error: '电脑当前离线。' });
        return;
      }
      try {
        const result = await this.callNode('stop', { threadId: body.threadId });
        this.recordEvent('stop_ok', `已停止会话 ${body.threadId ?? ''}`);
        writeJson(res, 200, { ok: true, result });
      } catch (err) {
        writeJson(res, err.status || 502, { ok: false, code: err.code, error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/session/')) {
      let threadId;
      try { threadId = safeDecodeSegment(pathname.slice('/api/session/'.length)); } catch (err) { writeJson(res, 400, { ok: false, error: err.message }); return; }
      if (!this.isNodeOnline()) {
        writeJson(res, 503, { ok: false, status: 'waiting_for_pc', error: '电脑当前离线。' });
        return;
      }
      try {
        const result = await this.callNode('session_status', { threadId });
        writeJson(res, 200, { ok: true, result });
      } catch (err) {
        writeJson(res, err.status || 502, { ok: false, code: err.code, error: err.message });
      }
      return;
    }

    writeJson(res, 404, { ok: false, error: '未找到接口。' });
  }

  handleUpgrade(req, socket, head) {
    try {
      const parsed = safeParseRequestUrl(req);
      if (!parsed) {
        rejectUpgradeSocket(socket, '400 Bad Request');
        return;
      }
      // 1. Path check (404)
      if (parsed.pathname !== '/ws/node') {
        rejectUpgradeSocket(socket, '404 Not Found');
        return;
      }
      // 2. Origin check: reject any browser Origin header unless explicitly allowlisted (403)
      const originOptions = { allowedOrigins: this.allowedOrigins, rejectOrigin: true };
      const originCheck = validateWebSocketOrigin(req, originOptions);
      if (!originCheck.ok) {
        rejectUpgradeSocket(socket, '403 Forbidden');
        return;
      }
      // 3. Dedicated nodeToken authentication (401)
      const token = readNodeToken(req);
      if (!safeTokenEqual(token, this.nodeToken)) {
        rejectUpgradeSocket(socket, '401 Unauthorized');
        return;
      }
      // 4. Pre-validate RFC6455 upgrade headers BEFORE detaching any active node (400)
      const headerCheck = validateWebSocketUpgradeHeaders(req, originOptions);
      if (!headerCheck.ok) {
        const statusLine = headerCheck.status === 403 ? '403 Forbidden' : '400 Bad Request';
        rejectUpgradeSocket(socket, statusLine);
        return;
      }
      // 5. All checks passed: cleanly replace any active node connection and complete 101 upgrade.
      if (this.nodeSocket) this.detachNode('新节点连接替换旧连接');
      const ws = upgradeToWebSocket(req, socket, head, originOptions);
      if (!ws) return;
      this.nodeSocket = ws;
      this.nodeLastSeenAt = Date.now();
      ws.on('text', text => this.handleNodeMessage(text));
      ws.on('pong', () => { this.nodeLastSeenAt = Date.now(); });
      ws.on('close', () => {
        if (this.nodeSocket === ws) this.detachNode('连接关闭');
      });
      ws.on('error', () => {
        if (this.nodeSocket === ws) this.detachNode('连接异常');
      });
    } catch {
      rejectUpgradeSocket(socket, '400 Bad Request');
    }
  }

  async start() {
    this.store.init();
    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res).catch(err => writeJson(res, 500, { ok: false, error: err?.message || '内部错误' }));
    });
    this.server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, resolve);
    });
    this.actualPort = this.server.address().port;

    this.heartbeatTimer = setInterval(() => {
      if (!this.isNodeOnline()) return;
      if (Date.now() - this.nodeLastSeenAt > HEARTBEAT_TIMEOUT_MS) {
        this.detachNode('心跳超时');
        return;
      }
      this.nodeSocket.ping('hb');
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();

    this.sseHeartbeatTimer = setInterval(() => {
      for (const client of [...this.sseClients]) {
        if (client.res.writableEnded || client.res.destroyed) {
          this.sseClients.delete(client);
          continue;
        }
        try { client.res.write(`: heartbeat ${Date.now()}\n\n`); } catch { this.sseClients.delete(client); }
      }
    }, this.sseHeartbeatMs);
    this.sseHeartbeatTimer.unref?.();

    // Run 24h cloud schedules immediately on startup (catching up overdue jobs!) and periodically thereafter.
    void this.runDueSchedules().catch(() => {});
    this.scheduleTimer = setInterval(() => {
      void this.runDueSchedules().catch(() => {});
    }, this.scheduleTickMs);
    this.scheduleTimer.unref?.();

    return this;
  }

  async close() {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    clearInterval(this.scheduleTimer);
    this.scheduleTimer = null;
    clearInterval(this.sseHeartbeatTimer);
    this.sseHeartbeatTimer = null;
    for (const client of [...this.sseClients]) {
      this.sseClients.delete(client);
      try { client.res.end(); } catch { /* ignore */ }
    }
    if (this.nodeSocket) this.detachNode('网关关闭');
    if (this.server) {
      const s = this.server;
      this.server = null;
      s.closeAllConnections?.();
      await new Promise(resolve => s.close(resolve));
    }
    this.store.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.THECODE_GATEWAY_HOST || '127.0.0.1';
  const port = Number(process.env.THECODE_GATEWAY_PORT || 8787);
  const mobileToken = (process.env.THECODE_GATEWAY_MOBILE_TOKEN || '').trim();
  const nodeToken = (process.env.THECODE_GATEWAY_NODE_TOKEN || '').trim();
  const dataDir = (process.env.THECODE_GATEWAY_DATA_DIR || path.join(HERE, 'data')).trim();
  if (!mobileToken || !nodeToken) {
    console.error('拒绝启动：必须通过环境变量提供 THECODE_GATEWAY_MOBILE_TOKEN 与 THECODE_GATEWAY_NODE_TOKEN（不自动打印明文令牌）。');
    process.exit(1);
  }
  const gw = new RemoteGatewayServer({ host, port, mobileToken, nodeToken, dataDir });
  await gw.start();
  console.log(`The Code 24h Cloud Assistant & Gateway listening on http://${host}:${gw.actualPort}`);
}
