import fs from 'node:fs/promises';
import { readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { zstdDecompressSync } from 'node:zlib';
import { profileId, renderConfig, validateSettings, BROWSER_TOOL_GUARD } from './policy.mjs';
import { McpStore } from './mcp-store.mjs';
import { MODEL_ID, REASONING_EFFORT, validateModelChoice, validateThreadChoice } from './relay-models.mjs';
import { RUNTIME_FORMAT_FILE, RUNTIME_FORMAT, validateRuntimeFormat } from './runtime-format.mjs';
import { normalizeProjectColor, normalizeProjectIcon, validateProjectColor, validateProjectIcon } from './project-appearance.mjs';
import { assertSafeAbsolutePath, isProtectedWorkspaceName } from './workspace-files.mjs';

// 接入设备身份后，将此键替换为真实 device_id；mounts 的结构保持不变。
export const LOCAL_DEVICE = 'local';

const PROFILE_ID = /^p-[a-f0-9]{24}$/;
const PROJECT_ID = /^proj-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const ENGINE_TRUST_HEADER_RE = /^\[projects\.(?:'([^'\r\n\x00-\x1f]+)'|"([^"\\\r\n\x00-\x1f]*(?:\\(?:["\\bfnrt]|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8})[^"\\\r\n\x00-\x1f]*)*)")\]$/;
const ENGINE_TRUST_EMPTY_DOUBLE_RE = /^\[projects\.""\]$/;
const ENGINE_TRUST_VALUE_RE = /^trust_level = (?:"(?:trusted|untrusted)"|'(?:trusted|untrusted)')$/;
export const MAX_ENGINE_TRUST_SECTIONS = 256;
const MAX_PARSE_ENGINE_TRUST_SECTIONS = 4096;

function decodeTomlBasicString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) return null;
    if (next === '"') out += '"';
    else if (next === '\\') out += '\\';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'u') {
      const hex = raw.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      out += String.fromCodePoint(Number.parseInt(hex, 16));
      i += 4;
    } else if (next === 'U') {
      const hex = raw.slice(i + 1, i + 9);
      if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
      const cp = Number.parseInt(hex, 16);
      if (cp > 0x10ffff) return null;
      out += String.fromCodePoint(cp);
      i += 8;
    } else {
      return null;
    }
  }
  return out;
}

export function extractEngineProjectTrustPath(headerLine) {
  if (typeof headerLine !== 'string' || ENGINE_TRUST_EMPTY_DOUBLE_RE.test(headerLine)) return null;
  const match = ENGINE_TRUST_HEADER_RE.exec(headerLine);
  if (!match) return null;
  const decoded = match[1] !== undefined ? match[1] : decodeTomlBasicString(match[2]);
  if (!decoded) return null;
  try {
    assertSafeAbsolutePath(decoded);
  } catch {
    return null;
  }
  return path.normalize(decoded);
}

function normalizeTrustPathKey(target) {
  const normalized = path.normalize(target);
  const parsedRoot = path.parse(normalized).root;
  const trailingRe = process.platform === 'win32' ? /[\\/]+$/ : /\/+$/;
  const trimmed = normalized.length > parsedRoot.length
    ? normalized.replace(trailingRe, '')
    : normalized;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isTrustPathUnderAllowedRoot(trustPath, allowedRoot) {
  if (typeof trustPath !== 'string' || typeof allowedRoot !== 'string') return false;
  let normTrust;
  let normRoot;
  try {
    assertSafeAbsolutePath(trustPath);
    assertSafeAbsolutePath(allowedRoot);
    normTrust = path.normalize(trustPath);
    normRoot = path.normalize(allowedRoot);
  } catch {
    return false;
  }
  if (normRoot === path.parse(normRoot).root) return false;
  const cmpTrust = process.platform === 'win32' ? normTrust.toLowerCase() : normTrust;
  const cmpRoot = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  const rel = path.relative(cmpRoot, cmpTrust);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel));
}

function dedupeAndBoundTrustSections(trustSections, maxSections = MAX_ENGINE_TRUST_SECTIONS) {
  if (!Array.isArray(trustSections) || !trustSections.length) return [];
  // LRU 去重：同名规范化路径保留最后一次出现（最新），超上限时仅保留最新 maxSections 条。
  const ordered = new Map();
  for (const section of trustSections) {
    const resolved = section?.path ?? extractEngineProjectTrustPath(section?.header);
    if (!resolved) continue;
    const key = normalizeTrustPathKey(resolved);
    if (ordered.has(key)) ordered.delete(key);
    ordered.set(key, { header: section.header, value: section.value, path: resolved });
  }
  const values = [...ordered.values()];
  return values.length > maxSections ? values.slice(values.length - maxSections) : values;
}

function validateEngineProjectTrustSections(trustSections, allowedRoots) {
  if (!Array.isArray(trustSections) || !trustSections.length) return { ok: true };
  const seen = new Set();
  for (const section of trustSections) {
    const resolved = section?.path ?? extractEngineProjectTrustPath(section?.header);
    if (!resolved) return { ok: false, reason: 'invalid-path' };
    const key = normalizeTrustPathKey(resolved);
    if (seen.has(key)) return { ok: false, reason: 'duplicate-header' };
    seen.add(key);
    const owned = allowedRoots.some(root => isTrustPathUnderAllowedRoot(resolved, root));
    if (!owned) return { ok: false, reason: 'unauthorized-path' };
  }
  return { ok: true };
}

function isTrustedManagedMcpTail(tail) {
  if (!tail) return true;
  const lines = tail.split('\n');
  const allowedKeys = new Set([
    'enabled', 'required', 'startup_timeout_sec', 'tool_timeout_sec',
    'default_tools_approval_mode', 'command', 'args', 'url', 'bearer_token_env_var',
  ]);
  let inMcpSection = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    if (/^\[mcp_servers\."[^"\\\r\n]+"\]$/.test(line)) {
      inMcpSection = true;
      continue;
    }
    if (!inMcpSection) return false;
    if (line === BROWSER_TOOL_GUARD) continue;
    const kv = /^([a-z_]+)\s*=\s*.+$/.exec(line);
    if (!kv || !allowedKeys.has(kv[1])) return false;
  }
  return true;
}

// 严格剥离 codex-rs 引擎在运行期追加到 config.toml 末尾的项目信任节：
// 仅接受位于文件尾部、节头为 [projects.'...'] 或 [projects."..."] 且节内唯一键为
// trust_level = "trusted"|"untrusted" 的片段；正文改动、头部注入、额外键或非法值均不剥离，交由精确比对拦截。
export function stripEngineProjectTrustSections(tomlText) {
  if (typeof tomlText !== 'string' || !tomlText) return { base: tomlText ?? '', trustSections: [] };
  const lines = [];
  let pos = 0;
  while (pos < tomlText.length) {
    const nl = tomlText.indexOf('\n', pos);
    const end = nl === -1 ? tomlText.length : nl + 1;
    let textEnd = nl === -1 ? tomlText.length : nl;
    if (textEnd > pos && tomlText[textEnd - 1] === '\r') textEnd--;
    lines.push({ start: pos, end, text: tomlText.slice(pos, textEnd) });
    pos = end;
  }

  let cursor = lines.length - 1;
  while (cursor >= 0 && lines[cursor].text === '') cursor--;

  const reversed = [];
  let cutPos = tomlText.length;
  while (cursor >= 1 && reversed.length < MAX_PARSE_ENGINE_TRUST_SECTIONS) {
    const valueLine = lines[cursor].text;
    const headerLine = lines[cursor - 1].text;
    if (!ENGINE_TRUST_VALUE_RE.test(valueLine)) break;
    const trustPath = extractEngineProjectTrustPath(headerLine);
    if (!trustPath) break;
    reversed.push({ header: headerLine, value: valueLine, path: trustPath });
    cursor -= 2;
    while (cursor >= 0 && lines[cursor].text === '') cursor--;
    cutPos = cursor >= 0 ? lines[cursor].end : 0;
  }

  if (!reversed.length) return { base: tomlText, trustSections: [] };
  return {
    base: tomlText.slice(0, cutPos),
    trustSections: reversed.reverse(),
  };
}

function formatEngineProjectTrustTail(trustSections) {
  if (!trustSections?.length) return '';
  return '\n' + trustSections.map(section => `${section.header}\n${section.value}\n`).join('\n');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameWorkspace(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = path.normalize(left);
  const b = path.normalize(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

const gitObjectId = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

function validTrial(value) {
  return isObject(value) && gitObjectId(value.head) && gitObjectId(value.commit)
    && (value.resolution === undefined || ['left', 'right'].includes(value.resolution))
    && Array.isArray(value.sources) && value.sources.length > 0 && value.sources.length <= 64
    && (value.bindings === undefined || (Array.isArray(value.bindings) && value.bindings.length === 2
      && value.sources.length === 2 && value.bindings.every((item, i) => isObject(item)
        && item.projectId === value.sources[i]?.projectId && typeof item.key === 'string'
        && /^[a-zA-Z0-9+,./;-]{3,64}$/.test(item.key))))
    && value.sources.every(item => isObject(item) && typeof item.projectId === 'string'
      && PROJECT_ID.test(item.projectId) && gitObjectId(item.tip));
}

export function validWorktreeMetadata(value) {
  return isObject(value) && typeof value.main === 'string' && path.isAbsolute(value.main)
    && (value.trial === undefined || validTrial(value.trial))
    && typeof value.branch === 'string' && /^thecode\/[a-f0-9-]{36}$/.test(value.branch)
    && typeof value.targetBranch === 'string' && /^refs\/heads\/[^\x00-\x20\x7f]+$/.test(value.targetBranch);
}

function validateProjectName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('项目名称不能为空。');
  const trimmed = name.trim();
  if (trimmed.length > 120 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('项目名称长度不能超过 120 个字符且不能包含控制字符。');
  }
  return trimmed;
}

function validateProjectPath(value) {
  try {
    assertSafeAbsolutePath(value, '项目路径必须是已存在的绝对路径。');
  } catch {
    throw new Error('项目路径必须是已存在的绝对路径。');
  }
  return path.normalize(value);
}

function newProject(workspacePath, name = path.basename(workspacePath) || workspacePath) {
  return {
    id: 'proj-' + randomUUID(),
    name,
    createdAt: new Date().toISOString(),
    mounts: { [LOCAL_DEVICE]: workspacePath },
  };
}

function validateIndex(index) {
  if (!isObject(index) || index.schema !== 2 || !isObject(index.profiles) || !isObject(index.projects)) {
    throw new Error('独立运行目录的版本不受支持。');
  }
  if (index.conversationDefaults !== undefined) validateConversationDefaults(index.conversationDefaults);
  if (index.defaultModelChoice !== undefined) validateModelChoice(index.defaultModelChoice);
  for (const [id, project] of Object.entries(index.projects)) {
    if (!PROJECT_ID.test(id) || !isObject(project) || project.id !== id
      || typeof project.name !== 'string' || !project.name.trim()
      || typeof project.createdAt !== 'string' || !Number.isFinite(Date.parse(project.createdAt))
      || (Object.hasOwn(project, 'workspaceConfirmed') && typeof project.workspaceConfirmed !== 'boolean')
      || !isObject(project.mounts)) {
      throw new Error('项目记录无效，请保留现场检查。');
    }
    validateProjectPath(project.mounts[LOCAL_DEVICE]);
    if (project.worktree !== undefined && !validWorktreeMetadata(project.worktree)) throw new Error('工作树项目记录无效。');
    if (Object.hasOwn(project, 'icon') && project.icon !== undefined) validateProjectIcon(project.icon);
    if (Object.hasOwn(project, 'color') && project.color !== undefined) validateProjectColor(project.color);
    if (Object.hasOwn(project, 'pinned') && typeof project.pinned !== 'boolean') {
      throw new Error('项目记录无效，请保留现场检查。');
    }
  }
  for (const [id, record] of Object.entries(index.profiles)) {
    if (!PROFILE_ID.test(id) || !isObject(record) || record.id !== id
      || profileId(validateSettings(record.settings)) !== id
      || !Array.isArray(record.threads)
      || typeof record.createdAt !== 'string' || !Number.isFinite(Date.parse(record.createdAt))
      || typeof record.projectId !== 'string'
      || !Object.hasOwn(index.projects, record.projectId)) {
      throw new Error('独立配置归属校验失败。');
    }
    for (const thread of record.threads) validateThreadChoice(thread);
  }
  if (index.selected !== null
    && (typeof index.selected !== 'string' || !Object.hasOwn(index.profiles, index.selected))) {
    throw new Error('保存的连接不存在。');
  }
  if (index.selectedProject !== null
    && (typeof index.selectedProject !== 'string' || !Object.hasOwn(index.projects, index.selectedProject))) {
    throw new Error('保存的项目不存在。');
  }
  if (index.selected !== null
    && index.selectedProject !== index.profiles[index.selected].projectId) {
    throw new Error('当前连接与项目归属不一致。');
  }
}

export function validateConversationDefaults(value) {
  if (!isObject(value) || Object.keys(value).some(key => !['model', 'effort', 'permission', 'autoSnapshot'].includes(key))
    || (Object.hasOwn(value, 'model') && (typeof value.model !== 'string' || !MODEL_ID.test(value.model)))
    || (Object.hasOwn(value, 'effort') && value.effort !== null && (typeof value.effort !== 'string' || !REASONING_EFFORT.test(value.effort)))
    || (Object.hasOwn(value, 'permission') && !['read-only', 'project', 'full'].includes(value.permission))
    || (Object.hasOwn(value, 'autoSnapshot') && !['always', 'writable', 'off'].includes(value.autoSnapshot))) {
    throw new Error('全局会话设置无效。');
  }
}

export async function assertNoLinks(target) {
  const absolute = path.resolve(target);
  const { root } = path.parse(absolute);
  let current = root;
  for (const segment of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let info;
    try { info = await fs.lstat(current); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    // On macOS, Apple's own root symlinks (/var -> private/var, /tmp -> private/tmp, /etc -> private/etc)
    // are standard OS filesystem mounts; every symlink inside or below them is still rejected.
    if (process.platform === 'darwin' && (current === '/var' || current === '/tmp' || current === '/etc')) continue;
    if (info.isSymbolicLink()) throw new Error('独立运行路径及其父目录不能包含链接或目录联接。');
  }
}

const jsonWrites = new Map();
const jsonTemp = /^\.thecode-json-[\da-f-]{36}\.tmp$/;

async function replaceJson(file, content) {
  const tmp = path.join(path.dirname(file), `.thecode-json-${randomUUID()}.tmp`);
  const handle = await fs.open(tmp, 'wx', 0o600);
  try {
    try { await handle.writeFile(content); await handle.sync(); }
    finally { await handle.close(); }
    for (const delay of [10, 30, 70, 0]) {
      try { await fs.rename(tmp, file); return; }
      catch (error) {
        if (!delay || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  } finally { await fs.rm(tmp, { force: true }); }
}

async function readJson(file) {
  await assertNoLinks(file);
  const content = await fs.readFile(file, 'utf8');
  return { value: JSON.parse(content), content };
}

export async function writeJson(file, value, { backup = true } = {}) {
  file = path.resolve(file);
  const key = process.platform === 'win32' ? file.toLowerCase() : file;
  const write = (jsonWrites.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    await assertNoLinks(file);
    const content = JSON.stringify(value, null, 2) + '\n';
    if (!backup) return replaceJson(file, content);
    await assertNoLinks(file + '.bak');
    let previous;
    try { previous = await readJson(file); }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    if (previous) await replaceJson(file + '.bak', previous.content);
    await replaceJson(file, content);
  });
  jsonWrites.set(key, write);
  try { await write; }
  finally { if (jsonWrites.get(key) === write) jsonWrites.delete(key); }
}

export async function optionalJson(file, fallback) {
  try { return (await readJson(file)).value; } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    try {
      const { value } = await readJson(file + '.bak');
      process.emitWarning(`已从上一代备份加载状态：${path.basename(file)}`, { code: 'JSON_BACKUP_RECOVERED' });
      return value;
    } catch (backupError) {
      if (error.code === 'ENOENT' && backupError.code === 'ENOENT') return fallback;
      throw new Error('本项目状态文件无法读取，请保留现场检查，程序不会自动覆盖。', { cause: error });
    }
  }
}

export async function cleanJsonTemps(directory) {
  await assertNoLinks(directory);
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    if (entry.isFile() && jsonTemp.test(entry.name)) await fs.rm(path.join(directory, entry.name), { force: true });
  }
}

export async function safeDirectory(dir) {
  await assertNoLinks(dir);
  await fs.mkdir(dir, { recursive: true });
  await assertNoLinks(dir);
  const info = await fs.lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('独立运行目录不能是链接或普通文件。');
}

export class ProfileStore {
  constructor(root) {
    this.root = path.resolve(root);
    this.index = {
      schema: 2,
      profiles: {},
      projects: {},
      selected: null,
      selectedProject: null,
    };
  }

  async init() {
    await safeDirectory(this.root);
    await cleanJsonTemps(this.root);
    // 必须在创建任何子目录前判定：空根目录（或仅含隔离试用标记）是真首启；
    // 只要已有任一业务条目，都说明这里存在过持久状态，后续不得再把缺失目录当首启自动补建。
    const rootEntries = await fs.readdir(this.root);
    const hadPersistentState = rootEntries.some(name => name !== '.v3-trial-marker.json');
    const marker = await optionalJson(path.join(this.root, RUNTIME_FORMAT_FILE), null);
    if (marker !== null) validateRuntimeFormat(marker);
    else {
      const known = new Set(['profiles', 'workspace', 'desktop', 'terminal-profile', 'history-archives', 'profiles.json', 'knowledge.json', 'drafts.json', 'workspace-state.json', 'host.lock', 'auto-memory.json', 'auto-memory.log', 'local-bridge.json', 'automations.json', '.v3-trial-marker.json']);
      if (rootEntries.some(name => !known.has(name))) throw new Error('未标记的数据目录包含外来文件，请保留现场；不能将普通文件夹直接当成独立 Agent 数据目录。');
    }

    const loaded = await optionalJson(path.join(this.root, 'profiles.json'), this.index);
    if (!isObject(loaded) || ![1, 2].includes(loaded.schema) || !isObject(loaded.profiles)) {
      throw new Error('独立运行目录的版本不受支持。');
    }

    // schema 1 使用含工作目录的旧身份，不能先按新的 profileId 校验。
    this.index = loaded.schema === 1
      ? await this.migrateSchema1(loaded, marker === null)
      : loaded;
    validateIndex(this.index);
    await this.recoverLegacySessions();

    // Q5：旧项目没有「已证实存在」标记时，若其挂载目录此刻确实存在，
    // 补上标记并落盘——这样日后该目录消失时能如实报告失效，而不是被静默重建。
    let projectsChanged = false;
    for (const project of Object.values(this.index.projects)) {
      if (project.workspaceConfirmed === true) continue;
      let entry;
      try {
        entry = await fs.lstat(project.mounts[LOCAL_DEVICE]);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        continue;
      }
      if (entry.isDirectory()) {
        project.workspaceConfirmed = true;
        projectsChanged = true;
      }
    }
    if (projectsChanged) await this.save();

    const selectedRecord = this.index.profiles[this.index.selected];
    if (selectedRecord) {
      await this.ensureWorkspace(selectedRecord, { allowCreate: !hadPersistentState });
    }

    if (marker === null) {
      await this.assertOwnedDirectories(this.index);
      await writeJson(path.join(this.root, RUNTIME_FORMAT_FILE), RUNTIME_FORMAT);
    }
    await safeDirectory(path.join(this.root, 'profiles'));
    // 数据根自带的 workspace 只是脚手架时照常建出（快照恢复也靠它）；
    // 但只要有项目把它作为挂载目录，它就是项目目录，缺失时绝不能在
    // init 末尾绕过 Q5 保护重建——那正是已确认默认项目失效的场景。
    const defaultWorkspace = path.join(this.root, 'workspace');
    const defaultMounted = Object.values(this.index.projects)
      .some(project => sameWorkspace(project.mounts[LOCAL_DEVICE], defaultWorkspace));
    if (!defaultMounted) await safeDirectory(defaultWorkspace);
    return this;
  }

  async assertOwnedDirectories(index) {
    let directories = [];
    try {
      await assertNoLinks(path.join(this.root, 'profiles'));
      directories = await fs.readdir(path.join(this.root, 'profiles'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    for (const id of directories) {
      // 迁移保留的 *.legacy 目录属于已归档现场，不再作为活动连接扫描。
      if (id.endsWith('.legacy')) continue;
      const owned = Object.hasOwn(index.profiles, id)
        ? await optionalJson(path.join(this.root, 'profiles', id, 'bai-profile.json'), null) : null;
      if (owned?.product !== 'bai-independent-agent' || owned.id !== id) {
        throw new Error('旧独立数据目录存在未确认归属的连接，请先核对，程序不会自动接管。');
      }
    }
  }

  async migrateSchema1(oldIndex, checkOwnership) {
    // 升级前生成的 runtime snapshot 以旧身份校验，升级后可能无法恢复；
    // 这是连接身份去掉工作目录后的已知取舍，原目录中的数据仍完整保留。
    const groups = new Map();
    const archived = [];

    try {
      for (const [oldId, record] of Object.entries(oldIndex.profiles)) {
        if (!PROFILE_ID.test(oldId) || !isObject(record) || record.id !== oldId
          || !Array.isArray(record.threads)
          || record.threads.some(thread => !isObject(thread) || typeof thread.id !== 'string')
          || typeof record.createdAt !== 'string' || !Number.isFinite(Date.parse(record.createdAt))) {
          throw new Error('旧独立配置记录无效，请保留现场检查。');
        }
        const settings = validateSettings(record.settings);
        const id = profileId(settings);
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push({ oldId, record, settings });
      }

      const next = {
        schema: 2,
        profiles: {},
        projects: {},
        selected: null,
        selectedProject: null,
      };

      for (const [id, members] of groups) {
        const earliest = members.reduce((left, right) =>
          Date.parse(right.record.createdAt) < Date.parse(left.record.createdAt) ? right : left);
        const active = members.find(member => member.oldId === oldIndex.selected) ?? earliest;
        const projects = [];

        for (const member of members) {
          let project = projects.find(item =>
            sameWorkspace(item.mounts[LOCAL_DEVICE], member.settings.workspacePath));
          if (!project) {
            project = newProject(member.settings.workspacePath);
            projects.push(project);
            next.projects[project.id] = project;
          }
        }

        const project = projects.find(item =>
          sameWorkspace(item.mounts[LOCAL_DEVICE], active.settings.workspacePath));
        const seen = new Set();
        const threads = [];
        // 不按 createdAt 重排成员，保持旧索引成员顺序及各成员会话原序。
        for (const member of members) {
          for (const thread of member.record.threads) {
            if (seen.has(thread.id)) continue;
            seen.add(thread.id);
            const threadProject = projects.find(item =>
              sameWorkspace(item.mounts[LOCAL_DEVICE], member.settings.workspacePath));
            threads.push({ ...structuredClone(thread), projectId: threadProject.id });
          }
        }

        next.profiles[id] = {
          ...structuredClone(earliest.record),
          id,
          settings: {
            ...earliest.settings,
            workspacePath: active.settings.workspacePath,
          },
          threads,
          createdAt: earliest.record.createdAt,
          projectId: project.id,
        };

        if (members.some(member => member.oldId === oldIndex.selected)) {
          next.selected = id;
          next.selectedProject = project.id;
        }
      }

      validateIndex(next);
      await safeDirectory(path.join(this.root, 'profiles'));

      // 先归档旧目录，绝不删除或覆盖已有归档。失败后再次启动时，
      // 允许从已归档的旧目录和已准备的新目录继续迁移。
      for (const oldId of Object.keys(oldIndex.profiles)) {
        const source = this.profileRoot(oldId);
        const archive = source + '.legacy';
        await assertNoLinks(source);
        await assertNoLinks(archive);

        let sourceInfo = null;
        let archiveInfo = null;
        try { sourceInfo = await fs.lstat(source); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        try { archiveInfo = await fs.lstat(archive); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }

        if (sourceInfo && archiveInfo) {
          throw new Error('旧连接目录与归档同时存在，请保留现场核对，程序不会覆盖归档。');
        }
        if (!sourceInfo && !archiveInfo) {
          throw new Error('旧连接目录及其归档均不存在，请保留现场检查。');
        }

        const existing = sourceInfo ? source : archive;
        const info = sourceInfo ?? archiveInfo;
        const marker = await optionalJson(path.join(existing, 'bai-profile.json'), null);
        if (!info.isDirectory() || marker?.product !== 'bai-independent-agent' || marker.id !== oldId) {
          throw new Error('旧独立数据目录存在未确认归属的连接，请先核对，程序不会自动接管。');
        }

        if (sourceInfo) await fs.rename(source, archive);
        archived.push(archive);
      }

      for (const record of Object.values(next.profiles)) {
        await this.prepareProfile(record, { reuse: true });
      }

      // 所有可能阻止接管的目录检查也在提交新索引之前完成。
      if (checkOwnership) await this.assertOwnedDirectories(next);
      await writeJson(path.join(this.root, 'profiles.json'), next);
      return next;
    } catch (error) {
      const scene = archived.length
        ? `已保留的旧目录归档：${archived.join('、')}。`
        : '旧目录可能已在此前迁移尝试中改名为 .legacy，请保留现场核对。';
      throw new Error(
        `连接与项目迁移失败，schema 1 原索引未替换。${scene}已准备的新目录也会保留，不会自动回滚或删除。原因：${error.message}`,
        { cause: error },
      );
    }
  }

  async recoverLegacySessions() {
    const profiles = path.join(this.root, 'profiles');
    let names;
    try { names = await fs.readdir(profiles); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const name of names.filter(name => /^p-[a-f0-9]{24}\.legacy$/.test(name))) {
      const archive = path.join(profiles, name);
      await assertNoLinks(archive);
      const marker = await optionalJson(path.join(archive, 'bai-profile.json'), null);
      if (marker?.schema !== 1 || marker.product !== 'bai-independent-agent' || marker.id !== name.slice(0, -7)) {
        throw new Error('迁移归档的配置归属标记无效，请保留现场检查。');
      }
      const record = this.index.profiles[profileId(validateSettings(marker.settings))];
      if (!record) continue;
      const threadIds = new Set(record.threads.map(thread => thread.id));
      const destination = this.profileRoot(record.id);
      async function recover(relative) {
        const source = path.join(archive, relative);
        await assertNoLinks(source);
        let info;
        try { info = await fs.lstat(source); }
        catch (error) { if (error.code === 'ENOENT') return; throw error; }
        if (info.isDirectory()) {
          if (relative.split(path.sep).length > 4) throw new Error('迁移归档的会话目录层级无效。');
          for (const child of await fs.readdir(source)) {
            if (!/^\d{2,4}$/.test(child) && !/^rollout-[A-Za-z0-9_.-]+\.jsonl(?:\.zst)?$/.test(child)) throw new Error('迁移归档的会话目录含未识别文件。');
            await recover(path.join(relative, child));
          }
          return;
        }
        if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024 * 1024 || !/\.jsonl(?:\.zst)?$/.test(relative)) throw new Error('迁移归档的会话文件无效。');
        const bytes = await fs.readFile(source);
        const content = relative.endsWith('.zst') ? zstdDecompressSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }) : bytes;
        let meta;
        try { meta = JSON.parse(content.subarray(0, content.indexOf(10) < 0 ? content.length : content.indexOf(10)).toString('utf8')); }
        catch { throw new Error('迁移归档的会话历史无效。'); }
        if (meta.type !== 'session_meta' || meta.payload?.model_provider !== 'bai_relay') throw new Error('迁移归档的会话历史缺少本应用中转归属。');
        if (!threadIds.has(meta.payload.id)) return;
        const target = path.join(destination, relative);
        await assertNoLinks(target);
        try {
          const existing = await fs.lstat(target);
          if (!existing.isFile() || existing.nlink !== 1) throw new Error('迁移目标的会话文件无效。');
          return; // The active copy may contain newer turns than its archive.
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        await safeDirectory(path.dirname(target));
        const temporary = target + '.' + randomUUID() + '.tmp';
        try {
          await fs.writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
          try { await fs.link(temporary, target); }
          catch (error) { if (error.code !== 'EEXIST') throw error; }
        } finally { await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
      }
      await recover('sessions');
      await recover('archived_sessions');
    }
  }

  get selected() { return this.index.profiles[this.index.selected] ?? null; }

  catalog() {
    return Object.values(this.index.profiles).map(record => ({
      id: record.id,
      settings: { ...record.settings },
      threadCount: record.threads.length,
      projectId: record.projectId,
      projectName: this.index.projects[record.projectId].name,
    }));
  }

  listProjects() {
    return structuredClone(Object.values(this.index.projects));
  }

  listProjectsView() {
    return Object.values(this.index.projects).map(p => ({
      id: p.id,
      name: p.name,
      path: p.mounts[LOCAL_DEVICE],
      icon: normalizeProjectIcon(p.icon),
      color: normalizeProjectColor(p.color),
      pinned: Boolean(p.pinned),
      createdAt: p.createdAt,
      workspaceConfirmed: p.workspaceConfirmed === true,
      ...(p.worktree && { worktree: structuredClone(p.worktree) }),
    }));
  }

  async assignProjectToSelected(projectId) {
    if (typeof projectId !== 'string' || !Object.hasOwn(this.index.projects, projectId)) {
      throw new Error('保存的项目不存在。');
    }
    const project = this.index.projects[projectId];
    const mount = project.mounts[LOCAL_DEVICE];
    const previousSelectedProject = this.index.selectedProject;
    const record = this.selected;

    if (!record || (record.projectId === projectId && sameWorkspace(record.settings.workspacePath, mount))) {
      if (previousSelectedProject !== projectId) {
        this.index.selectedProject = projectId;
        try { await this.save(); }
        catch (error) { this.index.selectedProject = previousSelectedProject; throw error; }
      }
      return record;
    }

    const settings = validateSettings({ ...record.settings, workspacePath: mount });
    // 按当前设置验证磁盘上的旧标记；新设置尚未写入，不能用它校验旧标记。
    await this.assertProfile(record);

    const previousSettings = record.settings;
    const previousProjectId = record.projectId;
    let touched = false;
    try {
      touched = true;
      await this.prepareProfile({ ...record, settings });
      record.settings = settings;
      record.projectId = projectId;
      this.index.selectedProject = projectId;
      await this.save();
    } catch (error) {
      record.settings = previousSettings;
      record.projectId = previousProjectId;
      this.index.selectedProject = previousSelectedProject;
      if (touched) {
        try { await this.prepareProfile(record); }
        catch (restoreError) {
          throw new Error(
            `项目切换失败，原索引未替换，部分配置恢复失败，请保留现场检查：${record.id}：${restoreError.message}。原始原因：${error.message}`,
            { cause: error },
          );
        }
      }
      throw error;
    }
    return record;
  }

  async resolveProjectPath(value) {
    const target = validateProjectPath(value);
    const actual = await fs.realpath(target);
    if (!(await fs.stat(actual)).isDirectory()) throw new Error('项目路径必须是已存在的绝对路径。');
    const parts = actual.slice(path.parse(actual).root.length).split(/[\\/]+/).filter(Boolean);
    if (parts.some(part => /^\.codex(?:-switcher)?$/i.test(part) || isProtectedWorkspaceName(part))) {
      throw new Error('请使用业务项目目录，不能把凭据或受保护配置目录作为项目目录。');
    }
    return actual;
  }

  async createProject({ name, path: projectPath, icon, color, worktree }) {
    const projectName = validateProjectName(name);
    const validIcon = validateProjectIcon(icon);
    const validColor = validateProjectColor(color);
    const actual = await this.resolveProjectPath(projectPath);
    const existing = Object.values(this.index.projects).find(project =>
      sameWorkspace(project.mounts[LOCAL_DEVICE], actual));
    if (existing) {
      if (validIcon !== undefined || validColor !== undefined) {
        const prevIcon = existing.icon;
        const prevColor = existing.color;
        if (validIcon !== undefined) existing.icon = validIcon;
        if (validColor !== undefined) existing.color = validColor;
        try { await this.save(); }
        catch (error) {
          if (prevIcon === undefined) delete existing.icon; else existing.icon = prevIcon;
          if (prevColor === undefined) delete existing.color; else existing.color = prevColor;
          throw error;
        }
      }
      return structuredClone(existing);
    }

    const project = newProject(actual, projectName);
    if (worktree !== undefined) {
      if (!validWorktreeMetadata(worktree)) throw new Error('工作树项目记录无效。');
      project.worktree = { ...worktree };
    }
    if (validIcon !== undefined) project.icon = validIcon;
    if (validColor !== undefined) project.color = validColor;
    project.workspaceConfirmed = true;
    this.index.projects[project.id] = project;
    try { await this.save(); }
    catch (error) { delete this.index.projects[project.id]; throw error; }
    return structuredClone(project);
  }

  async updateProject(id, { name, icon, color, pinned } = {}) {
    if (typeof id !== 'string' || !Object.hasOwn(this.index.projects, id)) {
      throw new Error('保存的项目不存在。');
    }
    const project = this.index.projects[id];
    const nextName = name !== undefined ? validateProjectName(name) : undefined;
    const nextIcon = icon !== undefined ? validateProjectIcon(icon) : undefined;
    const nextColor = color !== undefined ? validateProjectColor(color) : undefined;
    if (pinned !== undefined && typeof pinned !== 'boolean') {
      throw new Error('项目置顶参数无效。');
    }
    const nextPinned = pinned !== undefined ? pinned : undefined;
    if (nextName === undefined && nextIcon === undefined && nextColor === undefined && nextPinned === undefined) {
      return structuredClone(project);
    }
    const prevName = project.name;
    const prevIcon = project.icon;
    const prevColor = project.color;
    const prevPinned = project.pinned;
    if (nextName !== undefined) project.name = nextName;
    if (nextIcon !== undefined) project.icon = nextIcon;
    if (nextColor !== undefined) project.color = nextColor;
    if (nextPinned !== undefined) {
      if (nextPinned) project.pinned = true;
      else delete project.pinned;
    }
    try { await this.save(); }
    catch (error) {
      project.name = prevName;
      if (prevIcon === undefined) delete project.icon; else project.icon = prevIcon;
      if (prevColor === undefined) delete project.color; else project.color = prevColor;
      if (prevPinned === undefined) delete project.pinned; else project.pinned = prevPinned;
      throw error;
    }
    return structuredClone(project);
  }

  async renameProject(id, name) {
    if (typeof id !== 'string' || !Object.hasOwn(this.index.projects, id)) {
      throw new Error('保存的项目不存在。');
    }
    const project = this.index.projects[id];
    const previous = project.name;
    project.name = validateProjectName(name);
    try { await this.save(); }
    catch (error) { project.name = previous; throw error; }
    return structuredClone(project);
  }

  async repointProject(id, newPath) {
    if (typeof id !== 'string' || !Object.hasOwn(this.index.projects, id)) {
      throw new Error('保存的项目不存在。');
    }
    const actual = await this.resolveProjectPath(newPath);
    const project = this.index.projects[id];
    const records = Object.values(this.index.profiles).filter(record => record.projectId === id);

    // 在修改任何记录前完成校验；重新指向也不能绕过受保护目录限制。
    for (const record of records) {
      validateSettings({ ...record.settings, workspacePath: actual });
      await this.assertProfile(record);
    }

    // 标记和生成配置必须随执行目录一起更新，否则后续 assertProfile
    // 会将合法的项目重新挂载误判为外部修改。
    const previousPath = project.mounts[LOCAL_DEVICE];
    const previousConfirmed = project.workspaceConfirmed;
    const previousSettings = records.map(record => record.settings);
    const touched = [];
    try {
      for (const record of records) {
        const settings = { ...record.settings, workspacePath: actual };
        touched.push(record);
        await this.prepareProfile({ ...record, settings });
        record.settings = settings;
      }
      project.mounts[LOCAL_DEVICE] = actual;
      project.workspaceConfirmed = true;
      await this.save();
    } catch (error) {
      project.mounts[LOCAL_DEVICE] = previousPath;
      if (previousConfirmed === undefined) delete project.workspaceConfirmed;
      else project.workspaceConfirmed = previousConfirmed;
      for (let index = 0; index < records.length; index++) {
        records[index].settings = previousSettings[index];
      }
      const failures = [];
      for (const record of touched) {
        try { await this.prepareProfile(record); }
        catch (restoreError) { failures.push(`${record.id}：${restoreError.message}`); }
      }
      if (failures.length) {
        throw new Error(
          `项目重新指向失败，原索引未替换，部分配置恢复失败，请保留现场检查：${failures.join('；')}。原始原因：${error.message}`,
          { cause: error },
        );
      }
      throw error;
    }
    return structuredClone(project);
  }

  async removeProject(id, { cleanupInvalid = false } = {}) {
    if (typeof id !== 'string' || !Object.hasOwn(this.index.projects, id)) {
      throw new Error('保存的项目不存在。');
    }
    const project = this.index.projects[id];
    const referencingProfiles = Object.values(this.index.profiles).filter(record => record.projectId === id);
    const threadReferences = Object.values(this.index.profiles).reduce(
      (count, record) => count + (record.threads ?? []).filter(thread => thread.projectId === id).length,
      0,
    );
    const previousSelected = this.index.selectedProject;
    const savedProfiles = [];
    const savedThreads = [];
    let createdFallbackId = null;

    if (!cleanupInvalid) {
      if (referencingProfiles.length > 0) {
        throw new Error('项目仍被连接引用，请先将相关连接指向其他项目。');
      }
      // B2：会话（含已归档）对项目的引用同样构成占用。登记一旦移除，
      // 这些会话的 projectId 就再也找不到对应项目，恢复时会被静默串到
      // 当前项目；必须在源头拒绝，并说清引用数量。
      if (threadReferences > 0) {
        throw new Error(
          `项目仍被 ${threadReferences} 条会话引用，无法移除登记；移除后这些会话将失去原项目归属。请先删除这些会话或保留该项目。`,
        );
      }
    } else {
      // Explicit cleanup of a dead/missing directory: verify it really is missing on disk.
      const mount = project.mounts[LOCAL_DEVICE];
      let stillExists = false;
      try { stillExists = (await fs.stat(mount)).isDirectory(); } catch { stillExists = false; }
      if (stillExists) {
        throw new Error('该目录仍在磁盘上存在，无法按失效目录清理。');
      }
      try {
        // If any profile currently points to this dead project, reassign it to another valid project (or default workspace).
        if (referencingProfiles.length > 0) {
          let fallback = null;
          for (const candidate of Object.values(this.index.projects)) {
            if (candidate.id === id) continue;
            try {
              if ((await fs.stat(candidate.mounts[LOCAL_DEVICE])).isDirectory()) { fallback = candidate; break; }
            } catch {}
          }
          if (!fallback) {
            const fallbackPath = path.join(this.root, 'workspace');
            await safeDirectory(fallbackPath);
            const existing = Object.values(this.index.projects).find(p => p.id !== id && sameWorkspace(p.mounts[LOCAL_DEVICE], fallbackPath));
            if (existing) {
              fallback = existing;
            } else {
              fallback = newProject(fallbackPath, path.basename(fallbackPath) || 'workspace');
              fallback.workspaceConfirmed = true;
              this.index.projects[fallback.id] = fallback;
              createdFallbackId = fallback.id;
            }
          }
          const fallbackMount = fallback.mounts[LOCAL_DEVICE];
          for (const record of referencingProfiles) {
            await this.assertProfile(record);
            const nextSettings = validateSettings({ ...record.settings, workspacePath: fallbackMount });
            savedProfiles.push({ record, settings: record.settings, projectId: record.projectId });
            await this.prepareProfile({ ...record, settings: nextSettings });
            record.settings = nextSettings;
            record.projectId = fallback.id;
          }
          if (this.index.selectedProject === id) this.index.selectedProject = fallback.id;
        }
        // Detach threads referencing the dead project so they move to 「最近」 without losing conversations.
        for (const record of Object.values(this.index.profiles)) {
          for (const thread of record.threads ?? []) {
            if (thread.projectId === id) {
              savedThreads.push({ thread, projectId: thread.projectId });
              thread.projectId = null;
            }
          }
        }
      } catch (error) {
        for (const { record, settings, projectId } of savedProfiles) {
          record.settings = settings;
          record.projectId = projectId;
          await this.prepareProfile(record).catch(() => {});
        }
        for (const { thread, projectId } of savedThreads) thread.projectId = projectId;
        if (createdFallbackId) delete this.index.projects[createdFallbackId];
        this.index.selectedProject = previousSelected;
        throw error;
      }
    }
    delete this.index.projects[id];
    if (this.index.selectedProject === id) this.index.selectedProject = null;
    try { await this.save(); }
    catch (error) {
      this.index.projects[id] = project;
      if (createdFallbackId) delete this.index.projects[createdFallbackId];
      for (const { record, settings, projectId } of savedProfiles) {
        record.settings = settings;
        record.projectId = projectId;
        await this.prepareProfile(record).catch(() => {});
      }
      for (const { thread, projectId } of savedThreads) thread.projectId = projectId;
      this.index.selectedProject = previousSelected;
      throw error;
    }
  }

  async ensureWorkspace(record, { allowCreate = false } = {}) {
    const target = record?.settings?.workspacePath;
    if (typeof target !== 'string' || target === '') return true;
    const project = this.index.projects[record.projectId];
    let info;
    try {
      info = await fs.lstat(target);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Q5 封严：已持久化记录一律不靠“没有确认标记”推断首启。目录缺失
      // 就如实返回 false，让上层报告失效并提供重新指向；只有调用方明确
      // 证明这是真首启（allowCreate）时才允许创建，且不在缺失场景补标记。
      if (!allowCreate) return false;
      await safeDirectory(target);
      info = await fs.lstat(target);
    }
    // 同名普通文件不是目录，不能被当作可用工作区，也不能触发补记。
    if (!info.isDirectory()) return false;
    if (project && project.workspaceConfirmed !== true) {
      project.workspaceConfirmed = true;
      try {
        await this.save();
      } catch (error) {
        delete project.workspaceConfirmed;
        throw error;
      }
    }
    return true;
  }

  async select(id) {
    if (typeof id !== 'string' || !PROFILE_ID.test(id) || !Object.hasOwn(this.index.profiles, id)) throw new Error('保存的连接不存在。');
    const record = this.index.profiles[id];
    await this.assertProfile(record);
    const available = await this.ensureWorkspace(record);
    // Q5：已证实项目目录失效时仍允许选中该连接（用记录路径本身），
    // 界面才能进入设置页显示失效说明并重新指向；不许用 ENOENT 把人挡在外面。
    const actual = available === false
      ? record.settings.workspacePath
      : await fs.realpath(record.settings.workspacePath);
    if (available !== false && !(await fs.stat(actual)).isDirectory()) throw new Error('工作目录不存在。');
    validateSettings({ ...record.settings, workspacePath: actual });
    const previous = this.index.selected;
    const previousProject = this.index.selectedProject;
    this.index.selected = id;
    this.index.selectedProject = record.projectId;
    try { await this.save(); }
    catch (error) {
      this.index.selected = previous;
      this.index.selectedProject = previousProject;
      throw error;
    }
    return record;
  }

  profileRoot(id) {
    if (!PROFILE_ID.test(id)) throw new Error('配置 ID 无效。');
    return path.join(this.root, 'profiles', id);
  }

  allowedEngineTrustRoots(record) {
    const roots = [
      ...Object.values(this.index.projects).map(project => project?.mounts?.[LOCAL_DEVICE]),
      record?.settings?.workspacePath,
      path.join(this.root, 'workspace'),
      path.join(this.root, 'chat-workspaces'),
    ].filter(item => typeof item === 'string' && item.length > 0);
    return roots;
  }

  isTrustedManagedConfigBase(normalizedBase, settings, currentMcpConfig) {
    const permitted = managedConfigBaselines(settings, currentMcpConfig);
    if (permitted.includes(normalizedBase)) return true;
    const coreHeaders = managedConfigBaselines(settings, []);
    for (const core of coreHeaders) {
      if (normalizedBase.startsWith(core)) {
        const tail = normalizedBase.slice(core.length);
        if (isTrustedManagedMcpTail(tail)) return true;
      }
    }
    return false;
  }

  async prepareProfile(record, { reuse = false } = {}) {
    const { id, settings } = record;
    const dir = this.profileRoot(id);
    await safeDirectory(dir);
    const marker = await optionalJson(path.join(dir, 'bai-profile.json'), null);
    if (marker && (marker.product !== 'bai-independent-agent' || marker.id !== id)) {
      throw new Error('该目录不属于本客户端。');
    }
    try { await fs.lstat(path.join(dir, 'auth.json')); throw new Error('此配置含账号认证文件，已拒绝启动。'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { await fs.lstat(path.join(dir, '.env')); throw new Error('独立配置目录不能含额外的 .env 环境文件。'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { await fs.lstat(path.join(dir, '.credentials.json')); throw new Error('独立配置目录发现外来 MCP OAuth 凭据，拒绝运行。'); } catch (error) { if (error.code !== 'ENOENT') throw error; }

    if (reuse && marker) {
      // 失败重试时只复用已经完整准备的目录，不覆盖其任何文件。
      if (JSON.stringify(marker.settings) !== JSON.stringify(settings)) {
        throw new Error('已存在的新连接标记与迁移设置不一致，请保留现场核对。');
      }
      await assertNoLinks(path.join(dir, 'config.toml'));
      const actual = await fs.readFile(path.join(dir, 'config.toml'), 'utf8');
      const { base: actualBase, trustSections } = stripEngineProjectTrustSections(actual);
      const normalizedBase = actualBase.replace(/\r\n/g, '\n');
      const sharedExtDir = path.join(this.root, 'extensions');
    const sharedMcpFile = path.join(sharedExtDir, 'bai-mcp.json');
    const mcpDir = await fs.lstat(sharedMcpFile).then(() => sharedExtDir, () => dir);
    const mcp = await new McpStore(mcpDir).init();
      const permittedReuse = [
        ...managedConfigBaselines(settings, mcp.config()),
        ...legacyReadOnlyConfig(settings, mcp.config()),
      ];
      const trustCheck = validateEngineProjectTrustSections(trustSections, this.allowedEngineTrustRoots(record));
      if (!permittedReuse.includes(normalizedBase) || !trustCheck.ok) {
        throw new Error('已存在的新连接配置尚未完整生成或已被修改，请保留现场核对。');
      }
      return dir;
    }

    await writeJson(path.join(dir, 'bai-profile.json'), {
      schema: 1,
      product: 'bai-independent-agent',
      id,
      settings,
    });
    await assertNoLinks(path.join(dir, 'config.toml'));
    const sharedExtDir = path.join(this.root, 'extensions');
    const sharedMcpFile = path.join(sharedExtDir, 'bai-mcp.json');
    const mcpDir = await fs.lstat(sharedMcpFile).then(() => sharedExtDir, () => dir);
    const mcp = await new McpStore(mcpDir).init();
    await fs.writeFile(path.join(dir, 'config.toml'), renderConfig(settings, mcp.config()), { mode: 0o600 });
    return dir;
  }

  async configure(input) {
    const settings = validateSettings(input);
    const realWorkspace = await fs.realpath(settings.workspacePath);
    if (!(await fs.stat(realWorkspace)).isDirectory()) throw new Error('工作目录不存在。');
    settings.workspacePath = realWorkspace;
    // Revalidate after resolving links, including protected .codex paths.
    validateSettings(settings);
    const id = profileId(settings);
    await this.prepareProfile({ id, settings });

    let project = Object.values(this.index.projects).find(item =>
      sameWorkspace(item.mounts[LOCAL_DEVICE], realWorkspace));
    if (!project) {
      project = newProject(realWorkspace);
      this.index.projects[project.id] = project;
    }
    project.workspaceConfirmed = true;

    if (!this.index.profiles[id]) {
      this.index.profiles[id] = {
        id,
        settings,
        threads: [],
        createdAt: new Date().toISOString(),
        projectId: project.id,
      };
    } else {
      this.index.profiles[id].settings = settings;
      this.index.profiles[id].projectId = project.id;
    }
    this.index.selected = id;
    this.index.selectedProject = project.id;
    await this.save();
    return this.selected;
  }

  async assertProfile(record) {
    const dir = this.profileRoot(record.id);
    await assertNoLinks(dir);
    const info = await fs.lstat(dir);
    const marker = await optionalJson(path.join(dir, 'bai-profile.json'), null);
    if (info.isSymbolicLink() || marker?.id !== record.id || marker?.product !== 'bai-independent-agent') throw new Error('配置目录归属无效。');
    if (JSON.stringify(marker.settings) !== JSON.stringify(record.settings)) throw new Error('配置标记已改变，请重新保存连接。');
    await assertNoLinks(path.join(dir, 'config.toml'));
    const actual = await fs.readFile(path.join(dir, 'config.toml'), 'utf8');
    const { base: actualBase, trustSections } = stripEngineProjectTrustSections(actual);
    const normalizedBase = actualBase.replace(/\r\n/g, '\n');
    const sharedExtDir = path.join(this.root, 'extensions');
    const sharedMcpFile = path.join(sharedExtDir, 'bai-mcp.json');
    const mcpDir = await fs.lstat(sharedMcpFile).then(() => sharedExtDir, () => dir);
    const mcp = await new McpStore(mcpDir).init();
    const expected = renderConfig(record.settings, mcp.config());
    // Recognize only these exact generated forms (plus strict trailing engine
    // project trust_level entries owned by registered projects/isolated workspaces).
    const permitted = [...managedConfigBaselines(record.settings, mcp.config()), ...legacyReadOnlyConfig(record.settings, mcp.config())];
    if (!permitted.includes(normalizedBase)) throw new Error('引擎配置被外部修改，请核对后重新保存连接。');
    const trustCheck = validateEngineProjectTrustSections(trustSections, this.allowedEngineTrustRoots(record));
    if (!trustCheck.ok) throw new Error('引擎配置被外部修改，请核对后重新保存连接。');
    try { await fs.lstat(path.join(dir, 'auth.json')); throw new Error('独立目录中发现账号认证，拒绝运行。'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { await fs.lstat(path.join(dir, '.env')); throw new Error('独立配置目录不能含额外的 .env 环境文件。'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { await fs.lstat(path.join(dir, '.credentials.json')); throw new Error('独立配置目录发现外来 MCP OAuth 凭据，拒绝运行。'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const boundedTrust = dedupeAndBoundTrustSections(trustSections, MAX_ENGINE_TRUST_SECTIONS);
    if (normalizedBase !== expected || boundedTrust.length !== trustSections.length) {
      await fs.writeFile(path.join(dir, 'config.toml'), expected + formatEngineProjectTrustTail(boundedTrust), { mode: 0o600 });
    }
    return dir;
  }

  async writeManagedConfig(record) {
    const dir = this.profileRoot(record.id);
    const sharedExtDir = path.join(this.root, 'extensions');
    const sharedMcpFile = path.join(sharedExtDir, 'bai-mcp.json');
    const mcpDir = await fs.lstat(sharedMcpFile).then(() => sharedExtDir, () => dir);
    const mcp = await new McpStore(mcpDir).init();
    const mcpConfig = mcp.config();
    const configPath = path.join(dir, 'config.toml');
    await assertNoLinks(configPath);
    let trustSections = [];
    try {
      const existing = await fs.readFile(configPath, 'utf8');
      const stripped = stripEngineProjectTrustSections(existing);
      const normalizedBase = stripped.base.replace(/\r\n/g, '\n');
      const allowedRoots = this.allowedEngineTrustRoots(record);
      // 绝不从被篡改/非法的旧基线复制任何 trust 段；仅在基线合法时保留合法归属且按规范路径去重 + 有界 LRU 裁剪的 trust 段。
      if (this.isTrustedManagedConfigBase(normalizedBase, record.settings, mcpConfig)) {
        const ownedSections = stripped.trustSections.filter(section => {
          const resolved = section?.path ?? extractEngineProjectTrustPath(section?.header);
          return Boolean(resolved && allowedRoots.some(root => isTrustPathUnderAllowedRoot(resolved, root)));
        });
        trustSections = dedupeAndBoundTrustSections(ownedSections, MAX_ENGINE_TRUST_SECTIONS);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await fs.writeFile(configPath, renderConfig(record.settings, mcpConfig) + formatEngineProjectTrustTail(trustSections), { mode: 0o600 });
  }

  async addThread(record, thread, model, reasoning, permission, projectId = record.projectId, analysisOnly = false, background, modelChoice) {
    if (thread.modelProvider !== 'bai_relay' || typeof thread.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(thread.id)) throw new Error('引擎返回了归属不匹配的会话。');
    if (record.threads.some(t => t.id === thread.id)) return;
    record.threads.unshift({ id: thread.id, title: background?.title || '新的会话', createdAt: new Date().toISOString(), projectId,
      ...(background?.backgroundPermission ? { backgroundPermission: background.backgroundPermission } : {}),
      ...(modelChoice ? { modelChoice: validateModelChoice(modelChoice) } : {}),
      ...(background?.relayCard ? { relayCard: background.relayCard, continuedFrom: background.continuedFrom } : {}),
      ...(background?.contextRelayId ? { contextRelayId: background.contextRelayId } : {}),
      ...(model ? { model } : {}), ...(reasoning ? { reasoning } : {}), ...(permission ? { permission } : {}), ...(analysisOnly ? { analysisOnly } : {}) });
    await this.save();
  }

  thread(record, id) {
    const item = record.threads.find(t => t.id === id);
    if (!item) throw new Error('此会话不属于当前中转配置。');
    return item;
  }

  saveModelChoice(record, entry, choice) {
    // Publish a choice only after the write succeeds. Other saved preferences
    // share this queue and must never capture a failed selection.
    const operation = (this.saving ?? Promise.resolve()).then(async () => {
      if (record !== this.selected || (entry && !record.threads.includes(entry))) throw new Error('会话或连接已改变。');
      const field = entry ? 'modelChoice' : 'defaultModelChoice';
      const target = entry ?? this.index;
      const next = { ...target };
      if (choice) next[field] = validateModelChoice(choice);
      else delete next[field];
      const index = entry ? { ...this.index, profiles: { ...this.index.profiles, [record.id]: {
        ...record, threads: record.threads.map(item => item === entry ? next : item),
      } } } : next;
      await writeJson(path.join(this.root, 'profiles.json'), index);
      if (choice) target[field] = next[field];
      else delete target[field];
    });
    this.saving = operation.catch(() => {});
    return operation;
  }

  save(conversationDefaults) {
    const operation = (this.saving ?? Promise.resolve()).then(async () => {
      const index = conversationDefaults === undefined ? this.index : { ...this.index, conversationDefaults };
      await writeJson(path.join(this.root, 'profiles.json'), index);
      if (conversationDefaults !== undefined) this.index.conversationDefaults = conversationDefaults;
    });
    this.saving = operation.catch(() => {});
    return operation;
  }
}

function managedConfigBaselines(settings, servers) {
  return [false, true].flatMap(legacyRelayDefaults => [false, true].flatMap(legacyReasoning => {
    const config = renderConfig(settings, servers, { legacyRelayDefaults, legacyReasoning });
    return [config, config.replace(BROWSER_TOOL_GUARD + '\n', '')];
  }));
}

function legacyReadOnlyConfig(settings, servers) {
  if (settings.executionMode !== undefined) return [];
  return managedConfigBaselines({ ...settings, executionMode: 'read-only' }, servers);
}

export async function acquireRuntimeLock(root) {
  await safeDirectory(root);
  const file = path.join(root, 'host.lock');
  const token = randomUUID();
  // Serialize both fresh acquisition and dead-owner recovery. Otherwise two
  // starters can both inspect a stale lock, and one can unlink the other's new
  // live lock. A crash during this short section leaves an explicit guard for
  // diagnosis; it is never guessed stale or automatically stolen.
  const guardFile = path.join(root, 'host.acquire.lock');
  let guard;
  try { guard = await fs.open(guardFile, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('独立客户端正在启动或运行锁检查未完成，请稍后重试；若持续出现，请保留现场核对 host.acquire.lock。');
    throw error;
  }
  try {
    await guard.writeFile(JSON.stringify({ pid: process.pid, token }));
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await fs.open(file, 'wx', 0o600);
        await handle.writeFile(JSON.stringify({ pid: process.pid, token }));
        await handle.close();
        const release = async () => {
          const current = await optionalJson(file, null);
          if (current?.token === token) await fs.rm(file, { force: true });
        };
        release.now = () => {
          try {
            if (JSON.parse(readFileSync(file, 'utf8')).token === token) unlinkSync(file);
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
        };
        return release;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const old = await optionalJson(file, null);
        if (!Number.isInteger(old?.pid) || old.pid <= 0) throw new Error('运行锁无效，请保留现场检查。');
        let alive = true;
        try { process.kill(old.pid, 0); } catch (check) { if (check.code === 'ESRCH') alive = false; }
        if (alive) throw new Error('独立客户端已经在运行，请使用已打开的窗口或先退出该实例。');
        await fs.rm(file);
      }
    }
    throw new Error('无法取得独立运行目录。');
  } finally {
    await guard.close();
    const current = await optionalJson(guardFile, null);
    if (current?.token === token) await fs.rm(guardFile, { force: true });
  }
}
