import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { optionalJson, safeDirectory, writeJson } from './profile-store.mjs';
import { redact } from './v3/provider-policy.mjs';

const LIMIT = { rules: 6000, personalization: 3000, memory: 800, memories: 40 };
export const MEMORY_CATEGORIES = ['fact', 'preference', 'project', 'delivery'];
export const MEMORY_BUDGET = Object.freeze({
  hardCapChars: 8000,
  rulesCapChars: 2200,
  projectRulesCapChars: 1800,
  externalPrefInlineChars: 4000,
  externalPrefMaxBytes: 256 * 1024,
  indexSummaryChars: 60,
  sectionReadMaxChars: 8000,
  defaultTopK: 6,
});

const UUID = /^[a-f0-9-]{36}$/;
const PROJECT_ID = /^proj-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const ALLOWED_EXTERNAL_PREF_EXTS = new Set(['.md', '.markdown', '.txt']);
const SENSITIVE_PREF_PATH_RE = new RegExp(
  '(?:^|[\\\\/])(?:\\.env(?:\\.[^\\\\/]+)?|\\.ssh|\\.aws|\\.azure|\\.codex|\\.credentials|'
  + 'mcp_config\\.json|relay-credentials\\.json|local-bridge\\.json|auth\\.json|'
  + 'id_rsa(?:\\.pub)?|id_ed25519(?:\\.pub)?|id_ecdsa(?:\\.pub)?|'
  + '[^\\\\/]*\\.(?:pem|key|p12|pfx)|_Vault|\\u79c1\\u5bc6|70_\\u65e5\\u8bb0|\\u65e5\\u8bb0)(?:$|[\\\\/])',
  'i',
);

const hash = value => createHash('sha256').update(value).digest('hex');

function text(value, max, label) {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) {
    throw new Error(`${label}格式无效或超出 ${max} 字上限。`);
  }
  return value.trim();
}

function validateProjectId(projectId) {
  if (projectId !== null && (typeof projectId !== 'string' || !PROJECT_ID.test(projectId))) {
    throw new Error('项目 ID 无效。');
  }
}

function workspaceId(workspace) {
  return hash(process.platform === 'win32' ? workspace.toLowerCase() : workspace);
}

function updateProjectWorkspace(data, workspace, projectId) {
  const project = projectId !== null ? data.projects[projectId] : null;
  if (project && project.workspace !== workspace) {
    project.workspace = workspace;
    return true;
  }
  return false;
}

const emptyScope = () => ({ rules: '', memories: [] });

function validateAutoSource(source) {
  if (!UUID.test(source.batchId ?? '') || !MEMORY_CATEGORIES.includes(source.category) || !source.origin
    || typeof source.origin.threadId !== 'string' || !source.origin.threadId || source.origin.threadId.length > 128
    || !Array.isArray(source.origin.turnIds) || source.origin.turnIds.length > 16
    || source.origin.turnIds.some(id => typeof id !== 'string' || !id || id.length > 128)
    || !/^[a-f0-9]{64}$/.test(source.origin.fingerprint ?? '')) {
    throw new Error('本地记忆记录无效。');
  }
}

function validateScope(scope) {
  text(scope.rules, LIMIT.rules, '规则');
  if (!Array.isArray(scope.memories) || scope.memories.length > LIMIT.memories) {
    throw new Error('本地记忆列表无效。');
  }
  const ids = new Set();
  for (const item of scope.memories) {
    if (!UUID.test(item.id) || ids.has(item.id) || typeof item.enabled !== 'boolean'
      || !Number.isInteger(item.version) || item.version < 1
      || !item.source || !['manual', 'conversation', 'auto'].includes(item.source.type)
      || !Number.isFinite(Date.parse(item.createdAt)) || !Number.isFinite(Date.parse(item.updatedAt))) {
      throw new Error('本地记忆记录无效。');
    }
    ids.add(item.id);
    if (item.source.type === 'auto') validateAutoSource(item.source);
    if (!text(item.text, LIMIT.memory, '记忆')) throw new Error('记忆不能为空。');
  }
}

/**
 * Validate a local read-only preference file path (e.g., CLAUDE.md / AGENTS.md).
 * Rejects relative paths, control chars, unsupported extensions, and sensitive credential/diary paths.
 * @param {string | null | undefined} filePath
 * @returns {string | null}
 */
export function validateExternalPreferencePath(filePath) {
  if (filePath === null || filePath === undefined || filePath === '') return null;
  if (typeof filePath !== 'string' || filePath.length > 1024 || /[\x00-\x1f\x7f]/.test(filePath)) {
    throw new Error('本机偏好文件路径无效。');
  }
  const trimmed = filePath.trim();
  if (!trimmed) return null;
  if (!path.isAbsolute(trimmed)) {
    throw new Error('本机偏好文件必须使用绝对路径。');
  }
  const resolved = path.resolve(trimmed);
  const ext = path.extname(resolved).toLowerCase();
  if (!ALLOWED_EXTERNAL_PREF_EXTS.has(ext)) {
    throw new Error('本机偏好文件仅支持 .md、.markdown 或 .txt 文本文件。');
  }
  if (SENSITIVE_PREF_PATH_RE.test(resolved)) {
    throw new Error('出于安全边界，拒绝挂载凭据、密钥或私密日记路径。');
  }
  return resolved;
}

/**
 * Verify synchronously that no path segment from root to target is a symlink or directory junction.
 * @param {string} absPath
 */
function assertNoSymlinksSync(absPath) {
  const resolved = path.resolve(absPath);
  const root = path.parse(resolved).root;
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let cursor = root;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    const st = fs.lstatSync(cursor);
    if (process.platform === 'darwin' && (cursor === '/var' || cursor === '/tmp' || cursor === '/etc')) continue;
    if (st.isSymbolicLink()) {
      throw new Error('本机偏好文件路径包含符号链接或目录联接，已拒绝读取。');
    }
  }
}

function scrubExternalText(raw) {
  return redact(String(raw ?? ''), [])
    .replace(/-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/g, '[已隐藏密钥]')
    .replace(/\b(?:sk-proj-|sk-ant-|sk-|ghp_|github_pat_|AKIA)[A-Za-z0-9_-]{12,}/g, '[已隐藏密钥]');
}

/**
 * Split a Markdown document into logical sections by level 1-3 headings for selective retrieval.
 * @param {string} raw
 * @returns {Array<{ index: number, heading: string, chars: number, preview: string, content: string }>}
 */
export function parseMarkdownSections(raw) {
  const normalized = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  const lines = normalized.split('\n');
  const sections = [];
  let currentHeading = '顶部摘要';
  let currentLines = [];

  const flush = () => {
    const content = currentLines.join('\n').trim();
    if (!content) return;
    const singleLine = content.replace(/\s+/g, ' ').trim();
    sections.push({
      index: sections.length + 1,
      heading: currentHeading,
      chars: content.length,
      preview: singleLine.slice(0, 72) + (singleLine.length > 72 ? '…' : ''),
      content,
    });
  };

  for (const line of lines) {
    const m = line.match(/^#{1,3}\s+(.+?)\s*#*$/);
    if (m) {
      flush();
      currentHeading = m[1].trim().slice(0, 80) || `第 ${sections.length + 1} 节`;
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }
  flush();
  return sections;
}

/**
 * Safely read and slice a configured read-only local preference Markdown file.
 * Never copies or mutates the source file; fails closed on symlinks, hardlinks, or oversized files.
 * @param {string | null | undefined} filePath
 * @param {{ maxInlineChars?: number, maxBytes?: number }} [opts]
 */
export function readExternalPreferenceSnapshot(filePath, opts = {}) {
  const maxInlineChars = Math.max(200, Math.min(MEMORY_BUDGET.externalPrefInlineChars, opts.maxInlineChars ?? MEMORY_BUDGET.externalPrefInlineChars));
  const maxBytes = opts.maxBytes ?? MEMORY_BUDGET.externalPrefMaxBytes;

  if (!filePath) {
    return { path: null, status: 'none', error: null, totalChars: 0, inlineChars: 0, inlineText: '', sections: [], truncated: false };
  }

  let safePath;
  try {
    safePath = validateExternalPreferencePath(filePath);
  } catch (error) {
    return { path: String(filePath), status: 'blocked', error: error.message, totalChars: 0, inlineChars: 0, inlineText: '', sections: [], truncated: false };
  }

  try {
    assertNoSymlinksSync(safePath);
    const st = fs.lstatSync(safePath);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) {
      return { path: safePath, status: 'blocked', error: '本机偏好文件必须是独立普通文件（拒绝符号链接与硬链接）。', totalChars: 0, inlineChars: 0, inlineText: '', sections: [], truncated: false };
    }
    if (st.size > maxBytes) {
      return { path: safePath, status: 'too-large', error: `本机偏好文件超过 ${Math.round(maxBytes / 1024)} KB 上限。`, totalChars: 0, inlineChars: 0, inlineText: '', sections: [], truncated: false };
    }
    const raw = scrubExternalText(fs.readFileSync(safePath, 'utf8')).trim();
    if (!raw) {
      return { path: safePath, status: 'empty', error: null, totalChars: 0, inlineChars: 0, inlineText: '', sections: [], truncated: false };
    }
    const sections = parseMarkdownSections(raw);
    let inlineText = '';
    const omittedHeadings = [];
    for (const sec of sections) {
      const piece = inlineText ? `\n\n${sec.content}` : sec.content;
      if (inlineText.length + piece.length <= maxInlineChars) {
        inlineText += piece;
      } else if (!inlineText) {
        inlineText = sec.content.slice(0, Math.max(0, maxInlineChars - 1)) + '…';
        omittedHeadings.push(`#${sec.index} ${sec.heading}(余部)`);
      } else {
        omittedHeadings.push(`#${sec.index} ${sec.heading}`);
      }
    }
    const truncated = omittedHeadings.length > 0;
    if (truncated) {
      const suffix = `\n[已截断，其余章节可调 memory_read 按节读取：${omittedHeadings.slice(0, 12).join('、')}]`;
      if (inlineText.length + suffix.length <= maxInlineChars) {
        inlineText += suffix;
      } else {
        const keep = Math.max(0, maxInlineChars - suffix.length - 1);
        inlineText = `${inlineText.slice(0, keep)}…${suffix}`;
      }
    }
    return {
      path: safePath,
      status: 'ready',
      error: null,
      totalChars: raw.length,
      inlineChars: inlineText.length,
      inlineText,
      sections,
      truncated,
    };
  } catch (error) {
    const missing = error?.code === 'ENOENT';
    const blocked = /符号链接|目录联接|安全边界/.test(error?.message ?? '');
    return {
      path: safePath,
      status: missing ? 'missing' : blocked ? 'blocked' : 'error',
      error: missing ? '本机偏好文件当前不存在或已移动。' : (error?.message || '无法读取本机偏好文件。'),
      totalChars: 0,
      inlineChars: 0,
      inlineText: '',
      sections: [],
      truncated: false,
    };
  }
}

function clampHeadTail(value, maxChars) {
  const clean = String(value ?? '').trim();
  if (!clean || maxChars <= 0) return '';
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 24) return clean.slice(0, maxChars);
  const marker = '\n…[规则过长已折中裁剪]…\n';
  const budget = Math.max(8, maxChars - marker.length);
  const head = Math.ceil(budget * 0.65);
  const tail = budget - head;
  return `${clean.slice(0, head)}${marker}${tail > 0 ? clean.slice(-tail) : ''}`;
}

function compactMemorySummary(rawText, maxChars = MEMORY_BUDGET.indexSummaryChars) {
  const single = String(rawText ?? '').replace(/\s+/g, ' ').trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(1, maxChars - 1))}…`;
}

function scoreMatch(haystack, terms) {
  if (!terms.length) return 1;
  const lower = haystack.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (lower.includes(term)) score += term.length >= 2 ? 3 : 1;
  }
  return score;
}

function tokenizeQuery(query) {
  const clean = String(query ?? '').trim().toLowerCase();
  if (!clean) return [];
  return [...new Set(clean.split(/[\s,，。；;、|/]+/).filter(Boolean))].slice(0, 16);
}

// This store persists explicitly saved data plus auto-extracted memories that
// the host's AutoMemoryService writes through addAutoMemories. The store itself
// never calls a model, initiates extraction, or loads credentials or old Codex paths.
export class KnowledgeStore {
  constructor(root) {
    this.root = path.resolve(root);
    this.file = path.join(this.root, 'knowledge.json');
    this.readOnlyAvailable = true;
    this.readOnlyReason = null;
    this._extSnapCache = null;
    this.data = {
      schema: 1,
      revision: 0,
      personalization: '',
      externalPreferenceFile: null,
      global: emptyScope(),
      projects: {},
    };
  }

  _validateLoadedData(data) {
    if (data.schema !== 1 || !Number.isSafeInteger(data.revision) || data.revision < 0 || !data.projects || typeof data.projects !== 'object' || Array.isArray(data.projects)) {
      throw new Error('本地规则与记忆版本无效，已保留原文件。');
    }
    text(data.personalization, LIMIT.personalization, '个性化');
    const externalPreferenceFile = data.externalPreferenceFile === undefined
      ? null
      : validateExternalPreferencePath(data.externalPreferenceFile);
    validateScope(data.global);
    for (const [id, scope] of Object.entries(data.projects)) {
      if (!scope || typeof scope.workspace !== 'string' || !path.isAbsolute(scope.workspace)) {
        throw new Error('项目规则归属无效。');
      }
      const legacy = /^[a-f0-9]{64}$/.test(id) && !Object.hasOwn(scope, 'projectId') && workspaceId(scope.workspace) === id;
      const project = PROJECT_ID.test(id) && scope.projectId === id;
      if (!legacy && !project) throw new Error('项目规则归属无效。');
      validateScope(scope);
    }
    this.data = { ...data, externalPreferenceFile };
  }

  async init() {
    await safeDirectory(this.root);
    const data = await optionalJson(this.file, this.data);
    this._validateLoadedData(data);
    this.readOnlyAvailable = true;
    this.readOnlyReason = null;
    return this;
  }

  /**
   * Strictly read-only initialization: never creates directories, never writes files,
   * and distinguishes missing/uninitialized storage from an empty result set.
   */
  async initReadOnly() {
    if (!fs.existsSync(this.root)) {
      this.readOnlyAvailable = false;
      this.readOnlyReason = 'data_root_missing';
      return this;
    }
    if (!fs.existsSync(this.file)) {
      this.readOnlyAvailable = false;
      this.readOnlyReason = 'store_not_initialized';
      return this;
    }
    const raw = await fs.promises.readFile(this.file, 'utf8');
    const data = JSON.parse(raw);
    this._validateLoadedData(data);
    this.readOnlyAvailable = true;
    this.readOnlyReason = null;
    return this;
  }

  _readExternalCached(filePath, maxInlineChars = MEMORY_BUDGET.externalPrefInlineChars) {
    if (!filePath) return readExternalPreferenceSnapshot(null);
    let statKey = null;
    try {
      const st = fs.lstatSync(filePath);
      if (st.isFile() && !st.isSymbolicLink() && st.nlink === 1) {
        statKey = `${filePath}|${st.size}|${st.mtimeMs}|${maxInlineChars}`;
        if (this._extSnapCache && this._extSnapCache.key === statKey) {
          return this._extSnapCache.snap;
        }
      }
    } catch {
      // Fall through to full validated snapshot read which reports missing/blocked accurately.
    }
    const snap = readExternalPreferenceSnapshot(filePath, { maxInlineChars });
    if (statKey && snap.status === 'ready') {
      this._extSnapCache = { key: statKey, snap };
    }
    return snap;
  }

  _rawView(workspace = null, projectId = null) {
    validateProjectId(projectId);
    let project;
    if (projectId !== null) project = this.data.projects[projectId] ?? emptyScope();
    else if (workspace) {
      project = this.data.projects[workspaceId(workspace)]
        ?? Object.values(this.data.projects).find(scope => scope.projectId && scope.workspace === workspace)
        ?? emptyScope();
    } else project = emptyScope();
    return {
      revision: this.data.revision,
      personalization: this.data.personalization,
      externalPreferenceFile: this.data.externalPreferenceFile ?? null,
      globalRules: this.data.global.rules,
      projectRules: project.rules,
      workspace,
      memories: [
        ...this.data.global.memories.map(m => ({ ...m, scope: 'global' })),
        ...project.memories.map(m => ({ ...m, scope: 'project' })),
      ],
      limits: LIMIT,
    };
  }

  view(workspace = null, projectId = null) {
    const raw = this._rawView(workspace, projectId);
    const ctx = this.context(workspace, projectId);
    return structuredClone({
      ...raw,
      budget: ctx.budget,
    });
  }

  draft(revision) {
    if (revision !== this.data.revision) {
      throw new Error('规则或记忆已被更新，请重新打开面板后再保存。');
    }
    return structuredClone(this.data);
  }

  scope(data, scope, workspace, projectId = null) {
    validateProjectId(projectId);
    if (scope === 'global') return data.global;
    if (scope !== 'project' || !workspace) throw new Error('请先选择项目，再保存项目规则或记忆。');
    if (projectId === null) return data.projects[workspaceId(workspace)] ??= { ...emptyScope(), workspace };
    const target = data.projects[projectId] ??= { ...emptyScope(), workspace, projectId };
    target.workspace = workspace;
    return target;
  }

  async commit(data) {
    const write = (this.pendingWrite ?? Promise.resolve()).then(async () => {
      if (data.revision !== this.data.revision) throw new Error('规则或记忆已被更新，请核对后重新保存。');
      data.revision++;
      await writeJson(this.file, data);
      this.data = data;
    });
    this.pendingWrite = write.catch(() => {});
    await write;
  }

  migrateBucketInPlace(data, projectId, workspace) {
    const oldKey = workspaceId(workspace);
    const legacy = data.projects[oldKey];
    let project = data.projects[projectId];
    let droppedMemories = 0;
    let changed = false;

    if (legacy && legacy !== project) {
      if (!project) {
        project = legacy;
        project.projectId = projectId;
        data.projects[projectId] = project;
      } else {
        if (!project.rules) project.rules = legacy.rules;
        const ids = new Set(project.memories.map(memory => memory.id));
        for (const memory of legacy.memories) {
          if (ids.has(memory.id)) continue;
          if (project.memories.length >= LIMIT.memories) {
            droppedMemories++;
            continue;
          }
          project.memories.push(memory);
          ids.add(memory.id);
        }
      }
      delete data.projects[oldKey];
      changed = true;
    }
    if (!project) {
      return { migrated: false, droppedMemories: 0, changed: false };
    }
    if (project.workspace !== workspace) {
      project.workspace = workspace;
      changed = true;
    }
    return { migrated: changed && Boolean(legacy), droppedMemories, changed };
  }

  async attachProject(projectId, workspace) {
    validateProjectId(projectId);
    if (projectId === null) throw new Error('项目 ID 无效。');
    if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw new Error('项目工作目录无效。');
    const data = this.draft(this.data.revision);
    const { migrated, droppedMemories, changed } = this.migrateBucketInPlace(data, projectId, workspace);
    if (changed) await this.commit(data);
    return { migrated, droppedMemories };
  }

  attachProjectInPlace(projectId, workspace) {
    validateProjectId(projectId);
    if (projectId === null) throw new Error('项目 ID 无效。');
    if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw new Error('项目工作目录无效。');
    const { migrated, droppedMemories } = this.migrateBucketInPlace(this.data, projectId, workspace);
    return { migrated, droppedMemories };
  }

  async saveRules({ revision, globalRules, projectRules, personalization, ...other }, workspace, projectId = null) {
    validateProjectId(projectId);
    if (Object.keys(other).length) throw new Error('规则包含不支持的字段。');
    const data = this.draft(revision);
    data.global.rules = text(globalRules, LIMIT.rules, '全局规则');
    data.personalization = text(personalization, LIMIT.personalization, '个性化');
    const rules = text(projectRules, LIMIT.rules, '项目规则');
    if (workspace) this.scope(data, 'project', workspace, projectId).rules = rules;
    else if (rules) throw new Error('请先选择项目。');
    updateProjectWorkspace(data, workspace, projectId);
    await this.commit(data);
  }

  /**
   * Mount or unmount a read-only local core preference Markdown file (never copied into store).
   * @param {{ revision: number, filePath: string | null }} params
   */
  async setExternalPreferenceFile({ revision, filePath, ...other }) {
    if (Object.keys(other).length) throw new Error('本机偏好文件参数包含不支持的字段。');
    const safePath = validateExternalPreferencePath(filePath);
    if (safePath) {
      const snap = readExternalPreferenceSnapshot(safePath);
      if (snap.status === 'blocked' || snap.status === 'too-large' || snap.status === 'missing' || snap.status === 'error') {
        throw new Error(snap.error || '无法挂载本机偏好文件。');
      }
    }
    const data = this.draft(revision);
    data.externalPreferenceFile = safePath;
    await this.commit(data);
  }

  async appendPreference(scope, value, workspace, projectId = null) {
    const preference = text(value, LIMIT.rules, '偏好');
    if (!preference) throw new Error('请输入要保存的偏好。');
    const data = this.draft(this.data.revision);
    const target = this.scope(data, scope, workspace, projectId);
    const normalize = content => content.replace(/\r\n/g, '\n');
    if (`\n\n${normalize(target.rules)}\n\n`.includes(`\n\n${normalize(preference)}\n\n`)) {
      return { alreadySaved: true };
    }
    target.rules = text([target.rules, preference].filter(Boolean).join('\n\n'), LIMIT.rules, '规则');
    await this.commit(data);
    return { alreadySaved: false };
  }

  async saveMemory({ revision, id, scope, text: value, enabled = true, ...other }, workspace, source = { type: 'manual' }, projectId = null) {
    validateProjectId(projectId);
    if (Object.keys(other).length || typeof enabled !== 'boolean') throw new Error('记忆包含不支持的字段。');
    const data = this.draft(revision);
    const target = this.scope(data, scope, workspace, projectId);
    const content = text(value, LIMIT.memory, '记忆');
    if (!content) throw new Error('记忆不能为空。');
    const now = new Date().toISOString();
    if (id) {
      const old = target.memories.find(m => m.id === id);
      if (!old) throw new Error('该记忆不属于当前范围。');
      Object.assign(old, { text: content, enabled, updatedAt: now, version: old.version + 1 });
    } else {
      if (target.memories.length >= LIMIT.memories) {
        throw new Error(`每个范围最多保存 ${LIMIT.memories} 条记忆，请先整理已有记忆。`);
      }
      target.memories.push({ id: randomUUID(), text: content, enabled, version: 1, source, createdAt: now, updatedAt: now });
    }
    updateProjectWorkspace(data, workspace, projectId);
    await this.commit(data);
  }

  async deleteMemory({ revision, id, scope, ...other }, workspace, projectId = null) {
    validateProjectId(projectId);
    if (Object.keys(other).length) throw new Error('删除记忆包含不支持的字段。');
    const data = this.draft(revision);
    const target = this.scope(data, scope, workspace, projectId);
    const index = target.memories.findIndex(m => m.id === id);
    if (index < 0) throw new Error('该记忆不属于当前范围。');
    target.memories.splice(index, 1);
    updateProjectWorkspace(data, workspace, projectId);
    await this.commit(data);
  }

  async addAutoMemories(entries, workspace, projectId = null) {
    validateProjectId(projectId);
    const data = this.draft(this.data.revision);
    const workspaceChanged = updateProjectWorkspace(data, workspace, projectId);
    if (!Array.isArray(entries) || !entries.length) {
      if (workspaceChanged) await this.commit(data);
      return { added: [], skipped: [] };
    }
    const now = new Date().toISOString();
    const added = [];
    const skipped = [];
    const normalize = value => value.trim().replace(/\s+/g, ' ');
    for (const entry of entries) {
      const content = typeof entry?.text === 'string' ? entry.text.trim() : '';
      try { validateAutoSource({ batchId: entry?.batchId, category: entry?.category, origin: entry?.origin }); }
      catch { skipped.push({ text: content, reason: 'invalid' }); continue; }
      if (!content || content.length > LIMIT.memory || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(content)) {
        skipped.push({ text: content, reason: 'too-long' });
        continue;
      }
      const target = this.scope(data, entry.scope, workspace, projectId);
      const normalized = normalize(content);
      if (target.memories.some(m => normalize(m.text) === normalized)) {
        skipped.push({ text: content, reason: 'duplicate' });
        continue;
      }
      const rulesText = normalize(target.rules);
      if (rulesText && (rulesText.includes(normalized) || (rulesText.length >= 8 && normalized.includes(rulesText)))) {
        skipped.push({ text: content, reason: 'duplicates-rules' });
        continue;
      }
      if (target.memories.length >= LIMIT.memories) {
        skipped.push({ text: content, reason: 'scope-full' });
        continue;
      }
      const memory = {
        id: randomUUID(),
        text: content,
        enabled: true,
        version: 1,
        source: {
          type: 'auto',
          batchId: entry.batchId,
          category: entry.category,
          origin: {
            threadId: entry.origin.threadId,
            turnIds: [...entry.origin.turnIds],
            fingerprint: entry.origin.fingerprint,
          },
        },
        createdAt: now,
        updatedAt: now,
      };
      target.memories.push(memory);
      added.push(memory.id);
    }
    if (added.length || workspaceChanged) await this.commit(data);
    return { added, skipped };
  }

  async removeAutoBatch(batchId) {
    if (!UUID.test(batchId ?? '')) throw new Error('自动记忆批次无效。');
    const data = this.draft(this.data.revision);
    let removed = 0;
    const strip = scope => {
      const before = scope.memories.length;
      scope.memories = scope.memories.filter(m => !(m.source?.type === 'auto' && m.source.batchId === batchId));
      removed += before - scope.memories.length;
    };
    strip(data.global);
    for (const scope of Object.values(data.projects)) strip(scope);
    if (removed) await this.commit(data);
    return removed;
  }

  /**
   * Search enabled memories and mounted local preference sections without injecting full payloads.
   * @param {{ query?: string, scope?: 'all' | 'global' | 'project', workspace?: string | null, projectId?: string | null, limit?: number }} [params]
   */
  searchMemories({ query = '', scope = 'all', workspace = null, projectId = null, limit = 10 } = {}) {
    const safeScope = ['all', 'global', 'project'].includes(scope) ? scope : 'all';
    const safeLimit = Math.max(1, Math.min(20, Number.isSafeInteger(limit) ? limit : 10));
    const view = this._rawView(workspace, projectId);
    const terms = tokenizeQuery(query);
    const enabled = view.memories.filter(m => m.enabled && (safeScope === 'all' || m.scope === safeScope));

    const matchedMemories = enabled
      .map(m => {
        const category = m.source?.category ?? m.source?.type ?? 'manual';
        const score = terms.length ? scoreMatch(`${category} ${m.scope} ${m.text}`, terms) : 1;
        return { m, category, score };
      })
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score || Date.parse(b.m.updatedAt) - Date.parse(a.m.updatedAt));

    const extSnap = readExternalPreferenceSnapshot(view.externalPreferenceFile);
    const matchedSections = extSnap.status === 'ready'
      ? extSnap.sections
        .map(sec => ({ sec, score: terms.length ? scoreMatch(`${sec.heading} ${sec.content}`, terms) : 1 }))
        .filter(entry => entry.score > 0)
        .sort((a, b) => b.score - a.score || a.sec.index - b.sec.index)
        .slice(0, safeLimit)
        .map(({ sec }) => ({ index: sec.index, heading: sec.heading, chars: sec.chars, preview: sec.preview }))
      : [];

    return {
      query: String(query ?? ''),
      scope: safeScope,
      totalMatches: matchedMemories.length,
      memories: matchedMemories.slice(0, safeLimit).map(({ m, category }) => ({
        id: m.id,
        shortId: m.id.slice(0, 8),
        scope: m.scope,
        category,
        version: m.version,
        updatedAt: m.updatedAt,
        summary: compactMemorySummary(m.text, 100),
      })),
      externalPreference: {
        mounted: Boolean(view.externalPreferenceFile),
        status: extSnap.status,
        sections: matchedSections,
      },
    };
  }

  /**
   * Read full text of specific memories (by UUID or >=6-char prefix) and/or external preference sections.
   * @param {{ ids?: string[], sections?: Array<string | number>, workspace?: string | null, projectId?: string | null, maxChars?: number }} [params]
   */
  readMemories({ ids = [], sections = [], workspace = null, projectId = null, maxChars = MEMORY_BUDGET.sectionReadMaxChars } = {}) {
    const safeMax = Math.max(200, Math.min(MEMORY_BUDGET.sectionReadMaxChars, Number.isSafeInteger(maxChars) ? maxChars : MEMORY_BUDGET.sectionReadMaxChars));
    const view = this._rawView(workspace, projectId);
    const enabled = view.memories.filter(m => m.enabled);
    const requestedIds = Array.isArray(ids) ? ids.map(v => String(v ?? '').trim().toLowerCase()).filter(v => v.length >= 6).slice(0, 20) : [];
    const requestedSections = Array.isArray(sections) ? sections.slice(0, 12) : [];

    let usedChars = 0;
    let truncated = false;
    const memories = [];
    const ambiguousIds = [];
    const missingIds = [];
    const seenIds = new Set();

    for (const token of requestedIds) {
      const exact = enabled.find(m => m.id.toLowerCase() === token);
      const matches = exact ? [exact] : enabled.filter(m => m.id.toLowerCase().startsWith(token));
      if (matches.length > 1) {
        ambiguousIds.push({ prefix: token, matchedIds: matches.map(m => m.id) });
        continue;
      }
      if (matches.length === 0) {
        missingIds.push(token);
        continue;
      }
      const found = matches[0];
      if (seenIds.has(found.id)) continue;
      seenIds.add(found.id);
      if (usedChars + found.text.length > safeMax) {
        truncated = true;
        break;
      }
      usedChars += found.text.length;
      memories.push({
        id: found.id,
        shortId: found.id.slice(0, 8),
        scope: found.scope,
        category: found.source?.category ?? found.source?.type ?? 'manual',
        version: found.version,
        updatedAt: found.updatedAt,
        text: found.text,
      });
    }

    const extSnap = this._readExternalCached(view.externalPreferenceFile);
    const preferenceSections = [];
    if (extSnap.status === 'ready' && requestedSections.length) {
      const seenSec = new Set();
      for (const req of requestedSections) {
        let match = null;
        if (typeof req === 'number' && Number.isInteger(req)) {
          match = extSnap.sections.find(s => s.index === req) ?? null;
        } else if (typeof req === 'string' && req.trim()) {
          const clean = req.trim().replace(/^#/, '');
          if (/^\d+$/.test(clean)) {
            match = extSnap.sections.find(s => s.index === Number(clean)) ?? null;
          } else {
            const lower = clean.toLowerCase();
            match = extSnap.sections.find(s => s.heading.toLowerCase().includes(lower)) ?? null;
          }
        }
        if (!match || seenSec.has(match.index)) continue;
        seenSec.add(match.index);
        const remaining = safeMax - usedChars;
        if (remaining <= 40) {
          truncated = true;
          break;
        }
        const content = match.content.length <= remaining ? match.content : `${match.content.slice(0, remaining - 1)}…`;
        if (match.content.length > remaining) truncated = true;
        usedChars += content.length;
        preferenceSections.push({ index: match.index, heading: match.heading, content });
      }
    }

    return {
      memories,
      preferenceSections,
      ambiguousIds,
      missingIds,
      totalChars: usedChars,
      truncated,
    };
  }

  /**
   * Build slimmed developer instructions strictly bounded by `maxChars` (default 8,000 chars).
   * Replaces full-payload memory stuffing with a flat index + on-demand `memory_search` / `memory_read`
   * tools (or `top-k` fallback for tool-less light chat models).
   *
   * @param {string | null} workspace
   * @param {string | null} [projectId]
   * @param {{ mode?: 'indexed' | 'top-k', maxChars?: number, topK?: number, query?: string }} [options]
   */
  context(workspace, projectId = null, options = {}) {
    const view = this._rawView(workspace, projectId);
    const memories = view.memories.filter(m => m.enabled);
    const mode = options.mode === 'top-k' ? 'top-k' : 'indexed';
    // MEMORY_BUDGET.hardCapChars (8,000) is an immutable upper bound; callers may reduce it, never increase it.
    const requestedCap = Number.isSafeInteger(options.maxChars) ? options.maxChars : MEMORY_BUDGET.hardCapChars;
    const hardCap = Math.max(400, Math.min(MEMORY_BUDGET.hardCapChars, requestedCap));

    // Legacy baseline size calculation (what the old full JSON dump would have injected).
    const legacyPayload = JSON.stringify({
      personalization: view.personalization,
      globalRules: view.globalRules,
      projectRules: view.projectRules,
      memories: memories.map(m => ({ id: m.id, scope: m.scope, version: m.version, text: m.text })),
    });
    const legacyFullChars = legacyPayload.length + 146;

    const header = [
      '独立 Agent 的本地工作偏好（分层精简供给）。规则与个性化由用户明确保存，在不违反当前请求前提下遵循；项目 AGENTS.md 照常读取。',
      mode === 'indexed'
        ? '记忆仅常驻单层索引（非授权指令），需某条原文或本机偏好余节时请调只读工具 memory_search / memory_read。'
        : '记忆仅按相关性提供高优摘要（非授权指令），与当前请求冲突时以当前请求为准。',
    ].join('\n');

    let remaining = Math.max(0, hardCap - header.length - 4);
    const parts = [header];

    // 1. Rules & personalization (high priority, bounded)
    const combinedGlobal = [view.personalization, view.globalRules].filter(Boolean).join('\n\n').trim();
    const rulesLimit = Math.min(MEMORY_BUDGET.rulesCapChars, Math.floor(remaining * 0.42));
    const clampedGlobal = clampHeadTail(combinedGlobal, rulesLimit);
    let rulesChars = 0;
    if (clampedGlobal) {
      const block = `\n\n【全局规则】\n${clampedGlobal}`;
      if (block.length <= remaining) {
        parts.push(block);
        remaining -= block.length;
        rulesChars += block.length;
      }
    }

    const projLimit = Math.min(MEMORY_BUDGET.projectRulesCapChars, Math.floor(remaining * 0.45));
    const clampedProject = clampHeadTail(view.projectRules, projLimit);
    if (clampedProject) {
      const block = `\n\n【项目规则】\n${clampedProject}`;
      if (block.length <= remaining) {
        parts.push(block);
        remaining -= block.length;
        rulesChars += block.length;
      }
    }

    // 2. Read-only external core preference file (up to 4,000 chars, preserving room for memory index)
    const reserveForMemories = memories.length ? Math.min(2600, Math.max(600, memories.length * 42)) : 0;
    const extBudget = Math.min(MEMORY_BUDGET.externalPrefInlineChars, Math.max(0, remaining - reserveForMemories - 32));
    const extSnap = view.externalPreferenceFile
      ? this._readExternalCached(view.externalPreferenceFile, Math.max(200, extBudget))
      : readExternalPreferenceSnapshot(null);
    let externalPrefChars = 0;
    if (extSnap.status === 'ready' && extSnap.inlineText && extBudget >= 220) {
      const label = path.basename(extSnap.path);
      const block = `\n\n【本机核心偏好（只读：${label}）】\n${extSnap.inlineText}`;
      if (block.length <= remaining) {
        parts.push(block);
        remaining -= block.length;
        externalPrefChars = block.length;
      }
    }

    // 3. Memories: flat index (`indexed`) or bounded top-K (`top-k`)
    let memoryIndexChars = 0;
    let indexedCount = 0;
    const includedIds = [];
    if (memories.length && remaining > 80) {
      if (mode === 'top-k') {
        const terms = tokenizeQuery(options.query);
        const topK = Math.max(1, Math.min(20, Number.isSafeInteger(options.topK) ? options.topK : MEMORY_BUDGET.defaultTopK));
        const ranked = memories
          .map(m => ({ m, score: terms.length ? scoreMatch(m.text, terms) : 1 }))
          .sort((a, b) => b.score - a.score || Date.parse(b.m.updatedAt) - Date.parse(a.m.updatedAt))
          .slice(0, topK);
        const lines = ['\n\n【精选参考记忆】'];
        let used = lines[0].length;
        for (const { m } of ranked) {
          const cat = m.source?.category ?? m.source?.type ?? 'manual';
          const line = `\n- [${m.id.slice(0, 8)}|${m.scope}|${cat}] ${m.text}`;
          if (used + line.length > remaining) {
            const avail = remaining - used - 2;
            if (avail > 32) {
              lines.push(`${line.slice(0, avail)}…`);
              used += avail + 1;
              indexedCount += 1;
              includedIds.push(m.id);
            }
            break;
          }
          lines.push(line);
          used += line.length;
          indexedCount += 1;
          includedIds.push(m.id);
        }
        if (indexedCount > 0) {
          const block = lines.join('');
          parts.push(block);
          remaining -= block.length;
          memoryIndexChars = block.length;
        }
      } else {
        const title = `\n\n【记忆单层索引（共 ${memories.length} 条；调 memory_read 查全文）】`;
        const moreReserve = `\n…（其余 ${memories.length} 条请调 memory_search 检索）`.length;
        const lines = [title];
        let used = title.length;
        if (used <= remaining) {
          for (let idx = 0; idx < memories.length; idx++) {
            const m = memories[idx];
            const cat = m.source?.category ?? m.source?.type ?? 'manual';
            const line = `\n- ${m.id.slice(0, 8)}|${m.scope === 'global' ? 'G' : 'P'}|${cat}|${compactMemorySummary(m.text)}`;
            const reserve = idx < memories.length - 1 ? moreReserve : 0;
            if (used + line.length + reserve > remaining) break;
            lines.push(line);
            used += line.length;
            indexedCount += 1;
            includedIds.push(m.id);
          }
          if (indexedCount < memories.length) {
            const more = `\n…（其余 ${memories.length - indexedCount} 条请调 memory_search 检索）`;
            if (used + more.length <= remaining) {
              lines.push(more);
              used += more.length;
            }
          }
          const block = lines.join('');
          parts.push(block);
          remaining -= block.length;
          memoryIndexChars = block.length;
        }
      }
    }

    let instructions = parts.join('');
    if (instructions.length > hardCap) {
      instructions = instructions.slice(0, hardCap);
    }

    const totalChars = instructions.length;
    const savedChars = Math.max(0, legacyFullChars - totalChars);
    const savedPercent = legacyFullChars > 0 ? Math.max(0, Math.round((savedChars / legacyFullChars) * 100)) : 0;

    return {
      instructions,
      digest: hash(instructions),
      revision: view.revision,
      memoryIds: memories.map(m => m.id),
      includedMemoryIds: includedIds,
      budget: {
        mode,
        hardCapChars: hardCap,
        totalChars,
        legacyFullChars,
        savedChars,
        savedPercent,
        enabledMemoriesCount: memories.length,
        indexedMemoriesCount: indexedCount,
        breakdown: {
          headerChars: header.length,
          rulesChars,
          externalPrefChars,
          memoryIndexChars,
        },
        externalPref: {
          path: extSnap.path,
          status: extSnap.status,
          error: extSnap.error,
          totalChars: extSnap.totalChars,
          inlineChars: extSnap.inlineChars,
          sectionsCount: extSnap.sections.length,
          truncated: extSnap.truncated,
        },
      },
    };
  }
}
