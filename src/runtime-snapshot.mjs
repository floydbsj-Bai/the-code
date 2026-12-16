import fs from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { zstdDecompressSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { SQLITE_APPLICATION_ID } from './v3/sqlite-store.mjs';
import { acquireRuntimeLock, assertNoLinks, ProfileStore, validateConversationDefaults } from './profile-store.mjs';
import { KnowledgeStore } from './knowledge-store.mjs';
import { SkillPackages } from './skill-packages.mjs';
import { DraftStore } from './draft-store.mjs';
import { PluginStore } from './plugin-store.mjs';
import { McpStore } from './mcp-store.mjs';
import { AUTO_MEMORY_STATE_FILE, AUTO_MEMORY_LOG_FILE } from './auto-memory.mjs';
import { profileId, validateSettings } from './policy.mjs';
import { RUNTIME_FORMAT_FILE, validateRuntimeFormat } from './runtime-format.mjs';
import { HISTORY_ID, validateHistoryManifest } from './history-format.mjs';
import { validateLocalConversationCache, LOCAL_CONVERSATION_FILE } from './local-conversations.mjs';
import { MODEL_ID, validateModelChoice, validateThreadChoice } from './relay-models.mjs';

const PRODUCT = 'bai-independent-runtime-snapshot';
const PROFILE = /^p-[a-f0-9]{24}$/;
const LEGACY_PROFILE = /^p-[a-f0-9]{24}\.legacy$/;
const SNAPSHOT = /^sp-[a-f0-9]{24}-[a-f0-9]{64}$/;
const DATABASES = new Set(['state_5.sqlite', 'thread_history_1.sqlite', 'goals_1.sqlite', 'memories_1.sqlite', 'queue_1.sqlite']);
const LIMIT = { files: 20000, directories: 5000, file: 64 * 1024 * 1024, historyArchive: 256 * 1024 * 1024, total: 512 * 1024 * 1024, manifest: 8 * 1024 * 1024 };
const fileLimit = relative => /^history-archives\/ha-[a-f0-9]{32}\/history\.sqlite$/.test(relative) || relative === 'thecode.sqlite' ? LIMIT.historyArchive : LIMIT.file;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (parent, child) => { const rel = path.relative(parent, child); return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)); };
const credential = name => /^(?:auth\.json|\.env(?:\..*)?|\.credentials(?:\..*)?|credentials?(?:\..*)?|tokens?\.json|\.netrc|\.npmrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?)$/i.test(name) || /\.(?:pem|key|p12|pfx|ppk|keystore)$/i.test(name);

function relativeName(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\\\x00-\x1f\x7f:*?<>|\"]/.test(value) || path.posix.isAbsolute(value)) throw new Error('快照相对路径无效。');
  const parts = value.split('/');
  if (parts.some(part => !part || ['.', '..'].includes(part) || /[ .]$/.test(part) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))) throw new Error('快照路径不能穿越目录或使用系统保留名称。');
  return value;
}

function absoluteRoot(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw new Error('请显式提供绝对目录。');
  const root = path.resolve(value);
  if (root === path.parse(root).root || root.split(/[\\/]/).some(part => /^(?:\.codex(?:-switcher)?|\.ssh|\.aws|\.azure)$/i.test(part))) throw new Error('不能使用系统根、官方 Codex 或凭据目录。');
  return root;
}

function classification(relative, directory) {
  const parts = relative.split('/'), name = parts.at(-1);
  if (!directory && name.endsWith('.json.bak')) {
    return classification(relative.slice(0, -4), false);
  }
  if (!directory && /^\.thecode-json-[a-f0-9-]{36}\.tmp$/.test(name)) return { exclude: '未提交的原子写入临时文件，已提交版本另行保存' };
  if (!directory && relative === 'relay-credentials.json') return { exclude: '本机加密记住的中转密钥；应用数据快照不携带凭据' };
  if (!directory && relative === 'extension-credentials.json') return { exclude: '本机加密保存的扩展与 MCP 凭据；应用数据快照不携带凭据' };
  if (!directory && relative === 'daemon.json') return { exclude: '本机后台主程序运行描述与访问令牌；应用数据快照不携带本机访问令牌' };
  if (!directory && relative === 'daemon.sock') return { exclude: '本机后台控制套接字' };
  if (!directory && /^\.daemon-\d+-\d+-[a-f0-9]+\.tmp$/i.test(name)) return { exclude: '未提交的后台描述临时文件' };
  if (!directory && relative === 'local-bridge.json') return { exclude: '本机受限本地接口配置与令牌哈希；应用数据快照不携带本机访问令牌' };
  if (!directory && relative === 'remote-node.json') return { exclude: '本机远程控制节点配对配置与令牌；应用数据快照不携带远程配对凭据' };
  if (!directory && relative === 'automations.json') return { exclude: '本机自动化调度与执行收件箱' };
  if (!directory && relative === 'relay-compact.json') return { exclude: '中转压缩能力临时探测缓存，恢复后重新探测' };
  if (parts.some(credential)) return { reject: '凭据文件禁止进入快照' };
  if (parts.length === 1) {
    if (directory && name === 'project-checkpoints') return { exclude: '项目文件恢复点包含业务文件，单独保存在此目录；应用数据快照不包含这份项目备份，请另行保全。' };
    if (directory && name === 'backups') return { exclude: '本机滚动备份目录，应用数据快照直接包含主数据库与块文件' };
    if (directory && name === 'components') return { exclude: '本机按需下载组件缓存目录，恢复后按需重装' };
    if (directory && ['profiles', 'history-archives', 'followups', 'bridge', 'blobs', 'codex-domains', 'extensions'].includes(parts[0])) return { include: true };
    if (directory && ['desktop', 'terminal-profile', 'workspace'].includes(name)) return { exclude: name === 'workspace' ? '业务项目内容不包含在应用数据快照中，仅保留项目路径' : '桌面浏览器缓存/偏好或终端私有用户目录，启动后重建' };
    if (!directory && [RUNTIME_FORMAT_FILE, 'profiles.json', 'knowledge.json', 'workspace-state.json', 'drafts.json', 'intent-ledger.json', AUTO_MEMORY_STATE_FILE, 'thecode.sqlite'].includes(name)) return { include: true };
    if (!directory && ['thecode.sqlite-wal', 'thecode.sqlite-shm'].includes(name)) return { exclude: 'SQLite WAL/SHM 临时文件，主库已包含提交状态' };
    if (!directory && name === AUTO_MEMORY_LOG_FILE) return { exclude: '自动记忆诊断日志，恢复后重新生成' };
    if (!directory && name === 'host.lock') return { exclude: '本次离线快照持有的宿主锁' };
  }
  if (parts[0] === 'blobs') {
    if (parts.length === 2 && directory && /^[a-f0-9]{2}$/.test(name)) return { include: true };
    if (parts.length === 3 && !directory && /^[a-f0-9]{64}\.blob$/.test(name)) return { include: true };
    if (parts.length === 3 && !directory && /^\.tmp-[a-f0-9-]{36}$/.test(name)) return { exclude: '未提交的块写入临时文件' };
  }
  if (parts[0] === 'codex-domains') {
    if (parts.length === 2 && directory && /^[a-f0-9]{20}$/.test(name)) return { include: true };
    if (parts.length >= 3 && /^[a-f0-9]{20}$/.test(parts[1] ?? '')) {
      const leaf = parts[2];
      if (['sessions', 'archived_sessions'].includes(leaf)) {
        const rest = parts.slice(3);
        if (directory && rest.every(part => /^\d{2,4}$/.test(part)) && rest.length <= 3) return { include: true };
        if (!directory && rest.length >= 1 && rest.length <= 4 && rest.slice(0, -1).every(part => /^\d{2,4}$/.test(part)) && /^rollout-[A-Za-z0-9_.-]+\.jsonl(?:\.zst)?$/.test(name)) return { include: true };
      }
      if (parts.length === 3 && !directory && (['config.toml', 'installation_id', 'session_index.jsonl', 'history.jsonl', '.sqlite-maintenance.lock', 'cap_sid', '.sandbox_migration'].includes(leaf) || /\.sqlite(?:-wal|-shm)?$/.test(leaf) || /^\.config-[a-f0-9-]{36}\.tmp$/.test(leaf))) {
        return { exclude: 'V3 引擎域运行配置或缓存，恢复后按主库重建' };
      }
      if (parts.length === 3 && directory && ['.sandbox', '.sandbox-bin', 'tmp', '.tmp', 'log', 'skills', 'thread-writer-locks'].includes(leaf)) {
        return { exclude: 'V3 引擎域临时沙箱/日志目录，不随快照迁移' };
      }
    }
  }
  if (parts[0] === 'bridge' && parts.length === 2 && !directory) {
    if (name === 'local-bridge-mcp.mjs') return { exclude: '本机无版本号稳定桥接脚本，启动后由当前版本自动重建' };
    if (/^\.local-bridge-mcp-[a-f0-9-]{36}\.tmp$/.test(name)) return { exclude: '未提交的桥接脚本原子写入临时文件' };
    if (name === 'launcher.json') return { exclude: '本机无密钥守护拉起描述符，启动后自动重建' };
    if (/^\.launcher-[a-f0-9-]{36}\.tmp$/.test(name)) return { exclude: '未提交的守护拉起描述符原子写入临时文件' };
  }
  if (parts[0] === 'extensions') {
    const leaf = parts[1];
    if (parts.length === 2 && !directory) {
      if (['bai-mcp.json', 'bai-foundation.json'].includes(leaf)) return { include: true };
      if (/^[a-z-]+\.json\.[a-f0-9-]{36}\.tmp$/.test(leaf)) return { exclude: '未提交的原子写入临时文件，已提交版本另行保存' };
    }
    if (parts.length === 2 && directory && ['skills', 'tmp', '.tmp', 'log', 'browser-artifacts', 'browser-runtime', 'runtime'].includes(leaf)) {
      return { exclude: leaf === 'skills' ? '从保存的不可变技能包快照重新物化' : '临时文件、扩展运行时缓存或诊断日志，不随快照迁移' };
    }
    if (leaf === 'skill-packages') {
      if (parts.length === 2 && directory) return { include: true };
      if (parts.length === 3 && !directory && ['store.json', 'index.json'].includes(name)) return { include: true };
      if (parts[2] === 'snapshots') {
        if (directory && parts.length === 3) return { include: true };
        if (SNAPSHOT.test(parts[3] ?? '')) {
          if (directory && parts.length === 4) return { include: true };
          if (!directory && parts.length === 5 && parts[4] === 'snapshot.json') return { include: true };
          if (parts[4] === 'content') return { include: true };
        }
      }
    }
    if (leaf === 'plugin-center') {
      const branch = parts[2];
      if (parts.length === 2 && directory) return { include: true };
      if (parts.length === 3 && !directory && ['store.json', 'index.json'].includes(name)) return { include: true };
      if (parts.length === 3 && directory && ['manifests', 'reports', 'packages', 'npm'].includes(branch)) return { include: true };
      if (parts.length === 4 && !directory && branch === 'manifests' && /^[a-z]+-[a-f0-9]{24}\.json$/.test(name)) return { include: true };
      if (parts.length === 4 && !directory && branch === 'reports' && /^pr-[a-f0-9]{16}\.json$/.test(name)) return { include: true };
      if (parts.length >= 4 && branch === 'packages' && /^[a-z]+-[a-f0-9]{24}-[a-f0-9]{16}$/.test(parts[3]) && (parts.length > 4 || directory)) return { include: true };
      if (parts.length >= 4 && branch === 'npm' && /^[a-z]+-[a-f0-9]{24}$/.test(parts[3]) && (parts.length > 4 || directory)) return { include: true };
    }
  }
  if (parts[0] === 'followups' && parts.length === 2 && !directory) {
    if (/^[a-f0-9-]{36}\.json$/i.test(name)) return { include: true };
    if (/^[a-f0-9-]{36}\.json\.[a-f0-9-]{36}\.tmp$/i.test(name)) return { exclude: '未完成写入的追加恢复文件' };
  }
  if (parts[0] === 'history-archives') {
    if (directory && parts.length === 2 && /^\.building-ha-[a-f0-9]{32}$/.test(name)) return { exclude: '未提交的派生检索索引，不是原始资料备份；可从保全后的来源重建' };
    if (HISTORY_ID.test(parts[1] ?? '')) {
      if (parts.length === 2 && directory) return { include: true };
      if (parts.length === 3 && !directory && ['manifest.json', 'history.sqlite'].includes(name)) return { include: true };
    }
  }
  if (parts[0] === 'profiles' && (PROFILE.test(parts[1] ?? '') || LEGACY_PROFILE.test(parts[1] ?? ''))) {
    if (parts.length === 2 && directory) return { include: true };
    const leaf = parts[2];
    if (parts.length === 3 && !directory) {
      if ([LOCAL_CONVERSATION_FILE, 'bai-profile.json', 'config.toml', 'bai-mcp.json', 'bai-foundation.json', 'session_index.jsonl', 'history.jsonl'].includes(leaf) || DATABASES.has(leaf) || (leaf.endsWith('-wal') && DATABASES.has(leaf.slice(0, -4)))) return { include: true };
      if ((leaf.endsWith('-shm') && DATABASES.has(leaf.slice(0, -4))) || /^logs_2\.sqlite(?:-wal|-shm)?$/.test(leaf) || leaf === 'installation_id') return { exclude: 'SQLite 共享内存索引/诊断日志/安装身份，启动后重建' };
      if (['.sqlite-maintenance.lock', 'cap_sid', '.sandbox_migration'].includes(leaf)) return { exclude: 'SQLite 维护锁或本机 Windows 沙箱能力身份，恢复后由引擎重新生成' };
    }
    if (parts.length === 3 && directory && ['.sandbox', '.sandbox-bin'].includes(leaf)) return { exclude: '本机 Windows 沙箱诊断、临时路径及物化的工具副本，不随会话数据迁移' };
    if (parts.length === 3 && directory && ['skills', 'thread-writer-locks', 'tmp', '.tmp', 'log', 'browser-artifacts', 'browser-runtime'].includes(leaf)) return { exclude: leaf === 'skills' ? '从保存的不可变技能包快照重新物化' : '进程锁、临时文件、隔离浏览器数据或诊断日志，不随快照迁移' };
    if (['sessions', 'archived_sessions'].includes(leaf)) {
      const rest = parts.slice(3);
      if (directory && rest.every(part => /^\d{2,4}$/.test(part)) && rest.length <= 3) return { include: true };
      if (!directory && rest.length >= 1 && rest.length <= 4 && rest.slice(0, -1).every(part => /^\d{2,4}$/.test(part)) && /^rollout-[A-Za-z0-9_.-]+\.jsonl(?:\.zst)?$/.test(name)) return { include: true };
    }
    if (leaf === 'skill-packages') {
      if (parts.length === 3 && directory) return { include: true };
      if (parts.length === 4 && !directory && ['store.json', 'index.json'].includes(name)) return { include: true };
      if (parts[3] === 'snapshots') {
        if (directory && parts.length === 4) return { include: true };
        if (SNAPSHOT.test(parts[4] ?? '')) {
          if (directory && parts.length === 5) return { include: true };
          if (!directory && parts.length === 6 && parts[5] === 'snapshot.json') return { include: true };
          if (parts[5] === 'content') return { include: true };
        }
      }
    }
    if (leaf === 'plugin-center') {
      const branch = parts[3];
      if (parts.length === 3 && directory) return { include: true };
      if (parts.length === 4 && !directory && ['store.json', 'index.json'].includes(name)) return { include: true };
      if (parts.length === 4 && directory && ['manifests', 'reports', 'packages', 'npm'].includes(branch)) return { include: true };
      if (parts.length === 5 && !directory && branch === 'manifests' && /^[a-z]+-[a-f0-9]{24}\.json$/.test(name)) return { include: true };
      if (parts.length === 5 && !directory && branch === 'reports' && /^pr-[a-f0-9]{16}\.json$/.test(name)) return { include: true };
      if (parts.length >= 5 && branch === 'packages' && /^[a-z]+-[a-f0-9]{24}-[a-f0-9]{16}$/.test(parts[4]) && (parts.length > 5 || directory)) return { include: true };
      if (parts.length >= 5 && branch === 'npm' && /^[a-z]+-[a-f0-9]{24}$/.test(parts[4]) && (parts.length > 5 || directory)) return { include: true };
    }
    if (!directory && (/^[a-z-]+\.json\.[a-f0-9-]{36}\.tmp$/.test(name) || /^rollout-.*\.tmp$/.test(name))) return { exclude: '未提交的原子写入临时文件，已提交版本另行保存' };
  }
  if (!directory && /^[a-z-]+\.json\.[a-f0-9-]{36}\.tmp$/.test(name)) return { exclude: '未提交的原子写入临时文件，已提交版本另行保存' };
  return { reject: '未知运行数据，需先确认用途，不能静默遗漏' };
}

async function readStable(file, limit = LIMIT.file) {
  await assertNoLinks(file);
  const before = await fs.lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > limit) throw new Error('快照文件必须是有限大小的普通独立文件，不能含链接或硬链接。');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (opened.ino !== before.ino || opened.dev !== before.dev || opened.nlink !== 1 || opened.size > limit) throw new Error('快照文件在打开时发生变化。');
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (bytes.length > limit || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs || after.nlink !== 1) throw new Error('读取期间文件发生变化。');
    return bytes;
  } finally { await handle.close(); }
}

const SQLITE_HEADER_MAGIC = 'SQLite format 3\0';

function assertValidV3SqliteHeader(bytes) {
  if (!bytes || bytes.length < 100 || bytes.subarray(0, 16).toString('utf8') !== SQLITE_HEADER_MAGIC) {
    throw new Error('thecode.sqlite 不是有效的 SQLite 数据库文件。');
  }
  const appId = bytes.readUInt32BE(68);
  if (appId !== SQLITE_APPLICATION_ID) {
    throw new Error('V3 主数据库归属标识无效，拒绝把任意数据库当作运行目录。');
  }
}

async function probeV3SqliteFile(file) {
  await assertNoLinks(file);
  const before = await fs.lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size < 100 || before.size > LIMIT.historyArchive) {
    throw new Error('快照文件必须是有限大小的普通独立文件，不能含链接或硬链接。');
  }
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (opened.ino !== before.ino || opened.dev !== before.dev || opened.nlink !== 1 || opened.size < 100 || opened.size > LIMIT.historyArchive) {
      throw new Error('快照文件在打开时发生变化。');
    }
    const header = Buffer.alloc(100);
    const { bytesRead } = await handle.read(header, 0, 100, 0);
    if (bytesRead < 100) throw new Error('thecode.sqlite 文件头不完整。');
    assertValidV3SqliteHeader(header);
  } finally {
    await handle.close();
  }
}

async function readConsistentSqlite(file, limit) {
  await assertNoLinks(file);
  const walFile = `${file}-wal`;
  const walStat = await fs.lstat(walFile).catch(err => { if (err.code === 'ENOENT') return null; throw err; });
  if (!walStat || walStat.size === 0) {
    return readStable(file, limit);
  }
  if (walStat.isSymbolicLink() || !walStat.isFile()) {
    throw new Error('SQLite WAL 文件类型异常，拒绝生成不完整快照。');
  }
  // Consolidate main DB + committed WAL transactions via VACUUM INTO a temp file so NO committed WAL transactions are lost.
  const tmpFile = path.join(os.tmpdir(), `.thecode-snap-${randomUUID()}.sqlite`);
  const db = new DatabaseSync(file, { allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    db.exec('PRAGMA busy_timeout=5000');
    const escaped = tmpFile.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }
  try {
    const bytes = await fs.readFile(tmpFile);
    if (bytes.length > limit) throw new Error('快照文件超过大小上限。');
    return bytes;
  } finally {
    await fs.rm(tmpFile, { force: true }).catch(() => {});
  }
}

async function directory(root) {
  await assertNoLinks(root);
  const info = await fs.lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('快照根必须是普通目录。');
  return info;
}

async function scanRuntime(root) {
  const files = new Map(), directories = [], excluded = [], rejected = [], seen = new Set();
  let total = 0;
  async function walk(relative = '') {
    const dir = path.join(root, ...relative.split('/').filter(Boolean));
    await directory(dir);
    for (const name of (await fs.readdir(dir)).sort()) {
      const item = relative ? `${relative}/${name}` : name;
      relativeName(item);
      const collision = item.toLowerCase();
      if (seen.has(collision)) throw new Error('快照中有大小写冲突路径。');
      seen.add(collision);
      const absolute = path.join(root, ...item.split('/'));
      let stat;
      try {
        stat = await fs.lstat(absolute);
      } catch (err) {
        // SQLite may legitimately unlink transient -wal/-shm sidecars right after readConsistentSqlite() closes!
        if (err?.code === 'ENOENT' && /^thecode\.sqlite-(?:wal|shm)$/i.test(item)) {
          excluded.push({ path: item, reason: 'sqlite-wal-reclaimed' });
          continue;
        }
        throw err;
      }
      if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) throw new Error(`运行目录含链接、硬链接或特殊文件：${item}`);
      const kind = classification(item, stat.isDirectory());
      if (kind.reject) { rejected.push({ path: item, reason: kind.reject }); continue; }
      if (kind.exclude) { excluded.push({ path: item, reason: kind.exclude }); continue; }
      if (stat.isDirectory()) {
        if (directories.length >= LIMIT.directories) throw new Error('快照目录数量超过上限。');
        directories.push(item); await walk(item);
      } else {
        if (files.size >= LIMIT.files) throw new Error('快照文件数量超过上限。');
        const bytes = item === 'thecode.sqlite'
          ? await readConsistentSqlite(absolute, fileLimit(item))
          : await readStable(absolute, fileLimit(item));
        total += bytes.length;
        if (total > LIMIT.total) throw new Error('应用数据超过首版快照的512MiB上限，请保留现场，不能生成不完整快照。');
        files.set(item, bytes);
      }
    }
  }
  await walk();
  if (rejected.length) { const error = new Error(`快照拒绝未识别/凭据数据：${rejected.map(item => item.path).join(', ')}`); error.entries = rejected; throw error; }
  if (!files.has('thecode.sqlite') && !files.has('profiles.json')) {
    throw new Error('缺少本应用 thecode.sqlite 或 profiles.json，拒绝把任意目录当作运行目录。');
  }
  return { files, directories, excluded };
}

function json(bytes, label) {
  try { const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); if (!plain(value)) throw new Error(); return value; }
  catch { throw new Error(`${label}不是有效JSON对象。`); }
}

function legacyProfiles(inventory) {
  return inventory.directories.filter(name => /^profiles\/p-[a-f0-9]{24}\.legacy$/.test(name)).map(name => {
    const marker = json(inventory.files.get(name + '/bai-profile.json'), name + '/bai-profile.json');
    const id = name.split('/')[1].slice(0, -7);
    if (marker.schema !== 1 || marker.product !== 'bai-independent-agent' || marker.id !== id
      || Object.keys(marker).some(key => !['schema', 'product', 'id', 'settings'].includes(key))) {
      throw new Error('迁移归档的配置归属标记无效。');
    }
    if (plain(marker.settings) && Object.hasOwn(marker.settings, 'apiKey')) throw new Error('迁移归档的配置含凭据。');
    const settings = validateSettings(marker.settings);
    const rollouts = new Set();
    for (const [file, bytes] of inventory.files) if (file.startsWith(name + '/') && /\/(?:sessions|archived_sessions)\//.test(file) && /\.jsonl(?:\.zst)?$/.test(file)) {
      const content = file.endsWith('.zst') ? zstdDecompressSync(bytes, { maxOutputLength: LIMIT.file }) : bytes;
      const meta = json(content.subarray(0, content.indexOf(10) < 0 ? content.length : content.indexOf(10)), file);
      if (meta.type !== 'session_meta' || meta.payload?.model_provider !== 'bai_relay' || typeof meta.payload.id !== 'string') throw new Error('迁移归档的会话历史缺少本应用中转归属。');
      rollouts.add(meta.payload.id);
    }
    return { path: name, settings, rollouts };
  });
}

async function validateRuntime(root, inventory) {
  if (inventory.files.has(RUNTIME_FORMAT_FILE)) validateRuntimeFormat(json(inventory.files.get(RUNTIME_FORMAT_FILE), RUNTIME_FORMAT_FILE));
  for (const directory of inventory.directories.filter(name => /^history-archives\/ha-[a-f0-9]{32}$/.test(name))) {
    const id = directory.split('/')[1];
    const manifest = validateHistoryManifest(json(inventory.files.get(directory + '/manifest.json'), '历史档案清单'), id);
    const bytes = inventory.files.get(directory + '/history.sqlite');
    if (!bytes || bytes.length !== manifest.databaseBytes || hash(bytes) !== manifest.databaseSha256) throw new Error('历史档案缺失或指纹不符，拒绝不完整快照。');
  }

  let sqliteProjectPaths = [];
  if (inventory.files.has('thecode.sqlite')) {
    const sqliteBytes = inventory.files.get('thecode.sqlite');
    assertValidV3SqliteHeader(sqliteBytes);
    // Validate the exact consolidated snapshot bytes in an isolated temp copy so opening a WAL-mode DB
    // NEVER creates `-wal`/`-shm` sidecars inside `runtimeRoot` or immutable `<snapshot>/data`.
    const tmpCheck = path.join(os.tmpdir(), `.thecode-validate-${randomUUID()}.sqlite`);
    await fs.writeFile(tmpCheck, sqliteBytes, { flag: 'wx', mode: 0o600 });
    try {
      const db = new DatabaseSync(tmpCheck, { allowExtension: false, readOnly: true });
      try {
        db.exec('PRAGMA trusted_schema=OFF');
        const check = db.prepare('PRAGMA quick_check').all();
        if (check.length !== 1 || Object.values(check[0])[0] !== 'ok') {
          throw new Error('V3 主数据库完整性检查失败。');
        }
        const appId = Number(db.prepare('PRAGMA application_id').get().application_id ?? 0);
        if (appId !== SQLITE_APPLICATION_ID) {
          throw new Error('V3 主数据库归属标识无效，拒绝生成或恢复快照。');
        }
        const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
        if (tables.has('workspaces')) {
          sqliteProjectPaths = db.prepare('SELECT path FROM workspaces').all()
            .map(row => row.path)
            .filter(p => typeof p === 'string' && path.isAbsolute(p));
        }
      } finally {
        db.close();
      }
    } finally {
      await fs.rm(tmpCheck, { force: true }).catch(() => {});
      await fs.rm(`${tmpCheck}-wal`, { force: true }).catch(() => {});
      await fs.rm(`${tmpCheck}-shm`, { force: true }).catch(() => {});
    }
  }

  if (!inventory.files.has('profiles.json')) {
    // Pure V3 SQLite data root: refuse unregistered legacy profile directories.
    for (const name of inventory.directories.filter(dir => /^profiles\/[^/]+$/.test(dir))) {
      throw new Error(`发现未登记的配置目录，拒绝忽略其数据：${name}`);
    }
    if (inventory.files.has('knowledge.json')) await new KnowledgeStore(root).init();
    if (inventory.files.has('drafts.json')) await new DraftStore(root).init();
    if (inventory.files.has(AUTO_MEMORY_STATE_FILE) && json(inventory.files.get(AUTO_MEMORY_STATE_FILE), AUTO_MEMORY_STATE_FILE).schema !== 1) throw new Error('自动记忆状态版本无效。');
    return { store: null, archivedProfiles: [], projectPaths: [...new Set(sqliteProjectPaths)] };
  }

  const index = json(inventory.files.get('profiles.json'), 'profiles.json');
  const archived = legacyProfiles(inventory);
  for (const archive of archived) if (inventory.files.has(archive.path + '/bai-mcp.json')) {
    const mcp = json(inventory.files.get(archive.path + '/bai-mcp.json'), '归档MCP声明');
    if (Object.keys(mcp).some(key => !['schema', 'revision', 'servers'].includes(key))) throw new Error('归档MCP声明存在未知字段或凭据。');
    await new McpStore(path.join(root, ...archive.path.split('/'))).init();
  }
  const store = new ProfileStore(root);
  if (index.schema !== 2 || !plain(index.profiles) || !plain(index.projects) || Object.keys(index).some(key => !['schema', 'profiles', 'projects', 'selected', 'selectedProject', 'conversationDefaults', 'defaultModelChoice'].includes(key))) throw new Error('本应用配置索引无效或存在未知字段。');
  if (index.conversationDefaults !== undefined) validateConversationDefaults(index.conversationDefaults);
  if (index.defaultModelChoice !== undefined) validateModelChoice(index.defaultModelChoice);
  if (index.selectedProject !== null && (typeof index.selectedProject !== 'string' || !Object.hasOwn(index.projects, index.selectedProject))) throw new Error('选中项目不存在。');
  store.index = index;
  if (index.selected !== null && !Object.hasOwn(index.profiles, index.selected)) throw new Error('选中配置不存在。');
  for (const [id, project] of Object.entries(index.projects)) {
    if (!plain(project) || !id.startsWith('proj-') || project.id !== id || Object.keys(project).some(key => !['id', 'name', 'createdAt', 'mounts', 'workspaceConfirmed'].includes(key))) throw new Error('项目索引身份无效或存在未知字段。');
    if (Object.hasOwn(project, 'workspaceConfirmed') && typeof project.workspaceConfirmed !== 'boolean') throw new Error('项目索引身份无效或存在未知字段。');
    if (typeof project.name !== 'string' || !project.name.trim()) throw new Error('项目名称无效。');
    if (!plain(project.mounts) || typeof project.mounts.local !== 'string' || !project.mounts.local.length || !path.isAbsolute(project.mounts.local)) throw new Error('项目本地挂载路径无效。');
  }
  for (const [id, record] of Object.entries(index.profiles)) {
    if (!PROFILE.test(id) || record.id !== id || !Array.isArray(record.threads) || Object.keys(record).some(key => !['id', 'settings', 'threads', 'createdAt', 'submissions', 'projectId', 'lastUsedModel'].includes(key))
      || (Object.hasOwn(record, 'lastUsedModel') && (typeof record.lastUsedModel !== 'string' || !MODEL_ID.test(record.lastUsedModel)))) throw new Error('配置/会话索引身份无效或存在未知字段。');
    if (!Object.hasOwn(record, 'projectId') || typeof record.projectId !== 'string' || !Object.hasOwn(index.projects, record.projectId)) throw new Error('配置所属项目不存在。');
    for (const thread of record.threads) validateThreadChoice(thread);
    await store.assertProfile(record);
    // The normal store also validates the endpoint/model/canonical profile ID.
    if (profileId(validateSettings(record.settings)) !== id) throw new Error('配置路径归属校验失败。');
    const prefix = `profiles/${id}/`, rollouts = new Set(archived.filter(archive => profileId(archive.settings) === id).flatMap(archive => [...archive.rollouts]));
    if (inventory.files.has(prefix + LOCAL_CONVERSATION_FILE)) validateLocalConversationCache(json(inventory.files.get(prefix + LOCAL_CONVERSATION_FILE), LOCAL_CONVERSATION_FILE), record);
    const marker = json(inventory.files.get(prefix + 'bai-profile.json'), 'bai-profile.json');
    if (Object.keys(marker).some(key => !['schema', 'product', 'id', 'settings'].includes(key))) throw new Error('配置标记存在未知字段。');
    if (inventory.files.has(prefix + 'bai-mcp.json')) {
      const mcp = json(inventory.files.get(prefix + 'bai-mcp.json'), 'bai-mcp.json');
      if (Object.keys(mcp).some(key => !['schema', 'revision', 'servers'].includes(key))) throw new Error('MCP声明存在未知字段或凭据。');
      await new McpStore(store.profileRoot(id)).init();
    }
    if (inventory.directories.includes(prefix + 'plugin-center')) {
      const pluginPrefix = prefix + 'plugin-center/';
      for (const name of ['store.json', 'index.json']) {
        if (!inventory.files.has(pluginPrefix + name)) throw new Error('插件中心缺少 ' + name + '，拒绝不完整快照。');
      }
      const plugins = await new PluginStore(store.profileRoot(id)).load();
      const marker = json(inventory.files.get(pluginPrefix + 'store.json'), '插件中心归属');
      if (marker.product !== 'bai-independent-plugin-center' || marker.schema !== 1
        || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(marker.owner)) throw new Error('插件中心归属标记无效。');
      for (const record of plugins.view().records) {
        const manifest = await plugins.getManifest(record.id);
        const report = await plugins.getReport(record.reportId);
        if (manifest.digest !== record.manifestDigest || report.manifestDigest !== manifest.digest) throw new Error('插件清单与试装报告不一致。');
        if (record.packageDigest && !inventory.directories.includes(prefix + path.relative(store.profileRoot(id), plugins.sealedDir(record)).split(path.sep).join('/'))) throw new Error('插件封存源码缺失，拒绝不完整快照。');
      }
    }
    for (const name of inventory.files.keys()) if (name.startsWith(prefix) && name.endsWith('.sqlite-wal') && !inventory.files.has(name.slice(0, -4))) throw new Error('数据库WAL缺少对应主库，拒绝不完整快照。');
    for (const [name, bytes] of inventory.files) if (name.startsWith(prefix) && /\/(?:sessions|archived_sessions)\//.test(name) && /\.jsonl(?:\.zst)?$/.test(name)) {
      const content = name.endsWith('.zst') ? zstdDecompressSync(bytes, { maxOutputLength: LIMIT.file }) : bytes;
      const meta = json(content.subarray(0, content.indexOf(10) < 0 ? content.length : content.indexOf(10)), name);
      if (meta.type !== 'session_meta' || meta.payload?.model_provider !== 'bai_relay' || typeof meta.payload.id !== 'string') throw new Error(`会话历史缺少本应用中转归属：${name}`);
      rollouts.add(meta.payload.id);
    }
    for (const thread of record.threads) if (!rollouts.has(thread.id)) throw new Error(`会话索引 ${thread.id} 缺少完整历史文件，拒绝生成会丢历史的快照。`);
    if (inventory.files.has(prefix + 'skill-packages/store.json')) {
      const skills = await new SkillPackages(store.profileRoot(id)).init();
      for (const folder of inventory.directories.filter(name => name.startsWith(prefix + 'skill-packages/snapshots/') && name.split('/').length === 5)) {
        const marker = json(inventory.files.get(folder + '/snapshot.json'), folder);
        const entry = ['SKILL.md', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json'].find(name => inventory.files.has(folder + '/content/' + name));
        if (!entry) throw new Error('技能快照缺少受支持的入口。');
        await skills.readSnapshot({ ...marker, entry, sourcePath: store.profileRoot(id), enabled: false });
      }
    }
  }
  for (const name of inventory.directories.filter(name => /^profiles\/[^/]+$/.test(name) && !name.endsWith('.legacy'))) if (!Object.hasOwn(index.profiles, name.split('/')[1])) throw new Error('发现未登记的配置目录，拒绝忽略其数据。');
  if (inventory.files.has('knowledge.json')) await new KnowledgeStore(root).init();
  if (inventory.files.has('drafts.json')) await new DraftStore(root).init();
  if (inventory.files.has(AUTO_MEMORY_STATE_FILE) && json(inventory.files.get(AUTO_MEMORY_STATE_FILE), AUTO_MEMORY_STATE_FILE).schema !== 1) throw new Error('自动记忆状态版本无效。');
  return { store, archivedProfiles: archived.map(archive => archive.path), projectPaths: [...new Set([...Object.values(index.profiles).map(record => record.settings.workspacePath), ...sqliteProjectPaths])] };
}

async function freshDestination(value, source) {
  const destination = absoluteRoot(value);
  if (has(source, destination) || has(destination, source)) throw new Error('源和目的目录不能重叠或互相包含。');
  await directory(path.dirname(destination)); await assertNoLinks(destination);
  try { await fs.lstat(destination); throw new Error('目的目录必须完全不存在，不能覆盖或合并。'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return destination;
}

async function writeTree(root, inventory) {
  for (const relative of inventory.directories) { const dir = path.join(root, ...relative.split('/')); await assertNoLinks(dir); await fs.mkdir(dir, { recursive: true }); }
  for (const [relative, bytes] of inventory.files) { const file = path.join(root, ...relative.split('/')); await assertNoLinks(file); await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 }); }
}

function records(inventory) { return [...inventory.files].map(([name, bytes]) => ({ path: name, size: bytes.length, sha256: hash(bytes) })); }

async function cleanupCreated(root, info) {
  // Only remove the exact directory created by this operation, never a replaced
  // path or an injected link. fs.rm itself does not traverse child symlinks.
  await assertNoLinks(root);
  const current = await fs.lstat(root);
  if (current.dev !== info.dev || current.ino !== info.ino || !current.isDirectory()) throw new Error('失败目录归属已改变，已保留现场。');
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

export async function createRuntimeSnapshot({ runtimeRoot, destination } = {}) {
  const root = absoluteRoot(runtimeRoot); await directory(root);
  const target = await freshDestination(destination, root);
  // Refuse credential-bearing foreign directories before creating their lock.
  const hasProfiles = existsSync(path.join(root, 'profiles.json'));
  const hasV3Sqlite = existsSync(path.join(root, 'thecode.sqlite'));
  if (!hasProfiles && !hasV3Sqlite) {
    throw new Error('缺少本应用 thecode.sqlite 或 profiles.json，拒绝把任意目录当作运行目录。');
  }
  if (hasProfiles) {
    await readStable(path.join(root, 'profiles.json'), LIMIT.manifest);
  } else {
    await probeV3SqliteFile(path.join(root, 'thecode.sqlite'));
  }
  try { await readStable(path.join(root, 'host.lock'), LIMIT.manifest); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const unlock = await acquireRuntimeLock(root);
  let created;
  try {
    const inventory = await scanRuntime(root);
    const { projectPaths, archivedProfiles } = await validateRuntime(root, inventory);
    await relocatePluginMcp(root, root, inventory);
    const manifest = { schema: 1, product: PRODUCT, createdAt: new Date().toISOString(), sourceRuntimeRoot: root,
      directories: inventory.directories, files: records(inventory), excluded: inventory.excluded,
      projectPaths, archivedProfiles, projectFilesIncluded: false, credentialsIncluded: false };
    await fs.mkdir(target); created = await directory(target);
    await fs.mkdir(path.join(target, 'data'));
    await writeTree(path.join(target, 'data'), inventory);
    await fs.writeFile(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await inspectRuntimeSnapshot({ snapshotRoot: target });
    return { snapshotRoot: target, manifest };
  } catch (error) { if (created) await cleanupCreated(target, created); throw error; }
  finally { await unlock(); }
}

export async function inspectRuntimeSnapshot({ snapshotRoot } = {}) {
  const root = absoluteRoot(snapshotRoot); await directory(root);
  if ((await fs.readdir(root)).sort().join(',') !== 'data,manifest.json') throw new Error('快照根含缺失或额外文件。');
  const manifest = json(await readStable(path.join(root, 'manifest.json'), LIMIT.manifest), 'manifest.json');
  if (manifest.schema !== 1 || manifest.product !== PRODUCT || !Array.isArray(manifest.files) || !Array.isArray(manifest.directories) || !Array.isArray(manifest.excluded) || manifest.files.length > LIMIT.files || manifest.directories.length > LIMIT.directories || manifest.projectFilesIncluded !== false || manifest.credentialsIncluded !== false) throw new Error('快照清单版本或范围无效。');
  absoluteRoot(manifest.sourceRuntimeRoot);
  const names = new Set();
  for (const [directoryEntry, entries] of [[true, manifest.directories], [false, manifest.files]]) for (const item of entries) {
    const name = relativeName(directoryEntry ? item : item.path), normalized = name.toLowerCase();
    if (names.has(normalized) || !classification(name, directoryEntry).include) throw new Error('快照包含重复、凭据、未知或越界路径。');
    names.add(normalized);
    if (!directoryEntry && (!Number.isSafeInteger(item.size) || item.size < 0 || item.size > fileLimit(name) || !/^[a-f0-9]{64}$/.test(item.sha256))) throw new Error('快照文件大小或哈希无效。');
  }
  const inventory = await scanRuntime(path.join(root, 'data'));
  if (inventory.excluded.length || JSON.stringify([...inventory.directories].sort()) !== JSON.stringify([...manifest.directories].sort()) || JSON.stringify(records(inventory).sort((a, b) => a.path.localeCompare(b.path))) !== JSON.stringify([...manifest.files].sort((a, b) => a.path.localeCompare(b.path)))) throw new Error('快照文件缺失、额外或哈希校验失败。');
  await validateRuntime(path.join(root, 'data'), inventory);
  await relocatePluginMcp(manifest.sourceRuntimeRoot, manifest.sourceRuntimeRoot, inventory);
  return { snapshotRoot: root, manifest, inventory };
}

function relocatePath(value, oldProfile, newProfile, inventory, prefix) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('SQLite 历史指向应用配置之外，拒绝自动重定位。');
  // The engine stores canonical Windows paths with a \\?\ prefix after a
  // real turn. Compare both sides in the same namespace; retain containment.
  const sourceRoot = process.platform === 'win32' ? path.toNamespacedPath(oldProfile) : oldProfile;
  const sourcePath = process.platform === 'win32' ? path.toNamespacedPath(value) : value;
  if (!has(sourceRoot, sourcePath)) throw new Error('SQLite 历史指向应用配置之外，拒绝自动重定位。');
  const relative = path.relative(sourceRoot, sourcePath).split(path.sep).join('/');
  if (!/^(sessions|archived_sessions)\//.test(relative) || (!inventory.files.has(prefix + relative) && !inventory.files.has(prefix + relative + '.zst'))) throw new Error('SQLite 历史指向缺失的会话文件。');
  return path.join(newProfile, ...relative.split('/'));
}

async function restoreDatabases(root, finalRoot, manifest, inventory) {
  const relocations = [];
  for (const file of manifest.files.filter(item => item.path === 'thecode.sqlite' || DATABASES.has(path.posix.basename(item.path)))) {
    const isPrimaryV3 = file.path === 'thecode.sqlite';
    const archived = !isPrimaryV3 && LEGACY_PROFILE.test(file.path.split('/')[1]);
    const db = new DatabaseSync(path.join(root, ...file.path.split('/')), { allowExtension: false, readOnly: archived });
    try {
      db.exec('PRAGMA trusted_schema=OFF');
      const check = db.prepare('PRAGMA quick_check').all();
      if (check.length !== 1 || Object.values(check[0])[0] !== 'ok') throw new Error('SQLite 完整性检查失败。');
      if (isPrimaryV3) {
        const appId = Number(db.prepare('PRAGMA application_id').get().application_id ?? 0);
        if (appId !== SQLITE_APPLICATION_ID) throw new Error('V3 主数据库归属标识无效，拒绝恢复。');
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        continue;
      }
      const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
      if (path.posix.basename(file.path) === 'state_5.sqlite') {
        for (const table of ['remote_control_enrollments', 'device_key_bindings']) if (tables.has(table) && db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count) throw new Error('数据库含本客户端不支持的官方身份/远控绑定，拒绝恢复。');
        if (tables.has('threads') && db.prepare('PRAGMA table_info(threads)').all().some(column => column.name === 'model_provider') && db.prepare("SELECT count(*) AS count FROM threads WHERE model_provider != 'bai_relay'").get().count) throw new Error('数据库含其他 provider 会话，拒绝恢复。');
        // Archived profiles retain their original bytes and paths. They are
        // preservation copies, never active engine directories.
        if (archived) continue;
        const prefix = file.path.slice(0, file.path.lastIndexOf('/') + 1), oldProfile = path.join(manifest.sourceRuntimeRoot, ...prefix.split('/').filter(Boolean)), newProfile = path.join(finalRoot, ...prefix.split('/').filter(Boolean));
        for (const table of ['threads', 'rollout_migration_skipped_rollouts']) if (tables.has(table)) {
          for (const row of db.prepare(`SELECT rollout_path FROM ${table}`).all()) {
            const updated = relocatePath(row.rollout_path, oldProfile, newProfile, inventory, prefix);
            db.prepare(`UPDATE ${table} SET rollout_path=? WHERE rollout_path=?`).run(updated, row.rollout_path);
            relocations.push({ file: file.path, table, from: row.rollout_path, to: updated });
          }
        }
      }
      if (!archived) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally { db.close(); }
  }
  return relocations;
}

async function relocatePluginMcp(source, destination, inventory, store) {
  const relocations = [];
  for (const [file, bytes] of inventory.files) {
    if (!/^profiles\/p-[a-f0-9]{24}\/bai-mcp\.json$/.test(file)) continue;
    const profile = file.split('/')[1];
    const oldRoot = path.join(source, 'profiles', profile, 'plugin-center');
    const newRoot = path.join(destination, 'profiles', profile, 'plugin-center');
    const mcp = json(bytes, file);
    function relocate(value, server) {
      if (!path.isAbsolute(value) || !has(oldRoot, value)) return value;
      const relative = path.relative(oldRoot, value).split(path.sep).join('/');
      if (!inventory.files.has('profiles/' + profile + '/plugin-center/' + relative)) {
        throw new Error('插件 MCP「' + server + '」的运行文件缺失，请先重新安装该插件再做快照。');
      }
      const updated = path.join(newRoot, ...relative.split('/'));
      if (source !== destination) relocations.push({ file, from: value, to: updated });
      return updated;
    }
    const before = relocations.length;
    for (const server of mcp.servers) {
      if (server.transport !== 'stdio') continue;
      server.command = relocate(server.command, server.name);
      server.args = server.args.map(argument => relocate(argument, server.name));
    }
    if (relocations.length !== before) {
      await fs.writeFile(path.join(destination, ...file.split('/')), JSON.stringify(mcp, null, 2) + '\n', { mode: 0o600 });
      await store.writeManagedConfig(store.index.profiles[profile]);
    }
  }
  return relocations;
}

export async function restoreRuntimeSnapshot({ snapshotRoot, destination } = {}) {
  const inspected = await inspectRuntimeSnapshot({ snapshotRoot });
  const target = await freshDestination(destination, inspected.snapshotRoot);
  if (has(absoluteRoot(inspected.manifest.sourceRuntimeRoot), target) || has(target, absoluteRoot(inspected.manifest.sourceRuntimeRoot))) throw new Error('恢复目的不能覆盖或嵌套原运行目录。');
  await fs.mkdir(target); const created = await directory(target);
  let unlock;
  try {
    unlock = await acquireRuntimeLock(target);
    await writeTree(target, inspected.inventory);
    const relocations = await restoreDatabases(target, target, inspected.manifest, inspected.inventory);
    const { projectPaths, store, archivedProfiles } = await validateRuntime(target, inspected.inventory);
    relocations.push(...await relocatePluginMcp(inspected.manifest.sourceRuntimeRoot, target, inspected.inventory, store));
    await unlock(); unlock = null;
    return { runtimeRoot: target, files: inspected.manifest.files.length, relocations, projectPaths, archivedProfiles,
      warnings: ['业务项目文件不包含在本快照中；原项目路径保持不变，需另行备份。', '恢复了应用数据；连接密钥和MCP Token需重新输入，原运行目录未修改。',
        ...(inspected.manifest.excluded.some(entry => entry.path === 'project-checkpoints') ? ['应用数据快照未包含项目文件恢复点；如需保留，请单独备份并带回 project-checkpoints 目录。'] : []),
        ...(archivedProfiles.length ? ['迁移归档已逐文件保全，归档数据库的旧路径保持原样；归档未作为活动连接打开。'] : [])] };
  } catch (error) { await unlock?.(); unlock = null; await cleanupCreated(target, created); throw error; }
}
