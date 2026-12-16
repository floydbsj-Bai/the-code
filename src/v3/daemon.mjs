/**
 * The Code V3 Standalone Background Daemon (`TheCodeDaemon`).
 *
 * Completely decoupled from the Electron window lifecycle:
 * - Acquires BOTH the kernel single-instance Named Pipe lock AND the shared `host.lock`
 *   single-writer lock so Desktop, Daemon, and Offline Snapshot can never co-write SQLite.
 * - Enforces cryptographically bound per-origin tokens (`local` / `remote` / `cloud`)
 *   and strict remote method/permission whitelists (never trusting client-declared origin).
 * - Runs a single deterministic `Engine / Session / Turn / Job` FSM with atomic turn starts,
 *   anti-resurrection retired-turn filtering, late-ack interrupt guarantee, and bounded EnginePool.
 * - Exposes the unified V3 local HTTP/SSE protocol exclusively on `127.0.0.1` (default port 47892).
 */
import http from 'node:http';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { SqliteStore, scrubStoredText, scrubDeep } from './sqlite-store.mjs';
import { importLegacyDataReadOnly } from './legacy-importer.mjs';
import { EnginePool, DEFAULT_MAX_ENGINES, resolveEffectiveEngineKind } from './engine-pool.mjs';
import { ENGINE_KINDS, ENGINE_CAPABILITIES, normalizeEngineKind } from './engine-adapter.mjs';
import { ACP_PRESETS } from './acp-adapter.mjs';
import { CODEX_ADAPTER_CAPABILITIES } from './codex-adapter.mjs';
import {
  acquireDaemonLock,
  writeDaemonDescriptor,
  removeDaemonDescriptor,
  ChildProcessReaper,
} from './daemon-lock.mjs';
import {
  TERMINAL_TURN_STATES,
  transitionState,
  transitionTurnSafe,
} from './state-machine.mjs';
import { validateProviderEndpoint, validateWireApi, assertCodexWireApi, redact } from './provider-policy.mjs';
import {
  DEFAULT_V3_DAEMON_PORT,
  V3_PROTOCOL_VERSION,
  V3_RPC_METHODS,
  normalizeOrigin,
  assertOriginMethodAllowed,
  assertOriginPermissionAllowed,
  formatSseEvent,
  formatSseHeartbeat,
} from './protocol.mjs';
import { acquireRuntimeLock } from '../profile-store.mjs';
import { RelayCredentials } from '../relay-credentials.mjs';
import { fetchRelayModels } from '../relay-models.mjs';
import { projectExecutionItem } from '../execution-items.mjs';
import { readQuestions, encodeAnswers } from '../user-questions.mjs';
import { LocalBridge, DEFAULT_BRIDGE_PORT } from '../local-bridge.mjs';

const MAX_RPC_BODY_BYTES = 4 * 1024 * 1024;
const MAX_SSE_BACKLOG_BYTES = 4 * 1024 * 1024;
const SSE_HEARTBEAT_MS = 15_000;
const SSE_REPLAY_PAGE_SIZE = 500;
const INTERRUPT_WATCHDOG_MS = 650;
const MAX_RETIRED_ENGINE_TURNS = 2000;
const ACP_CONFIGS_KV_KEY = 'acp_configs';
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeAcpConfigKey(rawKey) {
  if (typeof rawKey !== 'string') throw new Error('ACP 配置键名无效。');
  const key = rawKey.trim().toLowerCase();
  if (!key || key.length > 128 || FORBIDDEN_RECORD_KEYS.has(key) || /[\x00-\x1f\x7f]/.test(key)) {
    throw new Error('ACP 配置键名无效。');
  }
  return key;
}

function sanitizeAcpConfigEntry(key, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('ACP 配置参数必须是普通对象。');
  }
  const preset = typeof raw.preset === 'string' && raw.preset.trim()
    ? raw.preset.trim().toLowerCase()
    : (Object.hasOwn(ACP_PRESETS, key) ? key : null);
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 128) : null;
  const command = typeof raw.command === 'string' && raw.command.trim() ? raw.command.trim() : null;
  const args = Array.isArray(raw.args)
    ? raw.args.map(item => String(item)).filter(item => !/[\x00-\x1f\x7f]/.test(item))
    : null;
  const apiKeyEnv = typeof raw.apiKeyEnv === 'string' && raw.apiKeyEnv.trim() && !FORBIDDEN_RECORD_KEYS.has(raw.apiKeyEnv.trim())
    ? raw.apiKeyEnv.trim()
    : null;
  const baseUrlEnv = typeof raw.baseUrlEnv === 'string' && raw.baseUrlEnv.trim() && !FORBIDDEN_RECORD_KEYS.has(raw.baseUrlEnv.trim())
    ? raw.baseUrlEnv.trim()
    : null;
  const extraEnv = {};
  if (raw.extraEnv && typeof raw.extraEnv === 'object' && !Array.isArray(raw.extraEnv)) {
    for (const [envKey, envVal] of Object.entries(raw.extraEnv)) {
      if (typeof envKey !== 'string' || typeof envVal !== 'string') continue;
      const trimmed = envKey.trim();
      if (!trimmed || FORBIDDEN_RECORD_KEYS.has(trimmed)) continue;
      extraEnv[trimmed] = envVal;
    }
  }
  return {
    key,
    preset,
    label,
    command,
    ...(args !== null ? { args } : {}),
    apiKeyEnv,
    baseUrlEnv,
    extraEnv,
    updatedAt: Date.now(),
  };
}

const SECRET_PREFIX_HINTS = [
  'sk-proj-', 'sk-ant-', 'sk-', 'rk-', 'ghp_', 'github_pat_', 'xoxb-', 'xoxp-', 'xoxa-', 'xoxr-', 'xoxs-', 'tc_loc_', 'AKIA',
  'api_key', 'api-key', 'apikey', 'access_token', 'refresh_token', 'password', 'passwd', 'secret', 'bearer', 'authorization',
];

function buildLightChatHydratedMessages(store, sessionId, currentTurnId, currentText, maxMessages = 40) {
  const stored = store.getRecentSessionMessages(sessionId, { limit: 80, hydrateBlobs: true });
  const turnStatusCache = new Map();
  const getTurnStatus = turnId => {
    if (!turnId) return null;
    if (!turnStatusCache.has(turnId)) {
      turnStatusCache.set(turnId, store.getTurn(turnId)?.status ?? null);
    }
    return turnStatusCache.get(turnId);
  };

  const normalized = [];
  for (const m of stored) {
    if (!m || m.turnId === currentTurnId) continue;
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    if (typeof m.text !== 'string' || !m.text.trim()) continue;
    if (m.status && m.status !== 'completed') continue;
    const turnStatus = getTurnStatus(m.turnId);
    if (turnStatus && turnStatus !== 'completed') continue;

    if (normalized.length === 0) {
      // Never start history with an assistant message (Anthropic & Gemini reject leading assistant/model).
      if (m.role !== 'user') continue;
      normalized.push({ role: 'user', content: m.text });
      continue;
    }
    const prev = normalized[normalized.length - 1];
    if (prev.role === m.role) {
      prev.content = `${prev.content}\n\n${m.text}`;
    } else {
      normalized.push({ role: m.role, content: m.text });
    }
  }

  // Drop trailing orphan `user` message before appending current turn's `user` message
  // so prior history is either empty or strictly alternating `user` -> `assistant` -> ... -> `assistant`.
  while (normalized.length > 0 && normalized[normalized.length - 1].role !== 'assistant') {
    normalized.pop();
  }

  const maxPrior = Math.max(0, maxMessages - 1);
  let boundedPrior = normalized.length > maxPrior ? normalized.slice(-maxPrior) : normalized;
  while (boundedPrior.length > 0 && boundedPrior[0].role !== 'user') {
    boundedPrior = boundedPrior.slice(1);
  }
  return [...boundedPrior, { role: 'user', content: currentText }];
}

function safeTokenEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false;
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Compute how many trailing characters of `buf` could possibly be the start of a known secret
 * or credential token pattern (0 for ordinary text -> zero streaming latency!).
 * @param {string} buf
 * @param {string[]} secrets
 * @returns {number}
 */
function computeSecretHoldback(buf, secrets) {
  if (!buf) return 0;
  let hold = 0;
  const lower = buf.toLowerCase();

  // Check exact partial prefixes of every known secret
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue;
    const maxCheck = Math.min(buf.length, secret.length - 1);
    for (let len = maxCheck; len > hold; len--) {
      if (buf.endsWith(secret.slice(0, len))) {
        hold = len;
        break;
      }
    }
  }

  // Check partial prefixes of known secret shapes (e.g. "sk-", "password=", "api_key:")
  for (const hint of SECRET_PREFIX_HINTS) {
    const maxCheck = Math.min(lower.length, hint.length);
    for (let len = maxCheck; len > hold; len--) {
      if (lower.endsWith(hint.slice(0, len))) {
        hold = Math.max(hold, len);
        break;
      }
    }
  }

  // If the tail currently contains an incomplete key=value or token literal (no delimiter yet), hold up to 256 chars
  const tailMatch = /(?:(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|bearer|authorization)\s*["']?\s*[:=]\s*["']?(?:Bearer\s+)?|(?:sk-proj-|sk-ant-|sk-|rk-|ghp_|github_pat_|xox[baprs]-|tc_loc_|AKIA))[^\s"'\\,;]{0,256}$/i.exec(buf);
  if (tailMatch) {
    hold = Math.max(hold, tailMatch[0].length);
  }
  return Math.min(hold, buf.length);
}

function waitForDrainOrClose(res) {
  return new Promise(resolve => {
    if (res.writableEnded || res.destroyed) { resolve(false); return; }
    const done = ok => {
      res.removeListener('drain', onDrain);
      res.removeListener('close', onClose);
      res.removeListener('error', onClose);
      resolve(ok);
    };
    const onDrain = () => done(true);
    const onClose = () => done(false);
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onClose);
  });
}

export class TheCodeDaemon extends EventEmitter {
  /**
   * @param {{
   *   dataRoot: string,
   *   port?: number,
   *   engineBinary?: string,
   *   maxEngines?: number,
   *   authToken?: string | null,
   *   remoteToken?: string | null,
   *   cloudToken?: string | null,
   *   credentialCodec?: object | null,
   *   adapterFactory?: Function | null,
   *   deltaFlushMs?: number,
   *   enableDailyBackup?: boolean,
   *   manageRuntimeLock?: boolean,
   *   enableHttpServer?: boolean,
   *   resolveMcpServers?: ((ctx: object) => object[] | Promise<object[]>) | null,
   *   resolveDeveloperInstructions?: ((ctx: object) => string | Promise<string>) | null,
   *   resolveExtraEnv?: ((ctx: object) => Record<string, string> | Promise<Record<string, string>>) | null,
   *   acpConfigs?: Record<string, object> | null,
   *   fetchImpl?: typeof fetch | null,
   *   enableLocalBridge?: boolean,
   *   localBridgePort?: number,
   *   localBridgeOptions?: object | null,
   *   resolveBridgeUpstream?: (() => object | null) | null,
   *   clientRoot?: string,
   * }} options
   */
  constructor(options) {
    super();
    if (!options?.dataRoot || !path.isAbsolute(options.dataRoot)) {
      throw new Error('后台主程序需要绝对路径的 dataRoot。');
    }
    this.dataRoot = path.resolve(options.dataRoot);
    this.clientRoot = typeof options.clientRoot === 'string' && path.isAbsolute(options.clientRoot)
      ? path.resolve(options.clientRoot)
      : process.cwd();
    this.requestedPort = options.port ?? DEFAULT_V3_DAEMON_PORT;
    this.actualPort = null;
    this.manageRuntimeLock = options.manageRuntimeLock ?? true;
    this.enableHttpServer = options.enableHttpServer ?? true;
    this.enableLocalBridge = Boolean(options.enableLocalBridge);
    this.localBridgePort = options.localBridgePort ?? DEFAULT_BRIDGE_PORT;
    this.localBridgeOptions = (options.localBridgeOptions && typeof options.localBridgeOptions === 'object' && !Array.isArray(options.localBridgeOptions))
      ? options.localBridgeOptions
      : {};
    this.resolveBridgeUpstream = typeof options.resolveBridgeUpstream === 'function' ? options.resolveBridgeUpstream : null;
    this.localBridge = null;
    this.resolveMcpServers = typeof options.resolveMcpServers === 'function' ? options.resolveMcpServers : null;
    this.resolveDeveloperInstructions = typeof options.resolveDeveloperInstructions === 'function' ? options.resolveDeveloperInstructions : null;
    this.resolveExtraEnv = typeof options.resolveExtraEnv === 'function' ? options.resolveExtraEnv : null;
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : null;
    this.initialAcpConfigs = (options.acpConfigs && typeof options.acpConfigs === 'object' && !Array.isArray(options.acpConfigs))
      ? options.acpConfigs
      : null;
    // Distinct cryptographic tokens per trust boundary: ONLY `authToken` is written to local `daemon.json`
    this.authToken = options.authToken ?? randomBytes(24).toString('hex');
    this.remoteToken = options.remoteToken ?? randomBytes(24).toString('hex');
    this.cloudToken = options.cloudToken ?? randomBytes(24).toString('hex');
    if (
      typeof this.authToken !== 'string' || !this.authToken.trim()
      || typeof this.remoteToken !== 'string' || !this.remoteToken.trim()
      || typeof this.cloudToken !== 'string' || !this.cloudToken.trim()
      || new Set([this.authToken, this.remoteToken, this.cloudToken]).size !== 3
    ) {
      throw new Error('本机、远程、云端访问令牌必须均为非空且互不相同的独立密钥。');
    }
    this.launchId = typeof options.launchId === 'string' && options.launchId ? options.launchId : randomUUID();
    this.startedAt = Date.now();
    this.closing = false;
    this.closed = false;

    this.reaper = new ChildProcessReaper();
    this.credentials = new RelayCredentials(this.dataRoot, options.credentialCodec ?? null);
    this.ephemeralKeys = new Map(); // `provider:${id}@${baseUrl}` -> secret in memory only
    this.store = new SqliteStore(this.dataRoot, {
      deltaFlushMs: options.deltaFlushMs ?? 300,
      enableDailyBackup: options.enableDailyBackup ?? true,
      knownSecrets: () => this.knownSecrets(),
    });
    this.enginePool = new EnginePool({
      dataRoot: this.dataRoot,
      engineBinary: options.engineBinary ?? '',
      maxEngines: options.maxEngines ?? DEFAULT_MAX_ENGINES,
      reaper: this.reaper,
      adapterFactory: options.adapterFactory ?? null,
      acpConfigs: this.initialAcpConfigs ?? {},
      onEngineStateChange: slotInfo => {
        if (!this.closed && this.store.db) {
          this.emitProtocolEvent({ kind: 'engine.state', payload: slotInfo });
        }
      },
    });

    /** @type {Map<string, number>} providerId -> monotonically increasing configGeneration */
    this.configGenerations = new Map();
    /** @type {Map<string, object>} sessionId -> active turn runtime */
    this.activeTurns = new Map();
    /** @type {Set<string>} bounded set of `${slot.id}::${engineTurnId}` for stopped/retired turns */
    this.retiredEngineTurns = new Set();
    /** @type {Map<string, Set<string>>} `${slot.id}::${externalThreadId}` -> cancelled turnIds awaiting late turnStarted/RPC exit */
    this.pendingCancelledStarts = new Map();
    /** @type {Map<string, { slot: object, serverId: any, sessionId: string, turnId: string }>} approvalId -> live adapter route */
    this.pendingApprovalRoutes = new Map();
    /** @type {Map<string, { id: string, sessionId: string, turnId: string, serverId: any, threadId: string | null, itemId: string | null, params: object, slot: object, respond: Function, reject: Function, createdAt: number }>} */
    this.pendingQuestions = new Map();
    /** @type {Map<string, Map<string, string>>} slot.id -> (externalThreadId -> sessionId) */
    this.slotThreadToSession = new Map();
    /** @type {Map<string, { buffer: string, meta: object }>} cross-chunk secret redaction buffer */
    this.streamRedactionBuffers = new Map();
    /** @type {Set<{ res: http.ServerResponse, sessionId: string | null, lastSeq: number, heartbeat: any }>} */
    this.sseClients = new Set();
    /** @type {Set<import('node:net').Socket>} */
    this.httpSockets = new Set();

    this.lock = null;
    this.runtimeUnlock = null;
    this.server = null;
    this.descriptorWritten = false;
  }

  knownSecrets() {
    return [
      this.authToken,
      this.remoteToken,
      this.cloudToken,
      ...this.ephemeralKeys.values(),
      ...this.credentials.keys.values(),
    ].filter(Boolean);
  }

  rememberRetiredEngineTurn(slotId, engineTurnId) {
    if (!slotId || !engineTurnId) return;
    const key = `${slotId}::${engineTurnId}`;
    this.retiredEngineTurns.add(key);
    if (this.retiredEngineTurns.size > MAX_RETIRED_ENGINE_TURNS) {
      this.retiredEngineTurns.delete(this.retiredEngineTurns.keys().next().value);
    }
  }

  getConfigGeneration(providerId) {
    return this.configGenerations.get(providerId) ?? 1;
  }

  bumpConfigGeneration(providerId) {
    const next = this.getConfigGeneration(providerId) + 1;
    this.configGenerations.set(providerId, next);
    return next;
  }

  /**
   * Start the V3 daemon:
   * 1. Acquire kernel single-instance Named Pipe lock AND shared `host.lock` (when `manageRuntimeLock === true`).
   * 2. Open SQLite, load persisted `acp_configs`, recover all interrupted sessions/turns/approvals cleanly.
   * 3. Bind local HTTP/SSE server and write ACL-protected `daemon.json` (when `enableHttpServer === true`).
   */
  async start() {
    if (this.manageRuntimeLock) {
      this.lock = await acquireDaemonLock({
        dataRoot: this.dataRoot,
        getInfo: () => this.info(),
      });
    }
    try {
      if (this.manageRuntimeLock) {
        this.runtimeUnlock = await acquireRuntimeLock(this.dataRoot);
      }
      await this.credentials.init();
      await this.store.init();
      this.loadPersistedAcpConfigs();
      this.recoverInterruptedSessions();
      if (this.enableHttpServer) {
        await this.startHttpServer();
        await writeDaemonDescriptor(this.dataRoot, {
          pid: process.pid,
          launchId: this.launchId,
          port: this.actualPort,
          pipePath: this.lock?.pipePath ?? null,
          token: this.authToken,
          tokenSha256: createHash('sha256').update(this.authToken).digest('hex'),
          protocolVersion: V3_PROTOCOL_VERSION,
          dataRoot: this.dataRoot,
          startedAt: this.startedAt,
        });
        this.descriptorWritten = true;
      }
      if (this.enableLocalBridge) {
        const { background: bridgeBg = false, ...restBridgeOpts } = this.localBridgeOptions;
        this.localBridge = new LocalBridge(this.dataRoot, {
          clientRoot: this.clientRoot,
          port: this.localBridgePort,
          sqliteStore: this.store,
          daemon: this,
          fetchImpl: restBridgeOpts.fetchImpl ?? this.fetchImpl,
          resolveUpstream: this.resolveBridgeUpstream ?? (() => this.resolveDefaultBridgeUpstream()),
          knownSecrets: () => this.knownSecrets(),
          ...restBridgeOpts,
        });
        await this.localBridge.init({ background: Boolean(bridgeBg) });
      }
      return this;
    } catch (err) {
      await this.stop().catch(() => {});
      throw err;
    }
  }

  loadPersistedAcpConfigs() {
    const saved = this.store.getKv(ACP_CONFIGS_KV_KEY, null);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    for (const [rawKey, cfg] of Object.entries(saved)) {
      if (FORBIDDEN_RECORD_KEYS.has(rawKey) || !cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      this.enginePool.registerAcpConfig(rawKey, cfg);
    }
  }

  recoverInterruptedSessions() {
    // Unbounded scan: recover EVERY non-idle session & non-terminal turn regardless of total session count (fixes P1-15!)
    const now = Date.now();
    for (const turn of this.store.listNonTerminalTurns()) {
      this.store.upsertTurn({
        ...turn,
        status: 'interrupted',
        errorText: '后台进程重启，上次任务已中断',
        endedAt: now,
      });
    }
    for (const sess of this.store.listNonIdleSessions()) {
      this.store.upsertSession({ id: sess.id, status: 'idle', activeTurnId: null });
    }
    // Cancel ALL pending approvals left from previous process (their live engine routes are gone!)
    this.store.cancelAllPendingApprovals('daemon_restart');
    // Move previously dispatched jobs to `'held'` without auto-replaying potentially destructive writes!
    for (const job of this.store.listJobs()) {
      if (job.status === 'dispatched') {
        this.store.updateJobStatus(job.id, 'held', '后台进程重启，上次任务状态不明，请核对后手动确认是否重新执行');
      }
    }
  }

  resolveDefaultBridgeUpstream() {
    if (!this.store?.db || this.store.closed) return null;
    const activeId = this.store.getKv('active_provider_id', null);
    const providers = this.store.listProviders();
    const candidates = [];
    if (typeof activeId === 'string' && activeId) {
      const active = providers.find(p => p.id === activeId);
      if (active) candidates.push(active);
    }
    for (const p of providers) {
      if (!candidates.includes(p)) candidates.push(p);
    }
    for (const prov of candidates) {
      if (!prov?.baseUrl || prov.wireApi === 'acp') continue;
      let endpoint;
      try { endpoint = validateProviderEndpoint(prov.baseUrl); } catch { continue; }
      const apiKey = this.resolveProviderApiKey(prov) || '';
      if (!apiKey && !endpoint.isLocal) continue;
      return {
        baseUrl: endpoint.baseUrl,
        apiKey,
        defaultModel: prov.defaultModel ?? null,
        model: prov.defaultModel ?? null,
        wireApi: prov.wireApi ?? 'responses',
        providerKind: prov.kind ?? 'codex-relay',
        isLocal: endpoint.isLocal,
        providerId: prov.id,
      };
    }
    return null;
  }

  info() {
    const mem = process.memoryUsage();
    return {
      product: 'The Code Daemon',
      protocolVersion: V3_PROTOCOL_VERSION,
      pid: process.pid,
      port: this.actualPort,
      pipePath: this.lock?.pipePath ?? null,
      dataRoot: this.dataRoot,
      startedAt: this.startedAt,
      uptimeMs: Date.now() - this.startedAt,
      activeTurns: this.activeTurns.size,
      engines: this.enginePool.listSlots(),
      localBridge: this.localBridge ? {
        enabled: Boolean(this.localBridge.config.enabled),
        listening: Boolean(this.localBridge.listening),
        port: this.localBridge.actualPort ?? this.localBridge.config.port,
        baseUrl: this.localBridge.listening && this.localBridge.actualPort ? `http://127.0.0.1:${this.localBridge.actualPort}` : null,
      } : null,
      memoryRssMB: Number((mem.rss / 1024 / 1024).toFixed(1)),
      latestSeq: this.store.db && !this.store.closed ? this.store.getLatestEventSeq() : 0,
    };
  }

  emitProtocolEvent({ sessionId = null, turnId = null, kind, payload = {} }) {
    if (this.closed || !this.store.db || this.store.closed) return null;
    const event = this.store.appendEvent({ sessionId, turnId, kind, payload }, this.knownSecrets());
    const frame = formatSseEvent(event);
    for (const client of [...this.sseClients]) {
      if (client.sessionId && event.sessionId && client.sessionId !== event.sessionId) continue;
      if (event.seq <= client.lastSeq) continue;
      if (client.res.writableEnded || client.res.destroyed || client.res.writableLength > MAX_SSE_BACKLOG_BYTES) {
        this.removeSseClient(client);
        continue;
      }
      try {
        client.res.write(frame);
        client.lastSeq = event.seq;
      } catch {
        this.removeSseClient(client);
      }
    }
    this.emit('event', event);
    return event;
  }

  removeSseClient(client) {
    if (!this.sseClients.has(client)) return;
    this.sseClients.delete(client);
    clearInterval(client.heartbeat);
    try { client.res.end(); } catch {}
  }

  // --- Cross-chunk streaming secret redaction (fixes P0-06) ---

  pushStreamDelta(rt, ev) {
    const bufKey = `${rt.turnId}::${ev.itemId}::${ev.field}`;
    const storageItemId = `${rt.turnId}::${ev.itemId}`;
    let state = this.streamRedactionBuffers.get(bufKey);
    if (!state) {
      state = {
        rawBuffer: '',
        meta: {
          sessionId: rt.sessionId,
          turnId: rt.turnId,
          itemId: ev.itemId,
          storageItemId,
          role: ev.role,
          kind: ev.kind,
          field: ev.field,
        },
      };
      this.streamRedactionBuffers.set(bufKey, state);
    }
    const secrets = this.knownSecrets();
    // Maintain RAW un-scrubbed tail so multi-chunk secret detection never releases partial raw prefixes early!
    const rawCombined = state.rawBuffer + ev.delta;
    const holdback = computeSecretHoldback(rawCombined, secrets);
    const releasableRaw = rawCombined.slice(0, rawCombined.length - holdback);
    state.rawBuffer = rawCombined.slice(rawCombined.length - holdback);
    if (releasableRaw) {
      const safeOut = scrubStoredText(releasableRaw, secrets);
      if (safeOut) this.emitDeltaChunk(state.meta, safeOut);
    }
  }

  flushStreamBuffersForTurn(turnId, itemId = null) {
    const secrets = this.knownSecrets();
    for (const [key, state] of [...this.streamRedactionBuffers.entries()]) {
      if (!key.startsWith(`${turnId}::`)) continue;
      if (itemId && state.meta.itemId !== itemId) continue;
      this.streamRedactionBuffers.delete(key);
      if (state.rawBuffer && !this.closed && !this.store.closed) {
        const clean = scrubStoredText(state.rawBuffer, secrets);
        if (clean) this.emitDeltaChunk(state.meta, clean);
      }
    }
  }

  emitDeltaChunk(meta, cleanDelta) {
    this.store.appendItemDelta(meta.sessionId, meta.storageItemId, cleanDelta, {
      turnId: meta.turnId,
      role: meta.role,
      kind: meta.kind,
      field: meta.field,
    });
    this.emitProtocolEvent({
      sessionId: meta.sessionId,
      turnId: meta.turnId,
      kind: 'item.delta',
      payload: {
        itemId: meta.itemId,
        storageItemId: meta.storageItemId,
        role: meta.role,
        kind: meta.kind,
        field: meta.field,
        delta: cleanDelta,
      },
    });
  }

  // --- HTTP / SSE Server (127.0.0.1 only, token-bound origin, zero URL token, anti-CSRF) ---

  startHttpServer() {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      server.on('connection', socket => {
        this.httpSockets.add(socket);
        socket.on('close', () => this.httpSockets.delete(socket));
      });
      server.once('error', reject);
      server.listen(this.requestedPort, '127.0.0.1', () => {
        server.removeListener('error', reject);
        const addr = server.address();
        this.actualPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
        this.server = server;
        resolve();
      });
    });
  }

  /**
   * Authenticate strictly via `Authorization: Bearer <token>` (NEVER URL query string!).
   * Server derives authoritative `origin` strictly from which scoped token matched!
   */
  checkHttpAuth(req, url) {
    if (req.headers.origin) {
      return { ok: false, status: 403, error: '禁止跨站来源访问本机后台主程序。', code: 'CSRF_FORBIDDEN' };
    }
    if (url.searchParams.has('token')) {
      return { ok: false, status: 401, error: '禁止通过 URL 查询参数传递访问令牌，请改用 Authorization Bearer 请求头。', code: 'URL_TOKEN_FORBIDDEN' };
    }
    const authHeader = String(req.headers.authorization || '');
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!bearer) {
      return { ok: false, status: 401, error: '未提供有效的本地访问令牌。', code: 'UNAUTHORIZED' };
    }
    if (safeTokenEqual(bearer, this.authToken)) return { ok: true, authOrigin: 'local' };
    if (safeTokenEqual(bearer, this.remoteToken)) return { ok: true, authOrigin: 'remote' };
    if (safeTokenEqual(bearer, this.cloudToken)) return { ok: true, authOrigin: 'cloud' };
    return { ok: false, status: 401, error: '访问令牌无效。', code: 'UNAUTHORIZED' };
  }

  resolveVerifiedRequestOrigin(authOrigin, headerRaw, bodyRaw) {
    const hasHeader = headerRaw !== undefined && headerRaw !== null && headerRaw !== '';
    const hasBody = bodyRaw !== undefined && bodyRaw !== null;
    const headerOrigin = hasHeader ? normalizeOrigin(headerRaw) : null;
    const bodyOrigin = hasBody ? normalizeOrigin(bodyRaw) : null;

    if (headerOrigin && bodyOrigin && headerOrigin !== bodyOrigin) {
      throw Object.assign(new Error('请求头与请求体声明的调用来源冲突，已拒绝访问。'), { code: 'ORIGIN_CONFLICT' });
    }
    const declared = headerOrigin ?? bodyOrigin;
    if (declared && declared !== authOrigin) {
      throw Object.assign(
        new Error(`安全红线拦截：声明来源（${declared}）与令牌绑定身份（${authOrigin}）不符，禁止越权伪造来源。`),
        { code: 'ORIGIN_ESCALATION_FORBIDDEN' },
      );
    }
    return authOrigin;
  }

  async handleHttpRequest(req, res) {
    const url = new URL(req.url || '/', `http://127.0.0.1:${this.actualPort || 47892}`);
    const sendJson = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(200, { ok: true, protocolVersion: V3_PROTOCOL_VERSION, pid: process.pid, port: this.actualPort });
      return;
    }

    const auth = this.checkHttpAuth(req, url);
    if (!auth.ok) {
      sendJson(auth.status, { ok: false, error: auth.error, ...(auth.code ? { code: auth.code } : {}) });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v3/events') {
      const afterSeq = Math.max(0, Number.parseInt(url.searchParams.get('afterSeq') || '0', 10) || 0);
      const sessionId = url.searchParams.get('sessionId') || null;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();

      // Paginate through ALL missed events with real backpressure (`drain`) until caught up (fixes P1-33!)
      let cursor = afterSeq;
      let aborted = false;
      req.on('close', () => { aborted = true; });
      res.on('error', () => { aborted = true; });
      while (!aborted) {
        if (this.closed || this.store.closed || res.writableEnded || res.destroyed) return;
        const page = this.store.listEventsAfter(cursor, { sessionId, limit: SSE_REPLAY_PAGE_SIZE });
        if (!page.length) break;
        for (const ev of page) {
          if (aborted || res.writableEnded || res.destroyed) return;
          const ok = res.write(formatSseEvent(ev));
          if (ev.seq > cursor) cursor = ev.seq;
          if (!ok) {
            if (res.writableLength > MAX_SSE_BACKLOG_BYTES) {
              try { res.destroy(); } catch {}
              return;
            }
            const drained = await waitForDrainOrClose(res);
            if (!drained) return;
          }
        }
        if (page.length < SSE_REPLAY_PAGE_SIZE) {
          // Check synchronously if any new events arrived while awaiting drain
          const latest = this.store.getLatestEventSeq();
          if (cursor >= latest) break;
        }
      }
      if (aborted || this.closed || this.store.closed || res.writableEnded || res.destroyed) return;
      res.write(formatSseHeartbeat());

      const client = {
        res,
        sessionId,
        lastSeq: cursor,
        heartbeat: setInterval(() => {
          if (res.writableEnded || res.destroyed || res.writableLength > MAX_SSE_BACKLOG_BYTES) {
            this.removeSseClient(client);
            return;
          }
          try { res.write(formatSseHeartbeat()); }
          catch { this.removeSseClient(client); }
        }, SSE_HEARTBEAT_MS),
      };
      client.heartbeat.unref?.();
      this.sseClients.add(client);
      req.on('close', () => this.removeSseClient(client));
      res.on('error', () => this.removeSseClient(client));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v3/rpc') {
      let bodySize = 0;
      const chunks = [];
      try {
        for await (const chunk of req) {
          bodySize += chunk.length;
          if (bodySize > MAX_RPC_BODY_BYTES) {
            sendJson(413, { ok: false, error: '请求体过大。' });
            return;
          }
          chunks.push(chunk);
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const verifiedOrigin = this.resolveVerifiedRequestOrigin(
          auth.authOrigin,
          req.headers['x-thecode-origin'],
          parsed?.origin,
        );
        const result = await this.invoke(parsed?.method, parsed?.params ?? {}, { origin: verifiedOrigin });
        sendJson(200, { ok: true, result });
      } catch (err) {
        const cleanMsg = scrubStoredText(err?.message || '后台请求失败。', this.knownSecrets());
        const forbiddenCodes = new Set([
          'REMOTE_PERMISSION_FORBIDDEN',
          'REMOTE_APPROVAL_FORBIDDEN',
          'ORIGIN_CONFLICT',
          'ORIGIN_ESCALATION_FORBIDDEN',
          'INVALID_ORIGIN',
        ]);
        const status = forbiddenCodes.has(err?.code) ? 403 : 400;
        sendJson(status, { ok: false, error: cleanMsg, ...(err?.code ? { code: err.code } : {}) });
      }
      return;
    }

    sendJson(404, { ok: false, error: '未找到请求的接口路径。' });
  }

  // --- Unified RPC Dispatcher ---

  /**
   * Invoke a V3 daemon RPC method with authoritative verified `context.origin`.
   * @param {string} method
   * @param {object} [params]
   * @param {{ origin?: 'local' | 'remote' | 'cloud' }} [context]
   */
  async invoke(method, params = {}, context = {}) {
    if (this.closed && method !== 'daemon.info') throw new Error('后台主程序已关闭。');
    if (typeof method !== 'string' || !V3_RPC_METHODS.has(method)) {
      throw new Error(`不支持的后台协议方法：${method}`);
    }
    const origin = normalizeOrigin(context.origin !== undefined ? context.origin : 'local');
    // Enforce remote/cloud method whitelist right at the RPC boundary (fixes P0-02!)
    assertOriginMethodAllowed({ origin, method });

    switch (method) {
      case 'daemon.info':
        return this.info();

      case 'daemon.shutdown':
        setImmediate(() => { void this.stop(); });
        return { shuttingDown: true, pid: process.pid };

      case 'provider.upsert':
        return this.handleProviderUpsert(params);
      case 'provider.list':
        return { providers: this.store.listProviders() };
      case 'provider.delete':
        return this.handleProviderDelete(params);
      case 'provider.models':
        return this.handleProviderModels(params);

      case 'acp.config.list':
        return this.handleAcpConfigList();
      case 'acp.config.upsert':
        return this.handleAcpConfigUpsert(params);
      case 'acp.config.delete':
        return this.handleAcpConfigDelete(params);

      case 'workspace.upsert':
        return { workspace: this.store.upsertWorkspace(params) };
      case 'workspace.list':
        return { workspaces: this.store.listWorkspaces() };
      case 'workspace.delete':
        return { deleted: this.store.deleteWorkspace(params.id) };

      case 'session.create':
        return this.handleSessionCreate(params, origin);
      case 'session.list':
        return { sessions: this.store.listSessions({ workspaceId: params.workspaceId ?? null, limit: params.limit ?? 5000, offset: params.offset ?? 0 }) };
      case 'session.get':
        return this.handleSessionGet(params);
      case 'session.update':
        return this.handleSessionUpdate(params, origin);
      case 'session.delete':
        return this.handleSessionDelete(params);
      case 'session.messages':
        return { messages: this.store.getSessionMessages(params.sessionId, { limit: params.limit ?? 50000, offset: params.offset ?? 0, hydrateBlobs: params.hydrateBlobs !== false }) };
      case 'session.search':
        return this.store.searchMessages({ query: params.query, limit: params.limit ?? 50, sessionId: params.sessionId ?? null });

      case 'session.send':
        return this.handleSessionSend(params, origin);
      case 'session.stop':
        return this.handleSessionStop(params, origin);
      case 'session.steer':
        return this.handleSessionSteer(params, origin);
      case 'session.compact':
        return this.handleSessionCompact(params);
      case 'session.fork':
        return this.handleSessionFork(params);
      case 'session.moveWorkspace':
        return this.handleSessionMoveWorkspace(params);

      case 'queue.list':
        return { jobs: this.store.listJobs(params.sessionId ?? null) };
      case 'queue.hold':
        return this.handleQueueHold(params, origin);
      case 'queue.resume':
        return this.handleQueueResume(params, origin);
      case 'queue.cancel':
        return this.handleQueueCancel(params);

      case 'approval.list':
        return { approvals: this.store.listPendingApprovals(params.sessionId ?? null) };
      case 'approval.resolve':
        return this.handleApprovalResolve(params, origin);

      case 'question.resolve':
        return this.handleQuestionResolve(params);

      case 'events.since':
        return {
          events: this.store.listEventsAfter(params.afterSeq ?? 0, { sessionId: params.sessionId ?? null, limit: params.limit ?? 500 }),
          latestSeq: this.store.getLatestEventSeq(),
        };

      case 'engine.list':
        return { engines: this.enginePool.listSlots() };
      case 'engine.capabilities':
        return this.handleEngineCapabilities(params);
      case 'engine.diagnostics':
        return this.handleEngineDiagnostics(params);

      case 'history.importLegacy':
        return importLegacyDataReadOnly({ sourceDataRoot: params.sourceDataRoot, store: this.store, secrets: this.knownSecrets() });

      default:
        throw new Error(`未实现的方法：${method}`);
    }
  }

  // --- Provider / Session Handlers ---

  serverCredentialRef(providerId, normalizedBaseUrl) {
    return `provider:${providerId}@${normalizedBaseUrl}`;
  }

  async handleProviderUpsert(params) {
    const { apiKey, rememberKey, credentialRef: _ignoredCallerRef, ...rest } = params;
    const endpoint = validateProviderEndpoint(rest.baseUrl);
    const wireApi = validateWireApi(rest.wireApi ?? 'responses');
    if (wireApi === 'responses') {
      assertCodexWireApi(wireApi);
    }
    const existing = rest.id ? this.store.getProvider(rest.id) : null;
    const provId = rest.id || `prov-${randomUUID()}`;
    // Server ALWAYS binds credentialRef strictly to `(providerId, normalizedBaseUrl)` (fixes P0-07!)
    const boundCredRef = this.serverCredentialRef(provId, endpoint.baseUrl);

    if (existing && existing.baseUrl !== endpoint.baseUrl && existing.credentialRef) {
      // Base URL changed: immediately revoke old URL's ephemeral key binding so it can NEVER leak to new URL!
      this.ephemeralKeys.delete(existing.credentialRef);
    }

    const provider = this.store.upsertProvider({
      ...rest,
      id: provId,
      wireApi,
      baseUrl: endpoint.baseUrl,
      credentialRef: boundCredRef,
    });

    const trimmedKey = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (trimmedKey) {
      this.ephemeralKeys.set(boundCredRef, trimmedKey);
      if (rememberKey !== false && this.credentials.writable) {
        await this.credentials.set(endpoint.baseUrl, trimmedKey);
      } else if (rememberKey === false && this.credentials.writable) {
        await this.credentials.forget(endpoint.baseUrl).catch(() => {});
      }
    } else if (apiKey === '' && endpoint.isLocal) {
      // Local loopback providers (e.g. Ollama / LM Studio / vLLM) may run without an API key.
      this.ephemeralKeys.delete(boundCredRef);
      if (rememberKey === false && this.credentials.writable) {
        await this.credentials.forget(endpoint.baseUrl).catch(() => {});
      }
    } else if (rememberKey === false && this.credentials.writable) {
      await this.credentials.forget(endpoint.baseUrl).catch(() => {});
    }

    const needsRotation = Boolean(
      existing && (
        existing.kind !== provider.kind
        || existing.baseUrl !== provider.baseUrl
        || existing.wireApi !== provider.wireApi
        || JSON.stringify(existing.config ?? {}) !== JSON.stringify(provider.config ?? {})
        || Boolean(trimmedKey)
      ),
    );
    if (needsRotation) {
      const nextGen = this.bumpConfigGeneration(provider.id);
      await this.enginePool.rotateMatching(slot => slot.credentialDomain === provider.id);
      this.emitProtocolEvent({
        kind: 'provider.rotated',
        payload: { providerId: provider.id, configGeneration: nextGen },
      });
    }
    return { provider, rotated: needsRotation, configGeneration: this.getConfigGeneration(provider.id) };
  }

  async handleProviderModels(params = {}) {
    let baseUrl = params.baseUrl ?? '';
    let wireApi = params.wireApi ?? '';
    let kind = params.kind ?? '';
    let apiKey = typeof params.apiKey === 'string' ? params.apiKey.trim() : '';
    if (params.providerId) {
      const provider = this.store.getProvider(params.providerId);
      if (!provider) throw new Error('指定的模型服务商不存在。');
      baseUrl = baseUrl || provider.baseUrl;
      wireApi = wireApi || provider.wireApi || '';
      kind = kind || provider.kind || '';
      if (!apiKey) apiKey = this.resolveProviderApiKey(provider);
    }
    const catalog = await fetchRelayModels({
      baseUrl,
      apiKey,
      wireApi,
      kind,
      secrets: this.knownSecrets(),
      fetchImpl: this.fetchImpl,
    });
    return {
      ...catalog,
      ...(params.providerId ? { providerId: params.providerId } : {}),
    };
  }

  readPersistedAcpConfigsMap() {
    const raw = this.store.getKv(ACP_CONFIGS_KV_KEY, {});
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!FORBIDDEN_RECORD_KEYS.has(k) && v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = v;
      }
    }
    return out;
  }

  handleAcpConfigList() {
    const configsByKey = this.readPersistedAcpConfigsMap();
    const configs = Object.entries(configsByKey)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, cfg]) => ({ key, ...cfg }));
    return {
      presets: Object.values(ACP_PRESETS),
      configs,
      configsByKey,
    };
  }

  handleAcpConfigUpsert(params = {}) {
    const key = sanitizeAcpConfigKey(params.key ?? params.id ?? params.preset ?? '');
    const record = sanitizeAcpConfigEntry(key, params);
    const nextMap = this.readPersistedAcpConfigsMap();
    nextMap[key] = record;
    this.store.setKv(ACP_CONFIGS_KV_KEY, nextMap);
    this.enginePool.registerAcpConfig(key, record);
    this.emitProtocolEvent({
      kind: 'acp.config.updated',
      payload: { key, config: record },
    });
    return { key, config: record, configs: Object.values(nextMap) };
  }

  handleAcpConfigDelete(params = {}) {
    const key = sanitizeAcpConfigKey(params.key ?? params.id ?? '');
    const nextMap = this.readPersistedAcpConfigsMap();
    const existed = Object.hasOwn(nextMap, key);
    if (existed) {
      delete nextMap[key];
      this.store.setKv(ACP_CONFIGS_KV_KEY, nextMap);
    }
    this.enginePool.unregisterAcpConfig(key);
    if (existed) {
      this.emitProtocolEvent({
        kind: 'acp.config.deleted',
        payload: { key },
      });
    }
    return { deleted: existed, key };
  }

  async handleProviderDelete(params) {
    const existing = params.id ? this.store.getProvider(params.id) : null;
    if (existing?.credentialRef) {
      this.ephemeralKeys.delete(existing.credentialRef);
    }
    const deleted = this.store.deleteProvider(params.id);
    if (deleted || existing) {
      // Invalidate config generation and drain/retire all engines bound to this provider (fixes P1-17!)
      this.bumpConfigGeneration(params.id);
      await this.enginePool.rotateMatching(slot => slot.credentialDomain === params.id);
    }
    return { deleted };
  }

  resolveProviderApiKey(provider) {
    if (!provider) return '';
    const expectedRef = this.serverCredentialRef(provider.id, provider.baseUrl);
    // Strict binding check: refuse ANY key lookup if credentialRef doesn't match `(provider.id, provider.baseUrl)`! (fixes P0-07!)
    if (provider.credentialRef !== expectedRef) return '';
    if (this.ephemeralKeys.has(expectedRef)) {
      return this.ephemeralKeys.get(expectedRef);
    }
    return this.credentials.get(provider.baseUrl) || '';
  }

  assertOriginEngineAllowed({ origin, engineKind = 'codex', provider = null }) {
    const effectiveKind = resolveEffectiveEngineKind(engineKind, provider);
    if (origin !== 'local' && !ENGINE_CAPABILITIES[effectiveKind]?.cloudSafe) {
      throw Object.assign(
        new Error(`安全红线拦截：引擎类型「${effectiveKind}」仅限电脑本机运行，严禁手机或云端远程发起。`),
        { code: 'REMOTE_PERMISSION_FORBIDDEN' },
      );
    }
    return effectiveKind;
  }

  handleSessionCreate(params, origin) {
    assertOriginPermissionAllowed({ origin, permissionMode: params.permissionMode ?? 'project' });
    const normalizedKind = normalizeEngineKind(params.engineKind ?? 'codex');
    const provider = params.providerId ? this.store.getProvider(params.providerId) : null;
    this.assertOriginEngineAllowed({ origin, engineKind: normalizedKind, provider });
    // Strict INSERT-only semantics: NEVER let session.create overwrite an existing session! (fixes P0-02!)
    if (params.id && this.store.getSession(params.id)) {
      throw Object.assign(new Error('目标会话 ID 已存在，禁止通过创建接口覆盖既有会话。'), { code: 'SESSION_ALREADY_EXISTS' });
    }
    const session = this.store.upsertSession({
      id: params.id || `sess-${randomUUID()}`,
      workspaceId: params.workspaceId ?? null,
      providerId: params.providerId ?? null,
      engineKind: normalizedKind,
      title: params.title ?? '新对话',
      model: params.model ?? null,
      reasoningEffort: params.reasoningEffort ?? null,
      permissionMode: params.permissionMode ?? 'project',
      ownerHost: params.ownerHost ?? 'local',
      status: 'idle',
    }, this.knownSecrets());
    this.emitProtocolEvent({ sessionId: session.id, kind: 'session.created', payload: { session } });
    return { session };
  }

  handleSessionGet(params) {
    const session = this.store.getSession(params.sessionId);
    if (!session) throw new Error('会话不存在。');
    const messages = this.store.getSessionMessages(session.id, { hydrateBlobs: true });
    const jobs = this.store.listJobs(session.id);
    const approvals = this.store.listPendingApprovals(session.id);
    const questions = [...this.pendingQuestions.values()]
      .filter(q => q.sessionId === session.id)
      .map(q => ({
        questionId: q.id,
        sessionId: q.sessionId,
        turnId: q.turnId,
        serverId: q.serverId,
        threadId: q.threadId,
        itemId: q.itemId,
        params: q.params,
        createdAt: q.createdAt,
      }));
    const activeTurn = session.activeTurnId ? this.store.getTurn(session.activeTurnId) : null;
    return { session, messages, jobs, approvals, questions, activeTurn };
  }

  async handleSessionUpdate(params, origin) {
    const existing = this.store.getSession(params.sessionId);
    if (!existing) throw new Error('会话不存在。');
    assertOriginPermissionAllowed({ origin, permissionMode: params.permissionMode });

    const nextEngineKind = params.engineKind !== undefined
      ? normalizeEngineKind(params.engineKind)
      : existing.engineKind;
    const nextProviderId = params.providerId !== undefined ? params.providerId : existing.providerId;
    const nextProvider = nextProviderId ? this.store.getProvider(nextProviderId) : null;
    this.assertOriginEngineAllowed({ origin, engineKind: nextEngineKind, provider: nextProvider });

    const clearedEffort = existing.reasoningEffort != null && params.reasoningEffort === null;
    const providerChanged = params.providerId !== undefined && params.providerId !== existing.providerId;
    const engineKindChanged = params.engineKind !== undefined && nextEngineKind !== existing.engineKind;
    if ((clearedEffort || providerChanged || engineKindChanged) && existing.providerId) {
      this.bumpConfigGeneration(existing.providerId);
      await this.enginePool.rotateMatching(slot => slot.credentialDomain === existing.providerId);
    }

    const updated = this.store.upsertSession({
      id: existing.id,
      ...(params.title !== undefined ? { title: params.title, titleLocked: true } : {}),
      ...(params.pinned !== undefined ? { pinned: Boolean(params.pinned) } : {}),
      ...(params.archived !== undefined ? { archived: Boolean(params.archived) } : {}),
      ...(params.model !== undefined ? { model: params.model } : {}),
      ...(params.reasoningEffort !== undefined ? { reasoningEffort: params.reasoningEffort } : {}),
      ...(params.permissionMode !== undefined ? { permissionMode: params.permissionMode } : {}),
      ...(params.providerId !== undefined ? { providerId: params.providerId } : {}),
      ...(params.engineKind !== undefined ? { engineKind: nextEngineKind } : {}),
      ...(params.workspaceId !== undefined ? { workspaceId: params.workspaceId } : {}),
      ...(providerChanged || engineKindChanged ? { externalThreadId: null } : {}),
    }, this.knownSecrets());

    this.emitProtocolEvent({ sessionId: updated.id, kind: 'session.updated', payload: { session: updated } });
    return { session: updated };
  }

  handleSessionDelete(params) {
    if (this.activeTurns.has(params.sessionId)) {
      throw new Error('请先停止当前正在运行的任务后再删除会话。');
    }
    const deleted = this.store.deleteSession(params.sessionId);
    if (deleted) {
      this.emitProtocolEvent({ sessionId: params.sessionId, kind: 'session.deleted', payload: { sessionId: params.sessionId } });
    }
    return { deleted };
  }

  async resolveTurnInjectionContext(session, workspace, provider, effectiveEngineKind) {
    const ctx = {
      sessionId: session.id,
      session,
      workspaceId: session.workspaceId ?? null,
      workspacePath: workspace?.path ?? null,
      providerId: provider?.id ?? null,
      provider: provider ?? null,
      engineKind: effectiveEngineKind,
      model: session.model ?? provider?.defaultModel ?? null,
      permissionMode: session.permissionMode ?? 'project',
    };
    const [rawMcp, rawInstructions, rawExtraEnv] = await Promise.all([
      this.resolveMcpServers ? Promise.resolve(this.resolveMcpServers(ctx)) : Promise.resolve([]),
      this.resolveDeveloperInstructions ? Promise.resolve(this.resolveDeveloperInstructions(ctx)) : Promise.resolve(''),
      this.resolveExtraEnv ? Promise.resolve(this.resolveExtraEnv(ctx)) : Promise.resolve({}),
    ]);
    return {
      mcpServers: Array.isArray(rawMcp) ? rawMcp : [],
      developerInstructions: typeof rawInstructions === 'string' ? rawInstructions : '',
      extraEnv: (rawExtraEnv && typeof rawExtraEnv === 'object' && !Array.isArray(rawExtraEnv)) ? rawExtraEnv : {},
    };
  }

  async handleSessionCompact(params = {}) {
    const session = this.store.getSession(params.sessionId);
    if (!session) throw new Error('目标会话不存在。');
    if (this.activeTurns.has(session.id)) {
      throw new Error('当前会话有正在运行的任务，请等待完成后再压缩上下文。');
    }
    if (!session.externalThreadId) {
      throw new Error('该会话尚未建立可压缩的引擎上下文。');
    }
    const workspace = session.workspaceId ? this.store.getWorkspace(session.workspaceId) : null;
    const provider = session.providerId ? this.store.getProvider(session.providerId) : null;
    if (!workspace?.path) throw new Error('会话尚未绑定有效的项目工作区。');
    if (!provider?.baseUrl) throw new Error('会话尚未绑定有效的模型服务商。');

    const effectiveEngineKind = resolveEffectiveEngineKind(session.engineKind ?? 'codex', provider);
    const injection = await this.resolveTurnInjectionContext(session, workspace, provider, effectiveEngineKind);
    const leaseId = `compact-${randomUUID()}`;
    const slot = await this.enginePool.acquire({
      workspacePath: workspace.path,
      credentialDomain: provider.id,
      configGeneration: this.getConfigGeneration(provider.id),
      engineKind: effectiveEngineKind,
      provider,
      apiKey: this.resolveProviderApiKey(provider),
      executionMode: session.permissionMode ?? 'project',
      mcpServers: injection.mcpServers,
      extraEnv: injection.extraEnv,
      secrets: this.knownSecrets(),
      turnId: leaseId,
    });
    this.attachAdapterListeners(slot);
    try {
      if (typeof slot.adapter.compactThread !== 'function') {
        throw new Error(`当前引擎（${slot.engineKind}）不支持原生上下文压缩。`);
      }
      const ensured = await slot.adapter.ensureSession({
        externalThreadId: session.externalThreadId,
        model: session.model ?? provider.defaultModel ?? null,
        permissionMode: session.permissionMode ?? 'project',
        ...(injection.developerInstructions ? { developerInstructions: injection.developerInstructions } : {}),
        ...(slot.engineKind === 'codex' ? { config: { 'features.default_mode_request_user_input': true } } : {}),
      });
      if (ensured.externalThreadId !== session.externalThreadId) {
        this.store.upsertSession({ id: session.id, externalThreadId: ensured.externalThreadId });
      }
      const result = await slot.adapter.compactThread({ externalThreadId: ensured.externalThreadId });
      this.emitProtocolEvent({
        sessionId: session.id,
        kind: 'session.compacted',
        payload: { externalThreadId: ensured.externalThreadId, result: result ?? null },
      });
      return { compacted: true, sessionId: session.id, externalThreadId: ensured.externalThreadId, result: result ?? null };
    } finally {
      await this.enginePool.releaseTurn(slot, leaseId).catch(() => {});
    }
  }

  handleSessionFork(params = {}) {
    const source = this.store.getSession(params.sessionId);
    if (!source) throw new Error('源会话不存在。');
    const targetWorkspaceId = params.workspaceId !== undefined ? params.workspaceId : source.workspaceId;
    if (targetWorkspaceId !== null && !this.store.getWorkspace(targetWorkspaceId)) {
      throw new Error('目标工作区不存在。');
    }
    const targetProviderId = params.providerId !== undefined ? params.providerId : source.providerId;
    if (targetProviderId !== null && !this.store.getProvider(targetProviderId)) {
      throw new Error('目标模型服务商不存在。');
    }
    const newId = typeof params.id === 'string' && params.id.trim() ? params.id.trim() : `sess-${randomUUID()}`;
    if (this.store.getSession(newId)) {
      throw Object.assign(new Error('目标会话 ID 已存在。'), { code: 'SESSION_ALREADY_EXISTS' });
    }
    const allMessages = this.store.getSessionMessages(source.id, { hydrateBlobs: true });
    const upToSeq = Number.isSafeInteger(params.upToSeq) ? params.upToSeq : null;
    const copied = upToSeq !== null ? allMessages.filter(m => m.seq <= upToSeq) : allMessages;
    const nextTitle = typeof params.title === 'string' && params.title.trim()
      ? params.title.trim()
      : `${source.title || '新对话'} (分支)`;
    const secrets = this.knownSecrets();

    this.store.withSavepoint(() => {
      this.store.upsertSession({
        id: newId,
        workspaceId: targetWorkspaceId,
        providerId: targetProviderId,
        engineKind: source.engineKind,
        externalThreadId: null,
        title: nextTitle,
        titleLocked: Boolean(params.title && String(params.title).trim()),
        model: source.model,
        reasoningEffort: source.reasoningEffort,
        permissionMode: source.permissionMode,
        ownerHost: source.ownerHost,
        status: 'idle',
        activeTurnId: null,
        sourceMeta: {
          forkedFrom: source.id,
          ...(upToSeq !== null ? { forkedAtSeq: upToSeq } : {}),
        },
      }, secrets);

      for (let i = 0; i < copied.length; i++) {
        const msg = copied[i];
        this.store.upsertMessage(newId, {
          id: `fork-${newId}-${i + 1}`,
          turnId: msg.turnId ?? null,
          role: msg.role,
          kind: msg.kind ?? msg.type ?? 'agentMessage',
          status: msg.status ?? 'completed',
          text: msg.text ?? '',
          ...(msg.command !== undefined ? { command: msg.command } : {}),
          ...(msg.output !== undefined ? { output: msg.output } : {}),
          ...(msg.cwd !== undefined ? { cwd: msg.cwd } : {}),
          ...(msg.exitCode !== undefined ? { exitCode: msg.exitCode } : {}),
          ...(msg.durationMs !== undefined ? { durationMs: msg.durationMs } : {}),
          ...(msg.changes !== undefined ? { changes: msg.changes } : {}),
          ...(msg.plan !== undefined ? { plan: msg.plan } : {}),
          createdAt: msg.createdAt,
          updatedAt: msg.updatedAt,
        }, secrets);
      }
    });

    const forked = this.store.getSession(newId);
    this.emitProtocolEvent({
      sessionId: forked.id,
      kind: 'session.forked',
      payload: { session: forked, sourceSessionId: source.id, messageCount: copied.length },
    });
    return { session: forked, sourceSessionId: source.id, messageCount: copied.length };
  }

  handleSessionMoveWorkspace(params = {}) {
    const session = this.store.getSession(params.sessionId);
    if (!session) throw new Error('目标会话不存在。');
    if (this.activeTurns.has(session.id)) {
      throw new Error('当前会话有正在运行的任务，请等待或停止后再移动工作区。');
    }
    if (typeof params.workspaceId !== 'string' || !params.workspaceId.trim()) {
      throw new Error('请指定有效的目标工作区 ID。');
    }
    const workspace = this.store.getWorkspace(params.workspaceId);
    if (!workspace) throw new Error('目标工作区不存在。');

    const previousWorkspaceId = session.workspaceId ?? null;
    const changed = previousWorkspaceId !== workspace.id;
    const heldJobs = changed ? this.store.holdSessionJobs(session.id) : 0;
    const updated = this.store.upsertSession({
      id: session.id,
      workspaceId: workspace.id,
      ...(changed ? { externalThreadId: null } : {}),
    }, this.knownSecrets());

    this.emitProtocolEvent({
      sessionId: updated.id,
      kind: 'session.workspaceMoved',
      payload: { session: updated, previousWorkspaceId, workspaceId: workspace.id, heldJobs },
    });
    return { session: updated, previousWorkspaceId, workspaceId: workspace.id, heldJobs };
  }

  handleEngineCapabilities(params = {}) {
    const capabilities = {
      codex: CODEX_ADAPTER_CAPABILITIES,
      acp: ENGINE_CAPABILITIES.acp,
      'light-chat': ENGINE_CAPABILITIES['light-chat'],
    };
    let selectedKind = null;
    if (params.providerId) {
      const provider = this.store.getProvider(params.providerId);
      if (!provider) throw new Error('指定的模型服务商不存在。');
      selectedKind = resolveEffectiveEngineKind(params.engineKind ?? 'codex', provider);
    } else if (params.engineKind !== undefined && params.engineKind !== null) {
      selectedKind = normalizeEngineKind(params.engineKind);
    }
    return {
      kinds: [...ENGINE_KINDS],
      capabilities,
      acpPresets: Object.values(ACP_PRESETS),
      ...(selectedKind ? { engineKind: selectedKind, selected: capabilities[selectedKind] } : {}),
    };
  }

  async handleEngineDiagnostics(params = {}) {
    const mem = process.memoryUsage();
    const slots = this.enginePool.listSlots();
    const activeTurns = [...this.activeTurns.values()].map(rt => ({
      sessionId: rt.sessionId,
      turnId: rt.turnId,
      engineKind: rt.engineKind,
      status: rt.status,
      slotId: rt.slot?.id ?? null,
    }));
    const pendingApprovals = this.store.listPendingApprovals(params.sessionId ?? null).length;
    const pendingQuestions = params.sessionId
      ? [...this.pendingQuestions.values()].filter(q => q.sessionId === params.sessionId).length
      : this.pendingQuestions.size;

    let targetSlot = null;
    const allSlots = [...this.enginePool.allSlots.values()].filter(s => s.state === 'ready' && !s.adapter?.closed);
    if (params.sessionId) {
      const sess = this.store.getSession(params.sessionId);
      const ws = sess?.workspaceId ? this.store.getWorkspace(sess.workspaceId) : null;
      targetSlot = allSlots.find(s =>
        s.engineKind === 'codex'
        && (!sess?.providerId || s.credentialDomain === sess.providerId)
        && (!ws?.path || path.resolve(s.workspacePath) === path.resolve(ws.path)),
      ) ?? null;
    }
    if (!targetSlot && params.providerId) {
      targetSlot = allSlots.find(s => s.engineKind === 'codex' && s.credentialDomain === params.providerId) ?? null;
    }
    if (!targetSlot) {
      targetSlot = allSlots.find(s => s.engineKind === 'codex') ?? null;
    }

    let skills = null;
    let mcpServers = null;
    let liveError = null;
    if (targetSlot) {
      const session = params.sessionId ? this.store.getSession(params.sessionId) : null;
      const cwds = Array.isArray(params.cwds) && params.cwds.length ? params.cwds : [targetSlot.workspacePath];
      const errors = [];
      if (typeof targetSlot.adapter.listSkills === 'function') {
        try {
          const res = await targetSlot.adapter.listSkills({ cwds, forceReload: false });
          skills = scrubDeep(res?.data ?? res ?? [], this.knownSecrets());
        } catch (err) {
          errors.push(scrubStoredText(err?.message || '技能诊断失败', this.knownSecrets()));
        }
      }
      if (typeof targetSlot.adapter.listMcpServerStatus === 'function') {
        try {
          const res = await targetSlot.adapter.listMcpServerStatus({ threadId: session?.externalThreadId ?? null });
          mcpServers = scrubDeep(res?.data ?? res ?? [], this.knownSecrets());
        } catch (err) {
          errors.push(scrubStoredText(err?.message || 'MCP 诊断失败', this.knownSecrets()));
        }
      }
      if (errors.length) liveError = errors.join('；');
    }

    return {
      pid: process.pid,
      uptimeMs: Date.now() - this.startedAt,
      memory: {
        rssMB: Number((mem.rss / 1024 / 1024).toFixed(1)),
        heapUsedMB: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
      },
      database: this.store.stats(),
      engines: slots,
      activeTurns,
      pendingApprovals,
      pendingQuestions,
      acpConfigKeys: [...this.enginePool.acpConfigs.keys()].sort(),
      liveSlotId: targetSlot?.id ?? null,
      skills,
      mcpServers,
      liveError,
    };
  }

  // --- Send / Queue / Stop / Steer (Deterministic State Machine) ---

  async handleSessionSend(params, origin) {
    const session = this.store.getSession(params.sessionId);
    if (!session) throw new Error('目标会话不存在。');
    const text = typeof params.text === 'string' ? params.text : '';
    const attachments = Array.isArray(params.attachments) ? params.attachments : [];
    if (!text.trim() && !attachments.length) throw new Error('请输入要发送的消息内容。');

    const permissionMode = params.permissionMode ?? session.permissionMode ?? 'project';
    assertOriginPermissionAllowed({ origin, permissionMode });
    const sessionProvider = session.providerId ? this.store.getProvider(session.providerId) : null;
    this.assertOriginEngineAllowed({ origin, engineKind: session.engineKind ?? 'codex', provider: sessionProvider });

    const clientRequestId = typeof params.clientRequestId === 'string' && params.clientRequestId.trim()
      ? params.clientRequestId.trim()
      : randomUUID();

    // Idempotency: duplicate clientRequestId NEVER re-dispatches a write command!
    const existingReceipt = this.store.getRequestReceipt(clientRequestId);
    if (existingReceipt) {
      return {
        duplicate: true,
        queued: existingReceipt.kind === 'queue',
        ...(existingReceipt.turnId ? { turnId: existingReceipt.turnId } : {}),
        ...(existingReceipt.jobId ? { jobId: existingReceipt.jobId } : {}),
        status: existingReceipt.status,
      };
    }
    const existingTurn = this.store.getTurnByRequestId(clientRequestId);
    if (existingTurn) {
      return { duplicate: true, queued: false, turnId: existingTurn.id, status: existingTurn.status };
    }
    const existingJob = this.store.getJob(clientRequestId);
    if (existingJob) {
      return { duplicate: true, queued: true, jobId: existingJob.id, status: existingJob.status };
    }

    // Enqueue whenever session has an active turn OR already has pending/held queue jobs (fixes P1-10!)
    if (this.activeTurns.has(session.id) || this.store.hasActiveQueueJobs(session.id)) {
      const workspace = session.workspaceId ? this.store.getWorkspace(session.workspaceId) : null;
      const provider = session.providerId ? this.store.getProvider(session.providerId) : null;
      const job = this.store.enqueueJob({
        id: clientRequestId,
        sessionId: session.id,
        kind: 'send',
        origin,
        workspaceId: session.workspaceId,
        providerId: session.providerId,
        configGeneration: session.providerId ? this.getConfigGeneration(session.providerId) : null,
        permissionMode,
        model: params.model ?? session.model ?? null,
        reasoningEffort: params.reasoningEffort !== undefined ? params.reasoningEffort : session.reasoningEffort,
        payload: {
          text,
          attachments,
          // Freeze actual workspace path & provider baseUrl so same-ID edits cannot redirect queued jobs! (fixes P1-11!)
          frozenWorkspacePath: workspace?.path ?? null,
          frozenProviderBaseUrl: provider?.baseUrl ?? null,
        },
      }, this.knownSecrets());
      this.store.recordRequestReceipt({
        requestId: clientRequestId,
        sessionId: session.id,
        kind: 'queue',
        jobId: job.id,
        status: job.status,
      });
      this.emitProtocolEvent({ sessionId: session.id, kind: 'queue.enqueued', payload: { job } });
      return { duplicate: false, queued: true, jobId: job.id, status: job.status, position: job.position };
    }

    const effectiveEffort = params.reasoningEffort !== undefined ? params.reasoningEffort : session.reasoningEffort;
    // Empirical M0 rule: direct send clearing sticky reasoningEffort back to null must rotate matching engines! (fixes P1-16!)
    if (session.reasoningEffort != null && effectiveEffort === null && session.providerId) {
      this.bumpConfigGeneration(session.providerId);
      await this.enginePool.rotateMatching(slot => slot.credentialDomain === session.providerId);
    }

    return this.startTurnNow({
      session,
      clientRequestId,
      receiptRequestId: clientRequestId,
      text,
      attachments,
      model: params.model ?? session.model ?? null,
      reasoningEffort: effectiveEffort,
      permissionMode,
      origin,
      queueJobId: null,
    });
  }

  startTurnNow({
    session,
    clientRequestId,
    receiptRequestId = null,
    text,
    attachments,
    model,
    reasoningEffort,
    permissionMode,
    origin,
    queueJobId,
  }) {
    assertOriginPermissionAllowed({ origin, permissionMode });
    const turnId = `turn-${randomUUID()}`;
    const workspace = session.workspaceId ? this.store.getWorkspace(session.workspaceId) : null;
    const provider = session.providerId ? this.store.getProvider(session.providerId) : null;
    if (!workspace?.path) throw new Error('会话尚未绑定有效的项目工作区。');
    if (!provider?.baseUrl) throw new Error('会话尚未绑定有效的模型服务商。');
    const effectiveEngineKind = this.assertOriginEngineAllowed({
      origin,
      engineKind: session.engineKind ?? 'codex',
      provider,
    });

    const effectiveModel = model || provider.defaultModel || 'gpt-5.4';
    const nextSessionState = transitionState('session', session.status === 'error' ? 'idle' : session.status, 'starting');

    // Atomic single transaction: turn + session + user message + request receipt (fixes P1-13!)
    const { turn, userMessageId } = this.store.startTurnAtomic({
      turn: {
        id: turnId,
        sessionId: session.id,
        clientRequestId,
        status: 'starting',
        model: effectiveModel,
        reasoningEffort,
        permissionMode,
        permissionOrigin: origin,
        cancelRequested: false,
      },
      sessionUpdate: {
        id: session.id,
        status: nextSessionState,
        activeTurnId: turnId,
        model: effectiveModel,
        reasoningEffort,
        permissionMode,
      },
      userMessage: {
        id: `user-${turnId}`,
        turnId,
        role: 'user',
        kind: 'userMessage',
        status: 'completed',
        text,
        clientId: clientRequestId,
      },
      requestReceipt: receiptRequestId
        ? { requestId: receiptRequestId, sessionId: session.id, kind: 'send', turnId, jobId: queueJobId, status: 'starting' }
        : null,
      secrets: this.knownSecrets(),
    });

    const runtime = {
      turnId,
      sessionId: session.id,
      clientRequestId,
      receiptRequestId,
      queueJobId,
      workspaceId: session.workspaceId ?? null,
      workspacePath: workspace.path,
      provider,
      engineKind: effectiveEngineKind,
      model: effectiveModel,
      reasoningEffort,
      permissionMode,
      origin,
      status: 'starting',
      cancelRequested: false,
      slot: null,
      externalThreadId: session.externalThreadId ?? null,
      engineTurnId: null,
      engineDispatched: false,
      startTurnInFlight: false,
      engineSettled: false,
      watchdogTriggered: false,
      watchdog: null,
      finalized: false,
    };
    this.activeTurns.set(session.id, runtime);

    this.emitProtocolEvent({
      sessionId: session.id,
      turnId,
      kind: 'turn.started',
      payload: { turn, userMessageId, text },
    });

    void this.executeTurn(runtime, { text, attachments });

    return { duplicate: false, queued: false, turnId, status: 'starting' };
  }

  attachAdapterListeners(slot) {
    if (slot._v3ListenersAttached) return;
    slot._v3ListenersAttached = true;
    const { adapter } = slot;
    if (!this.slotThreadToSession.has(slot.id)) {
      this.slotThreadToSession.set(slot.id, new Map());
    }

    /**
     * Strict event-to-turn routing (fixes P0-05!):
     * - Drops any event whose engineTurnId is already in `retiredEngineTurns`.
     * - Matches ONLY an active turn on THIS EXACT `slot` that has ALREADY dispatched to engine (`engineDispatched`).
     * - Never lets a bare `turnCompleted` from an old turn A complete a newly started turn B whose engineTurnId is unbound!
     */
    const resolveRuntime = ({ threadId, engineTurnId }, { allowBindEngineTurnId = false, requireEngineTurnId = false } = {}) => {
      if (engineTurnId && this.retiredEngineTurns.has(`${slot.id}::${engineTurnId}`)) {
        return null;
      }
      if (requireEngineTurnId && !engineTurnId) {
        return null;
      }
      const matchesRt = rt => {
        if (!rt || rt.finalized || rt.slot !== slot || !rt.engineDispatched) return false;
        if (engineTurnId) {
          if (rt.engineTurnId) return rt.engineTurnId === engineTurnId;
          return allowBindEngineTurnId && rt.startTurnInFlight;
        }
        return Boolean(!requireEngineTurnId && (rt.engineTurnId || (allowBindEngineTurnId && rt.startTurnInFlight)));
      };

      const map = this.slotThreadToSession.get(slot.id);
      const sessionId = threadId ? map?.get(threadId) : null;
      if (sessionId) {
        const rt = this.activeTurns.get(sessionId);
        if (matchesRt(rt)) return rt;
      }
      if (engineTurnId) {
        for (const rt of this.activeTurns.values()) {
          if (matchesRt(rt)) return rt;
        }
      }
      return null;
    };

    adapter.on('turnStarted', ev => {
      if (this.closed || this.store.closed) return;
      if (ev.engineTurnId && this.retiredEngineTurns.has(`${slot.id}::${ev.engineTurnId}`)) {
        void adapter.interruptTurn({ externalThreadId: ev.threadId, engineTurnId: ev.engineTurnId }).catch(() => {});
        return;
      }
      const rt = resolveRuntime(ev, { allowBindEngineTurnId: true });
      if (!rt) {
        // Check detached cancelled-start tracker: even if watchdog removed rt AND startTurn RPC later times out,
        // a late turnStarted notification MUST still trigger interruptTurn! (fixes P0-04!)
        const cancelKey = ev.threadId ? `${slot.id}::${ev.threadId}` : null;
        const pendingSet = cancelKey ? this.pendingCancelledStarts.get(cancelKey) : null;
        if (pendingSet && pendingSet.size > 0 && ev.engineTurnId) {
          this.rememberRetiredEngineTurn(slot.id, ev.engineTurnId);
          void adapter.interruptTurn({ externalThreadId: ev.threadId, engineTurnId: ev.engineTurnId }).catch(() => {});
          const first = pendingSet.values().next().value;
          pendingSet.delete(first);
          if (pendingSet.size === 0) this.pendingCancelledStarts.delete(cancelKey);
        }
        return;
      }
      if (ev.engineTurnId && !rt.engineTurnId) {
        rt.engineTurnId = ev.engineTurnId;
        this.store.upsertTurn({ id: rt.turnId, sessionId: rt.sessionId, engineTurnId: ev.engineTurnId, status: rt.status });
      }
      if (rt.cancelRequested) {
        void adapter.interruptTurn({ externalThreadId: rt.externalThreadId, engineTurnId: rt.engineTurnId }).catch(() => {});
        return;
      }
      const next = transitionTurnSafe(rt, 'running');
      if (next !== rt.status) {
        rt.status = next;
        this.store.upsertTurn({ id: rt.turnId, sessionId: rt.sessionId, status: next });
        this.store.upsertSession({ id: rt.sessionId, status: 'running', activeTurnId: rt.turnId });
        this.emitProtocolEvent({ sessionId: rt.sessionId, turnId: rt.turnId, kind: 'turn.running', payload: { engineTurnId: rt.engineTurnId } });
      }
    });

    adapter.on('delta', ev => {
      if (this.closed || this.store.closed) return;
      const rt = resolveRuntime(ev, { allowBindEngineTurnId: false });
      if (!rt || rt.cancelRequested || !ev.delta) return;
      if (rt.status === 'starting') {
        rt.status = transitionTurnSafe(rt, 'running');
        this.store.upsertTurn({ id: rt.turnId, sessionId: rt.sessionId, status: rt.status });
        this.store.upsertSession({ id: rt.sessionId, status: 'running', activeTurnId: rt.turnId });
      }
      this.pushStreamDelta(rt, ev);
    });

    adapter.on('item', ev => {
      if (this.closed || this.store.closed) return;
      const rt = resolveRuntime(ev, { allowBindEngineTurnId: false });
      if (!rt || rt.cancelRequested) return;
      const rawItem = ev.item ?? {};
      if (ev.phase === 'started') {
        this.emitProtocolEvent({
          sessionId: rt.sessionId,
          turnId: rt.turnId,
          kind: 'item.started',
          payload: { item: rawItem, phase: 'started' },
        });
        this.emit('item', { sessionId: rt.sessionId, turnId: rt.turnId, phase: 'started', item: rawItem });
        return;
      }
      if (ev.phase === 'updated') {
        if (rawItem.id && (rawItem.type === 'turnDiff' || rawItem.type === 'turnPlan')) {
          const storageId = `${rt.turnId}::${rawItem.id}`;
          this.store.upsertMessage(rt.sessionId, {
            id: storageId,
            originalId: rawItem.id,
            turnId: rt.turnId,
            role: rawItem.role || 'activity',
            kind: rawItem.type,
            status: rawItem.status || 'inProgress',
            text: typeof rawItem.text === 'string' ? rawItem.text : '',
            ...(rawItem.output !== undefined ? { output: rawItem.output } : {}),
            ...(rawItem.plan !== undefined ? { plan: rawItem.plan } : {}),
          }, this.knownSecrets());
        }
        this.emitProtocolEvent({
          sessionId: rt.sessionId,
          turnId: rt.turnId,
          kind: 'item.updated',
          payload: { item: rawItem, phase: 'updated' },
        });
        this.emit('item', { sessionId: rt.sessionId, turnId: rt.turnId, phase: 'updated', item: rawItem });
        return;
      }
      if (ev.phase === 'completed') {
        if (rawItem.id) {
          this.flushStreamBuffersForTurn(rt.turnId, rawItem.id);
          this.store.flushDeltas();
          const projected = projectExecutionItem(rawItem, { turnId: rt.turnId, phase: 'completed' });
          const storageId = `${rt.turnId}::${rawItem.id}`;
          const existingRow = this.store.stmts.getMsgById.get(storageId);
          const existingHydrated = existingRow ? this.store.hydrateMessage(existingRow, true) : null;
          // Preserve full unbounded raw text/aggregatedOutput into SQLite/blob (never clip to UI 200KB cap!) (fixes P1-20!)
          const rawFullText = typeof rawItem.text === 'string' && rawItem.text ? rawItem.text : (projected?.text || existingHydrated?.text || '');
          const rawFullOutput = typeof rawItem.aggregatedOutput === 'string'
            ? rawItem.aggregatedOutput
            : (typeof rawItem.output === 'string' ? rawItem.output : (projected?.output !== undefined ? projected.output : existingHydrated?.output));
          const mergedCommand = projected?.command ?? existingHydrated?.command;
          const mergedCwd = projected?.cwd ?? existingHydrated?.cwd;
          const mergedExitCode = projected?.exitCode ?? existingHydrated?.exitCode;
          const mergedDurationMs = projected?.durationMs ?? existingHydrated?.durationMs;
          const mergedChanges = projected?.changes ?? existingHydrated?.changes;
          const mergedPlan = projected?.plan ?? existingHydrated?.plan;

          this.store.upsertMessage(rt.sessionId, {
            id: storageId,
            originalId: rawItem.id,
            turnId: rt.turnId,
            role: projected?.role || existingHydrated?.role || 'activity',
            kind: projected?.type || rawItem.type || existingHydrated?.kind || 'activity',
            status: projected?.status || rawItem.status || 'completed',
            text: rawFullText,
            ...(mergedCommand !== undefined ? { command: mergedCommand } : {}),
            ...(rawFullOutput !== undefined ? { output: rawFullOutput } : {}),
            ...(mergedCwd !== undefined ? { cwd: mergedCwd } : {}),
            ...(mergedExitCode !== undefined ? { exitCode: mergedExitCode } : {}),
            ...(mergedDurationMs !== undefined ? { durationMs: mergedDurationMs } : {}),
            ...(mergedChanges !== undefined ? { changes: mergedChanges } : {}),
            ...(mergedPlan !== undefined ? { plan: mergedPlan } : {}),
          }, this.knownSecrets());
        }
        this.emitProtocolEvent({ sessionId: rt.sessionId, turnId: rt.turnId, kind: 'item.completed', payload: { item: rawItem, phase: 'completed' } });
        this.emit('item', { sessionId: rt.sessionId, turnId: rt.turnId, phase: 'completed', item: rawItem });
      }
    });

    adapter.on('tokenUsage', ev => {
      if (this.closed || this.store.closed) return;
      const rt = resolveRuntime(ev, { allowBindEngineTurnId: false });
      const map = this.slotThreadToSession.get(slot.id);
      const sessionId = rt?.sessionId ?? (ev.threadId ? map?.get(ev.threadId) ?? null : null);
      const turnId = rt?.turnId ?? null;
      const payload = {
        threadId: ev.threadId ?? null,
        engineTurnId: ev.engineTurnId ?? null,
        tokenUsage: ev.tokenUsage ?? null,
        usage: ev.usage ?? null,
      };
      this.emitProtocolEvent({
        sessionId,
        turnId,
        kind: 'token.usage',
        payload,
      });
      this.emit('tokenUsage', { sessionId, turnId, ...payload });
    });

    adapter.on('userQuestionRequest', ev => {
      if (this.closed || this.store.closed) {
        ev.reject?.('后台主程序已关闭。');
        return;
      }
      const rt = resolveRuntime(ev, { allowBindEngineTurnId: false });
      if (!rt || rt.cancelRequested) {
        ev.reject?.('当前任务已停止或已失效。');
        return;
      }
      const questionId = `q-${randomUUID()}`;
      const cleanParams = scrubDeep(ev.params ?? {}, this.knownSecrets());
      this.pendingQuestions.set(questionId, {
        id: questionId,
        sessionId: rt.sessionId,
        turnId: rt.turnId,
        serverId: ev.serverId,
        threadId: ev.threadId ?? null,
        itemId: ev.itemId ?? null,
        params: cleanParams,
        slot,
        respond: ev.respond,
        reject: ev.reject,
        createdAt: Date.now(),
      });
      this.emitProtocolEvent({
        sessionId: rt.sessionId,
        turnId: rt.turnId,
        kind: 'question.requested',
        payload: {
          questionId,
          serverId: ev.serverId,
          threadId: ev.threadId ?? null,
          engineTurnId: ev.engineTurnId ?? null,
          itemId: ev.itemId ?? null,
          params: cleanParams,
        },
      });
      this.emit('userQuestionRequest', {
        questionId,
        sessionId: rt.sessionId,
        turnId: rt.turnId,
        serverId: ev.serverId,
        threadId: ev.threadId ?? null,
        engineTurnId: ev.engineTurnId ?? null,
        itemId: ev.itemId ?? null,
        params: cleanParams,
      });
    });

    adapter.on('serverRequestResolved', ev => {
      if (this.closed || this.store.closed) return;
      const requestId = ev.requestId ?? null;
      let matchedSessionId = null;
      let matchedTurnId = null;
      let resolvedQuestionId = null;
      let resolvedApprovalId = null;

      for (const [qId, q] of [...this.pendingQuestions.entries()]) {
        if (q.slot === slot && q.serverId === requestId) {
          this.pendingQuestions.delete(qId);
          resolvedQuestionId = qId;
          matchedSessionId = q.sessionId;
          matchedTurnId = q.turnId;
          break;
        }
      }
      for (const [apprId, route] of [...this.pendingApprovalRoutes.entries()]) {
        if (route.slot === slot && route.serverId === requestId) {
          this.pendingApprovalRoutes.delete(apprId);
          resolvedApprovalId = apprId;
          matchedSessionId ??= route.sessionId;
          matchedTurnId ??= route.turnId;
          try {
            this.store.resolveApproval({ id: apprId, decision: 'cancelled', origin: 'local' });
          } catch {}
          break;
        }
      }
      if (!matchedSessionId && ev.threadId) {
        matchedSessionId = this.slotThreadToSession.get(slot.id)?.get(ev.threadId) ?? null;
      }
      const payload = {
        requestId,
        threadId: ev.threadId ?? null,
        ...(resolvedQuestionId ? { questionId: resolvedQuestionId } : {}),
        ...(resolvedApprovalId ? { approvalId: resolvedApprovalId } : {}),
      };
      this.emitProtocolEvent({
        sessionId: matchedSessionId,
        turnId: matchedTurnId,
        kind: 'serverRequest.resolved',
        payload,
      });
      this.emit('serverRequestResolved', { sessionId: matchedSessionId, turnId: matchedTurnId, ...payload });
    });

    adapter.on('approvalRequest', ev => {
      if (this.closed || this.store.closed) {
        adapter.respondApproval(ev.serverId, 'denied');
        return;
      }
      const rt = resolveRuntime(ev, { allowBindEngineTurnId: false });
      if (!rt || rt.cancelRequested) {
        adapter.respondApproval(ev.serverId, 'denied');
        return;
      }
      // Flush already-scrubbed SQLite deltas ONLY — NEVER prematurely flush open stream redaction buffers! (fixes P0-06!)
      this.store.flushDeltas();
      const approval = this.store.createApproval({
        sessionId: rt.sessionId,
        turnId: rt.turnId,
        method: ev.method,
        riskLevel: ev.riskLevel,
        localOnly: ev.localOnly,
        payload: ev.params,
      }, this.knownSecrets());
      this.pendingApprovalRoutes.set(approval.id, { slot, serverId: ev.serverId, sessionId: rt.sessionId, turnId: rt.turnId });

      rt.status = transitionTurnSafe(rt, 'waiting_approval');
      this.store.upsertTurn({ id: rt.turnId, sessionId: rt.sessionId, status: rt.status });
      this.store.upsertSession({ id: rt.sessionId, status: 'waiting_approval', activeTurnId: rt.turnId });
      this.emitProtocolEvent({ sessionId: rt.sessionId, turnId: rt.turnId, kind: 'approval.requested', payload: { approval } });
    });

    adapter.on('turnCompleted', ev => {
      if (this.closed || this.store.closed) return;
      // Strict requirement (fixes P0-05!): completion event MUST carry an engineTurnId matching the active turn!
      if (!ev.engineTurnId) return;
      if (this.retiredEngineTurns.has(`${slot.id}::${ev.engineTurnId}`)) {
        return;
      }
      const rt = resolveRuntime(ev, { allowBindEngineTurnId: false, requireEngineTurnId: true });
      if (!rt) return;
      rt.engineSettled = true;
      let finalStatus;
      if (rt.cancelRequested) {
        finalStatus = 'interrupted';
      } else if (ev.error) {
        finalStatus = 'failed';
      } else if (ev.status === 'completed') {
        finalStatus = 'completed';
      } else if (['failed', 'interrupted', 'cancelled'].includes(ev.status)) {
        finalStatus = ev.status;
      } else {
        finalStatus = 'failed';
      }
      void this.finalizeTurn(rt, finalStatus, ev.error ?? (finalStatus === 'failed' && ev.status !== 'failed' ? `未识别或缺失的引擎结束状态：${ev.status ?? 'null'}` : null));
    });

    adapter.on('closed', message => {
      if (this.closed || this.store.closed) return;
      for (const [qId, q] of [...this.pendingQuestions.entries()]) {
        if (q.slot === slot) this.pendingQuestions.delete(qId);
      }
      for (const key of [...this.pendingCancelledStarts.keys()]) {
        if (key.startsWith(`${slot.id}::`)) this.pendingCancelledStarts.delete(key);
      }
      for (const rt of [...this.activeTurns.values()]) {
        if (rt.slot === slot && !rt.finalized) {
          rt.engineSettled = true;
          void this.finalizeTurn(rt, rt.cancelRequested ? 'interrupted' : 'failed', message || '引擎进程意外退出');
        }
      }
      this.slotThreadToSession.delete(slot.id);
    });
  }

  async executeTurn(runtime, { text, attachments }) {
    let acquiredSlot = null;
    try {
      const effectiveEngineKind = this.assertOriginEngineAllowed({
        origin: runtime.origin,
        engineKind: runtime.engineKind ?? 'codex',
        provider: runtime.provider,
      });
      const currentSession = this.store.getSession(runtime.sessionId) ?? {
        id: runtime.sessionId,
        workspaceId: runtime.workspaceId,
        model: runtime.model,
        permissionMode: runtime.permissionMode,
      };
      const injection = await this.resolveTurnInjectionContext(
        currentSession,
        { id: runtime.workspaceId, path: runtime.workspacePath },
        runtime.provider,
        effectiveEngineKind,
      );
      const configGeneration = this.getConfigGeneration(runtime.provider.id);
      acquiredSlot = await this.enginePool.acquire({
        workspacePath: runtime.workspacePath,
        credentialDomain: runtime.provider.id,
        configGeneration,
        engineKind: effectiveEngineKind,
        provider: runtime.provider,
        apiKey: this.resolveProviderApiKey(runtime.provider),
        executionMode: runtime.permissionMode,
        mcpServers: injection.mcpServers,
        extraEnv: injection.extraEnv,
        secrets: this.knownSecrets(),
        turnId: runtime.turnId,
      });
      runtime.slot = acquiredSlot;
      this.attachAdapterListeners(acquiredSlot);

      // If stop/watchdog fired while acquiring the engine, ALWAYS release the slot lease (fixes P0-04 leak!)
      if (runtime.cancelRequested || runtime.finalized || this.closed) {
        runtime.engineSettled = true;
        await this.enginePool.releaseTurn(acquiredSlot, runtime.turnId).catch(() => {});
        runtime.slot = null;
        if (!runtime.finalized) {
          await this.finalizeTurn(runtime, 'cancelled', null);
        }
        return;
      }

      const ensured = await acquiredSlot.adapter.ensureSession({
        externalThreadId: runtime.externalThreadId,
        model: runtime.model,
        permissionMode: runtime.permissionMode,
        ...(injection.developerInstructions ? { developerInstructions: injection.developerInstructions } : {}),
        ...(acquiredSlot.engineKind === 'codex'
          ? { config: { 'features.default_mode_request_user_input': true } }
          : {}),
      });
      if (runtime.cancelRequested || runtime.finalized || this.closed || this.store.closed) {
        runtime.engineSettled = true;
        await this.enginePool.releaseTurn(acquiredSlot, runtime.turnId).catch(() => {});
        runtime.slot = null;
        if (!runtime.finalized && !this.closed && !this.store.closed) {
          await this.finalizeTurn(runtime, 'cancelled', null);
        }
        return;
      }

      runtime.externalThreadId = ensured.externalThreadId;
      this.slotThreadToSession.get(acquiredSlot.id)?.set(runtime.externalThreadId, runtime.sessionId);
      this.store.upsertSession({ id: runtime.sessionId, externalThreadId: runtime.externalThreadId });

      let hydratedMessages = null;
      if (acquiredSlot.engineKind === 'light-chat') {
        hydratedMessages = buildLightChatHydratedMessages(this.store, runtime.sessionId, runtime.turnId, text, 40);
      }

      runtime.engineDispatched = true;
      runtime.startTurnInFlight = true;
      let started;
      try {
        started = await acquiredSlot.adapter.startTurn({
          externalThreadId: runtime.externalThreadId,
          text,
          attachments,
          model: runtime.model,
          reasoningEffort: runtime.reasoningEffort,
          permissionMode: runtime.permissionMode,
          clientRequestId: runtime.clientRequestId,
          ...(hydratedMessages ? { messages: hydratedMessages } : {}),
        });
      } finally {
        runtime.startTurnInFlight = false;
      }

      if (started?.engineTurnId && !runtime.engineTurnId) {
        runtime.engineTurnId = started.engineTurnId;
        if (!this.closed && !this.store.closed) {
          this.store.upsertTurn({ id: runtime.turnId, sessionId: runtime.sessionId, engineTurnId: started.engineTurnId, status: runtime.status });
        }
      }

      // CRITICAL (fixes P0-04!): Even if watchdog already finalized DB/UI state, late startTurn ack MUST interrupt engine & release slot!
      if (runtime.cancelRequested || runtime.finalized || this.closed) {
        this.clearPendingCancelledStart(runtime);
        if (runtime.engineTurnId) {
          this.rememberRetiredEngineTurn(acquiredSlot.id, runtime.engineTurnId);
        }
        await acquiredSlot.adapter.interruptTurn({
          externalThreadId: runtime.externalThreadId,
          engineTurnId: runtime.engineTurnId,
        }).catch(() => {});
        if (runtime.finalized) {
          // Watchdog had already settled UI; drain/retire slot if unconfirmed and release lease cleanly!
          await this.enginePool.releaseTurn(acquiredSlot, runtime.turnId).catch(() => {});
          runtime.slot = null;
        } else {
          this.armInterruptWatchdog(runtime);
        }
        return;
      }

      if (runtime.status === 'starting' && !runtime.finalized) {
        runtime.status = transitionTurnSafe(runtime, 'running');
        this.store.upsertTurn({ id: runtime.turnId, sessionId: runtime.sessionId, status: runtime.status });
        this.store.upsertSession({ id: runtime.sessionId, status: 'running', activeTurnId: rtId(runtime) });
        this.emitProtocolEvent({ sessionId: runtime.sessionId, turnId: runtime.turnId, kind: 'turn.running', payload: { engineTurnId: runtime.engineTurnId } });
      }
    } catch (err) {
      runtime.engineSettled = true;
      if (acquiredSlot && runtime.finalized) {
        await this.enginePool.releaseTurn(acquiredSlot, runtime.turnId).catch(() => {});
      }
      if (!runtime.finalized && !this.closed && !this.store.closed) {
        const cleanMsg = scrubStoredText(err?.message || '任务启动失败', this.knownSecrets());
        await this.finalizeTurn(runtime, runtime.cancelRequested ? 'cancelled' : 'failed', cleanMsg);
      }
    }
  }

  registerPendingCancelledStart(runtime) {
    if (!runtime.slot || !runtime.externalThreadId || runtime.engineTurnId) return;
    const key = `${runtime.slot.id}::${runtime.externalThreadId}`;
    let set = this.pendingCancelledStarts.get(key);
    if (!set) this.pendingCancelledStarts.set(key, set = new Set());
    set.add(runtime.turnId);
  }

  clearPendingCancelledStart(runtime) {
    if (!runtime.slot || !runtime.externalThreadId) return;
    const key = `${runtime.slot.id}::${runtime.externalThreadId}`;
    const set = this.pendingCancelledStarts.get(key);
    if (set) {
      set.delete(runtime.turnId);
      if (set.size === 0) this.pendingCancelledStarts.delete(key);
    }
  }

  armInterruptWatchdog(runtime) {
    if (runtime.watchdog || runtime.finalized) return;
    runtime.watchdog = setTimeout(() => {
      runtime.watchdog = null;
      if (!runtime.finalized) {
        runtime.watchdogTriggered = true;
        if (runtime.slot && runtime.engineTurnId) {
          this.rememberRetiredEngineTurn(runtime.slot.id, runtime.engineTurnId);
        } else if (runtime.slot && runtime.externalThreadId) {
          this.registerPendingCancelledStart(runtime);
        }
        if (runtime.slot && !runtime.engineSettled) {
          const taintedSlot = runtime.slot;
          void this.enginePool.rotateMatching(s => s === taintedSlot).catch(() => {});
        }
        void this.finalizeTurn(runtime, 'interrupted', null);
      }
    }, INTERRUPT_WATCHDOG_MS);
    runtime.watchdog.unref?.();
  }

  async handleSessionStop(params, origin = 'local') {
    const runtime = this.activeTurns.get(params.sessionId);
    if (!runtime || runtime.finalized) {
      return { stopped: false, reason: '当前没有运行中的任务。' };
    }
    assertOriginPermissionAllowed({ origin, permissionMode: runtime.permissionMode });
    // Also check side-effect permission: remote stop cannot hold local-only `'full'` queued jobs! (fixes P0-02!)
    if (origin !== 'local') {
      const queuedJobs = this.store.listJobs(params.sessionId).filter(j => j.status === 'queued');
      if (queuedJobs.some(j => j.permissionMode === 'full')) {
        throw Object.assign(new Error('安全红线拦截：该会话队列中存在本机完全访问权限任务，远程停止不得影响本机高危队列。'), { code: 'REMOTE_PERMISSION_FORBIDDEN' });
      }
    }
    runtime.cancelRequested = true;
    runtime.status = transitionTurnSafe(runtime, 'stopping');
    this.store.upsertTurn({ id: runtime.turnId, sessionId: runtime.sessionId, status: 'stopping', cancelRequested: true });
    this.store.upsertSession({ id: runtime.sessionId, status: 'stopping', activeTurnId: runtime.turnId });

    const heldJobs = this.store.holdSessionJobs(runtime.sessionId);

    for (const approval of this.store.listPendingApprovals(runtime.sessionId)) {
      const route = this.pendingApprovalRoutes.get(approval.id);
      this.pendingApprovalRoutes.delete(approval.id);
      this.store.resolveApproval({ id: approval.id, decision: 'cancelled', origin });
      route?.slot?.adapter?.respondApproval(route.serverId, 'denied');
    }
    for (const [qId, q] of [...this.pendingQuestions.entries()]) {
      if (q.sessionId === runtime.sessionId) {
        this.pendingQuestions.delete(qId);
        try { q.reject?.('任务已停止，提问已取消。'); } catch {}
      }
    }

    this.emitProtocolEvent({
      sessionId: runtime.sessionId,
      turnId: runtime.turnId,
      kind: 'turn.stopping',
      payload: { heldJobs },
    });

    if (runtime.slot && runtime.externalThreadId && runtime.engineTurnId) {
      // Do NOT add to retiredEngineTurns yet so the normal `turnCompleted(interrupted)` ack settles immediately! (fixes P1-14!)
      void runtime.slot.adapter.interruptTurn({
        externalThreadId: runtime.externalThreadId,
        engineTurnId: runtime.engineTurnId,
      }).catch(() => {});
    } else if (runtime.slot && runtime.externalThreadId) {
      this.registerPendingCancelledStart(runtime);
    }
    this.armInterruptWatchdog(runtime);
    return { stopped: true, turnId: runtime.turnId, heldJobs };
  }

  async handleSessionSteer(params, origin) {
    const runtime = this.activeTurns.get(params.sessionId);
    if (!runtime || runtime.finalized || runtime.cancelRequested) {
      throw new Error('当前会话没有可补充指令的运行中任务。');
    }
    assertOriginPermissionAllowed({ origin, permissionMode: runtime.permissionMode });

    const clientRequestId = typeof params.clientRequestId === 'string' && params.clientRequestId.trim()
      ? params.clientRequestId.trim()
      : randomUUID();

    const existingReceipt = this.store.getRequestReceipt(clientRequestId);
    if (existingReceipt) {
      if (existingReceipt.status === 'failed') {
        // Prior attempt failed cleanly -> remove failed receipt and allow retry! (fixes P1-12!)
        this.store.deleteRequestReceipt(clientRequestId);
      } else {
        return { duplicate: true, steered: existingReceipt.status === 'completed', status: existingReceipt.status, turnId: existingReceipt.turnId || runtime.turnId };
      }
    }

    if (!runtime.slot || !runtime.externalThreadId || !runtime.engineTurnId) {
      return this.handleSessionSend({ ...params, clientRequestId }, origin);
    }

    const text = typeof params.text === 'string' ? params.text : '';
    if (!text.trim() && !(Array.isArray(params.attachments) && params.attachments.length)) {
      throw new Error('请输入要补充的指令内容。');
    }

    this.store.recordRequestReceipt({
      requestId: clientRequestId,
      sessionId: runtime.sessionId,
      kind: 'steer',
      turnId: runtime.turnId,
      status: 'pending',
    });

    try {
      await runtime.slot.adapter.steerTurn({
        externalThreadId: runtime.externalThreadId,
        expectedTurnId: runtime.engineTurnId,
        text,
        attachments: params.attachments ?? [],
        clientRequestId,
      });
      this.store.updateRequestReceiptStatus(clientRequestId, 'completed');
    } catch (err) {
      this.store.updateRequestReceiptStatus(clientRequestId, 'failed');
      throw err;
    }
    this.emitProtocolEvent({ sessionId: runtime.sessionId, turnId: runtime.turnId, kind: 'turn.steered', payload: { clientRequestId, text } });
    return { duplicate: false, steered: true, status: 'completed', turnId: runtime.turnId };
  }

  async finalizeTurn(runtime, finalStatus, errorText) {
    if (runtime.finalized) return;
    const nextStatus = transitionTurnSafe(runtime, finalStatus);
    runtime.finalized = true;
    if (runtime.watchdog) {
      clearTimeout(runtime.watchdog);
      runtime.watchdog = null;
    }
    if (runtime.slot && runtime.engineTurnId) {
      this.rememberRetiredEngineTurn(runtime.slot.id, runtime.engineTurnId);
    }
    if (this.activeTurns.get(runtime.sessionId) === runtime) {
      this.activeTurns.delete(runtime.sessionId);
    }

    const slotToRelease = (runtime.slot && !runtime.startTurnInFlight) ? runtime.slot : null;
    if (slotToRelease) runtime.slot = null;

    try {
      if (this.closed || this.store.closed || !this.store.db) return;

      this.flushStreamBuffersForTurn(runtime.turnId);
      try { this.store.flushDeltas(); } catch { /* Ensure terminal state & lease release still complete! */ }
      runtime.status = nextStatus;
      const endedAt = Date.now();
      this.store.withSavepoint(() => {
        this.store.upsertTurn({
          id: runtime.turnId,
          sessionId: runtime.sessionId,
          status: runtime.status,
          errorText,
          endedAt,
        });
        this.store.upsertSession({
          id: runtime.sessionId,
          status: 'idle',
          activeTurnId: null,
        });
        if (runtime.receiptRequestId) {
          this.store.updateRequestReceiptStatus(runtime.receiptRequestId, runtime.status);
        }
        if (runtime.queueJobId) {
          const jobTerminal = runtime.status === 'completed' ? 'completed' : runtime.status === 'failed' ? 'failed' : 'cancelled';
          this.store.updateJobStatus(runtime.queueJobId, jobTerminal, errorText);
        }
        if (runtime.status !== 'completed') {
          this.store.holdSessionJobs(runtime.sessionId);
        }
      });

      for (const [apprId, route] of [...this.pendingApprovalRoutes.entries()]) {
        if (route.turnId === runtime.turnId) {
          this.pendingApprovalRoutes.delete(apprId);
          if (!this.closed && !this.store.closed) {
            this.store.resolveApproval({ id: apprId, decision: 'cancelled', origin: 'local' });
          }
        }
      }
      for (const [qId, q] of [...this.pendingQuestions.entries()]) {
        if (q.turnId === runtime.turnId) {
          this.pendingQuestions.delete(qId);
          try { q.reject?.('当前任务已结束，提问已取消。'); } catch {}
        }
      }
    } finally {
      // ALWAYS release engine lease even if DB flush threw!
      if (slotToRelease) {
        await this.enginePool.releaseTurn(slotToRelease, runtime.turnId).catch(() => {});
      }
    }

    if (this.closed || this.store.closed) return;

    this.emitProtocolEvent({
      sessionId: runtime.sessionId,
      turnId: runtime.turnId,
      kind: 'turn.completed',
      payload: { status: runtime.status, error: errorText },
    });

    if (runtime.status === 'completed' && !this.closing && !this.closed) {
      await this.drainNextQueuedJob(runtime.sessionId, { triggerOrigin: runtime.origin });
    }
  }

  async drainNextQueuedJob(sessionId, { triggerOrigin = 'local' } = {}) {
    if (this.activeTurns.has(sessionId) || this.closing || this.closed) return null;
    const nextJob = this.store.claimNextQueuedJob(sessionId);
    if (!nextJob) return null;
    const session = this.store.getSession(sessionId);
    if (!session) {
      this.store.updateJobStatus(nextJob.id, 'cancelled', '目标会话已删除');
      return null;
    }

    const curWorkspace = session.workspaceId ? this.store.getWorkspace(session.workspaceId) : null;
    const curProvider = session.providerId ? this.store.getProvider(session.providerId) : null;
    const curGen = session.providerId ? this.getConfigGeneration(session.providerId) : null;
    const frozenWsPath = nextJob.payload?.frozenWorkspacePath ?? null;
    const frozenProvUrl = nextJob.payload?.frozenProviderBaseUrl ?? null;

    // Verify BOTH IDs AND actual workspace path + provider baseUrl + configGeneration! (fixes P1-11!)
    if (
      (nextJob.workspaceId && session.workspaceId !== nextJob.workspaceId)
      || (nextJob.providerId && session.providerId !== nextJob.providerId)
      || (frozenWsPath && curWorkspace?.path !== frozenWsPath)
      || (frozenProvUrl && curProvider?.baseUrl !== frozenProvUrl)
      || (nextJob.configGeneration != null && curGen != null && nextJob.configGeneration !== curGen)
    ) {
      const held = this.store.updateJobStatus(nextJob.id, 'held', '会话绑定的项目目录、服务商地址或配置代次已变更，排队任务已暂停待重新确认');
      this.store.holdSessionJobs(sessionId);
      this.emitProtocolEvent({ sessionId, kind: 'queue.held', payload: { job: held } });
      return null;
    }

    const effectivePerm = nextJob.permissionMode ?? session.permissionMode ?? 'project';
    const effectiveOrigin = nextJob.origin || 'local';
    try {
      assertOriginPermissionAllowed({ origin: effectiveOrigin, permissionMode: effectivePerm });
      assertOriginPermissionAllowed({ origin: triggerOrigin, permissionMode: effectivePerm });
      this.assertOriginEngineAllowed({ origin: effectiveOrigin, engineKind: session.engineKind ?? 'codex', provider: curProvider });
      this.assertOriginEngineAllowed({ origin: triggerOrigin, engineKind: session.engineKind ?? 'codex', provider: curProvider });
    } catch (permErr) {
      const held = this.store.updateJobStatus(nextJob.id, 'held', permErr.message);
      this.store.holdSessionJobs(sessionId);
      this.emitProtocolEvent({ sessionId, kind: 'queue.held', payload: { job: held } });
      return null;
    }

    const effectiveEffort = nextJob.reasoningEffort !== undefined ? nextJob.reasoningEffort : session.reasoningEffort;
    if (session.reasoningEffort != null && effectiveEffort === null && session.providerId) {
      this.bumpConfigGeneration(session.providerId);
      await this.enginePool.rotateMatching(slot => slot.credentialDomain === session.providerId);
    }

    this.emitProtocolEvent({ sessionId, kind: 'queue.dispatched', payload: { job: nextJob } });
    try {
      const attemptRequestId = `${nextJob.id}:attempt:${Date.now()}:${randomUUID().slice(0, 8)}`;
      return this.startTurnNow({
        session,
        clientRequestId: attemptRequestId,
        receiptRequestId: null,
        text: nextJob.payload?.text ?? '',
        attachments: nextJob.payload?.attachments ?? [],
        model: nextJob.model ?? session.model ?? null,
        reasoningEffort: effectiveEffort,
        permissionMode: effectivePerm,
        origin: effectiveOrigin,
        queueJobId: nextJob.id,
      });
    } catch (err) {
      this.store.updateJobStatus(nextJob.id, 'failed', err.message);
      this.store.holdSessionJobs(sessionId);
      this.emitProtocolEvent({ sessionId, kind: 'queue.failed', payload: { jobId: nextJob.id, error: err.message } });
      return null;
    }
  }

  handleQueueHold(params, origin) {
    if (origin !== 'local') {
      const jobs = this.store.listJobs(params.sessionId);
      if (jobs.some(j => j.status === 'queued' && j.permissionMode === 'full')) {
        throw Object.assign(new Error('安全红线拦截：仅限电脑本机管理完全访问权限的排队任务。'), { code: 'REMOTE_PERMISSION_FORBIDDEN' });
      }
    }
    return { held: this.store.holdSessionJobs(params.sessionId) };
  }

  async handleQueueResume(params, origin) {
    const session = this.store.getSession(params.sessionId);
    if (!session) throw new Error('目标会话不存在。');
    const jobs = this.store.listJobs(params.sessionId);
    const heldJobs = jobs.filter(j => j.status === 'held');
    if (origin !== 'local') {
      const curProvider = session.providerId ? this.store.getProvider(session.providerId) : null;
      this.assertOriginEngineAllowed({ origin, engineKind: session.engineKind ?? 'codex', provider: curProvider });
      for (const job of heldJobs) {
        const perm = job.permissionMode ?? session.permissionMode ?? 'project';
        assertOriginPermissionAllowed({ origin, permissionMode: perm });
      }
    }
    const resumed = this.store.resumeSessionJobs(params.sessionId);
    if (!this.activeTurns.has(params.sessionId)) {
      await this.drainNextQueuedJob(params.sessionId, { triggerOrigin: origin });
    }
    return { resumed };
  }

  handleQueueCancel(params) {
    const job = this.store.getJob(params.jobId);
    if (!job) throw new Error('排队任务不存在。');
    if (job.status === 'dispatched') throw new Error('该任务已开始执行，请使用停止任务操作。');
    // Enforce job FSM so completed/failed/already-cancelled jobs can NEVER be rewritten! (fixes P1-14!)
    transitionState('job', job.status, 'cancelled');
    const updated = this.store.updateJobStatus(job.id, 'cancelled', '用户已取消');
    this.emitProtocolEvent({ sessionId: job.sessionId, kind: 'queue.cancelled', payload: { job: updated } });
    return { job: updated };
  }

  // --- Approvals (single-winner atomic lock + live route verification + remote security boundary) ---

  handleApprovalResolve(params, origin) {
    const decision = params.decision === 'accept' || params.decision === 'approved' ? 'approved' : 'denied';
    const existing = this.store.getApproval(params.approvalId);
    if (!existing) throw new Error('审批请求不存在。');
    // Verify live engine route still exists and belongs to an active turn before allowing approval! (fixes P1-15!)
    if (existing.status === 'pending') {
      const liveRoute = this.pendingApprovalRoutes.get(params.approvalId);
      const liveTurn = liveRoute ? this.activeTurns.get(liveRoute.sessionId) : null;
      if (!liveRoute || !liveTurn || liveTurn.finalized || liveTurn.turnId !== liveRoute.turnId) {
        this.pendingApprovalRoutes.delete(params.approvalId);
        this.store.resolveApproval({ id: params.approvalId, decision: 'cancelled', origin: 'local' });
        throw new Error('该审批对应的运行中任务或引擎连接已失效，已自动取消该审批。');
      }
    }

    const result = this.store.resolveApproval({ id: params.approvalId, decision, origin });
    if (!result.won) {
      return result;
    }
    const route = this.pendingApprovalRoutes.get(params.approvalId);
    this.pendingApprovalRoutes.delete(params.approvalId);
    route?.slot?.adapter?.respondApproval(route.serverId, decision);

    const rt = this.activeTurns.get(result.approval.sessionId);
    if (rt && !rt.finalized && !rt.cancelRequested) {
      const remaining = this.store.listPendingApprovals(rt.sessionId);
      if (!remaining.length) {
        rt.status = transitionTurnSafe(rt, 'running');
        this.store.upsertTurn({ id: rt.turnId, sessionId: rt.sessionId, status: rt.status });
        this.store.upsertSession({ id: rt.sessionId, status: 'running', activeTurnId: rt.turnId });
      }
    }
    this.emitProtocolEvent({
      sessionId: result.approval.sessionId,
      turnId: result.approval.turnId,
      kind: 'approval.resolved',
      payload: { approval: result.approval },
    });
    return result;
  }

  handleQuestionResolve(params = {}) {
    const questionId = typeof params.questionId === 'string' ? params.questionId.trim() : '';
    if (!questionId) throw new Error('提问 ID 无效。');
    const entry = this.pendingQuestions.get(questionId);
    if (!entry) throw new Error('提问请求不存在或已失效。');
    const rt = this.activeTurns.get(entry.sessionId);
    if (!rt || rt.finalized || rt.turnId !== entry.turnId) {
      this.pendingQuestions.delete(questionId);
      throw new Error('该提问对应的任务已结束或已失效。');
    }

    if (params.reject === true) {
      this.pendingQuestions.delete(questionId);
      const reason = typeof params.reason === 'string' && params.reason.trim() ? params.reason.trim() : '用户已取消提问。';
      const rejected = entry.reject?.(reason);
      this.emitProtocolEvent({
        sessionId: entry.sessionId,
        turnId: entry.turnId,
        kind: 'question.resolved',
        payload: { questionId, rejected: true },
      });
      return { resolved: true, rejected: true, delivered: rejected !== false, questionId };
    }

    let responsePayload = null;
    if (params.result && typeof params.result === 'object' && !Array.isArray(params.result)) {
      responsePayload = params.result;
    } else if (Array.isArray(params.answers) && Array.isArray(entry.params?.questions)) {
      const normalizedQuestions = readQuestions('codex', entry.params.questions);
      responsePayload = encodeAnswers('codex', normalizedQuestions, params.answers);
    } else if (params.answers && typeof params.answers === 'object' && !Array.isArray(params.answers)) {
      const mapped = {};
      for (const [k, v] of Object.entries(params.answers)) {
        if (Array.isArray(v)) mapped[k] = { answers: v.map(String) };
        else if (v && typeof v === 'object' && Array.isArray(v.answers)) mapped[k] = { answers: v.answers.map(String) };
        else if (typeof v === 'string') mapped[k] = { answers: [v] };
      }
      responsePayload = { answers: mapped };
    } else {
      throw new Error('请提供有效的提问回答内容。');
    }

    const serialized = JSON.stringify(responsePayload);
    if (redact(serialized, this.knownSecrets()) !== serialized) {
      throw new Error('请移除回答中的私密信息。');
    }

    this.pendingQuestions.delete(questionId);
    const delivered = entry.respond?.(responsePayload);
    this.emitProtocolEvent({
      sessionId: entry.sessionId,
      turnId: entry.turnId,
      kind: 'question.resolved',
      payload: { questionId, rejected: false },
    });
    return { resolved: true, rejected: false, delivered: delivered !== false, questionId };
  }

  // --- Clean Full Exit (Zero Zombie Subprocesses, Bounded Deadlines, Guaranteed Lock Release) ---

  async stop() {
    if (this.closing || this.closed) return;
    this.closing = true;
    try {
      // 1. Close all SSE client connections
      for (const client of [...this.sseClients]) this.removeSseClient(client);

      // 2. Interrupt all active turns, reject open questions & flush stream buffers
      for (const [qId, q] of [...this.pendingQuestions.entries()]) {
        this.pendingQuestions.delete(qId);
        try { q.reject?.('后台主程序正在关闭。'); } catch {}
      }
      for (const rt of [...this.activeTurns.values()]) {
        rt.cancelRequested = true;
        if (rt.watchdog) { clearTimeout(rt.watchdog); rt.watchdog = null; }
        this.flushStreamBuffersForTurn(rt.turnId);
      }

      // 3. Stop optional mounted LocalBridge BEFORE closing SQLite so running jobs flush interrupted state cleanly.
      if (this.localBridge) {
        const bridge = this.localBridge;
        this.localBridge = null;
        await bridge.close().catch(() => {});
      }

      // 4. Stop HTTP server with hard deadline so keep-alive sockets never hang exit (fixes P1-35!)
      if (this.server) {
        const srv = this.server;
        this.server = null;
        try { srv.closeAllConnections?.(); } catch {}
        for (const sock of [...this.httpSockets]) {
          try { sock.destroy(); } catch {}
        }
        this.httpSockets.clear();
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 1500);
          timer.unref?.();
          srv.close(() => { clearTimeout(timer); resolve(); });
        });
      }

      // 4. Close all engine pool slots and reap every child/grandchild process tree (zero zombies!)
      await this.enginePool.closeAll().catch(() => {});
      await this.reaper.reapAll({ graceMs: 600 }).catch(() => {});
    } finally {
      // 5. ALWAYS flush & close SQLite, clear memory secrets, remove descriptor (if written), release owned locks!
      try { this.store.close(); } catch {}
      this.ephemeralKeys.clear();
      try { this.credentials.clearMemory(); } catch {}
      if (this.descriptorWritten) {
        this.descriptorWritten = false;
        await removeDaemonDescriptor(this.dataRoot, process.pid).catch(() => {});
      }
      try { await this.runtimeUnlock?.(); } catch {}
      this.runtimeUnlock = null;
      try { await this.lock?.release(); } catch {}
      this.lock = null;
      this.closed = true;
      this.closing = false;
    }
  }
}

function rtId(runtime) {
  return runtime.turnId;
}
