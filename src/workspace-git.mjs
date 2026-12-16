import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { WorkspaceFiles, WORKSPACE_LIMITS, normalizeWorkspacePath, validateWorkspacePath } from './workspace-files.mjs';

function failure(code, message) { return Object.assign(new Error(message), { code }); }
function equalPath(a, b) { return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b; }
const nullFile = process.platform === 'win32' ? 'NUL' : os.devNull;

function environment() {
  const env = {};
  // A fresh OS-only environment prevents leaking keys/proxies into Git and
  // blocks inherited loader, Git, shell and executable-search injection.
  if (process.platform === 'win32') {
    const windows = process.env.SystemRoot || 'C:\\Windows';
    env.SystemRoot = windows;
    env.WINDIR = windows;
    env.PATH = [path.join(windows, 'System32'), windows, path.join(windows, 'System32', 'WindowsPowerShell', 'v1.0'), 'C:\\Program Files\\Git\\cmd', 'C:\\Program Files\\Git\\bin', path.dirname(process.execPath)].join(path.delimiter);
    for (const key of ['TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key];
  } else {
    env.PATH = '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin';
    env.LANG = 'C.UTF-8';
    env.LC_ALL = 'C.UTF-8';
    env.TMPDIR = os.tmpdir();
  }
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullFile, GIT_CONFIG_SYSTEM: nullFile, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat' };
}

async function executable() {
  const candidates = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files\\Git\\bin\\git.exe', 'C:\\Program Files (x86)\\Git\\cmd\\git.exe']
    : ['/usr/bin/git', '/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
  for (const candidate of candidates) {
    try { if ((await fs.stat(candidate)).isFile()) return candidate; }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
  }
  throw failure('GIT_UNAVAILABLE', '电脑上未找到受支持安装位置的 Git');
}

function startGit(gitExecutable, root, args, { objects, scratchIndex, config = [] }, stdin = 'ignore') {
  const env = { ...environment(), GIT_ATTR_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', ...(objects && { GIT_OBJECT_DIRECTORY: objects }) };
  if (scratchIndex) env.GIT_INDEX_FILE = scratchIndex;
  env.GIT_CONFIG_COUNT = String(config.length);
  for (const [index, [key, value]] of config.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  }
  return spawn(gitExecutable, ['--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', `core.hooksPath=${nullFile}`, '-c', `core.attributesFile=${nullFile}`, '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'submodule.recurse=false', '-c', 'protocol.allow=never', ...args], { cwd: root, env, shell: false, windowsHide: true, stdio: [stdin, 'pipe', 'pipe'] });
}

async function run(root, args, { limit = WORKSPACE_LIMITS.maxGitOutputBytes, ...options } = {}) {
  const gitExecutable = await executable();
  return new Promise((resolve, reject) => {
    const child = startGit(gitExecutable, root, args, options);
    let chunks = [], length = 0, stderrLength = 0, truncated = false, timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, WORKSPACE_LIMITS.gitTimeoutMs);
    child.stdout.on('data', chunk => {
      const available = Math.max(0, limit - length);
      if (available) chunks.push(chunk.subarray(0, available));
      length += Math.min(available, chunk.length);
      if (chunk.length > available) { truncated = true; child.kill(); }
    });
    child.stderr.on('data', chunk => { stderrLength += chunk.length; if (stderrLength > 64 * 1024) { truncated = true; child.kill(); } });
    child.on('error', error => { clearTimeout(timer); reject(error.code === 'ENOENT' ? failure('GIT_UNAVAILABLE', '电脑上未找到 Git') : failure('GIT_PROCESS', 'Git 无法启动')); });
    child.on('close', code => {
      clearTimeout(timer);
      if (timedOut) return reject(failure('GIT_TIMEOUT', 'Git 操作超时，请缩小工作区或稍后重试'));
      resolve({ code, output: Buffer.concat(chunks, length), truncated });
    });
  });
}

function decode(buffer) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { throw failure('GIT_ENCODING', 'Git 路径或差异包含不支持的编码'); }
}

async function plainEntry(filename, directory) {
  const stat = await fs.lstat(filename);
  if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile())
    || !equalPath(await fs.realpath(filename), filename)) throw new Error('Git metadata redirected');
  return stat;
}

async function gitPointer(filename, prefix = '') {
  const stat = await plainEntry(filename, false);
  if (stat.size > 8192 || stat.nlink !== 1) throw new Error('Invalid Git pointer');
  const value = decode(await fs.readFile(filename)).replace(/\r?\n$/, '');
  if (!value.startsWith(prefix) || /[\x00-\x1f\x7f]/.test(value) || value.length === prefix.length) throw new Error('Invalid Git pointer');
  return path.resolve(path.dirname(filename), value.slice(prefix.length));
}

async function linkedRoot(gitfile) {
  try {
    const admin = await gitPointer(gitfile, 'gitdir: ');
    const worktrees = path.dirname(admin);
    const common = path.dirname(worktrees);
    if (path.basename(worktrees) !== 'worktrees' || path.basename(common) !== '.git') throw new Error('Invalid Git layout');
    for (const dir of [common, worktrees, admin, path.join(common, 'objects')]) await plainEntry(dir, true);
    for (const file of [path.join(common, 'HEAD'), path.join(common, 'config'), path.join(admin, 'HEAD')]) await plainEntry(file, false);
    if (!equalPath(await gitPointer(path.join(admin, 'commondir')), common)
      || !equalPath(await gitPointer(path.join(admin, 'gitdir')), gitfile)) throw new Error('Invalid Git backlink');
    const main = path.dirname(common);
    const top = await run(main, ['rev-parse', '--show-toplevel']);
    if (top.code !== 0 || top.truncated || !equalPath(path.resolve(decode(top.output).replace(/\r?\n$/, '')), main)) throw new Error('Invalid main repository');
    return { main, admin };
  } catch {
    throw failure('GIT_BOUNDARY', 'Git 工作树的元数据或反向登记不属于合法主仓库');
  }
}

export class WorkspaceGit {
  constructor(root) { this.root = root; this.files = new WorkspaceFiles(root); }

  async repository() {
    const location = await validateWorkspacePath(this.root, '', { allowEmpty: true });
    let stat;
    try { stat = await fs.lstat(path.join(location.root, '.git')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (stat.isSymbolicLink()) throw failure('GIT_BOUNDARY', '不能使用符号链接的 .git 目录');
    const gitEntry = path.join(location.root, '.git');
    const linked = stat.isFile() ? await linkedRoot(gitEntry) : null;
    const main = linked?.main ?? null;
    if (!main && (!stat.isDirectory() || !equalPath(await fs.realpath(gitEntry), gitEntry))) throw failure('GIT_BOUNDARY', '.git 目录已经重定向');
    const top = await run(location.root, ['rev-parse', '--show-toplevel']);
    if (top.code !== 0 || top.truncated) {
      if (main) throw failure('GIT_BOUNDARY', '无法核验 Git 工作树根目录');
      return null;
    }
    const canonical = path.resolve(decode(top.output).replace(/\r?\n$/, ''));
    if (!equalPath(canonical, location.root)) throw failure('GIT_BOUNDARY', 'Git 仓库根不属于所选工作区');
    if (linked) {
      const metadata = await run(location.root, ['rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir']);
      const [admin, common, ...extra] = decode(metadata.output).replace(/\r?\n$/, '').split(/\r?\n/);
      if (metadata.code !== 0 || metadata.truncated || !common || extra.length
        || !equalPath(path.resolve(admin), linked.admin) || !equalPath(path.resolve(common), path.join(main, '.git'))) {
        throw failure('GIT_BOUNDARY', 'Git 解析出的工作树元数据目录与登记不一致');
      }
    }
    // Status may invoke clean/process filters while refreshing tracked files.
    // Disable every configured filter in addition to external diff/textconv.
    const config = await run(location.root, ['config', '--includes', '--null', '--get-regexp', '^(filter\\..*\\.(clean|smudge|process|required)|merge\\..*\\.driver)$']);
    if (config.truncated || (config.code !== 0 && config.code !== 1)) throw failure('GIT_CONFIG', '无法安全读取项目 Git 配置');
    const filters = new Set();
    const drivers = new Set();
    for (const record of decode(config.output).split('\0')) {
      if (!record) continue;
      const key = record.slice(0, record.indexOf('\n'));
      if (!key || /[\x00-\x1f\x7f]/.test(key)) throw failure('GIT_CONFIG', '项目 Git 过滤器配置不受支持');
      if (key.startsWith('merge.')) drivers.add(key);
      else filters.add(key.replace(/\.(?:clean|smudge|process|required)$/i, ''));
    }
    const overrides = [...filters].flatMap(filter => [
      [`${filter}.clean`, ''], [`${filter}.smudge`, ''], [`${filter}.process`, ''], [`${filter}.required`, 'false'],
    ]);
    return { root: location.root, main, admin: linked?.admin ?? gitEntry, overrides, drivers };
  }

  async #numstat(repo, untrackedPaths = []) {
    let added = 0, removed = 0;
    const accumulate = output => {
      for (const line of output.split(/\r?\n/)) {
        if (!line) continue;
        const [a, d] = line.split('\t');
        const na = Number.parseInt(a, 10);
        const nd = Number.parseInt(d, 10);
        if (Number.isFinite(na)) added += na;
        if (Number.isFinite(nd)) removed += nd;
      }
    };
    try {
      const unstaged = await runWorkspaceGit(repo, ['diff', '--numstat', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all'], { limit: 256 * 1024 });
      if (unstaged.code === 0) accumulate(decode(unstaged.output));
      const staged = await runWorkspaceGit(repo, ['diff', '--cached', '--numstat', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all'], { limit: 256 * 1024 });
      if (staged.code === 0) accumulate(decode(staged.output));
    } catch { /* best-effort line counts */ }
    for (const rel of untrackedPaths.slice(0, 40)) {
      try {
        const file = await this.files.read({ path: rel });
        if (!file.text) continue;
        let lines = 1;
        for (let i = 0; i < file.text.length; i++) if (file.text.charCodeAt(i) === 10) lines++;
        if (file.text.endsWith('\n')) lines -= 1;
        added += Math.max(0, lines);
      } catch { /* skip binary/large/unreadable untracked files */ }
    }
    return { added, removed };
  }

  async status({ includeStats = false } = {}) {
    let repo;
    try { repo = await this.repository(); }
    catch (error) {
      if (error.code === 'GIT_UNAVAILABLE') {
        return { available: false, isRepo: false, branch: null, entries: [], staged: [], unstaged: [], untracked: [], added: 0, removed: 0, truncated: false, reason: error.message };
      }
      throw error;
    }
    if (!repo) {
      return { available: false, isRepo: false, branch: null, entries: [], staged: [], unstaged: [], untracked: [], added: 0, removed: 0, truncated: false, reason: '所选工作区根目录没有独立 Git 仓库' };
    }
    const result = await runWorkspaceGit(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all']);
    if (result.code !== 0 && !result.truncated) throw failure('GIT_STATUS', '无法读取项目 Git 状态');
    const branchResult = await run(repo.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { limit: 4096 });
    const branch = branchResult.truncated ? '(name truncated)' : branchResult.code === 0 ? decode(branchResult.output).trim() : '(detached)';
    const output = result.output;
    const entries = [];
    const staged = [];
    const unstaged = [];
    const untracked = [];
    let offset = 0, truncated = result.truncated || branchResult.truncated;
    while (offset < output.length) {
      const end = output.indexOf(0, offset);
      if (end < 0) { truncated = true; break; }
      const record = decode(output.subarray(offset, end));
      offset = end + 1;
      if (record.length < 4 || record[2] !== ' ') continue;
      const index = record[0], worktree = record[1];
      let originalPath;
      if (index === 'R' || index === 'C' || worktree === 'R' || worktree === 'C') {
        const originalEnd = output.indexOf(0, offset);
        if (originalEnd < 0) { truncated = true; break; }
        originalPath = decode(output.subarray(offset, originalEnd));
        offset = originalEnd + 1;
      }
      let relative;
      try {
        relative = normalizeWorkspacePath(record.slice(3));
        if (originalPath) originalPath = normalizeWorkspacePath(originalPath);
        const location = await validateWorkspacePath(repo.root, relative, { allowMissingLeaf: true, allowMissingAncestors: true });
        if (location.stat && !location.stat.isFile() && !location.stat.isDirectory()) continue;
      } catch (error) {
        if (['WORKSPACE_PATH', 'WORKSPACE_PROTECTED', 'WORKSPACE_SYMLINK', 'WORKSPACE_OUTSIDE', 'ENOENT', 'ENOTDIR'].includes(error.code)) continue;
        throw error;
      }
      if (entries.length >= WORKSPACE_LIMITS.maxEntries) { truncated = true; break; }
      const entry = { path: relative, ...(originalPath ? { originalPath } : {}), index, worktree };
      entries.push(entry);
      if (index === '?' && worktree === '?') {
        untracked.push({ path: relative, status: '?' });
      } else {
        if (index && index !== ' ' && index !== '?') staged.push({ path: relative, status: index, ...(originalPath ? { originalPath } : {}) });
        if (worktree && worktree !== ' ' && worktree !== '?') unstaged.push({ path: relative, status: worktree, ...(originalPath ? { originalPath } : {}) });
      }
    }
    const { added, removed } = includeStats ? await this.#numstat(repo, untracked.map(item => item.path)) : { added: 0, removed: 0 };
    return { available: true, isRepo: true, root: repo.root, branch, entries, staged, unstaged, untracked, added, removed, truncated };
  }

  async diff({ path: input, relativePath, staged = false } = {}) {
    if (typeof staged !== 'boolean') throw failure('GIT_INPUT', '暂存区参数必须是布尔值');
    const relative = normalizeWorkspacePath(input ?? relativePath);
    const repo = await this.repository();
    if (!repo) throw failure('GIT_UNAVAILABLE', '所选工作区根目录没有独立 Git 仓库');
    const location = await validateWorkspacePath(repo.root, relative, { allowMissingLeaf: true, allowMissingAncestors: true });
    if (location.stat) await this.files.read({ path: relative });
    const tracked = await run(repo.root, ['ls-files', '--error-unmatch', '--', relative], { limit: 8192 });
    if (tracked.code !== 0 && tracked.code !== 1) throw failure('GIT_DIFF', '无法确认文件 Git 状态');
    if (tracked.code === 1 && !staged) {
      const file = await this.files.read({ path: relative });
      const endsInNewline = file.text.endsWith('\n');
      let lineCount = 0;
      for (const character of file.text) if (character === '\n') lineCount++;
      if (file.text && !endsInNewline) lineCount++;
      const content = (endsInNewline ? file.text.slice(0, -1) : file.text).replaceAll('\n', '\n+');
      const complete = `diff --git a/${relative} b/${relative}\nnew file mode 100644\n--- /dev/null\n+++ b/${relative}\n${lineCount ? `@@ -0,0 +1,${lineCount} @@\n+${content}\n${endsInNewline ? '' : '\\ No newline at end of file\n'}` : ''}`;
      const bytes = Buffer.from(complete, 'utf8');
      const truncated = bytes.length > WORKSPACE_LIMITS.maxGitOutputBytes;
      const diff = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, WORKSPACE_LIMITS.maxGitOutputBytes), { stream: truncated });
      return { path: relative, staged, diff, truncated };
    }
    const result = await runWorkspaceGit(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=all', '--src-prefix=a/', '--dst-prefix=b/', ...(staged ? ['--cached'] : []), '--', relative]);
    if (result.code !== 0 && !result.truncated) throw failure('GIT_DIFF', '无法读取文件差异');
    // A bounded byte cut may bisect UTF-8; trim only that final partial code point.
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let diff;
    try { diff = decoder.decode(result.output, { stream: result.truncated }); }
    catch { throw failure('GIT_ENCODING', 'Git 差异包含不支持的编码'); }
    return { path: relative, staged, diff, truncated: result.truncated };
  }
}

export function runWorkspaceGit(repo, args, { config = [], ...options } = {}) {
  return run(repo.root, args, { ...options, config: [...repo.overrides, ...config] });
}

// An update of HEAD in dereference mode locks both HEAD and its current branch
// during prepare. Verify the *name* inside the lock as well as the old OID.
// A checkout of another branch at the very same OID must never receive a merge.
export async function updateReviewedHead(repo, head, next, apply) {
  const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  if (![head, next].every(value => typeof value === 'string' && oid.test(value))) throw failure('WORKTREE_INPUT', '无法确认合并版本。');
  const child = startGit(await executable(), repo.root, [
    'update-ref', '--stdin', '-m', 'The Code: apply reviewed changes',
  ], { config: repo.overrides }, 'pipe');
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stderr.resume();
  child.on('error', () => child.stdout.destroy());
  child.stdin.on('error', () => child.stdout.destroy());
  const watchdog = () => setTimeout(() => child.kill(), WORKSPACE_LIMITS.gitTimeoutMs);
  let timeout = watchdog();
  try {
    child.stdin.write(`start\nupdate HEAD ${next} ${head}\nprepare\n`);
    if ((await lines.next()).value !== 'start: ok' || (await lines.next()).value !== 'prepare: ok') {
      throw failure('WORKTREE_CHANGED', '无法锁定已确认的目标分支，请检查版本与其他 Git 操作后重新审阅。');
    }
    clearTimeout(timeout);
    await apply();
    timeout = watchdog();
    child.stdin.end('commit\n');
    if ((await lines.next()).value !== 'commit: ok' || await closed !== 0) {
      throw failure('WORKTREE_VERIFY', '已写入文件但未能确认分支更新。请保留现场，核对主项目的文件和暂存区。');
    }
  } finally {
    clearTimeout(timeout);
    timeout = watchdog();
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end('abort\n');
    await closed;
    clearTimeout(timeout);
  }
}
