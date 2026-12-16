import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { assertNoLinks, writeJson } from './profile-store.mjs';
import { profileId, validateSettings, redact } from './policy.mjs';
import { messageImages } from './execution-items.mjs';
import { CJK_CHAR_RE } from './v3/cjk-search.mjs';

export const LOCAL_CONVERSATION_METHODS = new Set(['conversationCatalog', 'conversationRead', 'conversationUpdate', 'conversationDelete', 'conversationSearch', 'conversationCacheStats', 'conversationCacheClear']);
export const LOCAL_CONVERSATION_FILE = 'bai-local-read.json';
export const LOCAL_CONVERSATION_LIMITS = Object.freeze({
  items: 200, text: 16000, diff: 32000, changes: 32, plan: 100,
  threadBytes: 1024 * 1024, profileBytes: 8 * 1024 * 1024, threads: 64,
  pendingThreads: 64, flushMs: 1000,
});
const PRODUCT = 'bai-independent-local-read';
const PROFILE = /^p-[a-f0-9]{24}$/;
const THREAD = /^[a-zA-Z0-9_-]{1,128}$/;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const size = value => Buffer.byteLength(JSON.stringify(value, null, 2) + '\n');
const unavailable = '本机尚无这段会话的阅读副本。请在原连接中明确恢复会话后再阅读；本地阅读不会启动引擎。';
const partialNotice = '本机已观察片段，可能省略较早消息、工具细节或尚未收到的内容；不是完整历史，也不会回放工具。';
const storageMessage = '本地阅读副本未能保存或读取，已保留原文件；执行任务不受影响，重开后可能缺少最新片段。';
const corrupt = () => new Error('本地阅读副本格式、归属或尺寸无效，已保留原文件。');
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const clip = (value, limit, tail = false) => (tail ? value.slice(-limit) : value.slice(0, limit)).toWellFormed();

function scrub(value, secrets) {
  return redact(value, secrets)
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*["']?\s*[:=]\s*["']?)[^\s"'\\,;]+/gi, '$1[已隐藏密钥]')
    .replace(/\b(?:sk-|rk-|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{8,}/g, '[已隐藏密钥]');
}

// Only fields already projected for the execution UI are retained. Raw RPC
// objects, tool arguments, authentication/configuration and arbitrary JSON are
// never accepted as a second history store.
function projectItem(raw, secrets, truncation) {
  if (!plain(raw) || typeof raw.id !== 'string' || raw.id.length > 256 || typeof raw.type !== 'string' || raw.type.length > 128) return null;
  const item = { id: scrub(raw.id, secrets), type: scrub(raw.type, secrets) };
  const text = (key, limit = LOCAL_CONVERSATION_LIMITS.text, tail = false) => {
    if (typeof raw[key] !== 'string') return;
    const value = scrub(raw[key], secrets);
    item[key] = clip(value, limit, tail);
    if (value.length > limit) { truncation.value = true; item.truncated = { ...item.truncated, [key]: true }; }
  };
  if (['user', 'assistant', 'activity'].includes(raw.role)) item.role = raw.role;
  if (item.role === 'user') {
    const images = messageImages(raw.images, 450_000);
    if (images.length) item.images = images;
  }
  for (const key of ['turnId', 'clientId', 'status', 'phase']) text(key, 256);
  text('text'); text('command'); text('explanation'); text('cwd', 4096); text('output', LOCAL_CONVERSATION_LIMITS.text, true); text('diff', LOCAL_CONVERSATION_LIMITS.diff);
  for (const key of ['exitCode', 'durationMs']) if (raw[key] === null || Number.isFinite(raw[key])) item[key] = raw[key];
  if (Array.isArray(raw.changes)) {
    item.changes = raw.changes.slice(0, LOCAL_CONVERSATION_LIMITS.changes).flatMap(change => {
      if (!plain(change) || typeof change.path !== 'string') return [];
      const result = {};
      for (const key of ['path', 'kind', 'diff', 'movePath']) if (typeof change[key] === 'string') {
        const value = scrub(change[key], secrets), limit = key === 'diff' ? LOCAL_CONVERSATION_LIMITS.diff : 4096;
        result[key] = clip(value, limit);
        if (value.length > limit) truncation.value = true;
      }
      if (plain(change.kind)) {
        result.kind = { type: ['add', 'delete', 'update', 'unknown'].includes(change.kind.type) ? change.kind.type : 'unknown' };
        if (result.kind.type === 'update') result.kind.move_path = typeof change.kind.move_path === 'string' ? clip(scrub(change.kind.move_path, secrets), 4096) : null;
      }
      return [result];
    });
    if (raw.changes.length > LOCAL_CONVERSATION_LIMITS.changes) truncation.value = true;
  }
  if (Array.isArray(raw.plan)) {
    item.plan = raw.plan.slice(0, LOCAL_CONVERSATION_LIMITS.plan).flatMap(entry => plain(entry) && typeof entry.step === 'string'
      ? [{ step: clip(scrub(entry.step, secrets), 4096), status: clip(scrub(typeof entry.status === 'string' ? entry.status : 'pending', secrets), 128) }] : []);
    if (raw.plan.length > LOCAL_CONVERSATION_LIMITS.plan || raw.plan.some(entry => entry?.step?.length > 4096)) truncation.value = true;
  }
  if (plain(raw.truncated)) for (const [key, value] of Object.entries(raw.truncated)) {
    if (['text', 'command', 'explanation', 'cwd', 'output', 'diff', 'changes', 'plan'].includes(key) && value === true) {
      item.truncated = { ...item.truncated, [key]: true }; truncation.value = true;
    }
  }
  return item;
}

function snapshot(threadId, items, secrets, observedAt) {
  const truncation = { value: items.length > LOCAL_CONVERSATION_LIMITS.items };
  const result = { threadId, observedAt, truncated: false, items: [] };
  let bytes = size(result);
  // Size each item once, from newest to oldest. Repeatedly serializing the
  // whole shrinking snapshot would stall the event loop on large tool output.
  for (let index = items.length - 1; index >= Math.max(0, items.length - LOCAL_CONVERSATION_LIMITS.items); index--) {
    const item = projectItem(items[index], secrets, truncation);
    if (!item) { truncation.value = true; continue; }
    const encoded = JSON.stringify(item, null, 2);
    const retainedBytes = Buffer.byteLength(encoded) + encoded.split('\n').length * 6 + 2;
    if (bytes + retainedBytes > LOCAL_CONVERSATION_LIMITS.threadBytes) { truncation.value = true; break; }
    bytes += retainedBytes; result.items.push(item);
  }
  result.items.reverse(); result.truncated = truncation.value;
  return result;
}

function envelope(id, entries) { return { schema: 1, product: PRODUCT, profileId: id, entries }; }

// Also used by offline snapshot validation. Cache data cannot establish thread
// ownership; every entry must already be present in the application's index.
export function validateLocalConversationCache(value, record) {
  if (!plain(value) || value.schema !== 1 || value.product !== PRODUCT || value.profileId !== record.id
    || !PROFILE.test(record.id) || !Array.isArray(value.entries) || value.entries.length > LOCAL_CONVERSATION_LIMITS.threads
    || Object.keys(value).some(key => !['schema', 'product', 'profileId', 'entries'].includes(key)) || size(value) > LOCAL_CONVERSATION_LIMITS.profileBytes) throw corrupt();
  const seen = new Set();
  for (const entry of value.entries) {
    if (!plain(entry) || typeof entry.threadId !== 'string' || !THREAD.test(entry.threadId) || seen.has(entry.threadId)
      || !record.threads.some(thread => thread.id === entry.threadId) || !timestamp(entry.observedAt) || typeof entry.truncated !== 'boolean'
      || !Array.isArray(entry.items) || entry.items.length > LOCAL_CONVERSATION_LIMITS.items
      || Object.keys(entry).some(key => !['threadId', 'observedAt', 'truncated', 'items'].includes(key)) || size(entry) > LOCAL_CONVERSATION_LIMITS.threadBytes) throw corrupt();
    seen.add(entry.threadId);
    for (const item of entry.items) {
      const projected = projectItem(item, [], { value: false });
      if (!projected || !isDeepStrictEqual(projected, item)) throw corrupt();
    }
  }
  return value;
}

async function fileInfo(file, limit) {
  await assertNoLinks(file);
  let info;
  try { info = await fs.lstat(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > limit) throw corrupt();
  return info;
}

async function readJson(file, limit) {
  const before = await fileInfo(file, limit);
  if (!before) return null;
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (opened.ino !== before.ino || opened.dev !== before.dev || opened.nlink !== 1 || opened.size > limit) throw corrupt();
    const bytes = Buffer.alloc(opened.size + 1);
    let count = 0;
    while (count < bytes.length) { const { bytesRead } = await handle.read(bytes, count, bytes.length - count, null); if (!bytesRead) break; count += bytesRead; }
    const after = await handle.stat();
    await assertNoLinks(file);
    const current = await fs.lstat(file);
    if (count !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs
      || after.nlink !== 1 || current.ino !== before.ino || current.dev !== before.dev) throw corrupt();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count)));
  } finally { await handle.close(); }
}

function checkParams(input, allowed) {
  if (!plain(input) || Object.keys(input).some(key => !allowed.includes(key))) throw new Error('本地阅读操作包含不支持的参数。');
}

export class LocalConversations extends EventEmitter {
  constructor(store, { primaryDb = null } = {}) {
    super(); this.store = store; this.primaryDb = primaryDb; this.profiles = new Map(); this.pending = new Map(); this.observed = new Map();
    this.knownSecrets = new Map(); this.revision = 0; this.timer = null; this.saving = false; this.queue = Promise.resolve(); this.closed = false;
    this.flushQueued = false; this.backlogError = null; this.primaryDbError = null;
  }

  hasPrimaryDb() {
    return Boolean(this.primaryDb && !this.primaryDb.closed);
  }

  sqliteSessionId(profileId, threadId) {
    return `legacy-${profileId}-${threadId}`;
  }

  syncToPrimaryDb(record, threadId, items, observedAt, secrets = []) {
    if (!this.hasPrimaryDb() || !record || !threadId) return false;
    try {
      const thread = record.threads.find(t => t.id === threadId);
      const sessionId = this.sqliteSessionId(record.id, threadId);
      const ts = observedAt && Number.isFinite(Date.parse(observedAt)) ? Date.parse(observedAt) : Date.now();
      const meta = thread ? this.metadata(record, thread, secrets) : null;
      const existingSess = this.primaryDb.getSession(sessionId);
      const mergedSourceMeta = {
        ...(existingSess?.sourceMeta ?? {}),
        projectId: meta?.projectId ?? record.projectId ?? existingSess?.sourceMeta?.projectId ?? null,
        workspacePath: meta?.workspacePath ?? record.settings.workspacePath,
        baseUrl: record.settings.baseUrl,
      };
      this.primaryDb.upsertSession({
        id: sessionId,
        // Omit workspaceId/providerId so existing imported bindings are NEVER wiped to null!
        engineKind: 'codex',
        externalThreadId: threadId,
        legacyProfileId: record.id,
        title: meta?.title || thread?.title || '新对话',
        titleLocked: thread?.titleLockedByUser === true,
        model: meta?.model || record.settings.model,
        permissionMode: thread?.permission || record.settings.executionMode || 'project',
        pinned: thread?.pinned === true,
        archived: thread?.archived === true,
        sourceMeta: mergedSourceMeta,
        createdAt: thread?.createdAt && Number.isFinite(Date.parse(thread.createdAt)) ? Date.parse(thread.createdAt) : ts,
        updatedAt: ts,
      }, secrets);
      this.primaryDb.mergeSessionMessagesIncremental(sessionId, items, secrets, { updatedAt: ts });
      this.primaryDbError = null;
      return true;
    } catch {
      /* Primary DB sync error must never break live turn execution */
      this.primaryDbError = storageMessage;
      return false;
    }
  }

  async init() {
    for (const record of Object.values(this.store.index.profiles)) await this.load(record);
    return this;
  }

  record(id, threadId) {
    if (typeof id !== 'string' || !PROFILE.test(id) || !Object.hasOwn(this.store.index.profiles, id)) throw new Error('此连接不属于本应用。');
    const record = this.store.index.profiles[id];
    if (record.id !== id || profileId(validateSettings(record.settings)) !== id) throw new Error('本地会话连接归属无效。');
    if (threadId !== undefined && (typeof threadId !== 'string' || !THREAD.test(threadId) || !record.threads.some(thread => thread.id === threadId))) throw new Error('此会话不属于指定连接。');
    return record;
  }

  async assertOwned(record) {
    if (this.record(record.id) !== record) throw new Error('本地会话连接归属无效。');
    const dir = this.store.profileRoot(record.id);
    await assertNoLinks(dir);
    const info = await fs.lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) throw corrupt();
    const marker = await readJson(path.join(dir, 'bai-profile.json'), 32 * 1024);
    if (marker?.product !== 'bai-independent-agent' || marker?.id !== record.id || JSON.stringify(marker.settings) !== JSON.stringify(record.settings)) throw new Error('本地会话配置标记归属无效。');
    return path.join(dir, LOCAL_CONVERSATION_FILE);
  }

  async load(record) {
    if (this.profiles.has(record.id)) { const state = this.profiles.get(record.id); await state.loading; return state; }
    const state = { entries: new Map(), error: null, blocked: false, diskValue: null, loading: null };
    this.profiles.set(record.id, state);
    state.loading = (async () => {
      try {
        const file = await this.assertOwned(record), value = await readJson(file, LOCAL_CONVERSATION_LIMITS.profileBytes);
        if (value) for (const entry of validateLocalConversationCache(value, record).entries) state.entries.set(entry.threadId, entry);
        state.diskValue = value;
      } catch {
        // When V3 SQLite (`primaryDb`) is active, legacy `bai-local-read.json` is strictly
        // a best-effort one-time read-only fallback and never blocks or raises cache errors.
        if (!this.hasPrimaryDb()) {
          state.error = storageMessage;
          state.blocked = true;
        }
      }
    })();
    await state.loading; state.loading = null;
    return state;
  }

  view() { return { revision: this.revision, pending: this.saving || this.pending.size > 0, error: this.primaryDbError ?? [...this.profiles.values()].find(state => state.error)?.error ?? this.backlogError }; }

  observe(record, threadId, items, secrets = []) {
    if (this.closed || !record || !Array.isArray(items) || this.store.index.profiles[record.id] !== record || !record.threads.some(thread => thread.id === threadId)) return;
    const key = `${record.id}/${threadId}`;
    if (this.observed.get(key)?.deref() === items) return;
    this.observed.set(key, new WeakRef(items));
    if (this.observed.size > LOCAL_CONVERSATION_LIMITS.pendingThreads * 2) this.observed.delete(this.observed.keys().next().value);
    let known = this.knownSecrets.get(record.id);
    if (!known) this.knownSecrets.set(record.id, known = new Set());
    for (const secret of secrets) if (typeof secret === 'string' && secret) known.add(secret);
    if (!this.pending.has(key) && this.pending.size >= LOCAL_CONVERSATION_LIMITS.pendingThreads) {
      const oldest = this.pending.keys().next().value;
      this.pending.delete(oldest); this.observed.delete(oldest);
      this.backlogError = '本地阅读副本暂存超过 64 条，较早片段未保存；执行任务不受影响，可在原连接中恢复会话后重新生成副本。';
    }
    this.pending.set(key, { record, threadId, items, observedAt: new Date().toISOString() });
    // A burst schedules one flush. Even a synchronous event flood cannot keep
    // unbounded references to old execution arrays or enqueue unlimited writes.
    if (this.pending.size >= LOCAL_CONVERSATION_LIMITS.pendingThreads) void this.flush();
    else if (!this.timer) { this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, LOCAL_CONVERSATION_LIMITS.flushMs); this.timer.unref?.(); }
  }

  metadata(record, thread, secrets) {
    secrets = [...this.knownSecrets.get(record.id) ?? [], ...secrets];
    const explicitlyUnbound = thread.projectId === null;
    const threadProject = typeof thread.projectId === 'string' && Object.hasOwn(this.store.index.projects, thread.projectId)
      ? this.store.index.projects[thread.projectId] : null;
    const workspacePath = explicitlyUnbound
      ? record.settings.workspacePath
      : threadProject ? threadProject.mounts.local : record.settings.workspacePath;
    const projectId = explicitlyUnbound ? null : (threadProject ? thread.projectId : record.projectId);
    return { id: thread.id, threadId: thread.id, profileId: record.id, projectId,
      title: clip(scrub(typeof thread.title === 'string' ? thread.title : '新对话', secrets), 512),
      workspacePath: scrub(workspacePath, secrets), model: scrub(record.settings.model, secrets),
      baseUrl: scrub(record.settings.baseUrl, secrets), host: scrub(new URL(record.settings.baseUrl).host, secrets),
      createdAt: timestamp(thread.createdAt) ? thread.createdAt : null,
      pinned: thread.pinned === true, archived: thread.archived === true,
      titleLockedByUser: thread.titleLockedByUser === true,
      pendingReview: Object.values(record.submissions ?? {}).some(submission => submission.threadId === thread.id && !submission.reviewedAt
        && (submission.reviewRequired || ['starting', 'uncertain'].includes(submission.status))) };
  }

  async invoke(method, params = {}, secrets = []) {
    if (method === 'conversationCatalog') {
      checkParams(params, []);
      const conversations = [];
      const seenKeys = new Set();
      for (const record of Object.values(this.store.index.profiles)) {
        this.record(record.id);
        const state = await this.load(record);
        for (const thread of record.threads) {
          if (typeof thread.id !== 'string' || !THREAD.test(thread.id)) throw new Error('本地会话索引无效。');
          const key = `${record.id}/${thread.id}`;
          seenKeys.add(key);
          const pending = this.pending.get(key), entry = state.entries.get(thread.id);
          const dbSession = this.primaryDb && !this.primaryDb.closed
            ? this.primaryDb.getSession(this.sqliteSessionId(record.id, thread.id))
            : null;
          const available = Boolean(pending || entry || (dbSession && dbSession.messageCount > 0));
          const observedAt = pending?.observedAt ?? (dbSession ? new Date(dbSession.updatedAt).toISOString() : null) ?? entry?.observedAt ?? null;
          conversations.push({
            ...this.metadata(record, thread, secrets),
            readAvailability: available ? 'available' : 'unavailable',
            observedAt,
            partial: !dbSession,
          });
        }
      }
      if (this.primaryDb && !this.primaryDb.closed) {
        for (const sess of this.primaryDb.listSessions({ limit: 10000 })) {
          const profId = sess.legacyProfileId || sess.id;
          const tid = sess.externalThreadId || sess.id;
          const key = `${profId}/${tid}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          const baseUrl = sess.sourceMeta?.baseUrl || '';
          let host = '';
          try { host = baseUrl ? new URL(baseUrl).host : ''; } catch {}
          conversations.push({
            id: tid,
            threadId: tid,
            sessionId: sess.id,
            profileId: profId,
            projectId: sess.workspaceId ?? sess.sourceMeta?.projectId ?? null,
            title: sess.title,
            workspacePath: sess.sourceMeta?.workspacePath || sess.sourceMeta?.cwd || '',
            model: sess.model || '',
            baseUrl,
            host,
            createdAt: new Date(sess.createdAt).toISOString(),
            pinned: sess.pinned,
            archived: sess.archived,
            titleLockedByUser: sess.titleLocked,
            pendingReview: false,
            readAvailability: 'available',
            observedAt: new Date(sess.updatedAt).toISOString(),
            partial: false,
          });
        }
      }
      conversations.sort((a, b) => Number(b.pinned) - Number(a.pinned));
      return { conversations, cache: this.view() };
    }
    if (method === 'conversationUpdate') return this.updateConversation(params, secrets);
    if (method === 'conversationDelete') return this.deleteConversation(params, secrets);
    if (method === 'conversationSearch') return this.searchConversations(params, secrets);
    if (method === 'conversationCacheStats') { checkParams(params, []); return this.cacheStats(); }
    if (method === 'conversationCacheClear') { checkParams(params, ['profileId']); return this.clearCache(params.profileId); }
    if (method !== 'conversationRead') throw new Error('不支持此本地阅读操作。');
    checkParams(params, ['profileId', 'threadId', 'sessionId']);
    if (typeof params.threadId !== 'string') throw new Error('本地阅读需要有效的会话 ID。');
    // Support reading imported/historical sessions directly from V3 SQLite by exact scoped identity
    // (works even when profileId exists in profiles.json without this threadId, and NEVER falls back to unscoped threadId).
    const hasProfile = Object.hasOwn(this.store.index.profiles, params.profileId);
    const hasActiveThread = hasProfile && this.store.index.profiles[params.profileId].threads.some(t => t.id === params.threadId);
    if (this.primaryDb && !this.primaryDb.closed && !hasActiveThread) {
      let dbSess = null;
      if (typeof params.sessionId === 'string' && params.sessionId) {
        const cand = this.primaryDb.getSession(params.sessionId);
        if (cand && (cand.legacyProfileId === params.profileId || cand.id === params.profileId) && (cand.externalThreadId === params.threadId || cand.id === params.threadId)) {
          dbSess = cand;
        }
      }
      if (!dbSess && typeof params.profileId === 'string') {
        const nativeCand = params.profileId === params.threadId ? this.primaryDb.getSession(params.threadId) : null;
        dbSess = this.primaryDb.getSession(this.sqliteSessionId(params.profileId, params.threadId))
          ?? this.primaryDb.findSessionByLegacy(params.profileId, params.threadId)
          ?? (nativeCand && !nativeCand.legacyProfileId && !nativeCand.externalThreadId ? nativeCand : null);
      }
      if (dbSess) {
        const items = this.primaryDb.getSessionMessages(dbSess.id, { hydrateBlobs: true }).map(item => {
          const { rowid, storageId, sessionId, seq, kind, createdAt, updatedAt, blobSha256, blobBytes, outputBlobSha256, outputBlobBytes, ...rest } = item;
          return rest.role ? rest : { ...rest, role: 'activity' };
        });
        const baseUrl = dbSess.sourceMeta?.baseUrl || '';
        let host = '';
        try { host = baseUrl ? new URL(baseUrl).host : ''; } catch {}
        return {
          id: dbSess.externalThreadId || dbSess.id,
          threadId: dbSess.externalThreadId || dbSess.id,
          sessionId: dbSess.id,
          profileId: dbSess.legacyProfileId || dbSess.id,
          projectId: dbSess.workspaceId ?? dbSess.sourceMeta?.projectId ?? null,
          title: dbSess.title,
          workspacePath: dbSess.sourceMeta?.workspacePath || dbSess.sourceMeta?.cwd || '',
          model: dbSess.model || '',
          baseUrl,
          host,
          createdAt: new Date(dbSess.createdAt).toISOString(),
          pinned: dbSess.pinned,
          archived: dbSess.archived,
          titleLockedByUser: dbSess.titleLocked,
          pendingReview: false,
          availability: 'available',
          reason: null,
          notice: partialNotice,
          observedAt: new Date(dbSess.updatedAt).toISOString(),
          partial: false,
          truncated: false,
          items: redact(items, secrets),
          cache: this.view(),
        };
      }
    }
    const record = this.record(params.profileId, params.threadId), file = await this.assertOwned(record);
    const state = await this.load(record);
    const pending = this.pending.get(`${record.id}/${params.threadId}`);
    if (this.hasPrimaryDb()) {
      if (pending) {
        const entry = snapshot(pending.threadId, pending.items, [...this.knownSecrets.get(record.id) ?? [], ...secrets], pending.observedAt);
        return {
          ...this.metadata(record, record.threads.find(t => t.id === params.threadId), secrets),
          availability: 'available',
          reason: null,
          notice: partialNotice,
          observedAt: entry.observedAt,
          partial: true,
          truncated: entry.truncated,
          items: redact(structuredClone(entry.items), secrets).map(item => item.role ? item : { ...item, role: 'activity' }),
          cache: this.view(),
        };
      }
      const dbSess = this.primaryDb.getSession(this.sqliteSessionId(record.id, params.threadId));
      if (dbSess && dbSess.messageCount > 0) {
        const dbItems = this.primaryDb.getSessionMessages(dbSess.id, { hydrateBlobs: true }).map(item => {
          const { rowid, storageId, sessionId, seq, kind, createdAt, updatedAt, blobSha256, blobBytes, outputBlobSha256, outputBlobBytes, ...rest } = item;
          return rest.role ? rest : { ...rest, role: 'activity' };
        });
        return {
          ...this.metadata(record, record.threads.find(t => t.id === params.threadId), secrets),
          availability: 'available',
          reason: null,
          notice: partialNotice,
          observedAt: new Date(dbSess.updatedAt).toISOString(),
          partial: true,
          truncated: false,
          items: redact(dbItems, secrets),
          cache: this.view(),
        };
      }
      // One-time read-only fallback for unmigrated legacy `bai-local-read.json` entries.
      const legacyEntry = state.entries.get(params.threadId);
      return {
        ...this.metadata(record, record.threads.find(t => t.id === params.threadId), secrets),
        availability: legacyEntry ? 'available' : 'unavailable',
        reason: legacyEntry ? null : 'not-cached',
        notice: legacyEntry ? partialNotice : unavailable,
        observedAt: legacyEntry?.observedAt ?? null,
        partial: true,
        truncated: legacyEntry?.truncated ?? false,
        items: legacyEntry
          ? redact(structuredClone(legacyEntry.items), secrets).map(item => item.role ? item : { ...item, role: 'activity' })
          : [],
        cache: this.view(),
      };
    }
    try { await fileInfo(file, LOCAL_CONVERSATION_LIMITS.profileBytes); }
    catch { const changed = state.error !== storageMessage; state.error = storageMessage;
      if (changed) { this.revision++; this.emit('change'); }
      return { ...this.metadata(record, record.threads.find(t => t.id === params.threadId), secrets),
      availability: 'unavailable', reason: 'cache-error', notice: storageMessage, observedAt: null, partial: true, truncated: false, items: [], cache: this.view() }; }
    const entry = pending ? snapshot(pending.threadId, pending.items, [...this.knownSecrets.get(record.id) ?? [], ...secrets], pending.observedAt) : state.entries.get(params.threadId);
    return { ...this.metadata(record, record.threads.find(t => t.id === params.threadId), secrets),
      availability: entry ? 'available' : 'unavailable', reason: entry ? null : state.error ? 'cache-error' : 'not-cached',
      notice: entry ? partialNotice : state.error ?? unavailable, observedAt: entry?.observedAt ?? null, partial: true,
      truncated: entry?.truncated ?? false, items: entry ? redact(structuredClone(entry.items), secrets)
        .map(item => item.role ? item : { ...item, role: 'activity' }) : [], cache: this.view() };
  }

  async persistEntries(record, state) {
    if (this.hasPrimaryDb() || state.blocked) return;
    const sorted = [...state.entries.values()].sort((a, b) => b.observedAt.localeCompare(a.observedAt)).slice(0, LOCAL_CONVERSATION_LIMITS.threads);
    const entries = [];
    let bytes = size(envelope(record.id, []));
    for (const entry of sorted) {
      const encoded = JSON.stringify(entry, null, 2), retainedBytes = Buffer.byteLength(encoded) + encoded.split('\n').length * 4 + 2;
      if (bytes + retainedBytes > LOCAL_CONVERSATION_LIMITS.profileBytes) break;
      bytes += retainedBytes; entries.push(entry);
    }
    state.entries = new Map(entries.map(entry => [entry.threadId, entry]));
    const file = await this.assertOwned(record);
    const current = await readJson(file, LOCAL_CONVERSATION_LIMITS.profileBytes);
    if (!isDeepStrictEqual(current, state.diskValue)) throw corrupt();
    const value = validateLocalConversationCache(envelope(record.id, entries), record);
    await writeJson(file, value);
    state.diskValue = value;
  }

  async updateConversation(params, secrets) {
    checkParams(params, ['profileId', 'threadId', 'title', 'pinned', 'archived']);
    const record = this.record(params.profileId, params.threadId);
    const thread = record.threads.find(item => item.id === params.threadId);

    // Validate all inputs before mutating in-memory thread state.
    let nextTitle;
    if (params.title !== undefined) {
      if (typeof params.title !== 'string') throw new Error('会话标题无效。');
      const title = clip(scrub(params.title, [...this.knownSecrets.get(record.id) ?? [], ...secrets]).trim(), 512);
      if (!title) throw new Error('会话标题不能为空。');
      nextTitle = title;
    }
    const nextFlags = {};
    for (const key of ['pinned', 'archived']) {
      if (params[key] === undefined) continue;
      if (typeof params[key] !== 'boolean') throw new Error('会话标记无效。');
      nextFlags[key] = params[key];
    }

    const prevTitle = thread.title;
    const prevLocked = thread.titleLockedByUser;
    const prevPinned = thread.pinned;
    const prevArchived = thread.archived;

    if (nextTitle !== undefined) {
      thread.title = nextTitle;
      thread.titleLockedByUser = true;
    }
    for (const [key, val] of Object.entries(nextFlags)) {
      if (val === true) thread[key] = true;
      else delete thread[key];
    }

    try {
      await this.store.save();
    } catch (error) {
      thread.title = prevTitle;
      if (prevLocked === undefined) delete thread.titleLockedByUser; else thread.titleLockedByUser = prevLocked;
      if (prevPinned === undefined) delete thread.pinned; else thread.pinned = prevPinned;
      if (prevArchived === undefined) delete thread.archived; else thread.archived = prevArchived;
      throw error;
    }
    if (this.primaryDb && !this.primaryDb.closed) {
      const sessId = this.sqliteSessionId(record.id, thread.id);
      if (this.primaryDb.getSession(sessId)) {
        this.primaryDb.upsertSession({
          id: sessId,
          title: thread.title,
          titleLocked: thread.titleLockedByUser === true,
          pinned: thread.pinned === true,
          archived: thread.archived === true,
        }, secrets);
      }
    }
    this.revision++; this.emit('change');
    return { ...this.metadata(record, thread, secrets) };
  }

  async deleteConversation(params, secrets) {
    checkParams(params, ['profileId', 'threadId']);
    const record = this.record(params.profileId, params.threadId);
    const key = `${record.id}/${params.threadId}`;
    this.pending.delete(key); this.observed.delete(key);
    record.threads = record.threads.filter(item => item.id !== params.threadId);
    const state = await this.load(record);
    const hadEntry = state.entries.delete(params.threadId);
    await this.store.save();
    if (this.hasPrimaryDb()) {
      this.primaryDb.deleteSession(this.sqliteSessionId(record.id, params.threadId));
    } else if (hadEntry) {
      try { await this.persistEntries(record, state); } catch { state.error = storageMessage; }
    }
    this.revision++; this.emit('change');
    return { deleted: true, profileId: record.id, threadId: params.threadId };
  }

  async searchConversations(params, secrets) {
    checkParams(params, ['query']);
    if (typeof params.query !== 'string') throw new Error('搜索词无效。');
    const trimmed = params.query.trim();
    const minLen = (this.primaryDb && !this.primaryDb.closed && CJK_CHAR_RE.test(trimmed)) ? 1 : 2;
    const needle = trimmed.toLocaleLowerCase();
    if (needle.length < minLen || needle.length > 200) {
      throw new Error(minLen === 1 ? '搜索词需要在 1 到 200 个字符之间。' : '搜索词需要在 2 到 200 个字符之间。');
    }
    if (this.primaryDb && !this.primaryDb.closed) {
      // Flush pending observations to SQLite first so freshly observed turns are immediately searchable.
      if (this.pending.size) {
        for (const pendingEntry of this.pending.values()) {
          this.syncToPrimaryDb(pendingEntry.record, pendingEntry.threadId, pendingEntry.items, pendingEntry.observedAt, [...this.knownSecrets.get(pendingEntry.record.id) ?? [], ...secrets]);
        }
      }
      const res = this.primaryDb.searchMessages({ query: trimmed, limit: 50, minAsciiLength: 2 });
      const matches = res.matches.map(hit => {
        const rec = Object.hasOwn(this.store.index.profiles, hit.profileId) ? this.store.index.profiles[hit.profileId] : null;
        const thread = rec?.threads.find(t => t.id === hit.threadId);
        if (rec && thread) {
          return {
            ...this.metadata(rec, thread, secrets),
            itemId: hit.itemId,
            ...(hit.turnId ? { turnId: hit.turnId } : {}),
            snippet: hit.snippet,
            matchCount: 1,
          };
        }
        const sess = this.primaryDb.getSession(hit.sessionId);
        const baseUrl = sess?.sourceMeta?.baseUrl || '';
        let host = '';
        try { host = baseUrl ? new URL(baseUrl).host : ''; } catch {}
        return {
          id: hit.threadId,
          threadId: hit.threadId,
          sessionId: hit.sessionId,
          profileId: hit.profileId,
          projectId: hit.workspaceId ?? sess?.sourceMeta?.projectId ?? null,
          title: hit.title,
          workspacePath: sess?.sourceMeta?.workspacePath || sess?.sourceMeta?.cwd || '',
          model: hit.model || '',
          baseUrl,
          host,
          createdAt: sess ? new Date(sess.createdAt).toISOString() : null,
          pinned: hit.pinned,
          archived: hit.archived,
          titleLockedByUser: sess?.titleLocked ?? false,
          pendingReview: false,
          itemId: hit.itemId,
          ...(hit.turnId ? { turnId: hit.turnId } : {}),
          snippet: hit.snippet,
          matchCount: 1,
        };
      });
      return { matches, total: res.total };
    }
    const matches = [];
    let total = 0;
    for (const record of Object.values(this.store.index.profiles)) {
      this.record(record.id);
      const state = await this.load(record);
      for (const thread of record.threads) {
        const pendingEntry = this.pending.get(`${record.id}/${thread.id}`);
        const entry = pendingEntry ? snapshot(pendingEntry.threadId, pendingEntry.items, [...this.knownSecrets.get(record.id) ?? [], ...secrets], pendingEntry.observedAt) : state.entries.get(thread.id);
        if (!entry) continue;
        let matchCount = 0, hit = null;
        for (const item of entry.items) {
          for (const field of ['text', 'command', 'output', 'explanation']) {
            if (typeof item[field] !== 'string') continue;
            const flat = item[field].replace(/\s+/g, ' ');
            const index = flat.toLocaleLowerCase().indexOf(needle);
            if (index < 0) continue;
            matchCount++;
            if (!hit) hit = { itemId: item.id, ...(item.turnId ? { turnId: item.turnId } : {}), snippet: `${index > 40 ? '…' : ''}${flat.slice(Math.max(0, index - 40), index + needle.length + 60)}${index + needle.length + 60 < flat.length ? '…' : ''}` };
            break;
          }
          if (matchCount >= 20) break;
        }
        if (hit) {
          total++;
          if (matches.length < 50) matches.push({ ...this.metadata(record, thread, secrets), itemId: hit.itemId, ...(hit.turnId ? { turnId: hit.turnId } : {}), snippet: hit.snippet, matchCount });
        }
      }
    }
    return { matches, total };
  }

  async cacheStats() {
    const profiles = [];
    for (const record of Object.values(this.store.index.profiles)) {
      this.record(record.id);
      const state = await this.load(record);
      let bytes = 0;
      try { bytes = (await fs.lstat(await this.assertOwned(record))).size; } catch { /* A missing or unverifiable cache file counts as zero bytes. */ }
      profiles.push({ profileId: record.id, entries: state.entries.size, bytes });
    }
    return { profiles, totalEntries: profiles.reduce((sum, item) => sum + item.entries, 0), totalBytes: profiles.reduce((sum, item) => sum + item.bytes, 0) };
  }

  async clearCache(profileId) {
    for (const record of profileId === undefined ? Object.values(this.store.index.profiles) : [this.record(profileId)]) {
      this.record(record.id);
      const state = await this.load(record);
      const file = await this.assertOwned(record);
      for (const key of [...this.pending.keys()]) if (key.startsWith(`${record.id}/`)) { this.pending.delete(key); this.observed.delete(key); }
      state.entries.clear(); state.diskValue = null;
      await fs.rm(file, { force: true });
      state.blocked = false; state.error = null;
    }
    this.revision++; this.emit('change');
    return this.cacheStats();
  }

  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.flushQueued) return this.queue;
    this.flushQueued = true;
    const run = this.queue.then(async () => {
      this.flushQueued = false;
      if (!this.pending.size) return;
      const pending = [...this.pending.values()]; this.pending.clear(); this.saving = true;
      const affected = new Map();
      try {
        if (this.hasPrimaryDb()) {
          // V3 SQLite sole-writer mode: write strictly to SQLite and NEVER touch `bai-local-read.json`.
          for (const entry of pending) {
            const entrySecrets = [...this.knownSecrets.get(entry.record.id) ?? []];
            this.syncToPrimaryDb(entry.record, entry.threadId, entry.items, entry.observedAt, entrySecrets);
          }
          return;
        }
        for (const entry of pending) {
          const entrySecrets = [...this.knownSecrets.get(entry.record.id) ?? []];
          const state = await this.load(entry.record);
          const projected = snapshot(entry.threadId, entry.items, entrySecrets, entry.observedAt);
          state.entries.set(entry.threadId, projected); affected.set(entry.record.id, { record: entry.record, state });
        }
        for (const { record, state } of affected.values()) {
          const entries = [];
          let bytes = size(envelope(record.id, []));
          for (const entry of [...state.entries.values()].sort((a, b) => b.observedAt.localeCompare(a.observedAt)).slice(0, LOCAL_CONVERSATION_LIMITS.threads)) {
            const encoded = JSON.stringify(entry, null, 2), retainedBytes = Buffer.byteLength(encoded) + encoded.split('\n').length * 4 + 2;
            if (bytes + retainedBytes > LOCAL_CONVERSATION_LIMITS.profileBytes) break;
            bytes += retainedBytes; entries.push(entry);
          }
          state.entries = new Map(entries.map(entry => [entry.threadId, entry]));
          try {
            const file = await this.assertOwned(record);
            const current = await readJson(file, LOCAL_CONVERSATION_LIMITS.profileBytes);
            if (state.blocked && current !== null) throw corrupt();
            if (!isDeepStrictEqual(current, state.diskValue)) throw corrupt();
            const value = validateLocalConversationCache(envelope(record.id, entries), record);
            await writeJson(file, value);
            state.diskValue = value;
            state.blocked = false;
            state.error = null;
          } catch { state.error = storageMessage; }
        }
      } catch { for (const { state } of affected.values()) state.error = storageMessage; }
      finally { this.saving = false; this.revision++; this.emit('change'); }
    });
    // Cache failures never reject an accepted model submission or shutdown.
    this.queue = run.catch(() => {});
    return this.queue;
  }

  async close() { this.closed = true; await this.flush(); this.knownSecrets.clear(); this.observed.clear(); }
}
