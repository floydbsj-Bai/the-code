/**
 * Persistent SQLite storage for The Code 24h Cloud Assistant & Remote Gateway (M3).
 *
 * Design guarantees:
 * - Zero external npm dependencies (native Node 24 `node:sqlite` `DatabaseSync`).
 * - WAL mode with safe busy timeout and clean checkpoint on close; survives restarts cleanly.
 * - Zero-secret storage: scrubs credential patterns before write and rejects forbidden secret keys.
 * - Persists `cloud_sessions`, `cloud_messages`, `cloud_events` (monotonic seq for reconnect replay),
 *   `cloud_schedules` (24h cron/interval jobs, never silently skipped when overdue),
 *   `pc_wait_queue` (survives restarts; never stores raw PC prompts/paths; never auto-replayed),
 *   and `cloud_daily_usage` (persistent daily budget/rate limit).
 * - Strictly single-owner sessions (`ownerHost: 'cloud' | 'pc'`); copy-snapshot only, never dual-DB auto-merge.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const CLOUD_DB_FILENAME = 'cloud-gateway.sqlite';
export const CLOUD_SCHEMA_VERSION = 1;
export const MAX_CLOUD_EVENTS = 5000;
export const MAX_PC_WAIT_QUEUE = 100;

const VALID_OWNER_HOSTS = new Set(['cloud', 'pc']);
const VALID_ROLES = new Set(['user', 'assistant', 'system', 'tool']);
const VALID_SCHEDULE_KINDS = new Set(['interval', 'daily', 'weekly', 'cron', 'once']);

const FORBIDDEN_SECRET_KEYS = new Set([
  'apikey', 'api_key', 'secret', 'password', 'passwd', 'accesstoken', 'access_token',
  'refreshtoken', 'refresh_token', 'privatekey', 'private_key', 'bearertoken',
  'nodetoken', 'mobiletoken', 'authtoken', 'remotetoken', 'cloudtoken',
]);

function isForbiddenSecretKey(key) {
  return FORBIDDEN_SECRET_KEYS.has(String(key ?? '').toLowerCase());
}

/**
 * Scrub common credential shapes and caller-supplied secrets before persistence.
 * @param {string} value
 * @param {string[]} [secrets]
 * @returns {string}
 */
export function scrubCloudText(value, secrets = []) {
  if (typeof value !== 'string' || !value) return '';
  let out = value;
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 4) {
      out = out.split(s).join('[已隐藏密钥]');
    }
  }
  return out
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|bearer|authorization)\s*["']?\s*[:=]\s*["']?(?:Bearer\s+)?)[^\s"'\\,;]+/gi, '$1[已隐藏密钥]')
    .replace(/\b(?:sk-proj-|sk-ant-|sk-|rk-|ghp_|github_pat_|xox[baprs]-|tc_loc_|AKIA)[A-Za-z0-9_-]{8,}/g, '[已隐藏密钥]');
}

/**
 * Create a sliding-window streaming secret redactor so secrets split across chunk boundaries
 * are never emitted in plaintext. Always call `flush()` at end of stream.
 * @param {string[]} [secrets]
 * @param {{ minWindow?: number, scrub?: (text: string) => string }} [options]
 * @returns {{ push: (chunk: string) => string, flush: () => string }}
 */
export function createStreamingScrubber(secrets = [], { minWindow = 128, scrub = null } = {}) {
  const validSecrets = Array.isArray(secrets) ? secrets.filter(s => typeof s === 'string' && s.length >= 4) : [];
  const maxSecretLen = validSecrets.reduce((max, s) => Math.max(max, s.length), 0);
  const windowSize = Math.max(128, Number(minWindow) || 128, maxSecretLen + 32);
  const applyScrub = typeof scrub === 'function' ? scrub : (text => scrubCloudText(text, validSecrets));
  let pending = '';

  const safeSplitIndex = (text, target) => {
    if (target <= 0) return 0;
    if (target >= text.length) return text.length;
    const prevCode = text.charCodeAt(target - 1);
    // Avoid splitting a UTF-16 surrogate pair across emitted prefix & retained window.
    if (prevCode >= 0xD800 && prevCode <= 0xDBFF) return target - 1;
    return target;
  };

  return {
    push(chunk) {
      if (typeof chunk !== 'string' || !chunk) return '';
      pending = applyScrub(pending + chunk);
      if (pending.length <= windowSize) return '';
      const cut = safeSplitIndex(pending, pending.length - windowSize);
      const out = pending.slice(0, cut);
      pending = pending.slice(cut);
      return out;
    },
    flush() {
      if (!pending) return '';
      const out = applyScrub(pending);
      pending = '';
      return out;
    },
  };
}

/**
 * Recursively scrub strings and mask forbidden secret keys inside metadata objects.
 * @param {any} value
 * @param {string[]} [secrets]
 * @param {number} [depth]
 * @returns {any}
 */
export function scrubCloudObject(value, secrets = [], depth = 0) {
  if (value == null) return value;
  if (depth > 12) return '[嵌套过深已折叠]';
  if (typeof value === 'string') return scrubCloudText(value, secrets);
  if (Array.isArray(value)) return value.map(item => scrubCloudObject(item, secrets, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isForbiddenSecretKey(k) ? '[已隐藏密钥]' : scrubCloudObject(v, secrets, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Assert that a payload does not carry plaintext secret keys before persisting.
 * @param {any} obj
 * @param {string} [label]
 * @param {number} [depth]
 */
function assertNoSecretFields(obj, label = 'record', depth = 0) {
  if (depth > 12 || !obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) assertNoSecretFields(obj[i], `${label}[${i}]`, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (isForbiddenSecretKey(k) && typeof v === 'string' && v.trim()) {
      throw new Error(`云端库严禁存储明文凭据字段（${label}.${k}）。`);
    }
    if (v && typeof v === 'object') assertNoSecretFields(v, `${label}.${k}`, depth + 1);
  }
}

/**
 * Return local calendar date key `YYYY-MM-DD`.
 * @param {number | Date} [input]
 * @returns {string}
 */
export function localDateKey(input = Date.now()) {
  const d = input instanceof Date ? input : new Date(input);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

/**
 * Parse a single 5-field cron field (e.g. `*`, `*\/5`, `1,15`, `9-17`, `0-59/10`).
 * @param {string} expr
 * @param {number} min
 * @param {number} max
 * @returns {Set<number>}
 */
function parseCronField(expr, min, max) {
  const set = new Set();
  const parts = String(expr ?? '').trim().split(',');
  for (const part of parts) {
    if (!part) throw new Error(`无效的 Cron 字段：${expr}`);
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isSafeInteger(step) || step < 1) throw new Error(`无效的 Cron 步长：${part}`);
    let start;
    let end;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-').map(Number);
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < min || b > max || a > b) {
        throw new Error(`无效的 Cron 范围：${part}`);
      }
      start = a;
      end = b;
    } else {
      const v = Number(rangePart);
      if (!Number.isSafeInteger(v) || v < min || v > max) {
        throw new Error(`无效的 Cron 数值：${part}`);
      }
      start = v;
      end = stepPart !== undefined ? max : v;
    }
    for (let n = start; n <= end; n += step) set.add(n);
  }
  if (!set.size) throw new Error(`空的 Cron 字段：${expr}`);
  return set;
}

/**
 * Parse a standard 5-field cron expression: `minute hour day-of-month month day-of-week`.
 * @param {string} cronExpr
 * @returns {{ minutes: Set<number>, hours: Set<number>, doms: Set<number>, months: Set<number>, dows: Set<number> }}
 */
export function parseCronExpression(cronExpr) {
  const fields = String(cronExpr ?? '').trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('Cron 表达式必须包含 5 个字段（分 时 日 月 周）。');
  // Parse day-of-week allowing 0..7 (so ranges like 1-7 or 5-7 work), then normalize 7 -> 0 (Sunday).
  const rawDows = parseCronField(fields[4], 0, 7);
  const dows = new Set();
  for (const d of rawDows) dows.add(d === 7 ? 0 : d);
  return {
    minutes: parseCronField(fields[0], 0, 59),
    hours: parseCronField(fields[1], 0, 23),
    doms: parseCronField(fields[2], 1, 31),
    months: parseCronField(fields[3], 1, 12),
    dows,
  };
}

/**
 * Normalize and validate a cloud schedule definition.
 * @param {object} schedule
 * @returns {{ kind: string, spec: object }}
 */
export function normalizeScheduleSpec(schedule) {
  if (!schedule || typeof schedule !== 'object') throw new Error('定时配置无效。');
  const kind = String(schedule.kind ?? '').trim();
  if (!VALID_SCHEDULE_KINDS.has(kind)) throw new Error('不支持的定时任务类型。');
  if (kind === 'interval') {
    let intervalMs = Number(schedule.intervalMs);
    if (!Number.isFinite(intervalMs)) {
      if (Number.isFinite(Number(schedule.intervalMinutes))) intervalMs = Number(schedule.intervalMinutes) * 60_000;
      else if (Number.isFinite(Number(schedule.hours))) intervalMs = Number(schedule.hours) * 3_600_000;
    }
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1_000 || intervalMs > 30 * 86_400_000) {
      throw new Error('间隔定时必须为 1 秒到 30 天之间的整数毫秒。');
    }
    return { kind, spec: { intervalMs } };
  }
  if (kind === 'daily') {
    const time = String(schedule.time ?? '').trim();
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('每日定时格式须为 HH:MM。');
    return { kind, spec: { time } };
  }
  if (kind === 'weekly') {
    const time = String(schedule.time ?? '').trim();
    const day = Number(schedule.day);
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) || !Number.isSafeInteger(day) || day < 0 || day > 6) {
      throw new Error('每周定时须提供合法星期（0-6）与 HH:MM 时间。');
    }
    return { kind, spec: { day, time } };
  }
  if (kind === 'cron') {
    const cron = String(schedule.cron ?? '').trim();
    parseCronExpression(cron);
    return { kind, spec: { cron } };
  }
  const runAt = Number(schedule.runAt);
  if (!Number.isSafeInteger(runAt) || runAt <= 0) throw new Error('单次定时须提供有效时间戳。');
  return { kind: 'once', spec: { runAt } };
}

/**
 * Compute the next run timestamp strictly after `fromMs` for a schedule.
 * @param {string} kind
 * @param {object} spec
 * @param {number} fromMs
 * @returns {number | null}
 */
export function computeNextScheduleRun(kind, spec, fromMs = Date.now()) {
  if (kind === 'once') {
    return spec.runAt > fromMs ? spec.runAt : null;
  }
  if (kind === 'interval') {
    const step = Number(spec.intervalMs);
    if (!Number.isFinite(step) || step < 1_000) return null;
    return fromMs + step;
  }
  if (kind === 'daily' || kind === 'weekly') {
    const [hour, minute] = String(spec.time).split(':').map(Number);
    const base = new Date(fromMs);
    for (let offset = 0; offset <= 8; offset++) {
      const candidate = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset, hour, minute, 0, 0);
      if (candidate.getTime() <= fromMs) continue;
      if (kind === 'weekly' && candidate.getDay() !== spec.day) continue;
      return candidate.getTime();
    }
    return null;
  }
  if (kind === 'cron') {
    const parsed = parseCronExpression(spec.cron);
    const start = new Date(Math.floor(fromMs / 60_000) * 60_000 + 60_000);
    // Search up to 8 years ahead so Feb 29 (including century boundaries) is always found.
    const limitMs = start.getTime() + (8 * 366 + 2) * 86_400_000;
    const cur = new Date(start.getTime());
    while (cur.getTime() <= limitMs) {
      if (!parsed.months.has(cur.getMonth() + 1)) {
        cur.setMonth(cur.getMonth() + 1, 1);
        cur.setHours(0, 0, 0, 0);
        continue;
      }
      if (!parsed.doms.has(cur.getDate()) || !parsed.dows.has(cur.getDay())) {
        cur.setDate(cur.getDate() + 1);
        cur.setHours(0, 0, 0, 0);
        continue;
      }
      if (!parsed.hours.has(cur.getHours())) {
        cur.setHours(cur.getHours() + 1, 0, 0, 0);
        continue;
      }
      if (!parsed.minutes.has(cur.getMinutes())) {
        cur.setMinutes(cur.getMinutes() + 1, 0, 0);
        continue;
      }
      return cur.getTime();
    }
    return null;
  }
  return null;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cloud_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cloud_sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '新云端对话',
  owner_host TEXT NOT NULL DEFAULT 'cloud' CHECK (owner_host IN ('cloud', 'pc')),
  source_session_id TEXT,
  source_host TEXT,
  model TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  archived INTEGER NOT NULL DEFAULT 0,
  last_seq INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cloud_sessions_updated ON cloud_sessions(archived, updated_at DESC);

CREATE TABLE IF NOT EXISTS cloud_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES cloud_sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'message',
  content TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  UNIQUE(session_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_cloud_messages_session ON cloud_messages(session_id, seq ASC);

CREATE TABLE IF NOT EXISTS cloud_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL DEFAULT 'cloud',
  session_id TEXT,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cloud_events_session_seq ON cloud_events(session_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_cloud_events_scope_seq ON cloud_events(scope, seq ASC);

CREATE TABLE IF NOT EXISTS cloud_schedules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  schedule_kind TEXT NOT NULL,
  schedule_spec_json TEXT NOT NULL,
  session_id TEXT REFERENCES cloud_sessions(id) ON DELETE SET NULL,
  model TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_status TEXT,
  last_result TEXT,
  run_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cloud_schedules_due ON cloud_schedules(enabled, next_run_at ASC);

CREATE TABLE IF NOT EXISTS pc_wait_queue (
  id TEXT PRIMARY KEY,
  permission TEXT NOT NULL DEFAULT 'project',
  status TEXT NOT NULL DEFAULT 'waiting_for_pc',
  summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pc_wait_queue_created ON pc_wait_queue(created_at DESC);

CREATE TABLE IF NOT EXISTS cloud_daily_usage (
  date_key TEXT PRIMARY KEY,
  call_count INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
`;

export class CloudStore {
  /**
   * @param {{ dbPath?: string, dataDir?: string, knownSecrets?: () => string[], clock?: () => number }} [options]
   */
  constructor({ dbPath = null, dataDir = null, knownSecrets = () => [], clock = Date.now } = {}) {
    if (dbPath) {
      this.dbPath = dbPath === ':memory:' ? ':memory:' : path.resolve(dbPath);
    } else if (dataDir) {
      this.dbPath = path.join(path.resolve(dataDir), CLOUD_DB_FILENAME);
    } else {
      this.dbPath = ':memory:';
    }
    this.knownSecrets = knownSecrets;
    this.clock = clock;
    this.db = null;
    this.closed = false;
  }

  /**
   * Open the SQLite database in WAL mode and ensure schema tables exist.
   * @returns {CloudStore}
   */
  init() {
    if (this.db) return this;
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }
    this.db.exec(SCHEMA_SQL);
    this.db.prepare('INSERT OR REPLACE INTO cloud_meta(key, value) VALUES (?, ?)').run('schema_version', String(CLOUD_SCHEMA_VERSION));
    // Recover any schedules stuck in 'running' from an abrupt crash/restart.
    this.db.prepare("UPDATE cloud_schedules SET last_status = 'interrupted' WHERE last_status = 'running'").run();
    // Recover any cloud sessions stuck in 'running' from an abrupt crash/restart.
    this.db.prepare("UPDATE cloud_sessions SET status = 'idle' WHERE status = 'running'").run();
    this.closed = false;
    return this;
  }

  /**
   * @returns {DatabaseSync}
   */
  requireDb() {
    if (!this.db || this.closed) throw new Error('云端存储尚未初始化或已关闭。');
    return this.db;
  }

  secrets() {
    const raw = typeof this.knownSecrets === 'function' ? this.knownSecrets() : [];
    return Array.isArray(raw) ? raw.filter(s => typeof s === 'string' && s.length >= 4) : [];
  }

  scrub(text) {
    return scrubCloudText(String(text ?? ''), this.secrets());
  }

  // ---- Sessions ----

  /**
   * Create a new cloud-owned session (or imported read-only snapshot).
   * @param {{ id?: string, title?: string, ownerHost?: 'cloud' | 'pc', sourceSessionId?: string | null, sourceHost?: 'cloud' | 'pc' | null, model?: string | null, meta?: object }} [input]
   */
  createSession({
    id = `cloud-${randomUUID().slice(0, 12)}`,
    title = '新云端对话',
    ownerHost = 'cloud',
    sourceSessionId = null,
    sourceHost = null,
    model = null,
    meta = {},
  } = {}) {
    const db = this.requireDb();
    if (!VALID_OWNER_HOSTS.has(ownerHost)) throw new Error('无效的会话归属主机。');
    assertNoSecretFields(meta, 'session.meta');
    const now = this.clock();
    const safeTitle = this.scrub(String(title || '新云端对话')).trim().slice(0, 120) || '新云端对话';
    const safeMeta = scrubCloudObject(meta, this.secrets());
    return this.inTransaction(() => {
      db.prepare(`
        INSERT INTO cloud_sessions (
          id, title, owner_host, source_session_id, source_host, model,
          status, archived, last_seq, message_count, meta_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'idle', 0, 0, 0, ?, ?, ?)
      `).run(
        id,
        safeTitle,
        ownerHost,
        sourceSessionId ? String(sourceSessionId).slice(0, 128) : null,
        sourceHost && VALID_OWNER_HOSTS.has(sourceHost) ? sourceHost : null,
        model ? String(model).slice(0, 128) : null,
        JSON.stringify(safeMeta),
        now,
        now,
      );
      this.appendEvent({
        scope: 'cloud',
        sessionId: id,
        kind: 'cloud.session.created',
        payload: { id, title: safeTitle, ownerHost, sourceSessionId, sourceHost },
      });
      return this.getSession(id);
    });
  }

  /**
   * Execute a synchronous SQLite write block inside `BEGIN IMMEDIATE ... COMMIT` (re-entrant safe).
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  inTransaction(fn) {
    const db = this.requireDb();
    if (this._inTx) return fn();
    this._inTx = true;
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    } finally {
      this._inTx = false;
    }
  }

  mapSessionRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      ownerHost: row.owner_host,
      sourceSessionId: row.source_session_id ?? null,
      sourceHost: row.source_host ?? null,
      model: row.model ?? null,
      status: row.status,
      archived: Boolean(row.archived),
      lastSeq: row.last_seq,
      messageCount: row.message_count,
      meta: safeJsonParse(row.meta_json, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Retrieve a single cloud session by id.
   * @param {string} sessionId
   */
  getSession(sessionId) {
    const db = this.requireDb();
    const row = db.prepare('SELECT * FROM cloud_sessions WHERE id = ?').get(sessionId);
    return this.mapSessionRow(row);
  }

  /**
   * List cloud sessions ordered by most recently updated.
   * @param {{ includeArchived?: boolean, limit?: number }} [options]
   */
  listSessions({ includeArchived = false, limit = 100 } = {}) {
    const db = this.requireDb();
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    const rows = includeArchived
      ? db.prepare('SELECT * FROM cloud_sessions ORDER BY updated_at DESC LIMIT ?').all(safeLimit)
      : db.prepare('SELECT * FROM cloud_sessions WHERE archived = 0 ORDER BY updated_at DESC LIMIT ?').all(safeLimit);
    return rows.map(r => this.mapSessionRow(r));
  }

  /**
   * Update session fields (`title`, `status`, `model`, `archived`).
   * @param {string} sessionId
   * @param {{ title?: string, status?: string, model?: string | null, archived?: boolean }} patch
   */
  updateSession(sessionId, patch = {}) {
    const db = this.requireDb();
    const current = this.getSession(sessionId);
    if (!current) return null;
    const title = patch.title !== undefined
      ? (this.scrub(String(patch.title)).trim().slice(0, 120) || current.title)
      : current.title;
    const status = patch.status !== undefined ? String(patch.status).slice(0, 32) : current.status;
    const model = patch.model !== undefined ? (patch.model ? String(patch.model).slice(0, 128) : null) : current.model;
    const archived = patch.archived !== undefined ? (patch.archived ? 1 : 0) : (current.archived ? 1 : 0);
    const now = this.clock();
    db.prepare(`
      UPDATE cloud_sessions
      SET title = ?, status = ?, model = ?, archived = ?, updated_at = ?
      WHERE id = ?
    `).run(title, status, model, archived, now, sessionId);
    return this.getSession(sessionId);
  }

  // ---- Messages ----

  /**
   * Append a message to a cloud session atomically updating message_count and last_seq.
   * @param {string} sessionId
   * @param {{ id?: string, role: string, kind?: string, content: string, meta?: object }} message
   */
  appendMessage(sessionId, { id = `msg-${randomUUID().slice(0, 12)}`, role, kind = 'message', content = '', meta = {} }) {
    const db = this.requireDb();
    if (!VALID_ROLES.has(role)) throw new Error('无效的消息角色。');
    assertNoSecretFields(meta, 'message.meta');
    const now = this.clock();
    const safeContent = this.scrub(String(content ?? ''));
    const safeMeta = scrubCloudObject(meta, this.secrets());
    return this.inTransaction(() => {
      const session = this.getSession(sessionId);
      if (!session) throw new Error('云端会话不存在。');
      const nextSeq = (db.prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM cloud_messages WHERE session_id = ?').get(sessionId)?.maxSeq ?? 0) + 1;
      db.prepare(`
        INSERT INTO cloud_messages (id, session_id, seq, role, kind, content, meta_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, sessionId, nextSeq, role, String(kind).slice(0, 32), safeContent, JSON.stringify(safeMeta), now);
      const event = this.appendEvent({
        scope: 'cloud',
        sessionId,
        kind: 'cloud.message.appended',
        payload: { id, sessionId, messageSeq: nextSeq, role, kind, content: safeContent },
      });
      db.prepare(`
        UPDATE cloud_sessions
        SET message_count = message_count + 1, last_seq = ?, updated_at = ?
        WHERE id = ?
      `).run(event.seq, now, sessionId);
      return {
        id,
        sessionId,
        seq: nextSeq,
        eventSeq: event.seq,
        role,
        kind,
        content: safeContent,
        meta: safeMeta,
        createdAt: now,
      };
    });
  }

  mapMessageRow(row) {
    return {
      id: row.id,
      sessionId: row.session_id,
      seq: row.seq,
      role: row.role,
      kind: row.kind,
      content: row.content,
      meta: safeJsonParse(row.meta_json, {}),
      createdAt: row.created_at,
    };
  }

  /**
   * Count total persisted messages for a cloud session.
   * @param {string} sessionId
   * @returns {number}
   */
  countMessages(sessionId) {
    const db = this.requireDb();
    return Number(db.prepare('SELECT COUNT(*) AS cnt FROM cloud_messages WHERE session_id = ?').get(sessionId)?.cnt ?? 0);
  }

  /**
   * List messages belonging to a cloud session in ascending sequence order.
   * @param {string} sessionId
   * @param {{ limit?: number }} [options]
   */
  listMessages(sessionId, { limit = 500 } = {}) {
    const db = this.requireDb();
    const safeLimit = Math.max(1, Math.min(2000, Number(limit) || 500));
    const rows = db.prepare(`
      SELECT * FROM cloud_messages
      WHERE session_id = ?
      ORDER BY seq ASC
      LIMIT ?
    `).all(sessionId, safeLimit);
    return rows.map(row => this.mapMessageRow(row));
  }

  /**
   * List the most recent `limit` messages for a cloud session in ascending sequence order.
   * Prevents sessions with >500 messages from dropping newest turns.
   * @param {string} sessionId
   * @param {{ limit?: number }} [options]
   */
  listRecentMessages(sessionId, { limit = 200 } = {}) {
    const db = this.requireDb();
    const safeLimit = Math.max(1, Math.min(2000, Number(limit) || 200));
    const rows = db.prepare(`
      SELECT * FROM cloud_messages
      WHERE session_id = ?
      ORDER BY seq DESC
      LIMIT ?
    `).all(sessionId, safeLimit);
    return rows.reverse().map(row => this.mapMessageRow(row));
  }

  // ---- Events (monotonic seq for reconnect delta replay) ----

  /**
   * Append a monotonic event to `cloud_events` and return the saved event record.
   * @param {{ scope?: 'cloud' | 'pc' | 'gateway', sessionId?: string | null, kind: string, payload?: object }} input
   */
  appendEvent({ scope = 'cloud', sessionId = null, kind, payload = {} }) {
    const db = this.requireDb();
    assertNoSecretFields(payload, 'event.payload');
    const now = this.clock();
    const safePayload = scrubCloudObject(payload, this.secrets());
    const info = db.prepare(`
      INSERT INTO cloud_events (scope, session_id, kind, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      String(scope || 'cloud').slice(0, 32),
      sessionId ? String(sessionId).slice(0, 128) : null,
      String(kind || 'event').slice(0, 64),
      JSON.stringify(safePayload),
      now,
    );
    const seq = Number(info.lastInsertRowid);
    // Keep table bounded to prevent unbounded growth on small VPS disks.
    if (seq % 200 === 0) {
      db.prepare('DELETE FROM cloud_events WHERE seq < ?').run(Math.max(1, seq - MAX_CLOUD_EVENTS));
    }
    return {
      seq,
      scope,
      sessionId: sessionId ?? null,
      kind,
      payload: safePayload,
      createdAt: now,
    };
  }

  /**
   * Query events strictly after `afterSeq`, optionally filtered by `sessionId` and/or `scope`.
   * @param {{ afterSeq?: number, sessionId?: string | null, scope?: string | null, limit?: number }} [options]
   */
  eventsSince({ afterSeq = 0, sessionId = null, scope = null, limit = 200 } = {}) {
    const db = this.requireDb();
    const safeAfter = Number.isFinite(Number(afterSeq)) ? Math.max(0, Math.floor(Number(afterSeq))) : 0;
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
    const clauses = ['seq > ?'];
    const args = [safeAfter];
    if (sessionId) {
      clauses.push('session_id = ?');
      args.push(sessionId);
    }
    if (scope) {
      clauses.push('scope = ?');
      args.push(scope);
    }
    args.push(safeLimit);
    const rows = db.prepare(`
      SELECT * FROM cloud_events
      WHERE ${clauses.join(' AND ')}
      ORDER BY seq ASC
      LIMIT ?
    `).all(...args);
    return rows.map(row => ({
      seq: row.seq,
      scope: row.scope,
      sessionId: row.session_id ?? null,
      kind: row.kind,
      payload: safeJsonParse(row.payload_json, {}),
      createdAt: row.created_at,
    }));
  }

  /**
   * Return the latest monotonic event sequence number (0 if empty).
   * @returns {number}
   */
  latestEventSeq() {
    const db = this.requireDb();
    return Number(db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM cloud_events').get()?.seq ?? 0);
  }

  /**
   * Return the earliest retained event sequence number (0 if empty).
   * @returns {number}
   */
  earliestEventSeq() {
    const db = this.requireDb();
    return Number(db.prepare('SELECT COALESCE(MIN(seq), 0) AS seq FROM cloud_events').get()?.seq ?? 0);
  }

  // ---- Schedules (24h autonomous jobs, NEVER silently skipped when overdue) ----

  mapScheduleRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      prompt: row.prompt,
      schedule: { kind: row.schedule_kind, ...safeJsonParse(row.schedule_spec_json, {}) },
      sessionId: row.session_id ?? null,
      model: row.model ?? null,
      enabled: Boolean(row.enabled),
      nextRunAt: row.next_run_at ?? null,
      lastRunAt: row.last_run_at ?? null,
      lastStatus: row.last_status ?? null,
      lastResult: row.last_result ?? null,
      runCount: row.run_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Create or update a 24h cloud scheduled job.
   * @param {{ id?: string, name: string, prompt: string, schedule: object, sessionId?: string | null, model?: string | null, enabled?: boolean, nextRunAt?: number | null }} input
   */
  saveSchedule({
    id = `sched-${randomUUID().slice(0, 10)}`,
    name,
    prompt,
    schedule,
    sessionId = null,
    model = null,
    enabled = true,
    nextRunAt = undefined,
  }) {
    const db = this.requireDb();
    const safeName = this.scrub(String(name ?? '')).trim().slice(0, 100);
    const safePrompt = this.scrub(String(prompt ?? '')).trim().slice(0, 16_000);
    if (!safeName || !safePrompt) throw new Error('定时任务名称与指令不能为空。');
    if (sessionId) {
      if (typeof sessionId !== 'string' || !this.getSession(sessionId)) {
        throw new Error('定时任务绑定的云端会话不存在。');
      }
    }
    const { kind, spec } = normalizeScheduleSpec(schedule);
    const now = this.clock();
    const computedNext = enabled
      ? (Number.isSafeInteger(nextRunAt) ? nextRunAt : computeNextScheduleRun(kind, spec, now))
      : null;
    const existing = this.getSchedule(id);
    if (existing) {
      db.prepare(`
        UPDATE cloud_schedules
        SET name = ?, prompt = ?, schedule_kind = ?, schedule_spec_json = ?,
            session_id = ?, model = ?, enabled = ?, next_run_at = ?, updated_at = ?
        WHERE id = ?
      `).run(
        safeName,
        safePrompt,
        kind,
        JSON.stringify(spec),
        sessionId || null,
        model ? String(model).slice(0, 128) : null,
        enabled ? 1 : 0,
        computedNext,
        now,
        id,
      );
    } else {
      db.prepare(`
        INSERT INTO cloud_schedules (
          id, name, prompt, schedule_kind, schedule_spec_json, session_id, model,
          enabled, next_run_at, last_run_at, last_status, last_result, run_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, ?)
      `).run(
        id,
        safeName,
        safePrompt,
        kind,
        JSON.stringify(spec),
        sessionId || null,
        model ? String(model).slice(0, 128) : null,
        enabled ? 1 : 0,
        computedNext,
        now,
        now,
      );
    }
    return this.getSchedule(id);
  }

  getSchedule(id) {
    const db = this.requireDb();
    return this.mapScheduleRow(db.prepare('SELECT * FROM cloud_schedules WHERE id = ?').get(id));
  }

  listSchedules() {
    const db = this.requireDb();
    return db.prepare('SELECT * FROM cloud_schedules ORDER BY created_at DESC').all().map(r => this.mapScheduleRow(r));
  }

  deleteSchedule(id) {
    const db = this.requireDb();
    const res = db.prepare('DELETE FROM cloud_schedules WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  /**
   * Claim ALL enabled schedules where `next_run_at <= now` (NEVER silently skips overdue jobs!).
   * Advances `next_run_at` strictly past `now` (or disables `once` jobs) atomically to prevent double-firing.
   * @param {number} [now]
   */
  claimDueSchedules(now = this.clock()) {
    const db = this.requireDb();
    const claimed = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      const dueRows = db.prepare(`
        SELECT * FROM cloud_schedules
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
          AND (last_status IS NULL OR last_status != 'running')
        ORDER BY next_run_at ASC
      `).all(now);
      for (const row of dueRows) {
        const spec = safeJsonParse(row.schedule_spec_json, {});
        const nextRunAt = row.schedule_kind === 'once' ? null : computeNextScheduleRun(row.schedule_kind, spec, now);
        const nextEnabled = row.schedule_kind === 'once' ? 0 : row.enabled;
        db.prepare(`
          UPDATE cloud_schedules
          SET next_run_at = ?, enabled = ?, last_status = 'running', updated_at = ?
          WHERE id = ?
        `).run(nextRunAt, nextEnabled, now, row.id);
        claimed.push({
          ...this.mapScheduleRow(row),
          dueAt: row.next_run_at,
          overdueMs: Math.max(0, now - Number(row.next_run_at)),
          nextRunAt,
        });
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return claimed;
  }

  /**
   * Record the completion result of a claimed schedule run.
   * @param {string} id
   * @param {{ status: string, result?: string, sessionId?: string | null }} outcome
   */
  finishScheduleRun(id, { status, result = '', sessionId = undefined }) {
    const db = this.requireDb();
    const now = this.clock();
    const safeResult = this.scrub(String(result ?? '')).slice(0, 4000);
    return this.inTransaction(() => {
      if (sessionId !== undefined) {
        db.prepare(`
          UPDATE cloud_schedules
          SET last_run_at = ?, last_status = ?, last_result = ?, session_id = ?, run_count = run_count + 1, updated_at = ?
          WHERE id = ?
        `).run(now, String(status).slice(0, 32), safeResult, sessionId || null, now, id);
      } else {
        db.prepare(`
          UPDATE cloud_schedules
          SET last_run_at = ?, last_status = ?, last_result = ?, run_count = run_count + 1, updated_at = ?
          WHERE id = ?
        `).run(now, String(status).slice(0, 32), safeResult, now, id);
      }
      this.appendEvent({
        scope: 'cloud',
        sessionId: sessionId ?? null,
        kind: 'cloud.schedule.executed',
        payload: { scheduleId: id, status, resultPreview: safeResult.slice(0, 240) },
      });
      return this.getSchedule(id);
    });
  }

  // ---- PC Wait Queue (persisted across restarts; zero raw prompts/paths; NEVER auto-replayed) ----

  /**
   * Enqueue a non-sensitive waiting-for-PC marker when the PC node is offline.
   * @param {{ id?: string, permission?: string, summary?: string }} [input]
   */
  addWaitingTask({ id = randomUUID().slice(0, 8), permission = 'project', summary = '' } = {}) {
    const db = this.requireDb();
    const now = this.clock();
    const safePerm = permission === 'read-only' ? 'read-only' : 'project';
    const safeSummary = this.scrub(String(summary ?? '')).slice(0, 80);
    db.prepare(`
      INSERT INTO pc_wait_queue (id, permission, status, summary, created_at, updated_at)
      VALUES (?, ?, 'waiting_for_pc', ?, ?, ?)
    `).run(id, safePerm, safeSummary, now, now);
    // Keep queue bounded.
    db.prepare(`
      DELETE FROM pc_wait_queue
      WHERE id NOT IN (SELECT id FROM pc_wait_queue ORDER BY created_at DESC LIMIT ?)
    `).run(MAX_PC_WAIT_QUEUE);
    return {
      id,
      createdAt: new Date(now).toISOString(),
      permission: safePerm,
      status: 'waiting_for_pc',
      ...(safeSummary ? { summary: safeSummary } : {}),
    };
  }

  /**
   * List persisted waiting-for-PC items (compatible with Batch 3 `waitingTasks` shape).
   * @param {number} [limit]
   */
  listWaitingTasks(limit = 30) {
    const db = this.requireDb();
    const safeLimit = Math.max(1, Math.min(MAX_PC_WAIT_QUEUE, Number(limit) || 30));
    const rows = db.prepare(`
      SELECT * FROM pc_wait_queue
      WHERE status = 'waiting_for_pc'
      ORDER BY created_at DESC
      LIMIT ?
    `).all(safeLimit);
    return rows.map(row => ({
      id: row.id,
      createdAt: new Date(row.created_at).toISOString(),
      permission: row.permission,
      status: row.status,
      ...(row.summary ? { summary: row.summary } : {}),
    }));
  }

  dismissWaitingTask(id) {
    const db = this.requireDb();
    const now = this.clock();
    const res = db.prepare("UPDATE pc_wait_queue SET status = 'dismissed', updated_at = ? WHERE id = ?").run(now, id);
    return Number(res.changes) > 0;
  }

  // ---- Daily Budget / Rate Limit (persistent across restarts) ----

  /**
   * Read daily call & token usage for the given date key.
   * @param {string} [dateKey]
   */
  getDailyUsage(dateKey = localDateKey(this.clock())) {
    const db = this.requireDb();
    const row = db.prepare('SELECT * FROM cloud_daily_usage WHERE date_key = ?').get(dateKey);
    return {
      dateKey,
      callCount: Number(row?.call_count ?? 0),
      inputTokens: Number(row?.input_tokens ?? 0),
      outputTokens: Number(row?.output_tokens ?? 0),
    };
  }

  /**
   * Atomically reserve 1 daily cloud LLM call if under `dailyLimit`.
   * @param {number} dailyLimit
   * @param {string} [dateKey]
   * @returns {{ allowed: boolean, callCount: number, dailyLimit: number, remaining: number, dateKey: string }}
   */
  reserveDailyCall(dailyLimit, dateKey = localDateKey(this.clock())) {
    const db = this.requireDb();
    const limit = Math.max(0, Math.floor(Number(dailyLimit) || 0));
    const now = this.clock();
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT call_count FROM cloud_daily_usage WHERE date_key = ?').get(dateKey);
      const current = Number(row?.call_count ?? 0);
      if (current >= limit) {
        db.exec('COMMIT');
        return { allowed: false, callCount: current, dailyLimit: limit, remaining: 0, dateKey };
      }
      const next = current + 1;
      db.prepare(`
        INSERT INTO cloud_daily_usage (date_key, call_count, input_tokens, output_tokens, updated_at)
        VALUES (?, 1, 0, 0, ?)
        ON CONFLICT(date_key) DO UPDATE SET call_count = call_count + 1, updated_at = excluded.updated_at
      `).run(dateKey, now);
      db.exec('COMMIT');
      return { allowed: true, callCount: next, dailyLimit: limit, remaining: Math.max(0, limit - next), dateKey };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  /**
   * Refund a reserved daily call when an upstream error occurred before completion.
   * @param {string} [dateKey]
   */
  refundDailyCall(dateKey = localDateKey(this.clock())) {
    const db = this.requireDb();
    const now = this.clock();
    db.prepare(`
      UPDATE cloud_daily_usage
      SET call_count = CASE WHEN call_count > 0 THEN call_count - 1 ELSE 0 END, updated_at = ?
      WHERE date_key = ?
    `).run(now, dateKey);
  }

  /**
   * Record token counts for an executed cloud LLM call.
   * @param {{ inputTokens?: number, outputTokens?: number }} usage
   * @param {string} [dateKey]
   */
  recordTokenUsage({ inputTokens = 0, outputTokens = 0 } = {}, dateKey = localDateKey(this.clock())) {
    const db = this.requireDb();
    const inTok = Number.isSafeInteger(inputTokens) && inputTokens > 0 ? inputTokens : 0;
    const outTok = Number.isSafeInteger(outputTokens) && outputTokens > 0 ? outputTokens : 0;
    if (!inTok && !outTok) return;
    const now = this.clock();
    db.prepare(`
      INSERT INTO cloud_daily_usage (date_key, call_count, input_tokens, output_tokens, updated_at)
      VALUES (?, 0, ?, ?, ?)
      ON CONFLICT(date_key) DO UPDATE SET
        input_tokens = input_tokens + excluded.input_tokens,
        output_tokens = output_tokens + excluded.output_tokens,
        updated_at = excluded.updated_at
    `).run(dateKey, inTok, outTok, now);
  }

  // ---- Copy-Snapshot Export / Import (strictly single-owner, NEVER dual-DB auto-merge) ----

  /**
   * Export a cloud session as a portable single-owner snapshot payload, keeping the latest messages.
   * @param {string} sessionId
   * @param {{ maxMessages?: number }} [options]
   */
  exportSessionSnapshot(sessionId, { maxMessages = 200 } = {}) {
    const session = this.getSession(sessionId);
    if (!session) return null;
    const cap = Math.max(1, Math.min(500, Number(maxMessages) || 200));
    const originalCount = this.countMessages(sessionId);
    const messages = this.listRecentMessages(sessionId, { limit: cap });
    return {
      schema: 'thecode.session-snapshot.v1',
      exportedAt: new Date(this.clock()).toISOString(),
      sourceHost: session.ownerHost,
      sourceSessionId: session.id,
      title: session.title,
      model: session.model,
      truncated: originalCount > messages.length,
      originalCount,
      exportedCount: messages.length,
      messages: messages.map(m => ({
        role: m.role,
        kind: m.kind,
        content: m.content,
        createdAt: m.createdAt,
      })),
    };
  }

  /**
   * Import a snapshot (e.g. copied from PC) into a brand new cloud-owned session (`ownerHost: 'cloud'`).
   * Strictly single-owner: never merges back into or overwrites the source session. Preserves newest messages when capped.
   * @param {{ title?: string, sourceSessionId?: string | null, sourceHost?: 'pc' | 'cloud', model?: string | null, messages?: Array<{ role: string, content: string, kind?: string }> }} snapshot
   * @param {{ maxMessages?: number }} [options]
   */
  importSessionSnapshotToCloud(snapshot, { maxMessages = 500 } = {}) {
    if (!snapshot || typeof snapshot !== 'object') throw new Error('无效的会话快照载荷。');
    const sourceHost = snapshot.sourceHost === 'pc' ? 'pc' : 'cloud';
    const baseTitle = typeof snapshot.title === 'string' && snapshot.title.trim() ? snapshot.title.trim() : '导入的会话';
    const title = baseTitle.includes('（云端副本）') ? baseTitle : `${baseTitle}（云端副本）`;
    const cap = Math.max(1, Math.min(500, Number(maxMessages) || 500));
    const allMsgs = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    const rawMsgs = allMsgs.length > cap ? allMsgs.slice(-cap) : allMsgs;
    const truncated = allMsgs.length > rawMsgs.length;
    return this.inTransaction(() => {
      const created = this.createSession({
        title,
        ownerHost: 'cloud',
        sourceSessionId: typeof snapshot.sourceSessionId === 'string' ? snapshot.sourceSessionId : null,
        sourceHost,
        model: typeof snapshot.model === 'string' ? snapshot.model : null,
        meta: { copiedFrom: sourceHost, copiedAt: new Date(this.clock()).toISOString(), truncated },
      });
      for (const msg of rawMsgs) {
        if (!msg || typeof msg !== 'object') continue;
        const role = VALID_ROLES.has(msg.role) ? msg.role : 'user';
        const content = typeof msg.content === 'string' ? msg.content : String(msg.text ?? '');
        if (!content.trim()) continue;
        this.appendMessage(created.id, { role, kind: msg.kind || 'message', content });
      }
      const importedMessages = this.listRecentMessages(created.id, { limit: cap });
      return {
        session: this.getSession(created.id),
        messages: importedMessages,
        truncated,
        originalCount: allMsgs.length,
        exportedCount: importedMessages.length,
      };
    });
  }

  /**
   * Checkpoint WAL and close the database cleanly.
   */
  close() {
    if (!this.db || this.closed) return;
    this.closed = true;
    try {
      if (this.dbPath !== ':memory:') {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      }
    } catch { /* ignore */ }
    try {
      this.db.close();
    } catch { /* ignore */ }
    this.db = null;
  }
}
