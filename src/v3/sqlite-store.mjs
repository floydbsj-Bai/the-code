/**
 * Single-writer native `node:sqlite` primary database for The Code V3.
 *
 * Guarantees:
 * - Native Node 24 / Electron 44 `node:sqlite` (zero native ABI addons).
 * - WAL mode with startup, write-threshold, and close automatic checkpoint/shrink.
 * - Append-only monotonic `events` ledger + current-state projection tables
 *   (`providers`, `workspaces`, `sessions`, `turns`, `messages`, `queue_jobs`, `approvals`).
 * - 300ms streaming delta batching (immediate flush on turn boundaries, approvals, reads, close).
 * - Automatic external blob offloading for payloads > 64 KiB (`<dataRoot>/blobs/`).
 * - Full-history 1-char / 2-char Chinese & English FTS5 search (`contentless_delete=1`).
 * - Daily rolling backups (`VACUUM INTO`, 7-day retention) + pre-migration automatic backups.
 * - Strict zero-secret storage: never persists raw API keys or tokens; scrubs secrets on write.
 */
import fs from 'node:fs/promises';
import { existsSync, mkdirSync, writeFileSync, readFileSync, renameSync, lstatSync, statSync, rmSync, realpathSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { redact, sanitizeProviderConfig } from './provider-policy.mjs';
import { assertNoLinks, safeDirectory } from '../profile-store.mjs';
import { tokenizeCjkUni, tokenizeCjkBi, buildFtsQuery, buildSearchSnippet, normalizeSearchQuery, escapeLikePattern } from './cjk-search.mjs';

export { sanitizeProviderConfig };

export const SQLITE_DB_FILE = 'thecode.sqlite';
export const SQLITE_APPLICATION_ID = 0x54434433; // 'TCD3'
export const SQLITE_SCHEMA_VERSION = 3;
export const BLOB_THRESHOLD_BYTES = 64 * 1024;
export const DEFAULT_DELTA_FLUSH_MS = 300;
export const DEFAULT_WAL_CHECKPOINT_BYTES = 16 * 1024 * 1024;
export const DAILY_BACKUP_RETENTION = 7;

const FORBIDDEN_SECRET_KEYS = new Set([
  'apiKey', 'api_key', 'secret', 'password', 'passwd', 'accessToken', 'access_token',
  'refreshToken', 'refresh_token', 'privateKey', 'private_key', 'bearerToken', 'nodeToken',
  'authToken', 'remoteToken', 'cloudToken',
]);

/**
 * Scrub known secrets and common credential token shapes before storing text.
 * @param {string} value
 * @param {string[]} [secrets]
 * @returns {string}
 */
export function scrubStoredText(value, secrets = []) {
  if (typeof value !== 'string' || !value) return '';
  return redact(value, secrets)
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|bearer|authorization)\s*["']?\s*[:=]\s*["']?(?:Bearer\s+)?)[^\s"'\\,;]+/gi, '$1[已隐藏密钥]')
    .replace(/\b(?:sk-proj-|sk-ant-|sk-|rk-|ghp_|github_pat_|xox[baprs]-|tc_loc_|AKIA)[A-Za-z0-9_-]{8,}/g, '[已隐藏密钥]');
}

/**
 * Recursively scrub every string leaf inside nested objects and arrays, dropping forbidden secret keys.
 * @param {any} value
 * @param {string[]} [secrets]
 * @param {number} [depth]
 * @returns {any}
 */
export function scrubDeep(value, secrets = [], depth = 0) {
  if (value == null) return value;
  if (depth > 16) return '[嵌套过深已折叠]';
  if (typeof value === 'string') return scrubStoredText(value, secrets);
  if (Array.isArray(value)) return value.map(item => scrubDeep(item, secrets, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_SECRET_KEYS.has(k)) {
        out[k] = '[已隐藏密钥]';
      } else {
        out[k] = scrubDeep(v, secrets, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function assertNoSecretFields(obj, label = 'record', depth = 0) {
  if (depth > 16 || !obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      assertNoSecretFields(obj[i], `${label}[${i}]`, depth + 1);
    }
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_SECRET_KEYS.has(k) && typeof v === 'string' && v.trim()) {
      throw new Error(`数据库严禁写入明文密钥字段（${label}.${k}），请使用系统凭据保险箱。`);
    }
    if (v && typeof v === 'object') assertNoSecretFields(v, `${label}.${k}`, depth + 1);
  }
}

function containsRealPath(parentReal, childReal) {
  const rel = path.relative(parentReal, childReal);
  return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

function localDateStamp(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

const SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'openai-responses',
  base_url TEXT NOT NULL,
  wire_api TEXT NOT NULL DEFAULT 'responses',
  default_model TEXT,
  credential_ref TEXT,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  icon TEXT,
  color TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  worktree_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  provider_id TEXT REFERENCES providers(id) ON DELETE SET NULL,
  engine_kind TEXT NOT NULL DEFAULT 'codex',
  external_thread_id TEXT,
  legacy_profile_id TEXT,
  title TEXT NOT NULL DEFAULT '新对话',
  title_locked INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  reasoning_effort TEXT,
  permission_mode TEXT NOT NULL DEFAULT 'project',
  owner_host TEXT NOT NULL DEFAULT 'local',
  status TEXT NOT NULL DEFAULT 'idle',
  active_turn_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  last_seq INTEGER NOT NULL DEFAULT 0,
  source_meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(pinned DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_legacy ON sessions(legacy_profile_id, external_thread_id);

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  client_request_id TEXT,
  engine_turn_id TEXT,
  status TEXT NOT NULL,
  model TEXT,
  reasoning_effort TEXT,
  permission_mode TEXT,
  permission_origin TEXT NOT NULL DEFAULT 'local',
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  error_text TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_turns_client_request ON turns(client_request_id);

CREATE TABLE IF NOT EXISTS request_receipts (
  request_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  turn_id TEXT,
  job_id TEXT,
  status TEXT NOT NULL,
  result_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id TEXT,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT,
  text TEXT NOT NULL DEFAULT '',
  blob_sha256 TEXT,
  blob_bytes INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, seq);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  uni,
  bi,
  content='',
  contentless_delete=1,
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT,
  turn_id TEXT,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, seq);

CREATE TABLE IF NOT EXISTS queue_jobs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'send',
  status TEXT NOT NULL DEFAULT 'queued',
  origin TEXT NOT NULL DEFAULT 'local',
  workspace_id TEXT,
  provider_id TEXT,
  config_generation INTEGER,
  permission_mode TEXT,
  model TEXT,
  reasoning_effort TEXT,
  payload_json TEXT NOT NULL,
  position INTEGER NOT NULL,
  error_text TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_queue_jobs_session ON queue_jobs(session_id, status, position);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id TEXT,
  method TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  local_only INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  resolved_by TEXT,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_approvals_pending ON approvals(status, session_id);

CREATE TABLE IF NOT EXISTS import_receipts (
  source_key TEXT PRIMARY KEY,
  source_sha256 TEXT NOT NULL,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  warnings_json TEXT NOT NULL DEFAULT '[]',
  imported_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS app_kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export class SqliteStore {
  /** @type {Set<SqliteStore>} Track active store handles for deterministic cleanup under test roots. */
  static _openInstances = new Set();

  /**
   * Close all active SqliteStore instances located inside `dir` (prevents Windows EBUSY on temp dir removal).
   * @param {string} dir
   */
  static closeAllUnder(dir) {
    if (typeof dir !== 'string' || !dir) return;
    const base = path.resolve(dir);
    for (const store of [...SqliteStore._openInstances]) {
      const rel = path.relative(base, store.dataRoot);
      if (!rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`))) {
        store.close();
      }
    }
  }

  /**
   * @param {string} dataRoot
   * @param {{
   *   deltaFlushMs?: number,
   *   walCheckpointBytes?: number,
   *   blobThresholdBytes?: number,
   *   enableDailyBackup?: boolean,
   *   knownSecrets?: () => string[],
   *   onFlushError?: (err: Error) => void,
   * }} [options]
   */
  constructor(dataRoot, options = {}) {
    if (typeof dataRoot !== 'string' || !path.isAbsolute(dataRoot)) {
      throw new Error('数据库目录必须是绝对路径。');
    }
    this.dataRoot = path.resolve(dataRoot);
    this.dbPath = path.join(this.dataRoot, SQLITE_DB_FILE);
    this.blobsDir = path.join(this.dataRoot, 'blobs');
    this.backupsDir = path.join(this.dataRoot, 'backups');
    this.realBlobsDir = null;
    this.deltaFlushMs = options.deltaFlushMs ?? DEFAULT_DELTA_FLUSH_MS;
    this.walCheckpointBytes = options.walCheckpointBytes ?? DEFAULT_WAL_CHECKPOINT_BYTES;
    this.blobThresholdBytes = options.blobThresholdBytes ?? BLOB_THRESHOLD_BYTES;
    this.enableDailyBackup = options.enableDailyBackup ?? true;
    this.knownSecrets = typeof options.knownSecrets === 'function' ? options.knownSecrets : () => [];
    this.onFlushError = typeof options.onFlushError === 'function' ? options.onFlushError : () => {};

    this.db = null;
    this.stmts = null;
    this.closed = false;
    this.writeCount = 0;
    this.txDepth = 0;
    this.savepointSeq = 0;
    this.pendingDeltas = new Map();
    this.deltaTimer = null;
    this.lastFlushError = null;
    this.lastBackupDate = null;
  }

  /**
   * Open the single-writer SQLite database, run schema migrations with pre-migration backup,
   * shrink WAL on startup, and ensure today's rolling backup exists.
   * @returns {Promise<SqliteStore>}
   */
  async init() {
    await safeDirectory(this.dataRoot);
    await safeDirectory(this.blobsDir);
    await safeDirectory(this.backupsDir);
    await assertNoLinks(this.dbPath);
    this.realBlobsDir = realpathSync(this.blobsDir);

    const existedBeforeOpen = existsSync(this.dbPath);
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA trusted_schema = OFF;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA temp_store = MEMORY;');
    this.db.exec('PRAGMA cache_size = -16384;');

    const appId = Number(this.db.prepare('PRAGMA application_id').get().application_id ?? 0);
    const currentVersion = Number(this.db.prepare('PRAGMA user_version').get().user_version ?? 0);

    if (existedBeforeOpen && appId !== 0 && appId !== SQLITE_APPLICATION_ID) {
      this.db.close();
      this.db = null;
      throw new Error('数据库文件归属标识不符，已拒绝覆盖，请保留现场检查。');
    }
    if (currentVersion > SQLITE_SCHEMA_VERSION) {
      this.db.close();
      this.db = null;
      throw new Error(`数据库版本（v${currentVersion}）高于当前程序支持版本（v${SQLITE_SCHEMA_VERSION}），已拒绝降级打开。`);
    }

    if (currentVersion < SQLITE_SCHEMA_VERSION) {
      if (existedBeforeOpen && currentVersion > 0) {
        this.createBackupSync(`pre-migrate-v${currentVersion}-to-v${SQLITE_SCHEMA_VERSION}-${Date.now()}.sqlite`);
      }
      this.db.exec('BEGIN');
      try {
        this.db.exec(SCHEMA_V1_SQL);
        // Additive V1 -> V2 columns for already-created V1 databases
        const jobCols = new Set(this.db.prepare('PRAGMA table_info(queue_jobs)').all().map(c => c.name));
        if (!jobCols.has('workspace_id')) this.db.exec('ALTER TABLE queue_jobs ADD COLUMN workspace_id TEXT;');
        if (!jobCols.has('provider_id')) this.db.exec('ALTER TABLE queue_jobs ADD COLUMN provider_id TEXT;');
        if (!jobCols.has('config_generation')) this.db.exec('ALTER TABLE queue_jobs ADD COLUMN config_generation INTEGER;');
        // Additive V2 -> V3 key-value settings table
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS app_kv (
            key TEXT PRIMARY KEY,
            value_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
        `);
        this.db.exec(`PRAGMA application_id = ${SQLITE_APPLICATION_ID};`);
        this.db.exec(`PRAGMA user_version = ${SQLITE_SCHEMA_VERSION};`);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    // Idempotent additive table for LocalBridge durable jobs (preserves SQLITE_SCHEMA_VERSION === 3).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bridge_jobs (
        job_id TEXT PRIMARY KEY,
        owner_token_id TEXT NOT NULL,
        status TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'readonly',
        model TEXT NOT NULL,
        reasoning_effort TEXT,
        params_json TEXT NOT NULL DEFAULT '{}',
        partial_text TEXT NOT NULL DEFAULT '',
        partial_blob_sha256 TEXT,
        partial_bytes INTEGER NOT NULL DEFAULT 0,
        final_text TEXT NOT NULL DEFAULT '',
        final_blob_sha256 TEXT,
        final_bytes INTEGER NOT NULL DEFAULT 0,
        truncated INTEGER NOT NULL DEFAULT 0,
        usage_json TEXT NOT NULL DEFAULT '{}',
        error_json TEXT,
        retry_history_json TEXT NOT NULL DEFAULT '[]',
        continuation_id TEXT,
        parent_job_id TEXT,
        upstream_response_id TEXT,
        last_sequence_number INTEGER,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_bridge_jobs_owner_updated ON bridge_jobs(owner_token_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bridge_jobs_status ON bridge_jobs(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bridge_jobs_continuation ON bridge_jobs(continuation_id);
    `);

    // Idempotent additive table for pre-compaction thread checkpoints (preserves SQLITE_SCHEMA_VERSION === 3).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS thread_checkpoints (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        session_id TEXT,
        trigger TEXT NOT NULL DEFAULT 'compact',
        goal TEXT NOT NULL DEFAULT '',
        latest_request TEXT NOT NULL DEFAULT '',
        constraints_json TEXT NOT NULL DEFAULT '[]',
        files_json TEXT NOT NULL DEFAULT '[]',
        todo_json TEXT NOT NULL DEFAULT '[]',
        item_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_thread_checkpoints_thread ON thread_checkpoints(thread_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_thread_checkpoints_session ON thread_checkpoints(session_id, created_at DESC);
    `);

    this.prepareStatements();
    // Backfill full-blob FTS5 entries when upgrading from V1 (which only indexed 64 KiB previews)
    if (existedBeforeOpen && currentVersion === 1) {
      const blobRows = this.db.prepare("SELECT rowid, text, blob_sha256, meta_json FROM messages WHERE blob_sha256 IS NOT NULL OR meta_json LIKE '%outputBlobSha256%'").all();
      if (blobRows.length) {
        this.withSavepoint(() => {
          for (const row of blobRows) {
            const meta = safeJsonParse(row.meta_json, {});
            const fullText = row.blob_sha256 ? (this.readBlobSync(row.blob_sha256) ?? row.text) : row.text;
            const fullOutput = meta.outputBlobSha256 ? (this.readBlobSync(meta.outputBlobSha256) ?? meta.output ?? '') : meta.output;
            const searchable = this.buildSearchableContent(fullText, meta, fullOutput);
            this.stmts.deleteFtsRow.run(row.rowid);
            if (searchable) this.stmts.insertFts.run(row.rowid, tokenizeCjkUni(searchable), tokenizeCjkBi(searchable));
          }
        });
      }
    }
    this.checkpoint('TRUNCATE');
    if (this.enableDailyBackup) {
      await this.ensureDailyBackup();
    }
    this.closed = false;
    SqliteStore._openInstances.add(this);
    return this;
  }

  /**
   * Run `fn` inside a SQLite savepoint (nestable atomicity without nested BEGIN errors).
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  withSavepoint(fn) {
    this.requireOpen();
    const sp = `sp_${++this.savepointSeq}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    this.txDepth++;
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch { /* ignore rollback error */ }
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  prepareStatements() {
    const db = this.db;
    this.stmts = {
      upsertProvider: db.prepare(`
        INSERT INTO providers(id, name, kind, base_url, wire_api, default_model, credential_ref, config_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name=excluded.name, kind=excluded.kind, base_url=excluded.base_url,
          wire_api=excluded.wire_api, default_model=excluded.default_model,
          credential_ref=excluded.credential_ref, config_json=excluded.config_json,
          updated_at=excluded.updated_at
      `),
      getProvider: db.prepare('SELECT * FROM providers WHERE id = ?'),
      listProviders: db.prepare('SELECT * FROM providers ORDER BY updated_at DESC, id ASC'),
      deleteProvider: db.prepare('DELETE FROM providers WHERE id = ?'),

      upsertWorkspace: db.prepare(`
        INSERT INTO workspaces(id, name, path, icon, color, pinned, worktree_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name=excluded.name, path=excluded.path, icon=excluded.icon, color=excluded.color,
          pinned=excluded.pinned, worktree_json=excluded.worktree_json, updated_at=excluded.updated_at
      `),
      getWorkspace: db.prepare('SELECT * FROM workspaces WHERE id = ?'),
      listWorkspaces: db.prepare('SELECT * FROM workspaces ORDER BY pinned DESC, updated_at DESC, id ASC'),
      deleteWorkspace: db.prepare('DELETE FROM workspaces WHERE id = ?'),

      upsertSession: db.prepare(`
        INSERT INTO sessions(
          id, workspace_id, provider_id, engine_kind, external_thread_id, legacy_profile_id,
          title, title_locked, model, reasoning_effort, permission_mode, owner_host,
          status, active_turn_id, pinned, archived, message_count, last_seq, source_meta_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          workspace_id=excluded.workspace_id,
          provider_id=excluded.provider_id,
          engine_kind=excluded.engine_kind,
          external_thread_id=excluded.external_thread_id,
          legacy_profile_id=excluded.legacy_profile_id,
          title=CASE WHEN sessions.title_locked = 1 AND excluded.title_locked = 0 THEN sessions.title ELSE excluded.title END,
          title_locked=MAX(sessions.title_locked, excluded.title_locked),
          model=excluded.model,
          reasoning_effort=excluded.reasoning_effort,
          permission_mode=excluded.permission_mode,
          owner_host=excluded.owner_host,
          status=excluded.status,
          active_turn_id=excluded.active_turn_id,
          pinned=excluded.pinned,
          archived=excluded.archived,
          source_meta_json=excluded.source_meta_json,
          updated_at=excluded.updated_at
      `),
      getSession: db.prepare('SELECT * FROM sessions WHERE id = ?'),
      findSessionLegacy: db.prepare('SELECT * FROM sessions WHERE legacy_profile_id = ? AND external_thread_id = ? LIMIT 1'),
      findSessionExternal: db.prepare('SELECT * FROM sessions WHERE external_thread_id = ? LIMIT 1'),
      listSessions: db.prepare('SELECT * FROM sessions ORDER BY pinned DESC, updated_at DESC, id ASC LIMIT ? OFFSET ?'),
      listSessionsByWorkspace: db.prepare('SELECT * FROM sessions WHERE workspace_id = ? ORDER BY pinned DESC, updated_at DESC, id ASC LIMIT ? OFFSET ?'),
      listNonIdleSessions: db.prepare("SELECT * FROM sessions WHERE status NOT IN ('idle', 'error')"),
      deleteSession: db.prepare('DELETE FROM sessions WHERE id = ?'),
      deleteSessionEvents: db.prepare('DELETE FROM events WHERE session_id = ?'),
      deleteSessionImportReceipts: db.prepare('DELETE FROM import_receipts WHERE session_id = ?'),
      updateSessionStats: db.prepare('UPDATE sessions SET message_count = ?, last_seq = ?, updated_at = ? WHERE id = ?'),

      getMsgById: db.prepare('SELECT rowid, * FROM messages WHERE id = ?'),
      getMsgMaxSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq, COUNT(*) AS cnt FROM messages WHERE session_id = ?'),
      insertMsg: db.prepare(`
        INSERT INTO messages(id, session_id, turn_id, seq, role, kind, status, text, blob_sha256, blob_bytes, meta_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      updateMsgByRowid: db.prepare(`
        UPDATE messages SET turn_id=?, role=?, kind=?, status=?, text=?, blob_sha256=?, blob_bytes=?, meta_json=?, updated_at=?
        WHERE rowid = ?
      `),
      listSessionMsgs: db.prepare('SELECT rowid, * FROM messages WHERE session_id = ? ORDER BY seq ASC LIMIT ? OFFSET ?'),
      listRecentSessionMsgs: db.prepare('SELECT rowid, * FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?'),
      listSessionMsgRowids: db.prepare('SELECT rowid, blob_sha256, meta_json FROM messages WHERE session_id = ?'),
      countBlobRefs: db.prepare('SELECT COUNT(*) AS n FROM messages WHERE blob_sha256 = ? OR meta_json LIKE ?'),
      deleteSessionMsgs: db.prepare('DELETE FROM messages WHERE session_id = ?'),

      insertFts: db.prepare('INSERT INTO messages_fts(rowid, uni, bi) VALUES (?, ?, ?)'),
      deleteFtsRow: db.prepare('DELETE FROM messages_fts WHERE rowid = ?'),
      searchFts: db.prepare(`
        WITH hits AS (
          SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? ORDER BY rowid DESC LIMIT ?
        )
        SELECT m.rowid, m.id, m.session_id, m.turn_id, m.seq, m.role, m.kind, m.text, m.blob_sha256, m.meta_json, m.created_at,
               s.title AS session_title, s.workspace_id, s.legacy_profile_id, s.external_thread_id, s.model, s.pinned, s.archived
        FROM hits h
        JOIN messages m ON m.rowid = h.rowid
        JOIN sessions s ON s.id = m.session_id
        ORDER BY h.rowid DESC
      `),
      countFts: db.prepare('SELECT COUNT(*) AS n FROM (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? LIMIT 10001)'),
      searchFtsBySession: db.prepare(`
        WITH hits AS (
          SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? ORDER BY rowid DESC
        )
        SELECT m.rowid, m.id, m.session_id, m.turn_id, m.seq, m.role, m.kind, m.text, m.blob_sha256, m.meta_json, m.created_at,
               s.title AS session_title, s.workspace_id, s.legacy_profile_id, s.external_thread_id, s.model, s.pinned, s.archived
        FROM hits h
        JOIN messages m ON m.rowid = h.rowid
        JOIN sessions s ON s.id = m.session_id
        WHERE m.session_id = ?
        ORDER BY h.rowid DESC
        LIMIT ?
      `),
      countFtsBySession: db.prepare(`
        SELECT COUNT(*) AS n FROM (
          SELECT m.rowid FROM messages_fts f JOIN messages m ON m.rowid = f.rowid
          WHERE messages_fts MATCH ? AND m.session_id = ?
          LIMIT 10001
        )
      `),
      searchLikeFallback: db.prepare(`
        SELECT m.rowid, m.id, m.session_id, m.turn_id, m.seq, m.role, m.kind, m.text, m.blob_sha256, m.meta_json, m.created_at,
               s.title AS session_title, s.workspace_id, s.legacy_profile_id, s.external_thread_id, s.model, s.pinned, s.archived
        FROM messages m
        JOIN sessions s ON s.id = m.session_id
        WHERE m.text LIKE ? ESCAPE '\\' OR s.title LIKE ? ESCAPE '\\' OR m.meta_json LIKE ? ESCAPE '\\'
        ORDER BY m.rowid DESC
        LIMIT ?
      `),
      countLikeFallback: db.prepare(`
        SELECT COUNT(*) AS n FROM messages m JOIN sessions s ON s.id = m.session_id
        WHERE m.text LIKE ? ESCAPE '\\' OR s.title LIKE ? ESCAPE '\\' OR m.meta_json LIKE ? ESCAPE '\\'
      `),
      searchLikeFallbackBySession: db.prepare(`
        SELECT m.rowid, m.id, m.session_id, m.turn_id, m.seq, m.role, m.kind, m.text, m.blob_sha256, m.meta_json, m.created_at,
               s.title AS session_title, s.workspace_id, s.legacy_profile_id, s.external_thread_id, s.model, s.pinned, s.archived
        FROM messages m
        JOIN sessions s ON s.id = m.session_id
        WHERE m.session_id = ? AND (m.text LIKE ? ESCAPE '\\' OR s.title LIKE ? ESCAPE '\\' OR m.meta_json LIKE ? ESCAPE '\\')
        ORDER BY m.rowid DESC
        LIMIT ?
      `),
      countLikeFallbackBySession: db.prepare(`
        SELECT COUNT(*) AS n FROM messages m JOIN sessions s ON s.id = m.session_id
        WHERE m.session_id = ? AND (m.text LIKE ? ESCAPE '\\' OR s.title LIKE ? ESCAPE '\\' OR m.meta_json LIKE ? ESCAPE '\\')
      `),
      listBlobMsgs: db.prepare(`
        SELECT m.rowid, m.id, m.session_id, m.turn_id, m.seq, m.role, m.kind, m.text, m.blob_sha256, m.meta_json, m.created_at,
               s.title AS session_title, s.workspace_id, s.legacy_profile_id, s.external_thread_id, s.model, s.pinned, s.archived
        FROM messages m
        JOIN sessions s ON s.id = m.session_id
        WHERE m.blob_sha256 IS NOT NULL OR m.meta_json LIKE '%outputBlobSha256%'
        ORDER BY m.rowid DESC
      `),
      listBlobMsgsBySession: db.prepare(`
        SELECT m.rowid, m.id, m.session_id, m.turn_id, m.seq, m.role, m.kind, m.text, m.blob_sha256, m.meta_json, m.created_at,
               s.title AS session_title, s.workspace_id, s.legacy_profile_id, s.external_thread_id, s.model, s.pinned, s.archived
        FROM messages m
        JOIN sessions s ON s.id = m.session_id
        WHERE m.session_id = ? AND (m.blob_sha256 IS NOT NULL OR m.meta_json LIKE '%outputBlobSha256%')
        ORDER BY m.rowid DESC
      `),

      upsertTurn: db.prepare(`
        INSERT INTO turns(id, session_id, client_request_id, engine_turn_id, status, model, reasoning_effort, permission_mode, permission_origin, cancel_requested, error_text, started_at, ended_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          engine_turn_id=COALESCE(excluded.engine_turn_id, turns.engine_turn_id),
          status=excluded.status,
          cancel_requested=MAX(turns.cancel_requested, excluded.cancel_requested),
          error_text=COALESCE(excluded.error_text, turns.error_text),
          ended_at=COALESCE(excluded.ended_at, turns.ended_at)
      `),
      getTurn: db.prepare('SELECT * FROM turns WHERE id = ?'),
      getTurnByRequestId: db.prepare('SELECT * FROM turns WHERE client_request_id = ? ORDER BY started_at DESC LIMIT 1'),
      listTurnsBySession: db.prepare('SELECT * FROM turns WHERE session_id = ? ORDER BY started_at DESC LIMIT ?'),
      listNonTerminalTurns: db.prepare("SELECT * FROM turns WHERE status NOT IN ('completed', 'failed', 'interrupted', 'cancelled')"),

      upsertRequestReceipt: db.prepare(`
        INSERT INTO request_receipts(request_id, session_id, kind, turn_id, job_id, status, result_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(request_id) DO UPDATE SET
          turn_id=COALESCE(excluded.turn_id, request_receipts.turn_id),
          job_id=COALESCE(excluded.job_id, request_receipts.job_id),
          status=excluded.status,
          result_json=excluded.result_json
      `),
      getRequestReceipt: db.prepare('SELECT * FROM request_receipts WHERE request_id = ?'),
      updateRequestReceiptStatus: db.prepare('UPDATE request_receipts SET status = ? WHERE request_id = ?'),
      deleteRequestReceipt: db.prepare('DELETE FROM request_receipts WHERE request_id = ?'),

      insertEvent: db.prepare('INSERT INTO events(session_id, turn_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?)'),
      latestEventSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events'),
      eventsAfter: db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?'),
      eventsAfterSession: db.prepare('SELECT * FROM events WHERE seq > ? AND session_id = ? ORDER BY seq ASC LIMIT ?'),

      insertJob: db.prepare(`
        INSERT INTO queue_jobs(id, session_id, kind, status, origin, workspace_id, provider_id, config_generation, permission_mode, model, reasoning_effort, payload_json, position, error_text, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      maxJobPos: db.prepare('SELECT COALESCE(MAX(position), 0) AS pos FROM queue_jobs WHERE session_id = ?'),
      getJob: db.prepare('SELECT * FROM queue_jobs WHERE id = ?'),
      listJobsBySession: db.prepare('SELECT * FROM queue_jobs WHERE session_id = ? ORDER BY position ASC, created_at ASC'),
      listActiveJobs: db.prepare("SELECT * FROM queue_jobs WHERE status IN ('queued', 'held', 'dispatched') ORDER BY position ASC, created_at ASC"),
      countQueuedJobs: db.prepare("SELECT COUNT(*) AS n FROM queue_jobs WHERE session_id = ? AND status = 'queued'"),
      countActiveQueueJobs: db.prepare("SELECT COUNT(*) AS n FROM queue_jobs WHERE session_id = ? AND status IN ('queued', 'held')"),
      nextQueuedJob: db.prepare("SELECT * FROM queue_jobs WHERE session_id = ? AND status = 'queued' ORDER BY position ASC, created_at ASC LIMIT 1"),
      updateJobStatus: db.prepare('UPDATE queue_jobs SET status = ?, error_text = ?, updated_at = ? WHERE id = ?'),
      holdSessionJobs: db.prepare("UPDATE queue_jobs SET status = 'held', updated_at = ? WHERE session_id = ? AND status = 'queued'"),
      resumeSessionJobs: db.prepare("UPDATE queue_jobs SET status = 'queued', updated_at = ? WHERE session_id = ? AND status = 'held'"),
      deleteJob: db.prepare('DELETE FROM queue_jobs WHERE id = ?'),

      insertApproval: db.prepare(`
        INSERT INTO approvals(id, session_id, turn_id, method, risk_level, local_only, status, resolved_by, payload_json, created_at, resolved_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, NULL)
      `),
      getApproval: db.prepare('SELECT * FROM approvals WHERE id = ?'),
      listPendingApprovals: db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC"),
      listPendingApprovalsBySession: db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND session_id = ? ORDER BY created_at ASC"),
      resolveApprovalAtomic: db.prepare(`
        UPDATE approvals SET status = ?, resolved_by = ?, resolved_at = ?
        WHERE id = ? AND status = 'pending'
      `),
      cancelAllPendingApprovals: db.prepare(`
        UPDATE approvals SET status = 'cancelled', resolved_by = ?, resolved_at = ?
        WHERE status = 'pending'
      `),

      getImportReceipt: db.prepare('SELECT * FROM import_receipts WHERE source_key = ?'),
      upsertImportReceipt: db.prepare(`
        INSERT INTO import_receipts(source_key, source_sha256, session_id, status, message_count, warnings_json, imported_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_key) DO UPDATE SET
          source_sha256=excluded.source_sha256, session_id=excluded.session_id, status=excluded.status,
          message_count=excluded.message_count, warnings_json=excluded.warnings_json, imported_at=excluded.imported_at
      `),

      getKv: db.prepare('SELECT key, value_json, updated_at FROM app_kv WHERE key = ?'),
      upsertKv: db.prepare(`
        INSERT INTO app_kv(key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value_json=excluded.value_json,
          updated_at=excluded.updated_at
      `),
      deleteKv: db.prepare('DELETE FROM app_kv WHERE key = ?'),
      listKvAll: db.prepare('SELECT key, value_json, updated_at FROM app_kv ORDER BY key ASC'),
      listKvPrefix: db.prepare("SELECT key, value_json, updated_at FROM app_kv WHERE key LIKE ? ESCAPE '\\' ORDER BY key ASC"),

      upsertBridgeJob: db.prepare(`
        INSERT INTO bridge_jobs(
          job_id, owner_token_id, status, kind, model, reasoning_effort,
          params_json, partial_text, partial_blob_sha256, partial_bytes,
          final_text, final_blob_sha256, final_bytes, truncated,
          usage_json, error_json, retry_history_json,
          continuation_id, parent_job_id, upstream_response_id, last_sequence_number,
          duration_ms, created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(job_id) DO UPDATE SET
          owner_token_id=excluded.owner_token_id,
          status=excluded.status,
          kind=excluded.kind,
          model=excluded.model,
          reasoning_effort=excluded.reasoning_effort,
          params_json=excluded.params_json,
          partial_text=excluded.partial_text,
          partial_blob_sha256=excluded.partial_blob_sha256,
          partial_bytes=excluded.partial_bytes,
          final_text=excluded.final_text,
          final_blob_sha256=excluded.final_blob_sha256,
          final_bytes=excluded.final_bytes,
          truncated=excluded.truncated,
          usage_json=excluded.usage_json,
          error_json=excluded.error_json,
          retry_history_json=excluded.retry_history_json,
          continuation_id=excluded.continuation_id,
          parent_job_id=excluded.parent_job_id,
          upstream_response_id=excluded.upstream_response_id,
          last_sequence_number=excluded.last_sequence_number,
          duration_ms=excluded.duration_ms,
          updated_at=excluded.updated_at,
          finished_at=excluded.finished_at
      `),
      getBridgeJob: db.prepare('SELECT * FROM bridge_jobs WHERE job_id = ?'),
      updateBridgeJobPartial: db.prepare(`
        UPDATE bridge_jobs SET
          partial_text = ?,
          partial_blob_sha256 = ?,
          partial_bytes = ?,
          upstream_response_id = COALESCE(?, upstream_response_id),
          last_sequence_number = COALESCE(?, last_sequence_number),
          retry_history_json = COALESCE(?, retry_history_json),
          continuation_id = COALESCE(?, continuation_id),
          duration_ms = COALESCE(?, duration_ms),
          updated_at = ?
        WHERE job_id = ?
      `),
      listRunningBridgeJobs: db.prepare("SELECT job_id, continuation_id, duration_ms, created_at FROM bridge_jobs WHERE status = 'running'"),
      markBridgeJobInterrupted: db.prepare(`
        UPDATE bridge_jobs SET
          status = 'interrupted',
          continuation_id = ?,
          error_json = ?,
          duration_ms = ?,
          updated_at = ?,
          finished_at = ?
        WHERE job_id = ? AND status = 'running'
      `),
      deleteExpiredBridgeJobs: db.prepare("DELETE FROM bridge_jobs WHERE status != 'running' AND finished_at IS NOT NULL AND finished_at <= ?"),
      listFinishedBridgeJobIds: db.prepare("SELECT job_id FROM bridge_jobs WHERE status != 'running' ORDER BY COALESCE(finished_at, updated_at) DESC, created_at DESC"),
      deleteBridgeJobById: db.prepare('DELETE FROM bridge_jobs WHERE job_id = ?'),
      purgeAllBridgeJobs: db.prepare('DELETE FROM bridge_jobs'),
      purgeOwnerBridgeJobs: db.prepare('DELETE FROM bridge_jobs WHERE owner_token_id = ?'),
    };
  }

  requireOpen() {
    if (!this.db || this.closed) throw new Error('数据库尚未打开或已关闭。');
  }

  assertSafeBlobShard(shard) {
    if (!/^[a-f0-9]{2}$/.test(shard)) throw new Error('外部块分片路径无效。');
    const rootStat = lstatSync(this.blobsDir);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('外部块根目录异常。');
    const realRoot = realpathSync(this.blobsDir);
    if (this.realBlobsDir && realRoot !== this.realBlobsDir) throw new Error('外部块根目录已变更。');
    const shardDir = path.join(this.blobsDir, shard);
    if (!existsSync(shardDir)) {
      mkdirSync(shardDir, { mode: 0o700 });
    }
    const shardStat = lstatSync(shardDir);
    if (!shardStat.isDirectory() || shardStat.isSymbolicLink()) throw new Error('外部块分片目录不能是链接或非目录。');
    const realShard = realpathSync(shardDir);
    if (!containsRealPath(realRoot, realShard) || realShard === realRoot) {
      throw new Error('外部块分片目录越出数据库目录。');
    }
    return { shardDir, realRoot };
  }

  /**
   * Store UTF-8 string content into content-addressed blob file atomically with strict symlink/containment checks.
   * @param {string} content
   * @returns {{ sha256: string, bytes: number }}
   */
  writeBlobSync(content) {
    const buf = Buffer.from(content, 'utf8');
    const digest = sha256Hex(buf);
    const { shardDir, realRoot } = this.assertSafeBlobShard(digest.slice(0, 2));
    const target = path.join(shardDir, `${digest}.blob`);
    if (existsSync(target)) {
      const st = lstatSync(target);
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw new Error('外部块文件路径异常。');
      const realTarget = realpathSync(target);
      if (!containsRealPath(realRoot, realTarget)) throw new Error('外部块文件越出数据库目录。');
      return { sha256: digest, bytes: buf.length };
    }
    const tmp = path.join(shardDir, `.tmp-${randomUUID()}`);
    writeFileSync(tmp, buf, { flag: 'wx', mode: 0o600 });
    try {
      renameSync(tmp, target);
    } catch (err) {
      rmSync(tmp, { force: true });
      if (!existsSync(target)) throw err;
    }
    return { sha256: digest, bytes: buf.length };
  }

  /**
   * Read an external content-addressed blob file with containment and SHA-256 integrity verification.
   * @param {string} digest
   * @returns {string | null}
   */
  readBlobSync(digest) {
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return null;
    const shard = digest.slice(0, 2);
    const shardDir = path.join(this.blobsDir, shard);
    if (!existsSync(shardDir)) return null;
    const rootStat = lstatSync(this.blobsDir);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    const realRoot = realpathSync(this.blobsDir);
    const shardStat = lstatSync(shardDir);
    if (!shardStat.isDirectory() || shardStat.isSymbolicLink()) return null;
    if (!containsRealPath(realRoot, realpathSync(shardDir))) return null;
    const file = path.join(shardDir, `${digest}.blob`);
    if (!existsSync(file)) return null;
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) return null;
    if (!containsRealPath(realRoot, realpathSync(file))) return null;
    const raw = readFileSync(file);
    if (sha256Hex(raw) !== digest) return null;
    return raw.toString('utf8');
  }

  /**
   * Prepare text for SQLite storage: scrub secrets, offload payloads > blobThresholdBytes,
   * and retain full scrubbed text for FTS5 indexing so tail keywords beyond 64 KiB stay searchable.
   * @param {string} rawText
   * @param {string[]} [secrets]
   * @returns {{ inlineText: string, blobSha256: string | null, blobBytes: number, searchableText: string }}
   */
  preparePayloadText(rawText, secrets = []) {
    const clean = scrubStoredText(typeof rawText === 'string' ? rawText : '', [...this.knownSecrets(), ...secrets]);
    const byteLen = Buffer.byteLength(clean, 'utf8');
    if (byteLen <= this.blobThresholdBytes) {
      return { inlineText: clean, blobSha256: null, blobBytes: 0, searchableText: clean };
    }
    const { sha256, bytes } = this.writeBlobSync(clean);
    // Keep up to blobThresholdBytes preview inline while storing full content in blob AND indexing full text in FTS5.
    const preview = Buffer.from(clean, 'utf8').subarray(0, this.blobThresholdBytes).toString('utf8').toWellFormed();
    return { inlineText: preview, blobSha256: sha256, blobBytes: bytes, searchableText: clean };
  }

  maybeCheckpointWal() {
    if (this.txDepth > 0) return;
    this.writeCount++;
    if (this.writeCount % 250 !== 0) return;
    try {
      const walPath = `${this.dbPath}-wal`;
      if (existsSync(walPath) && statSync(walPath).size >= this.walCheckpointBytes) {
        this.checkpoint('TRUNCATE');
      }
    } catch { /* Non-fatal background maintenance */ }
    if (this.enableDailyBackup && this.lastBackupDate !== localDateStamp()) {
      void this.ensureDailyBackup().catch(() => {});
    }
  }

  /**
   * Run WAL checkpoint (`PASSIVE` or `TRUNCATE`).
   * @param {'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE'} [mode]
   */
  checkpoint(mode = 'TRUNCATE') {
    this.requireOpen();
    if (!['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'].includes(mode)) throw new Error('无效的 checkpoint 模式。');
    return this.db.prepare(`PRAGMA wal_checkpoint(${mode})`).get();
  }

  /**
   * Create a consistent snapshot backup file in `<dataRoot>/backups/` via `VACUUM INTO`.
   * @param {string} fileName
   * @returns {string}
   */
  createBackupSync(fileName) {
    this.requireOpen();
    if (!/^[A-Za-z0-9._-]+\.sqlite$/.test(fileName)) throw new Error('备份文件名无效。');
    if (!existsSync(this.backupsDir)) mkdirSync(this.backupsDir, { recursive: true });
    const target = path.join(this.backupsDir, fileName);
    const tmp = path.join(this.backupsDir, `.tmp-${randomUUID()}.sqlite`);
    const escaped = tmp.replace(/'/g, "''");
    try {
      this.db.exec(`VACUUM INTO '${escaped}'`);
      if (existsSync(target)) rmSync(target, { force: true });
      renameSync(tmp, target);
      return target;
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }

  /**
   * Create today's rolling backup if absent and prune backups older than 7 days.
   * @param {Date} [now]
   * @returns {Promise<string | null>}
   */
  async ensureDailyBackup(now = new Date()) {
    this.requireOpen();
    const stamp = localDateStamp(now);
    const todayFile = `daily-${stamp}.sqlite`;
    const todayPath = path.join(this.backupsDir, todayFile);
    let created = null;
    if (!existsSync(todayPath)) {
      created = this.createBackupSync(todayFile);
    }
    this.lastBackupDate = stamp;
    const entries = (await fs.readdir(this.backupsDir))
      .filter(name => /^daily-\d{4}-\d{2}-\d{2}\.sqlite$/.test(name))
      .sort();
    while (entries.length > DAILY_BACKUP_RETENTION) {
      const oldest = entries.shift();
      await fs.rm(path.join(this.backupsDir, oldest), { force: true }).catch(() => {});
    }
    return created;
  }

  // --- Providers (decoupled from model/workspace fingerprints) ---

  upsertProvider(input) {
    this.requireOpen();
    assertNoSecretFields(input, 'provider');
    const now = Date.now();
    const id = input.id || `prov-${randomUUID()}`;
    const existing = this.stmts.getProvider.get(id);
    const config = sanitizeProviderConfig(input.config ?? {});
    this.stmts.upsertProvider.run(
      id,
      String(input.name || input.baseUrl || id).trim().slice(0, 120),
      String(input.kind || 'openai-responses'),
      String(input.baseUrl || '').trim(),
      String(input.wireApi || 'responses'),
      input.defaultModel ?? null,
      input.credentialRef ?? null,
      JSON.stringify(config),
      existing?.created_at ?? input.createdAt ?? now,
      now,
    );
    return this.getProvider(id);
  }

  getProvider(id) {
    this.requireOpen();
    const row = this.stmts.getProvider.get(id);
    return row ? this.hydrateProvider(row) : null;
  }

  listProviders() {
    this.requireOpen();
    return this.stmts.listProviders.all().map(row => this.hydrateProvider(row));
  }

  deleteProvider(id) {
    this.requireOpen();
    return this.stmts.deleteProvider.run(id).changes > 0;
  }

  hydrateProvider(row) {
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      baseUrl: row.base_url,
      wireApi: row.wire_api,
      defaultModel: row.default_model,
      credentialRef: row.credential_ref,
      config: safeJsonParse(row.config_json, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // --- Workspaces ---

  upsertWorkspace(input) {
    this.requireOpen();
    const now = Date.now();
    const id = input.id || `proj-${randomUUID()}`;
    const existing = this.stmts.getWorkspace.get(id);
    this.stmts.upsertWorkspace.run(
      id,
      String(input.name || path.basename(input.path || '') || id).trim().slice(0, 120),
      String(input.path || '').trim(),
      input.icon ?? null,
      input.color ?? null,
      input.pinned ? 1 : 0,
      input.worktree ? JSON.stringify(input.worktree) : null,
      existing?.created_at ?? input.createdAt ?? now,
      now,
    );
    return this.getWorkspace(id);
  }

  getWorkspace(id) {
    this.requireOpen();
    const row = this.stmts.getWorkspace.get(id);
    return row ? this.hydrateWorkspace(row) : null;
  }

  listWorkspaces() {
    this.requireOpen();
    return this.stmts.listWorkspaces.all().map(row => this.hydrateWorkspace(row));
  }

  deleteWorkspace(id) {
    this.requireOpen();
    return this.stmts.deleteWorkspace.run(id).changes > 0;
  }

  hydrateWorkspace(row) {
    return {
      id: row.id,
      name: row.name,
      path: row.path,
      icon: row.icon,
      color: row.color,
      pinned: Boolean(row.pinned),
      worktree: safeJsonParse(row.worktree_json, null),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // --- Sessions ---

  upsertSession(input, secrets = []) {
    this.requireOpen();
    const now = Date.now();
    const id = input.id || `sess-${randomUUID()}`;
    const existing = this.stmts.getSession.get(id);
    const allSecrets = [...this.knownSecrets(), ...secrets];
    const title = scrubStoredText(String(input.title || existing?.title || '新对话').trim(), allSecrets).slice(0, 512) || '新对话';
    const meta = input.sourceMeta && typeof input.sourceMeta === 'object'
      ? scrubDeep(input.sourceMeta, allSecrets)
      : safeJsonParse(existing?.source_meta_json, {});
    const hasField = key => Object.hasOwn(input, key) && input[key] !== undefined;
    this.stmts.upsertSession.run(
      id,
      hasField('workspaceId') ? input.workspaceId : (existing?.workspace_id ?? null),
      hasField('providerId') ? input.providerId : (existing?.provider_id ?? null),
      String(input.engineKind || existing?.engine_kind || 'codex'),
      hasField('externalThreadId') ? input.externalThreadId : (existing?.external_thread_id ?? null),
      hasField('legacyProfileId') ? input.legacyProfileId : (existing?.legacy_profile_id ?? null),
      title,
      input.titleLocked ? 1 : (existing?.title_locked ?? 0),
      hasField('model') ? input.model : (existing?.model ?? null),
      hasField('reasoningEffort') ? input.reasoningEffort : (existing?.reasoning_effort ?? null),
      input.permissionMode || existing?.permission_mode || 'project',
      input.ownerHost || existing?.owner_host || 'local',
      input.status || existing?.status || 'idle',
      hasField('activeTurnId') ? input.activeTurnId : (existing?.active_turn_id ?? null),
      hasField('pinned') ? (input.pinned ? 1 : 0) : (existing?.pinned ?? 0),
      hasField('archived') ? (input.archived ? 1 : 0) : (existing?.archived ?? 0),
      existing?.message_count ?? 0,
      existing?.last_seq ?? 0,
      JSON.stringify(meta),
      existing?.created_at ?? input.createdAt ?? now,
      input.updatedAt ?? now,
    );
    return this.getSession(id);
  }

  getSession(id) {
    this.requireOpen();
    const row = this.stmts.getSession.get(id);
    return row ? this.hydrateSession(row) : null;
  }

  findSessionByLegacy(legacyProfileId, externalThreadId) {
    this.requireOpen();
    const row = this.stmts.findSessionLegacy.get(legacyProfileId, externalThreadId);
    return row ? this.hydrateSession(row) : null;
  }

  findSessionByExternalThread(externalThreadId) {
    this.requireOpen();
    const row = this.stmts.findSessionExternal.get(externalThreadId);
    return row ? this.hydrateSession(row) : null;
  }

  listSessions({ workspaceId = null, limit = 5000, offset = 0 } = {}) {
    this.requireOpen();
    const rows = workspaceId
      ? this.stmts.listSessionsByWorkspace.all(workspaceId, limit, offset)
      : this.stmts.listSessions.all(limit, offset);
    return rows.map(row => this.hydrateSession(row));
  }

  listNonIdleSessions() {
    this.requireOpen();
    return this.stmts.listNonIdleSessions.all().map(row => this.hydrateSession(row));
  }

  deleteSession(id) {
    this.requireOpen();
    this.flushDeltas();
    const candidateBlobs = new Set();
    const deleted = this.withSavepoint(() => {
      const rows = this.stmts.listSessionMsgRowids.all(id);
      for (const row of rows) {
        this.stmts.deleteFtsRow.run(row.rowid);
        if (row.blob_sha256) candidateBlobs.add(row.blob_sha256);
        const meta = safeJsonParse(row.meta_json, {});
        if (meta.outputBlobSha256) candidateBlobs.add(meta.outputBlobSha256);
      }
      this.stmts.deleteSessionEvents.run(id);
      this.stmts.deleteSessionImportReceipts.run(id);
      return this.stmts.deleteSession.run(id).changes > 0;
    });
    // Reclaim orphaned external blobs ONLY if not referenced by current DB OR any retained backup!
    if (candidateBlobs.size) {
      const backupRefs = new Set();
      let backupScanFailed = false;
      try {
        if (existsSync(this.backupsDir)) {
          const backups = this.listBackupFilesSync();
          for (const bFile of backups) {
            let bdb = null;
            try {
              const bPath = path.join(this.backupsDir, bFile);
              const bst = lstatSync(bPath);
              if (!bst.isFile() || bst.isSymbolicLink()) continue;
              bdb = new DatabaseSync(bPath, { readOnly: true, allowExtension: false });
              const q = bdb.prepare('SELECT COUNT(*) AS n FROM messages WHERE blob_sha256 = ? OR meta_json LIKE ?');
              for (const digest of candidateBlobs) {
                if (q.get(digest, `%${digest}%`).n > 0) backupRefs.add(digest);
              }
            } catch {
              backupScanFailed = true;
            } finally {
              try { bdb?.close(); } catch {}
            }
          }
        }
      } catch {
        backupScanFailed = true;
      }

      if (!backupScanFailed) {
        for (const digest of candidateBlobs) {
          if (backupRefs.has(digest)) continue;
          try {
            const refs = this.stmts.countBlobRefs.get(digest, `%${digest}%`).n;
            if (refs === 0 && /^[a-f0-9]{64}$/.test(digest)) {
              const { shardDir, realRoot } = this.assertSafeBlobShard(digest.slice(0, 2));
              const blobFile = path.join(shardDir, `${digest}.blob`);
              if (existsSync(blobFile)) {
                const st = lstatSync(blobFile);
                if (st.isFile() && !st.isSymbolicLink() && containsRealPath(realRoot, realpathSync(blobFile))) {
                  rmSync(blobFile, { force: true });
                }
              }
            }
          } catch { /* best-effort orphan blob cleanup */ }
        }
      }
    }
    return deleted;
  }

  listBackupFilesSync() {
    try {
      return readdirSync(this.backupsDir)
        .filter(name => /\.sqlite$/i.test(name))
        .sort();
    } catch { return []; }
  }

  hydrateSession(row) {
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      providerId: row.provider_id,
      engineKind: row.engine_kind,
      externalThreadId: row.external_thread_id,
      legacyProfileId: row.legacy_profile_id,
      title: row.title,
      titleLocked: Boolean(row.title_locked),
      model: row.model,
      reasoningEffort: row.reasoning_effort,
      permissionMode: row.permission_mode,
      ownerHost: row.owner_host,
      status: row.status,
      activeTurnId: row.active_turn_id,
      pinned: Boolean(row.pinned),
      archived: Boolean(row.archived),
      messageCount: row.message_count,
      lastSeq: row.last_seq,
      sourceMeta: safeJsonParse(row.source_meta_json, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // --- Messages + FTS5 + 300ms Streaming Delta Batching ---

  buildSearchableContent(fullText, meta, fullOutput = null) {
    const parts = [];
    if (fullText) parts.push(fullText);
    if (meta && typeof meta === 'object') {
      if (typeof meta.command === 'string' && meta.command) parts.push(meta.command);
      if (typeof meta.explanation === 'string' && meta.explanation) parts.push(meta.explanation);
      const out = typeof fullOutput === 'string' ? fullOutput : (typeof meta.output === 'string' ? meta.output : '');
      if (out) parts.push(out);
    }
    return parts.join('\n');
  }

  prepareMessageWrite(item, secrets = []) {
    const allSecrets = [...this.knownSecrets(), ...secrets];
    const rawMeta = { ...(item.meta ?? {}) };
    for (const key of ['command', 'explanation', 'cwd', 'output', 'diff', 'exitCode', 'durationMs', 'changes', 'plan', 'images', 'clientId', 'phase', 'originalId', 'truncated']) {
      if (item[key] !== undefined) rawMeta[key] = item[key];
    }
    const cleanMeta = {};
    for (const [k, v] of Object.entries(rawMeta)) {
      if (FORBIDDEN_SECRET_KEYS.has(k)) continue;
      cleanMeta[k] = scrubDeep(v, allSecrets);
    }
    let fullCleanOutput = typeof cleanMeta.output === 'string' ? cleanMeta.output : null;
    if (fullCleanOutput && Buffer.byteLength(fullCleanOutput, 'utf8') > this.blobThresholdBytes) {
      const { sha256, bytes } = this.writeBlobSync(fullCleanOutput);
      cleanMeta.outputBlobSha256 = sha256;
      cleanMeta.outputBlobBytes = bytes;
      cleanMeta.output = Buffer.from(fullCleanOutput, 'utf8').subarray(0, this.blobThresholdBytes).toString('utf8').toWellFormed();
    }
    const prepared = this.preparePayloadText(item.text ?? '', secrets);
    const searchable = this.buildSearchableContent(prepared.searchableText, cleanMeta, fullCleanOutput);
    const uni = searchable ? tokenizeCjkUni(searchable) : '';
    const bi = searchable ? tokenizeCjkBi(searchable) : '';
    const metaJson = JSON.stringify(cleanMeta);
    return { prepared, cleanMeta, searchable, uni, bi, metaJson };
  }

  /**
   * Upsert a single message/activity item and synchronize its FTS5 index atomically via savepoint.
   * @param {string} sessionId
   * @param {object} item
   * @param {string[]} [secrets]
   */
  upsertMessage(sessionId, item, secrets = []) {
    this.requireOpen();
    const now = Date.now();
    const id = item.id || `msg-${randomUUID()}`;
    // Prepare blobs before opening savepoint so IO errors fail cleanly before touching SQLite
    const { prepared, searchable, uni, bi, metaJson } = this.prepareMessageWrite(item, secrets);

    const result = this.withSavepoint(() => {
      const existing = this.stmts.getMsgById.get(id);
      let rowid;
      if (existing) {
        rowid = existing.rowid;
        this.stmts.updateMsgByRowid.run(
          item.turnId ?? existing.turn_id,
          item.role || existing.role,
          item.kind || item.type || existing.kind,
          item.status ?? existing.status,
          prepared.inlineText,
          prepared.blobSha256,
          prepared.blobBytes,
          metaJson,
          item.updatedAt ?? now,
          rowid,
        );
        this.stmts.deleteFtsRow.run(rowid);
        if (searchable) this.stmts.insertFts.run(rowid, uni, bi);
      } else {
        const stats = this.stmts.getMsgMaxSeq.get(sessionId);
        const seq = Number.isSafeInteger(item.seq) ? item.seq : (stats.max_seq + 1);
        const res = this.stmts.insertMsg.run(
          id,
          sessionId,
          item.turnId ?? null,
          seq,
          item.role || 'activity',
          item.kind || item.type || 'agentMessage',
          item.status ?? null,
          prepared.inlineText,
          prepared.blobSha256,
          prepared.blobBytes,
          metaJson,
          item.createdAt ?? now,
          item.updatedAt ?? now,
        );
        rowid = Number(res.lastInsertRowid);
        if (searchable) this.stmts.insertFts.run(rowid, uni, bi);
        this.stmts.updateSessionStats.run(stats.cnt + 1, Math.max(stats.max_seq, seq), item.updatedAt ?? now, sessionId);
      }
      return { rowid, id, blobSha256: prepared.blobSha256, blobBytes: prepared.blobBytes };
    });
    this.maybeCheckpointWal();
    return result;
  }

  /**
   * Incrementally merge observed UI items into a session WITHOUT deleting older history
   * (prevents the 500-item live presentation buffer from wiping earlier messages!).
   * @param {string} sessionId
   * @param {object[]} items
   * @param {string[]} [secrets]
   * @param {{ updatedAt?: number }} [options]
   */
  mergeSessionMessagesIncremental(sessionId, items, secrets = [], { updatedAt = null } = {}) {
    this.requireOpen();
    this.flushDeltas();
    const ts = updatedAt ?? Date.now();
    // Pre-prepare blobs & FTS tokens outside transaction
    const preparedRows = items.map((raw, idx) => {
      const stableSuffix = typeof raw.id === 'string' && raw.id ? raw.id : `idx-${idx + 1}`;
      const itemId = `${sessionId}::obs::${raw.turnId || 't'}::${stableSuffix}`;
      const itemWithOrig = typeof raw.id === 'string' ? { ...raw, originalId: raw.id } : raw;
      return { raw, itemId, prep: this.prepareMessageWrite(itemWithOrig, secrets) };
    });

    this.withSavepoint(() => {
      const existingRows = this.stmts.listSessionMsgs.all(sessionId, 1000000, 0);
      const byStorageId = new Map();
      const byTurnOrig = new Map();
      let maxSeq = 0;
      let count = existingRows.length;
      for (const r of existingRows) {
        if (r.seq > maxSeq) maxSeq = r.seq;
        byStorageId.set(r.id, r);
        const meta = safeJsonParse(r.meta_json, {});
        if (meta.originalId) {
          byTurnOrig.set(`${r.turn_id || 't'}::${meta.originalId}`, r);
        }
      }

      for (const { raw, itemId, prep } of preparedRows) {
        const keyByOrig = typeof raw.id === 'string' ? `${raw.turnId || 't'}::${raw.id}` : null;
        const existing = byStorageId.get(itemId) ?? (keyByOrig ? byTurnOrig.get(keyByOrig) : null);
        if (existing) {
          this.stmts.updateMsgByRowid.run(
            raw.turnId ?? existing.turn_id,
            raw.role || existing.role,
            raw.kind || raw.type || existing.kind,
            raw.status ?? existing.status,
            prep.prepared.inlineText,
            prep.prepared.blobSha256,
            prep.prepared.blobBytes,
            prep.metaJson,
            raw.updatedAt ?? ts,
            existing.rowid,
          );
          this.stmts.deleteFtsRow.run(existing.rowid);
          if (prep.searchable) this.stmts.insertFts.run(existing.rowid, prep.uni, prep.bi);
        } else {
          maxSeq++;
          count++;
          const res = this.stmts.insertMsg.run(
            itemId,
            sessionId,
            raw.turnId ?? null,
            maxSeq,
            raw.role || 'activity',
            raw.kind || raw.type || 'agentMessage',
            raw.status ?? null,
            prep.prepared.inlineText,
            prep.prepared.blobSha256,
            prep.prepared.blobBytes,
            prep.metaJson,
            raw.createdAt ?? ts,
            raw.updatedAt ?? ts,
          );
          const rowid = Number(res.lastInsertRowid);
          if (prep.searchable) this.stmts.insertFts.run(rowid, prep.uni, prep.bi);
          const inserted = { rowid, id: itemId, turn_id: raw.turnId ?? null, role: raw.role || 'activity', kind: raw.kind || raw.type || 'agentMessage', status: raw.status ?? null };
          byStorageId.set(itemId, inserted);
          if (keyByOrig) byTurnOrig.set(keyByOrig, inserted);
        }
      }
      this.stmts.updateSessionStats.run(count, maxSeq, ts, sessionId);
    });
    this.maybeCheckpointWal();
  }

  /**
   * Atomically replace all messages of a session (used ONLY by verified full import / explicit re-import).
   * @param {string} sessionId
   * @param {object[]} items
   * @param {string[]} [secrets]
   * @param {{ updatedAt?: number | null }} [options]
   */
  replaceSessionMessages(sessionId, items, secrets = [], { updatedAt = null } = {}) {
    this.requireOpen();
    this.flushDeltas();
    const now = Date.now();
    const sessionUpdatedAt = updatedAt ?? now;
    const preparedRows = items.map((raw, idx) => {
      const seq = idx + 1;
      const itemId = `${sessionId}::${seq}::${raw.turnId || 't'}::${raw.id || seq}`;
      const itemWithOrig = typeof raw.id === 'string' ? { ...raw, originalId: raw.id } : raw;
      return { seq, itemId, raw, prep: this.prepareMessageWrite(itemWithOrig, secrets) };
    });

    this.withSavepoint(() => {
      const oldRows = this.stmts.listSessionMsgRowids.all(sessionId);
      for (const { rowid } of oldRows) this.stmts.deleteFtsRow.run(rowid);
      this.stmts.deleteSessionMsgs.run(sessionId);

      for (const { seq, itemId, raw, prep } of preparedRows) {
        const res = this.stmts.insertMsg.run(
          itemId,
          sessionId,
          raw.turnId ?? null,
          seq,
          raw.role || 'activity',
          raw.kind || raw.type || 'agentMessage',
          raw.status ?? null,
          prep.prepared.inlineText,
          prep.prepared.blobSha256,
          prep.prepared.blobBytes,
          prep.metaJson,
          raw.createdAt ?? sessionUpdatedAt,
          raw.updatedAt ?? sessionUpdatedAt,
        );
        if (prep.searchable) {
          this.stmts.insertFts.run(Number(res.lastInsertRowid), prep.uni, prep.bi);
        }
      }
      this.stmts.updateSessionStats.run(preparedRows.length, preparedRows.length, sessionUpdatedAt, sessionId);
    });
    this.maybeCheckpointWal();
  }

  /**
   * Buffer streaming token deltas in memory and commit to SQLite in 300ms batches.
   * @param {string} sessionId
   * @param {string} itemId
   * @param {string} delta
   * @param {{ turnId?: string | null, role?: string, kind?: string, field?: 'text' | 'output', secrets?: string[] }} [meta]
   */
  appendItemDelta(sessionId, itemId, delta, meta = {}) {
    this.requireOpen();
    if (typeof delta !== 'string' || !delta) return;
    const key = `${sessionId}::${itemId}`;
    const field = meta.field === 'output' ? 'output' : 'text';
    const existing = this.pendingDeltas.get(key);
    if (existing) {
      existing.chunks[field] = (existing.chunks[field] || '') + delta;
      if (meta.turnId) existing.turnId = meta.turnId;
      if (meta.role) existing.role = meta.role;
      if (meta.kind) existing.kind = meta.kind;
    } else {
      this.pendingDeltas.set(key, {
        sessionId,
        itemId,
        turnId: meta.turnId ?? null,
        role: meta.role || 'assistant',
        kind: meta.kind || 'agentMessage',
        secrets: meta.secrets || [],
        chunks: { [field]: delta },
      });
    }
    if (!this.deltaTimer) {
      this.deltaTimer = setTimeout(() => {
        this.deltaTimer = null;
        if (!this.closed) {
          try {
            this.flushDeltas();
          } catch (err) {
            this.lastFlushError = err;
            this.onFlushError(err);
          }
        }
      }, this.deltaFlushMs);
      this.deltaTimer.unref?.();
    }
  }

  /**
   * Flush all buffered 300ms streaming deltas in a single SQLite savepoint transaction.
   * Preserves uncommitted deltas in memory if the transaction rolls back!
   * @returns {number} Number of flushed items.
   */
  flushDeltas() {
    if (this.deltaTimer) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = null;
    }
    if (!this.pendingDeltas.size || !this.db || this.closed) return 0;
    // Snapshot entries WITHOUT deleting from pendingDeltas until COMMIT succeeds!
    const snapshot = [...this.pendingDeltas.entries()].map(([key, entry]) => [
      key,
      { ...entry, chunks: { ...entry.chunks } },
    ]);

    try {
      this.withSavepoint(() => {
        for (const [, entry] of snapshot) {
          const existing = this.stmts.getMsgById.get(entry.itemId);
          let currentText = '';
          let currentMeta = {};
          if (existing) {
            currentText = existing.blob_sha256 ? (this.readBlobSync(existing.blob_sha256) ?? existing.text) : existing.text;
            currentMeta = safeJsonParse(existing.meta_json, {});
            if (currentMeta.outputBlobSha256) {
              currentMeta.output = this.readBlobSync(currentMeta.outputBlobSha256) ?? currentMeta.output ?? '';
              delete currentMeta.outputBlobSha256;
              delete currentMeta.outputBlobBytes;
            }
          }
          if (entry.chunks.text) currentText += entry.chunks.text;
          if (entry.chunks.output) currentMeta.output = (currentMeta.output || '') + entry.chunks.output;

          this.upsertMessage(entry.sessionId, {
            id: entry.itemId,
            turnId: entry.turnId ?? existing?.turn_id ?? null,
            role: existing?.role || entry.role,
            kind: existing?.kind || entry.kind,
            status: existing?.status || 'inProgress',
            text: currentText,
            meta: currentMeta,
          }, entry.secrets);
        }
      });
      // Commit succeeded: now remove only the exact flushed snapshot entries
      for (const [key] of snapshot) {
        this.pendingDeltas.delete(key);
      }
      this.lastFlushError = null;
      this.maybeCheckpointWal();
      return snapshot.length;
    } catch (err) {
      this.lastFlushError = err;
      throw err;
    }
  }

  /**
   * Read messages for a session (unbounded by default, transparently hydrating >64KB blobs).
   * @param {string} sessionId
   * @param {{ limit?: number, offset?: number, hydrateBlobs?: boolean }} [options]
   */
  getSessionMessages(sessionId, { limit = 50000, offset = 0, hydrateBlobs = true } = {}) {
    this.requireOpen();
    this.flushDeltas();
    const rows = this.stmts.listSessionMsgs.all(sessionId, limit, offset);
    return rows.map(row => this.hydrateMessage(row, hydrateBlobs));
  }

  /**
   * Read the most recent messages for a session in chronological (`seq ASC`) order,
   * transparently hydrating >64KB blobs when `hydrateBlobs` is enabled.
   * @param {string} sessionId
   * @param {{ limit?: number, hydrateBlobs?: boolean }} [options]
   */
  getRecentSessionMessages(sessionId, { limit = 80, hydrateBlobs = true } = {}) {
    this.requireOpen();
    this.flushDeltas();
    const safeLimit = Math.max(1, Math.min(5000, Math.floor(Number(limit) || 80)));
    const rows = this.stmts.listRecentSessionMsgs.all(sessionId, safeLimit);
    rows.reverse();
    return rows.map(row => this.hydrateMessage(row, hydrateBlobs));
  }

  hydrateMessage(row, hydrateBlobs = true) {
    const meta = safeJsonParse(row.meta_json, {});
    let text = row.text;
    if (hydrateBlobs && row.blob_sha256) {
      const full = this.readBlobSync(row.blob_sha256);
      if (full !== null) text = full;
    }
    if (hydrateBlobs && meta.outputBlobSha256) {
      const fullOut = this.readBlobSync(meta.outputBlobSha256);
      if (fullOut !== null) meta.output = fullOut;
    }
    const { originalId, outputBlobSha256, outputBlobBytes, ...restMeta } = meta;
    return {
      rowid: row.rowid,
      id: originalId || row.id,
      storageId: row.id,
      sessionId: row.session_id,
      turnId: row.turn_id,
      seq: row.seq,
      role: row.role,
      type: row.kind,
      kind: row.kind,
      ...(row.status ? { status: row.status } : {}),
      ...(text ? { text } : {}),
      ...(row.blob_sha256 ? { blobSha256: row.blob_sha256, blobBytes: row.blob_bytes } : {}),
      ...(outputBlobSha256 ? { outputBlobSha256, outputBlobBytes } : {}),
      ...restMeta,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Full-history search supporting 1-char / 2-char Chinese, phrases, punctuation fallback, and >64KB tails.
   * Ordered newest-first (`rowid DESC`) for sub-20ms speed even at 500,000 messages.
   * @param {{ query: string, limit?: number, sessionId?: string | null, minAsciiLength?: number }} params
   */
  searchMessages({ query, limit = 50, sessionId = null, minAsciiLength = 1 }) {
    this.requireOpen();
    this.flushDeltas();
    const normalized = normalizeSearchQuery(query, { minAsciiLength });
    const cappedLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const { ftsQuery, terms } = buildFtsQuery(normalized);

    let rows;
    let totalMatches = 0;
    if (ftsQuery) {
      rows = sessionId
        ? this.stmts.searchFtsBySession.all(ftsQuery, sessionId, cappedLimit * 3)
        : this.stmts.searchFts.all(ftsQuery, cappedLimit * 3);
      totalMatches = sessionId
        ? Number(this.stmts.countFtsBySession.get(ftsQuery, sessionId).n ?? 0)
        : Number(this.stmts.countFts.get(ftsQuery).n ?? 0);
    } else {
      const escaped = `%${escapeLikePattern(normalized)}%`;
      rows = sessionId
        ? this.stmts.searchLikeFallbackBySession.all(sessionId, escaped, escaped, escaped, cappedLimit * 3)
        : this.stmts.searchLikeFallback.all(escaped, escaped, escaped, cappedLimit * 3);
      totalMatches = sessionId
        ? Number(this.stmts.countLikeFallbackBySession.get(sessionId, escaped, escaped, escaped).n ?? 0)
        : Number(this.stmts.countLikeFallback.get(escaped, escaped, escaped).n ?? 0);
      // Also scan blob-offloaded tails for literal punctuation/underscore fallback so >64 KiB tails aren't missed!
      const seenRowids = new Set(rows.map(r => r.rowid));
      const blobCandidates = sessionId
        ? this.stmts.listBlobMsgsBySession.all(sessionId)
        : this.stmts.listBlobMsgs.all();
      const lowerNeedle = normalized.toLocaleLowerCase();
      for (const bRow of blobCandidates) {
        if (seenRowids.has(bRow.rowid)) continue;
        const bMeta = safeJsonParse(bRow.meta_json, {});
        const fullTxt = bRow.blob_sha256 ? (this.readBlobSync(bRow.blob_sha256) ?? '') : '';
        const fullOut = bMeta.outputBlobSha256 ? (this.readBlobSync(bMeta.outputBlobSha256) ?? '') : '';
        if (fullTxt.toLocaleLowerCase().includes(lowerNeedle) || fullOut.toLocaleLowerCase().includes(lowerNeedle)) {
          seenRowids.add(bRow.rowid);
          rows.push(bRow);
          totalMatches++;
        }
      }
      rows.sort((a, b) => b.rowid - a.rowid);
    }

    const matches = [];
    const lowerNeedle = normalized.toLocaleLowerCase();
    for (const row of rows) {
      if (matches.length >= cappedLimit) break;
      const meta = safeJsonParse(row.meta_json, {});
      let fullText = row.text || '';
      let fullOutput = typeof meta.output === 'string' ? meta.output : '';
      // If the matched keyword lives beyond the 64 KiB inline preview in a blob, hydrate lazily for accurate snippet!
      const inlineMatches = [fullText, meta.command || '', fullOutput, meta.explanation || '', row.session_title || '']
        .some(s => s.toLocaleLowerCase().includes(lowerNeedle) || terms.some(t => s.toLocaleLowerCase().includes(t.toLocaleLowerCase())));
      if (!inlineMatches) {
        if (row.blob_sha256) {
          const hydrated = this.readBlobSync(row.blob_sha256);
          if (hydrated !== null) fullText = hydrated;
        }
        if (meta.outputBlobSha256) {
          const hydratedOut = this.readBlobSync(meta.outputBlobSha256);
          if (hydratedOut !== null) fullOutput = hydratedOut;
        }
      }
      const snippet = buildSearchSnippet([fullText, meta.command, fullOutput, meta.explanation, row.session_title], normalized, terms);
      matches.push({
        sessionId: row.session_id,
        profileId: row.legacy_profile_id || row.session_id,
        threadId: row.external_thread_id || row.session_id,
        workspaceId: row.workspace_id,
        title: row.session_title,
        model: row.model,
        pinned: Boolean(row.pinned),
        archived: Boolean(row.archived),
        itemId: meta.originalId || row.id,
        turnId: row.turn_id,
        seq: row.seq,
        role: row.role,
        snippet,
        createdAt: row.created_at,
      });
    }
    const totalIsLowerBound = Boolean(ftsQuery && totalMatches > 10000);
    return {
      query: normalized,
      matches,
      total: totalIsLowerBound ? 10000 : Math.max(totalMatches, matches.length),
      totalIsLowerBound,
      returned: matches.length,
    };
  }

  // --- Turns & Request Idempotency Receipts ---

  upsertTurn(input) {
    this.requireOpen();
    const now = Date.now();
    const id = input.id || `turn-${randomUUID()}`;
    const existing = this.stmts.getTurn.get(id);
    this.stmts.upsertTurn.run(
      id,
      input.sessionId,
      input.clientRequestId ?? existing?.client_request_id ?? null,
      input.engineTurnId ?? existing?.engine_turn_id ?? null,
      input.status || existing?.status || 'starting',
      input.model ?? existing?.model ?? null,
      input.reasoningEffort !== undefined ? input.reasoningEffort : (existing?.reasoning_effort ?? null),
      input.permissionMode ?? existing?.permission_mode ?? 'project',
      input.permissionOrigin ?? existing?.permission_origin ?? 'local',
      input.cancelRequested ? 1 : (existing?.cancel_requested ?? 0),
      input.errorText != null ? scrubStoredText(String(input.errorText), this.knownSecrets()) : (existing?.error_text ?? null),
      existing?.started_at ?? input.startedAt ?? now,
      input.endedAt ?? existing?.ended_at ?? null,
    );
    return this.getTurn(id);
  }

  /**
   * Atomically persist a new turn, update session state to `'starting'`, insert user message,
   * and record the idempotent request receipt inside ONE SQLite transaction.
   * Pre-writes any >64KB blob BEFORE opening the transaction so I/O failures leave zero partial DB state!
   */
  startTurnAtomic({ turn, sessionUpdate, userMessage, requestReceipt = null, secrets = [] }) {
    this.requireOpen();
    // Pre-write large blobs BEFORE entering SQLite transaction
    const preparedMsg = this.prepareMessageWrite(userMessage, secrets);
    return this.withSavepoint(() => {
      const savedTurn = this.upsertTurn(turn);
      const savedSession = this.upsertSession(sessionUpdate, secrets);
      const now = Date.now();
      const stats = this.stmts.getMsgMaxSeq.get(turn.sessionId);
      const seq = stats.max_seq + 1;
      const msgId = userMessage.id || `user-${turn.id}`;
      const res = this.stmts.insertMsg.run(
        msgId,
        turn.sessionId,
        turn.id,
        seq,
        userMessage.role || 'user',
        userMessage.kind || 'userMessage',
        userMessage.status || 'completed',
        preparedMsg.prepared.inlineText,
        preparedMsg.prepared.blobSha256,
        preparedMsg.prepared.blobBytes,
        preparedMsg.metaJson,
        now,
        now,
      );
      const rowid = Number(res.lastInsertRowid);
      if (preparedMsg.searchable) {
        this.stmts.insertFts.run(rowid, preparedMsg.uni, preparedMsg.bi);
      }
      this.stmts.updateSessionStats.run(stats.cnt + 1, seq, now, turn.sessionId);
      if (requestReceipt?.requestId) {
        this.recordRequestReceipt(requestReceipt, secrets);
      }
      return { turn: savedTurn, session: savedSession, userMessageId: msgId };
    });
  }

  recordRequestReceipt({ requestId, sessionId, kind, turnId = null, jobId = null, status = 'accepted', result = {} }, secrets = []) {
    this.requireOpen();
    const cleanResult = scrubDeep(result, [...this.knownSecrets(), ...secrets]);
    this.stmts.upsertRequestReceipt.run(
      requestId,
      sessionId,
      kind,
      turnId,
      jobId,
      status,
      JSON.stringify(cleanResult),
      Date.now(),
    );
    return this.getRequestReceipt(requestId);
  }

  getRequestReceipt(requestId) {
    this.requireOpen();
    const row = this.stmts.getRequestReceipt.get(requestId);
    if (!row) return null;
    return {
      requestId: row.request_id,
      sessionId: row.session_id,
      kind: row.kind,
      turnId: row.turn_id,
      jobId: row.job_id,
      status: row.status,
      result: safeJsonParse(row.result_json, {}),
      createdAt: row.created_at,
    };
  }

  updateRequestReceiptStatus(requestId, status) {
    this.requireOpen();
    return this.stmts.updateRequestReceiptStatus.run(status, requestId).changes > 0;
  }

  deleteRequestReceipt(requestId) {
    this.requireOpen();
    return this.stmts.deleteRequestReceipt.run(requestId).changes > 0;
  }

  getTurn(id) {
    this.requireOpen();
    const row = this.stmts.getTurn.get(id);
    return row ? this.hydrateTurn(row) : null;
  }

  getTurnByRequestId(requestId) {
    this.requireOpen();
    const row = this.stmts.getTurnByRequestId.get(requestId);
    return row ? this.hydrateTurn(row) : null;
  }

  listTurns(sessionId, limit = 100) {
    this.requireOpen();
    return this.stmts.listTurnsBySession.all(sessionId, limit).map(r => this.hydrateTurn(r));
  }

  listNonTerminalTurns() {
    this.requireOpen();
    return this.stmts.listNonTerminalTurns.all().map(r => this.hydrateTurn(r));
  }

  hydrateTurn(row) {
    return {
      id: row.id,
      sessionId: row.session_id,
      clientRequestId: row.client_request_id,
      engineTurnId: row.engine_turn_id,
      status: row.status,
      model: row.model,
      reasoningEffort: row.reasoning_effort,
      permissionMode: row.permission_mode,
      permissionOrigin: row.permission_origin,
      cancelRequested: Boolean(row.cancel_requested),
      errorText: row.error_text,
      startedAt: row.started_at,
      endedAt: row.ended_at,
    };
  }

  // --- Monotonic Events Ledger (for M1b incremental replay) ---

  appendEvent({ sessionId = null, turnId = null, kind, payload = {} }, secrets = []) {
    this.requireOpen();
    const cleanPayload = scrubDeep(payload, [...this.knownSecrets(), ...secrets]);
    const now = Date.now();
    const res = this.stmts.insertEvent.run(sessionId, turnId, String(kind), JSON.stringify(cleanPayload), now);
    this.maybeCheckpointWal();
    return {
      seq: Number(res.lastInsertRowid),
      sessionId,
      turnId,
      kind: String(kind),
      payload: cleanPayload,
      createdAt: now,
    };
  }

  getLatestEventSeq() {
    this.requireOpen();
    return Number(this.stmts.latestEventSeq.get().seq ?? 0);
  }

  listEventsAfter(afterSeq = 0, { sessionId = null, limit = 500 } = {}) {
    this.requireOpen();
    const rows = sessionId
      ? this.stmts.eventsAfterSession.all(Number(afterSeq) || 0, sessionId, limit)
      : this.stmts.eventsAfter.all(Number(afterSeq) || 0, limit);
    return rows.map(row => ({
      seq: row.seq,
      sessionId: row.session_id,
      turnId: row.turn_id,
      kind: row.kind,
      payload: safeJsonParse(row.payload_json, {}),
      createdAt: row.created_at,
    }));
  }

  // --- Durable Background Queue Jobs ---

  enqueueJob({
    id = randomUUID(),
    sessionId,
    kind = 'send',
    origin = 'local',
    workspaceId = null,
    providerId = null,
    configGeneration = null,
    permissionMode = null,
    model = null,
    reasoningEffort = null,
    payload = {},
  }, secrets = []) {
    this.requireOpen();
    const now = Date.now();
    const cleanPayload = scrubDeep(payload, [...this.knownSecrets(), ...secrets]);
    const pos = Number(this.stmts.maxJobPos.get(sessionId).pos ?? 0) + 1;
    this.stmts.insertJob.run(
      id,
      sessionId,
      kind,
      'queued',
      origin,
      workspaceId,
      providerId,
      configGeneration,
      permissionMode,
      model,
      reasoningEffort,
      JSON.stringify(cleanPayload),
      pos,
      null,
      now,
      now,
    );
    return this.getJob(id);
  }

  getJob(id) {
    this.requireOpen();
    const row = this.stmts.getJob.get(id);
    return row ? this.hydrateJob(row) : null;
  }

  listJobs(sessionId = null) {
    this.requireOpen();
    const rows = sessionId ? this.stmts.listJobsBySession.all(sessionId) : this.stmts.listActiveJobs.all();
    return rows.map(r => this.hydrateJob(r));
  }

  hasQueuedJobs(sessionId) {
    this.requireOpen();
    return Number(this.stmts.countQueuedJobs.get(sessionId).n ?? 0) > 0;
  }

  hasActiveQueueJobs(sessionId) {
    this.requireOpen();
    return Number(this.stmts.countActiveQueueJobs.get(sessionId).n ?? 0) > 0;
  }

  claimNextQueuedJob(sessionId) {
    this.requireOpen();
    const row = this.stmts.nextQueuedJob.get(sessionId);
    if (!row) return null;
    this.stmts.updateJobStatus.run('dispatched', null, Date.now(), row.id);
    return this.getJob(row.id);
  }

  updateJobStatus(id, status, errorText = null) {
    this.requireOpen();
    const allowed = new Set(['queued', 'held', 'dispatched', 'completed', 'failed', 'cancelled']);
    if (!allowed.has(status)) throw new Error(`无效的排队任务状态：${status}`);
    const cleanErr = errorText != null ? scrubStoredText(String(errorText), this.knownSecrets()) : null;
    this.stmts.updateJobStatus.run(status, cleanErr, Date.now(), id);
    return this.getJob(id);
  }

  holdSessionJobs(sessionId) {
    this.requireOpen();
    return this.stmts.holdSessionJobs.run(Date.now(), sessionId).changes;
  }

  resumeSessionJobs(sessionId) {
    this.requireOpen();
    return this.stmts.resumeSessionJobs.run(Date.now(), sessionId).changes;
  }

  deleteJob(id) {
    this.requireOpen();
    return this.stmts.deleteJob.run(id).changes > 0;
  }

  hydrateJob(row) {
    return {
      id: row.id,
      sessionId: row.session_id,
      kind: row.kind,
      status: row.status,
      origin: row.origin,
      workspaceId: row.workspace_id ?? null,
      providerId: row.provider_id ?? null,
      configGeneration: row.config_generation ?? null,
      permissionMode: row.permission_mode,
      model: row.model,
      reasoningEffort: row.reasoning_effort,
      payload: safeJsonParse(row.payload_json, {}),
      position: row.position,
      errorText: row.error_text,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // --- Approvals (with remote safety boundary & single-winner atomic lock) ---

  createApproval({ id = `appr-${randomUUID()}`, sessionId, turnId = null, method, riskLevel = 'project_write', localOnly = false, payload = {} }, secrets = []) {
    this.requireOpen();
    const mustBeLocal = Boolean(localOnly || riskLevel === 'full_access' || riskLevel === 'outside_workspace');
    const cleanPayload = scrubDeep(payload, [...this.knownSecrets(), ...secrets]);
    this.stmts.insertApproval.run(id, sessionId, turnId, method, riskLevel, mustBeLocal ? 1 : 0, JSON.stringify(cleanPayload), Date.now());
    return this.getApproval(id);
  }

  getApproval(id) {
    this.requireOpen();
    const row = this.stmts.getApproval.get(id);
    return row ? this.hydrateApproval(row) : null;
  }

  listPendingApprovals(sessionId = null) {
    this.requireOpen();
    const rows = sessionId
      ? this.stmts.listPendingApprovalsBySession.all(sessionId)
      : this.stmts.listPendingApprovals.all();
    return rows.map(r => this.hydrateApproval(r));
  }

  cancelAllPendingApprovals(resolvedBy = 'daemon_restart') {
    this.requireOpen();
    return this.stmts.cancelAllPendingApprovals.run(resolvedBy, Date.now()).changes;
  }

  /**
   * Atomically resolve a pending approval. Enforces the M3/M1b security boundary:
   * `localOnly` approvals (full access or outside workspace) CANNOT be approved remotely.
   * @param {{ id: string, decision: 'approved' | 'denied' | 'cancelled', origin?: 'local' | 'remote' | 'cloud' }} params
   */
  resolveApproval({ id, decision, origin = 'local' }) {
    this.requireOpen();
    if (!['approved', 'denied', 'cancelled'].includes(decision)) throw new Error('审批结果无效。');
    const existing = this.getApproval(id);
    if (!existing) throw new Error('审批请求不存在。');
    if (existing.status !== 'pending') {
      return { won: false, approval: existing, reason: `该审批已由 ${existing.resolvedBy || '其他端'} 处理（${existing.status}）。` };
    }
    if (decision === 'approved' && existing.localOnly && origin !== 'local') {
      throw Object.assign(
        new Error('安全红线拦截：完全访问权限与跨出项目目录的高危操作仅限电脑本机确认，严禁远程放行。'),
        { code: 'REMOTE_APPROVAL_FORBIDDEN' },
      );
    }
    const changed = this.stmts.resolveApprovalAtomic.run(decision, origin, Date.now(), id).changes;
    const updated = this.getApproval(id);
    return { won: changed === 1, approval: updated };
  }

  hydrateApproval(row) {
    return {
      id: row.id,
      sessionId: row.session_id,
      turnId: row.turn_id,
      method: row.method,
      riskLevel: row.risk_level,
      localOnly: Boolean(row.local_only),
      status: row.status,
      resolvedBy: row.resolved_by,
      payload: safeJsonParse(row.payload_json, {}),
      createdAt: row.created_at,
      resolvedAt: row.resolved_at,
    };
  }

  // --- Import Receipts ---

  getImportReceipt(sourceKey) {
    this.requireOpen();
    const row = this.stmts.getImportReceipt.get(sourceKey);
    if (!row) return null;
    return {
      sourceKey: row.source_key,
      sourceSha256: row.source_sha256,
      sessionId: row.session_id,
      status: row.status,
      messageCount: row.message_count,
      warnings: safeJsonParse(row.warnings_json, []),
      importedAt: row.imported_at,
    };
  }

  upsertImportReceipt({ sourceKey, sourceSha256, sessionId, status, messageCount, warnings = [] }) {
    this.requireOpen();
    this.stmts.upsertImportReceipt.run(sourceKey, sourceSha256, sessionId, status, messageCount, JSON.stringify(warnings), Date.now());
  }

  // --- App Key-Value Settings (`app_kv`, Schema v3) ---

  /**
   * Read a JSON value from `app_kv`, returning `fallback` when absent or invalid.
   * @param {string} key
   * @param {any} [fallback]
   * @returns {any}
   */
  getKv(key, fallback = null) {
    this.requireOpen();
    if (typeof key !== 'string' || !key.trim()) throw new Error('配置键名无效。');
    const row = this.stmts.getKv.get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value_json); } catch { return fallback; }
  }

  /**
   * Persist a non-secret JSON value into `app_kv` with strict secret scrubbing.
   * @param {string} key
   * @param {any} value
   * @returns {any}
   */
  setKv(key, value) {
    this.requireOpen();
    if (typeof key !== 'string' || !key.trim() || key.length > 256) {
      throw new Error('配置键名无效。');
    }
    assertNoSecretFields(value, `app_kv.${key}`);
    const clean = scrubDeep(value === undefined ? null : value, this.knownSecrets());
    this.stmts.upsertKv.run(key, JSON.stringify(clean), Date.now());
    this.maybeCheckpointWal();
    return clean;
  }

  /**
   * Delete a key from `app_kv`.
   * @param {string} key
   * @returns {boolean}
   */
  deleteKv(key) {
    this.requireOpen();
    if (typeof key !== 'string' || !key.trim()) return false;
    const deleted = this.stmts.deleteKv.run(key).changes > 0;
    if (deleted) this.maybeCheckpointWal();
    return deleted;
  }

  /**
   * List `app_kv` entries optionally filtered by key prefix.
   * @param {string} [prefix]
   * @returns {Array<{ key: string, value: any, updatedAt: number }>}
   */
  listKv(prefix = '') {
    this.requireOpen();
    const normPrefix = typeof prefix === 'string' ? prefix : '';
    const rows = normPrefix
      ? this.stmts.listKvPrefix.all(`${escapeLikePattern(normPrefix)}%`)
      : this.stmts.listKvAll.all();
    return rows.map(row => ({
      key: row.key,
      value: safeJsonParse(row.value_json, null),
      updatedAt: row.updated_at,
    }));
  }

  /**
   * Persist or update a LocalBridge durable job record with strict secret scrubbing and >64KiB blob offloading.
   * @param {object} job
   * @param {string[]} [secrets]
   * @returns {object}
   */
  upsertBridgeJob(job, secrets = []) {
    this.requireOpen();
    if (!job || typeof job !== 'object' || typeof job.jobId !== 'string' || !job.jobId.trim()) {
      throw new Error('桥接任务 ID 无效。');
    }
    const allSecrets = [...this.knownSecrets(), ...secrets];
    const now = Date.now();
    const createdAt = Number.isFinite(job.createdAt) ? Math.trunc(job.createdAt) : now;
    const updatedAt = Number.isFinite(job.updatedAt) ? Math.trunc(job.updatedAt) : now;
    const finishedAt = Number.isFinite(job.finishedAt) ? Math.trunc(job.finishedAt) : null;

    const cleanParams = scrubDeep(job.params && typeof job.params === 'object' ? job.params : {}, allSecrets);
    const partialPrep = this.preparePayloadText(typeof job.partialText === 'string' ? job.partialText : '', secrets);
    const partialBytes = Number.isSafeInteger(job.partialBytes) && job.partialBytes >= 0
      ? job.partialBytes
      : Buffer.byteLength(partialPrep.searchableText, 'utf8');
    const finalPrep = this.preparePayloadText(typeof job.finalText === 'string' ? job.finalText : '', secrets);
    const finalBytes = Number.isSafeInteger(job.finalBytes) && job.finalBytes >= 0
      ? job.finalBytes
      : Buffer.byteLength(finalPrep.searchableText, 'utf8');
    const cleanUsage = scrubDeep(job.usage && typeof job.usage === 'object' ? job.usage : {}, allSecrets);
    const cleanError = job.error != null ? scrubDeep(job.error, allSecrets) : null;
    const cleanHistory = scrubDeep(Array.isArray(job.retryHistory) ? job.retryHistory : [], allSecrets);
    const cleanModel = scrubStoredText(String(job.model || ''), allSecrets).slice(0, 128);
    const cleanEffort = typeof job.reasoningEffort === 'string' ? scrubStoredText(job.reasoningEffort, allSecrets).slice(0, 32) : null;
    const cleanContId = typeof job.continuationId === 'string' && job.continuationId ? scrubStoredText(job.continuationId, allSecrets).slice(0, 128) : null;
    const cleanParentId = typeof job.parentJobId === 'string' && job.parentJobId ? scrubStoredText(job.parentJobId, allSecrets).slice(0, 128) : null;
    const cleanUpstreamId = typeof job.upstreamResponseId === 'string' && job.upstreamResponseId ? scrubStoredText(job.upstreamResponseId, allSecrets).slice(0, 256) : null;
    const lastSeq = Number.isSafeInteger(job.lastSequenceNumber) ? job.lastSequenceNumber : null;
    const durationMs = Number.isFinite(job.durationMs) && job.durationMs >= 0 ? Math.round(job.durationMs) : 0;

    this.stmts.upsertBridgeJob.run(
      job.jobId,
      String(job.ownerTokenId || ''),
      String(job.status || 'running'),
      String(job.kind || 'readonly'),
      cleanModel,
      cleanEffort,
      JSON.stringify(cleanParams),
      partialPrep.inlineText,
      partialPrep.blobSha256,
      partialBytes,
      finalPrep.inlineText,
      finalPrep.blobSha256,
      finalBytes,
      job.truncated ? 1 : 0,
      JSON.stringify(cleanUsage),
      cleanError ? JSON.stringify(cleanError) : null,
      JSON.stringify(cleanHistory),
      cleanContId,
      cleanParentId,
      cleanUpstreamId,
      lastSeq,
      durationMs,
      createdAt,
      updatedAt,
      finishedAt,
    );
    this.maybeCheckpointWal();
    return this.getBridgeJob(job.jobId, { hydrateBlobs: true });
  }

  /**
   * Checkpoint partial streaming text and resume cursors for an active bridge job.
   * @param {string} jobId
   * @param {object} [patch]
   * @param {string[]} [secrets]
   * @returns {boolean}
   */
  updateBridgeJobPartial(jobId, patch = {}, secrets = []) {
    this.requireOpen();
    if (typeof jobId !== 'string' || !jobId.trim()) return false;
    const allSecrets = [...this.knownSecrets(), ...secrets];
    const partialPrep = this.preparePayloadText(typeof patch.partialText === 'string' ? patch.partialText : '', secrets);
    const partialBytes = Number.isSafeInteger(patch.partialBytes) && patch.partialBytes >= 0
      ? patch.partialBytes
      : Buffer.byteLength(partialPrep.searchableText, 'utf8');
    const cleanUpstreamId = typeof patch.upstreamResponseId === 'string' && patch.upstreamResponseId
      ? scrubStoredText(patch.upstreamResponseId, allSecrets).slice(0, 256)
      : null;
    const lastSeq = Number.isSafeInteger(patch.lastSequenceNumber) ? patch.lastSequenceNumber : null;
    const historyJson = Array.isArray(patch.retryHistory)
      ? JSON.stringify(scrubDeep(patch.retryHistory, allSecrets))
      : null;
    const cleanContId = typeof patch.continuationId === 'string' && patch.continuationId
      ? scrubStoredText(patch.continuationId, allSecrets).slice(0, 128)
      : null;
    const durationMs = Number.isFinite(patch.durationMs) && patch.durationMs >= 0
      ? Math.round(patch.durationMs)
      : null;
    const now = Number.isFinite(patch.updatedAt) ? Math.trunc(patch.updatedAt) : Date.now();
    const res = this.stmts.updateBridgeJobPartial.run(
      partialPrep.inlineText,
      partialPrep.blobSha256,
      partialBytes,
      cleanUpstreamId,
      lastSeq,
      historyJson,
      cleanContId,
      durationMs,
      now,
      jobId,
    );
    if (res.changes > 0) this.maybeCheckpointWal();
    return res.changes > 0;
  }

  /**
   * Retrieve a persisted LocalBridge job by ID, hydrating external blobs when present.
   * @param {string} jobId
   * @param {{ hydrateBlobs?: boolean }} [options]
   * @returns {object | null}
   */
  getBridgeJob(jobId, { hydrateBlobs = true } = {}) {
    this.requireOpen();
    if (typeof jobId !== 'string' || !jobId.trim()) return null;
    const row = this.stmts.getBridgeJob.get(jobId);
    return row ? this.hydrateBridgeJob(row, hydrateBlobs) : null;
  }

  hydrateBridgeJob(row, hydrateBlobs = true) {
    const partialText = (hydrateBlobs && row.partial_blob_sha256)
      ? (this.readBlobSync(row.partial_blob_sha256) ?? row.partial_text)
      : row.partial_text;
    const finalText = (hydrateBlobs && row.final_blob_sha256)
      ? (this.readBlobSync(row.final_blob_sha256) ?? row.final_text)
      : row.final_text;
    return {
      jobId: row.job_id,
      ownerTokenId: row.owner_token_id,
      status: row.status,
      kind: row.kind,
      model: row.model,
      reasoningEffort: row.reasoning_effort ?? null,
      params: safeJsonParse(row.params_json, {}),
      partialText: partialText ?? '',
      partialBlobSha256: row.partial_blob_sha256 ?? null,
      partialBytes: row.partial_bytes ?? 0,
      finalText: finalText ?? '',
      finalBlobSha256: row.final_blob_sha256 ?? null,
      finalBytes: row.final_bytes ?? 0,
      truncated: Boolean(row.truncated),
      usage: safeJsonParse(row.usage_json, { inputTokens: null, outputTokens: null, totalTokens: null }),
      error: row.error_json ? safeJsonParse(row.error_json, null) : null,
      retryHistory: safeJsonParse(row.retry_history_json, []),
      continuationId: row.continuation_id ?? null,
      parentJobId: row.parent_job_id ?? null,
      upstreamResponseId: row.upstream_response_id ?? null,
      lastSequenceNumber: Number.isSafeInteger(row.last_sequence_number) ? row.last_sequence_number : null,
      durationMs: row.duration_ms ?? 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at ?? null,
    };
  }

  /**
   * Mark any orphaned `running` bridge jobs as `interrupted` with a deterministic continuationId.
   * @param {{ reason?: string, now?: number }} [options]
   * @returns {number}
   */
  markRunningBridgeJobsInterrupted({ reason = '后台服务重启，任务已中断，可使用续写继续完成。', now = Date.now() } = {}) {
    this.requireOpen();
    const rows = this.stmts.listRunningBridgeJobs.all();
    if (!rows.length) return 0;
    const errJson = JSON.stringify({
      code: 'BRIDGE_INTERRUPTED',
      message: scrubStoredText(String(reason), this.knownSecrets()),
      status: 503,
    });
    let changed = 0;
    this.withSavepoint(() => {
      for (const row of rows) {
        const contId = (typeof row.continuation_id === 'string' && row.continuation_id)
          ? row.continuation_id
          : `cont_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
        const dur = Math.max(row.duration_ms ?? 0, Math.max(0, now - (row.created_at ?? now)));
        changed += this.stmts.markBridgeJobInterrupted.run(contId, errJson, dur, now, now, row.job_id).changes;
      }
    });
    if (changed > 0) this.maybeCheckpointWal();
    return changed;
  }

  /**
   * Prune expired and excess finished bridge jobs to keep disk usage bounded.
   * @param {{ ttlMs?: number, maxHistory?: number, now?: number }} [options]
   * @returns {number}
   */
  pruneBridgeJobs({ ttlMs = 30 * 60_000, maxHistory = 64, now = Date.now() } = {}) {
    this.requireOpen();
    let removed = 0;
    const cutoff = now - Math.max(1, ttlMs);
    removed += this.stmts.deleteExpiredBridgeJobs.run(cutoff).changes;
    const remaining = this.stmts.listFinishedBridgeJobIds.all();
    if (remaining.length > maxHistory) {
      this.withSavepoint(() => {
        for (let i = maxHistory; i < remaining.length; i++) {
          removed += this.stmts.deleteBridgeJobById.run(remaining[i].job_id).changes;
        }
      });
    }
    if (removed > 0) this.maybeCheckpointWal();
    return removed;
  }

  /**
   * Purge stored bridge job history (all jobs or scoped to one token).
   * @param {string | null} [ownerTokenId]
   * @returns {number}
   */
  purgeBridgeJobs(ownerTokenId = null) {
    this.requireOpen();
    const removed = typeof ownerTokenId === 'string' && ownerTokenId
      ? this.stmts.purgeOwnerBridgeJobs.run(ownerTokenId).changes
      : this.stmts.purgeAllBridgeJobs.run().changes;
    if (removed > 0) this.maybeCheckpointWal();
    return removed;
  }

  stats() {
    this.requireOpen();
    this.flushDeltas();
    const sessions = this.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n;
    const messages = this.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
    const events = this.db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
    const providers = this.db.prepare('SELECT COUNT(*) AS n FROM providers').get().n;
    const workspaces = this.db.prepare('SELECT COUNT(*) AS n FROM workspaces').get().n;
    const dbBytes = existsSync(this.dbPath) ? statSync(this.dbPath).size : 0;
    const walBytes = existsSync(`${this.dbPath}-wal`) ? statSync(`${this.dbPath}-wal`).size : 0;
    const checkpoints = this.db.prepare('SELECT COUNT(*) AS n FROM thread_checkpoints').get().n;
    return { sessions, messages, events, providers, workspaces, checkpoints, dbBytes, walBytes };
  }

  /**
   * Persist a scrubbed pre-compaction checkpoint for a thread/session.
   * Keeps at most the latest 20 checkpoints per thread to bound database growth.
   * @param {{
   *   threadId: string,
   *   sessionId?: string | null,
   *   trigger?: string,
   *   goal?: string,
   *   latestRequest?: string,
   *   constraints?: string[],
   *   files?: string[],
   *   todo?: string[],
   *   itemCount?: number,
   *   secrets?: string[],
   * }} input
   */
  saveThreadCheckpoint(input) {
    this.requireOpen();
    if (!input || typeof input.threadId !== 'string' || !input.threadId.trim()) {
      throw new Error('保存压缩前 Checkpoint 需要有效的 threadId。');
    }
    const secrets = Array.isArray(input.secrets) ? input.secrets : [];
    const id = `ckpt-${randomUUID()}`;
    const now = Date.now();
    const threadId = input.threadId.trim().slice(0, 128);
    const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim().slice(0, 128) : null;
    const trigger = typeof input.trigger === 'string' && input.trigger.trim() ? input.trigger.trim().slice(0, 32) : 'compact';
    const goal = scrubStoredText(String(input.goal ?? ''), secrets).slice(0, 600);
    const latestRequest = scrubStoredText(String(input.latestRequest ?? ''), secrets).slice(0, 600);
    const constraints = (Array.isArray(input.constraints) ? input.constraints : [])
      .map(item => scrubStoredText(String(item ?? ''), secrets).slice(0, 200))
      .filter(Boolean)
      .slice(0, 24);
    const files = (Array.isArray(input.files) ? input.files : [])
      .map(item => scrubStoredText(String(item ?? ''), secrets).slice(0, 260))
      .filter(Boolean)
      .slice(0, 32);
    const todo = (Array.isArray(input.todo) ? input.todo : [])
      .map(item => scrubStoredText(String(item ?? ''), secrets).slice(0, 200))
      .filter(Boolean)
      .slice(0, 16);
    const itemCount = Number.isSafeInteger(input.itemCount) && input.itemCount >= 0 ? input.itemCount : 0;

    this.withSavepoint(() => {
      this.db.prepare(`
        INSERT INTO thread_checkpoints
          (id, thread_id, session_id, trigger, goal, latest_request, constraints_json, files_json, todo_json, item_count, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        threadId,
        sessionId,
        trigger,
        goal,
        latestRequest,
        JSON.stringify(constraints),
        JSON.stringify(files),
        JSON.stringify(todo),
        itemCount,
        now,
      );

      // Atomically prune older checkpoints beyond the latest 20 for this thread with deterministic tie-breaking.
      this.db.prepare(`
        DELETE FROM thread_checkpoints
        WHERE thread_id = ?
          AND id NOT IN (
            SELECT id FROM thread_checkpoints
            WHERE thread_id = ?
            ORDER BY created_at DESC, rowid DESC
            LIMIT 20
          )
      `).run(threadId, threadId);
    });
    this.maybeCheckpointWal();

    return {
      id,
      threadId,
      sessionId,
      trigger,
      goal,
      latestRequest,
      constraints,
      files,
      todo,
      itemCount,
      createdAt: now,
    };
  }

  /**
   * Read the most recent pre-compaction checkpoint for a thread or session.
   * @param {string} threadOrSessionId
   */
  getLatestThreadCheckpoint(threadOrSessionId) {
    this.requireOpen();
    if (typeof threadOrSessionId !== 'string' || !threadOrSessionId.trim()) return null;
    const key = threadOrSessionId.trim();
    const row = this.db.prepare(`
      SELECT id, thread_id, session_id, trigger, goal, latest_request, constraints_json, files_json, todo_json, item_count, created_at
      FROM thread_checkpoints
      WHERE thread_id = ? OR session_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(key, key);
    if (!row) return null;
    return {
      id: row.id,
      threadId: row.thread_id,
      sessionId: row.session_id,
      trigger: row.trigger,
      goal: row.goal,
      latestRequest: row.latest_request,
      constraints: safeJsonParse(row.constraints_json, []),
      files: safeJsonParse(row.files_json, []),
      todo: safeJsonParse(row.todo_json, []),
      itemCount: row.item_count,
      createdAt: row.created_at,
    };
  }

  /**
   * List recent pre-compaction checkpoints for a thread or session.
   * @param {string} threadOrSessionId
   * @param {number} [limit]
   */
  listThreadCheckpoints(threadOrSessionId, limit = 10) {
    this.requireOpen();
    if (typeof threadOrSessionId !== 'string' || !threadOrSessionId.trim()) return [];
    const key = threadOrSessionId.trim();
    const safeLimit = Math.max(1, Math.min(50, Number.isSafeInteger(limit) ? limit : 10));
    const rows = this.db.prepare(`
      SELECT id, thread_id, session_id, trigger, goal, latest_request, constraints_json, files_json, todo_json, item_count, created_at
      FROM thread_checkpoints
      WHERE thread_id = ? OR session_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(key, key, safeLimit);
    return rows.map(row => ({
      id: row.id,
      threadId: row.thread_id,
      sessionId: row.session_id,
      trigger: row.trigger,
      goal: row.goal,
      latestRequest: row.latest_request,
      constraints: safeJsonParse(row.constraints_json, []),
      files: safeJsonParse(row.files_json, []),
      todo: safeJsonParse(row.todo_json, []),
      itemCount: row.item_count,
      createdAt: row.created_at,
    }));
  }

  /**
   * Count total stored pre-compaction checkpoints.
   * @returns {number}
   */
  countThreadCheckpoints() {
    this.requireOpen();
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM thread_checkpoints').get()?.n ?? 0);
  }

  close({ strict = false } = {}) {
    if (this.closed || !this.db) return { ok: true, error: null };
    let closeError = null;
    try {
      this.flushDeltas();
      this.checkpoint('TRUNCATE');
      this.db.exec('PRAGMA optimize;');
    } catch (err) {
      closeError = err;
      this.lastFlushError = err;
    } finally {
      this.closed = true;
      SqliteStore._openInstances.delete(this);
      try { this.db.close(); } catch { /* ignore */ }
      this.db = null;
      this.stmts = null;
    }
    if (strict && closeError) throw closeError;
    return { ok: !closeError, error: closeError };
  }
}
