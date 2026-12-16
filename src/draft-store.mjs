import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { assertNoLinks, optionalJson, safeDirectory, writeJson } from './profile-store.mjs';
import { normalizeWorkspacePath } from './workspace-files.mjs';

export const DRAFT_LIMITS = Object.freeze({
  maxEntries: 32,
  maxTotalBytes: 8 * 1024 * 1024,
  maxChatCharacters: 50_000,
  maxFileBytes: 2 * 1024 * 1024,
  // Form drafts (settings/rules/memory/extensions) get their own small quota
  // inside the global caps so a burst of chat drafts cannot evict them.
  maxFormEntries: 8,
  maxFormBytes: 256 * 1024,
  maxAttachments: 8,
  maxAttachmentPathLength: 1024,
  maxAttachmentNameLength: 256,
  // Measured as UTF-8 byte length of the full image Data URL string (consistent with
  // frontend `app-store.js` and persisted JSON capacity limits; kept backward-compatible).
  maxAttachmentImageBytes: 4 * 1024 * 1024,
  maxTotalAttachmentBytes: 8 * 1024 * 1024,
});

// Reserved scope for chat input written before any connection exists. It may
// only ever hold the not-yet-created thread's text.
export const UNCONFIGURED_PROFILE_ID = 'unconfigured';
export const FORM_DRAFT_IDS = Object.freeze(['settings', 'rules', 'memory', 'mcp', 'import', 'project-rename']);

const operations = new Map();
const hash = value => createHash('sha256').update(value).digest('hex');
const keyPattern = /^[a-f0-9]{64}$/;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const failure = (code, message) => Object.assign(new Error(message), { code });
const corrupt = () => failure('DRAFT_STATE', '草稿状态损坏或版本不受支持，已保留原文件。');
const emptyState = () => ({ schema: 1, entries: [] });
const serializedSize = state => Buffer.byteLength(JSON.stringify(state, null, 2) + '\n', 'utf8');
const IMAGE_DATA_URL_PREFIX = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/;
const BASE64_BODY = /^[A-Za-z0-9+/]+={0,2}$/;

function normalizeAttachments(rawAttachments) {
  if (rawAttachments === undefined) return undefined;
  if (!Array.isArray(rawAttachments)) throw failure('DRAFT_INPUT', '草稿附件必须为数组。');
  if (rawAttachments.length === 0) return undefined;
  if (rawAttachments.length > DRAFT_LIMITS.maxAttachments) {
    throw failure('DRAFT_LIMIT', `单个草稿最多支持 ${DRAFT_LIMITS.maxAttachments} 个附件。`);
  }
  const normalized = [];
  for (const item of rawAttachments) {
    if (!plain(item)) throw failure('DRAFT_INPUT', '草稿附件项必须是普通对象。');
    const hasPath = Object.hasOwn(item, 'path');
    const hasImage = Object.hasOwn(item, 'image');
    if (hasPath && hasImage) {
      throw failure('DRAFT_INPUT', '草稿附件项不能同时包含 path 和 image 字段。');
    }
    if (hasPath) {
      if (Object.keys(item).some(key => key !== 'path')) {
        throw failure('DRAFT_INPUT', '文件路径附件包含不支持的字段。');
      }
      if (typeof item.path !== 'string' || !item.path.isWellFormed() || !item.path.trim()) {
        throw failure('DRAFT_INPUT', '附件路径必须为非空字符串。');
      }
      if (/[\x00-\x1f\x7f]/.test(item.path)) {
        throw failure('DRAFT_INPUT', '附件路径不能包含控制字符。');
      }
      if (item.path.length > DRAFT_LIMITS.maxAttachmentPathLength) {
        throw failure('DRAFT_LIMIT', `附件路径超过 ${DRAFT_LIMITS.maxAttachmentPathLength} 字符上限。`);
      }
      normalized.push({ path: item.path });
      continue;
    }
    if (hasImage) {
      if (Object.keys(item).some(key => key !== 'image' && key !== 'name')) {
        throw failure('DRAFT_INPUT', '图片附件包含不支持的字段。');
      }
      if (typeof item.image !== 'string' || !item.image.isWellFormed()) {
        throw failure('DRAFT_INPUT', '图片附件必须为有效的 data URL 字符串。');
      }
      if (Buffer.byteLength(item.image, 'utf8') > DRAFT_LIMITS.maxAttachmentImageBytes) {
        throw failure('DRAFT_LIMIT', '单个图片附件超过 4 MiB 上限。');
      }
      const prefix = IMAGE_DATA_URL_PREFIX.exec(item.image);
      if (!prefix) {
        throw failure('DRAFT_INPUT', '图片附件格式不受支持，仅允许 png/jpeg/jpg/webp/gif 的 base64 data URL。');
      }
      const base64 = item.image.slice(prefix[0].length);
      if (!base64 || base64.length % 4 !== 0 || !BASE64_BODY.test(base64)) {
        throw failure('DRAFT_INPUT', '图片附件的 base64 数据无效。');
      }
      const tail = base64.slice(-4);
      if (Buffer.from(tail, 'base64').toString('base64') !== tail) {
        throw failure('DRAFT_INPUT', '图片附件的 base64 数据无效。');
      }
      let safeName;
      if (item.name !== undefined) {
        if (typeof item.name !== 'string' || !item.name.isWellFormed()
          || /[\x00-\x1f\x7f]/.test(item.name) || item.name.length > DRAFT_LIMITS.maxAttachmentNameLength) {
          throw failure('DRAFT_INPUT', '图片附件名称无效或超过长度上限。');
        }
        if (item.name.trim()) safeName = item.name;
      }
      normalized.push(safeName !== undefined ? { image: item.image, name: safeName } : { image: item.image });
      continue;
    }
    throw failure('DRAFT_INPUT', '草稿附件项必须包含 path 或 image 字段。');
  }
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > DRAFT_LIMITS.maxTotalAttachmentBytes) {
    throw failure('DRAFT_LIMIT', '草稿附件总容量超过 8 MiB 上限。');
  }
  return normalized;
}

function sameAttachmentList(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (!plain(a) || !plain(b)) return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    if (keysB.some(key => a[key] !== b[key])) return false;
  }
  return true;
}

function totalAttachmentsBytes(entries) {
  let total = 0;
  for (const entry of entries) {
    if (Array.isArray(entry?.attachments) && entry.attachments.length) {
      total += Buffer.byteLength(JSON.stringify(entry.attachments), 'utf8');
    }
  }
  return total;
}

function serial(file, action) {
  const queueKey = process.platform === 'win32' ? file.toLowerCase() : file;
  const previous = operations.get(queueKey) ?? Promise.resolve();
  const operation = previous.then(action);
  const tail = operation.catch(() => {});
  operations.set(queueKey, tail);
  void tail.then(() => { if (operations.get(queueKey) === tail) operations.delete(queueKey); });
  return operation;
}

function identityOf(entry) {
  if (!plain(entry)) throw failure('DRAFT_INPUT', '草稿内容无效。');
  if (entry.kind === 'chat') {
    if (entry.profileId === UNCONFIGURED_PROFILE_ID) {
      if (entry.threadId !== 'new') throw failure('DRAFT_SCOPE', '未配置连接的草稿只保留新会话输入。');
      return { kind: 'chat', profileId: UNCONFIGURED_PROFILE_ID, threadId: 'new' };
    }
    if (typeof entry.profileId !== 'string' || !/^p-[a-f0-9]{24}$/.test(entry.profileId)
      || typeof entry.threadId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(entry.threadId)) {
      throw failure('DRAFT_SCOPE', '聊天草稿需要有效的连接和会话归属。');
    }
    return { kind: 'chat', profileId: entry.profileId, threadId: entry.threadId };
  }
  if (entry.kind === 'form') {
    if (!FORM_DRAFT_IDS.includes(entry.formId)
      || typeof entry.scopeId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(entry.scopeId)) {
      throw failure('DRAFT_SCOPE', '表单草稿需要有效的表单与范围归属。');
    }
    return { kind: 'form', formId: entry.formId, scopeId: entry.scopeId };
  }
  if (entry.kind === 'file') {
    if (typeof entry.root !== 'string' || entry.root.length > 4096 || !path.isAbsolute(entry.root) || /[\x00-\x1f\x7f]/.test(entry.root)) {
      throw failure('DRAFT_SCOPE', '文件草稿需要项目的绝对目录。');
    }
    return { kind: 'file', root: path.resolve(entry.root), path: normalizeWorkspacePath(entry.path) };
  }
  throw failure('DRAFT_INPUT', '不支持此草稿类型。');
}

function normalize(entry, updatedAt) {
  const identity = identityOf(entry);
  if (typeof entry.text !== 'string' || !entry.text.isWellFormed()) throw failure('DRAFT_INPUT', '草稿必须是有效文本。');
  if (identity.kind === 'chat' && entry.text.length > DRAFT_LIMITS.maxChatCharacters) throw failure('DRAFT_LIMIT', '聊天草稿超过 50000 字符上限。');
  if (identity.kind === 'file' && Buffer.byteLength(entry.text, 'utf8') > DRAFT_LIMITS.maxFileBytes) throw failure('DRAFT_LIMIT', '文件草稿超过 2 MiB 上限。');
  if (identity.kind === 'file' && (typeof entry.revision !== 'string' || !keyPattern.test(entry.revision))) {
    throw failure('DRAFT_INPUT', '文件草稿需要原磁盘文件的 SHA-256 版本。');
  }
  // Blank form text is the removal signal handled in save(); it never reaches
  // storage (validateState still rejects a stored blank form entry as corrupt).
  if (identity.kind === 'form' && entry.text.trim()) {
    if (Buffer.byteLength(entry.text, 'utf8') > DRAFT_LIMITS.maxFormBytes) throw failure('DRAFT_LIMIT', '表单草稿超过 256 KiB 上限。');
    let payload;
    try { payload = JSON.parse(entry.text); } catch { throw failure('DRAFT_INPUT', '表单草稿必须是 JSON 对象。'); }
    if (!plain(payload)) throw failure('DRAFT_INPUT', '表单草稿必须是 JSON 对象。');
  }
  let attachments;
  if (identity.kind === 'chat') {
    attachments = normalizeAttachments(entry.attachments);
  } else if (entry.attachments !== undefined) {
    if (!Array.isArray(entry.attachments) || entry.attachments.length > 0) {
      throw failure('DRAFT_INPUT', '仅聊天草稿支持保存附件。');
    }
  }
  // Persist only the stable identity, editable text, and validated attachments.
  // Runtime objects, savedText, caller-supplied keys and timestamps never enter the recovery file.
  const metadata = {};
  if (identity.kind === 'chat' && identity.threadId.startsWith('new-proj-')) {
    if (typeof entry.model === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(entry.model)) metadata.model = entry.model;
    if (['read-only', 'project', 'full'].includes(entry.permission)) metadata.permission = entry.permission;
    if (typeof entry.reasoningModel === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(entry.reasoningModel)
      && (entry.effort === null || (typeof entry.effort === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(entry.effort)))) {
      metadata.reasoningModel = entry.reasoningModel;
      metadata.effort = entry.effort;
    }
  }
  return {
    key: hash(JSON.stringify(identity)),
    ...identity,
    text: entry.text,
    ...metadata,
    ...(attachments ? { attachments } : {}),
    ...(identity.kind === 'file' ? { revision: entry.revision } : {}),
    updatedAt,
  };
}

function validateState(value) {
  if (!plain(value) || value.schema !== 1 || !Array.isArray(value.entries) || value.entries.length > DRAFT_LIMITS.maxEntries
    || value.entries.filter(entry => entry?.kind === 'form').length > DRAFT_LIMITS.maxFormEntries
    || Object.keys(value).some(key => !['schema', 'entries'].includes(key))) throw corrupt();
  const keys = new Set();
  const entries = value.entries.map(entry => {
    try {
      if (!plain(entry) || typeof entry.updatedAt !== 'string' || !Number.isFinite(Date.parse(entry.updatedAt))
        || new Date(entry.updatedAt).toISOString() !== entry.updatedAt) throw corrupt();
      const normalized = normalize(entry, entry.updatedAt);
      const fieldMatches = key => (key === 'attachments'
        ? sameAttachmentList(entry.attachments, normalized.attachments)
        : entry[key] === normalized[key]);
      if (entry.key !== normalized.key || keys.has(entry.key) || Object.keys(entry).length !== Object.keys(normalized).length
        || Object.keys(normalized).some(key => !fieldMatches(key))
        || (normalized.kind === 'chat' && !normalized.text.trim() && !(normalized.attachments?.length))
        || (normalized.kind === 'form' && !normalized.text.trim())) throw corrupt();
      keys.add(entry.key);
      return normalized;
    } catch { throw corrupt(); }
  });
  const state = { schema: 1, entries };
  if (totalAttachmentsBytes(entries) > DRAFT_LIMITS.maxTotalAttachmentBytes || serializedSize(state) > DRAFT_LIMITS.maxTotalBytes) throw corrupt();
  return state;
}

async function stateFileInfo(file) {
  await assertNoLinks(file);
  let info;
  try { info = await fs.lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!info.isFile() || info.nlink !== 1) throw failure('DRAFT_STORAGE', '草稿状态不能是链接、硬链接或非普通文件。');
  if (info.size > DRAFT_LIMITS.maxTotalBytes) throw corrupt();
  return info;
}

async function readState(file) {
  const before = await stateFileInfo(file);
  if (before) {
    const bytes = await fs.readFile(file);
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw corrupt(); }
  }
  const value = await optionalJson(file, emptyState());
  const after = await stateFileInfo(file);
  if (before === null ? after !== null : after === null || before.dev !== after.dev || before.ino !== after.ino
    || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
    throw failure('DRAFT_STORAGE', '读取期间草稿状态发生变化，已保留现场。');
  }
  return validateState(value);
}

// The host validates the currently selected profile/workspace and excludes active
// credentials. This store never opens or writes the business files named by drafts.
export class DraftStore {
  constructor(root) {
    this.root = path.resolve(root);
    this.file = path.join(this.root, 'drafts.json');
    this.entries = [];
    this.initialized = false;
  }

  init() {
    return serial(this.file, async () => {
      await safeDirectory(this.root);
      const state = await readState(this.file);
      this.entries = state.entries;
      this.initialized = true;
      return this;
    });
  }

  list() { return structuredClone(this.entries); }

  async save(input) {
    const entry = normalize(input, new Date().toISOString());
    return serial(this.file, async () => {
      this.requireInitialized();
      const current = await readState(this.file);
      const entries = current.entries.filter(item => item.key !== entry.key);
      const saved = ((entry.kind === 'chat' && !entry.text.trim() && !(entry.attachments?.length))
        || (entry.kind === 'form' && !entry.text.trim())) ? null : entry;
      if (saved) entries.unshift(saved);
      await this.commit(entries);
      return saved ? structuredClone(saved) : null;
    });
  }

  remove(key) {
    if (typeof key !== 'string' || !keyPattern.test(key)) return Promise.reject(failure('DRAFT_INPUT', '草稿标识无效。'));
    return serial(this.file, async () => {
      this.requireInitialized();
      const current = await readState(this.file);
      const entries = current.entries.filter(entry => entry.key !== key);
      const removed = entries.length !== current.entries.length;
      if (removed) await this.commit(entries);
      else this.entries = current.entries;
      return removed;
    });
  }

  requireInitialized() {
    if (!this.initialized) throw failure('DRAFT_STORAGE', '草稿仓库尚未成功打开。');
  }

  async commit(entries) {
    const state = { schema: 1, entries };
    if (entries.filter(entry => entry.kind === 'form').length > DRAFT_LIMITS.maxFormEntries) {
      throw failure('DRAFT_LIMIT', '表单草稿已达 8 条上限，请先处理已有表单草稿。');
    }
    if (totalAttachmentsBytes(entries) > DRAFT_LIMITS.maxTotalAttachmentBytes) {
      throw failure('DRAFT_LIMIT', '所有草稿附件总容量超过 8 MiB 上限，请先清理部分草稿附件。');
    }
    if (entries.length > DRAFT_LIMITS.maxEntries || serializedSize(state) > DRAFT_LIMITS.maxTotalBytes) {
      throw failure('DRAFT_LIMIT', '草稿已达 32 条或总计 8 MiB 上限，请先处理已有草稿。');
    }
    await stateFileInfo(this.file);
    await writeJson(this.file, state);
    this.entries = entries;
  }
}
