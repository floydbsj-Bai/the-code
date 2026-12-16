/**
 * Fast, filter-free, byte-exact Git repository snapshot helper.
 *
 * Security & correctness invariants:
 * - Uses read-only `git ls-files` with isolated config to skip `.git/` and ignored subtrees (`node_modules/`).
 * - NEVER runs `git update-index` on worktree files (zero `.gitattributes` CRLF/encoding mutation, zero clean-filter RCE).
 * - Raw file bytes are persisted in `ProjectSnapshots`'s content-addressed SHA-256 blob store (zero `git gc` risk,
 *   streaming up to 8 GiB, mtime-cached for repeat speed).
 * - Computes a deterministic canonical Git tree OID (40-hex SHA-1) cleanly without mutating `.git/objects`.
 * - Captures empty directories, `.git/HEAD` OID, `.git/index`, and any staged-only Git blob objects (via streaming).
 * - Detects Windows link reparse tags (`<JUNCTION>` / `<SYMLINKD>` / `<SYMLINK>`) without following external targets
 *   and without spawning PowerShell.
 */
import fs from 'node:fs/promises';
import { createWriteStream, createReadStream } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assertNoLinks } from '../profile-store.mjs';

export const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const byPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const version = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode];
const sameVersion = (left, right) => left.length === right.length && left.every((v, i) => v === right[i]);
const identity = stat => ({ dev: stat.dev, ino: stat.ino });
const keyOf = rel => (process.platform === 'win32' ? rel.toLowerCase() : rel);

export function cleanGitEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return {
    ...env,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0',
    ...extra,
  };
}

export function execGit(cwd, args, { env = {}, hooksPath, encoding = 'utf8', maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const fullArgs = [
      '-c', 'core.fsmonitor=false',
      '-c', 'core.untrackedCache=false',
      '-c', `core.hooksPath=${hooksPath}`,
      '-c', 'core.quotepath=false',
      '-c', 'core.autocrlf=false',
      ...args,
    ];
    execFile('git', fullArgs, {
      cwd,
      env: cleanGitEnv(env),
      timeout: 30000,
      maxBuffer,
      encoding,
      windowsHide: true,
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

/**
 * Inspect Windows NTFS reparse tags (`<JUNCTION>`, `<SYMLINKD>`, `<SYMLINK>`) for all links
 * directly inside `parentDir` WITHOUT ever opening or following link targets (and without PowerShell).
 * Passes zero path strings onto the `cmd.exe` command line (`cwd: parentDir`).
 * @param {string} parentDir
 * @returns {Promise<Map<string, 'junction' | 'dir' | 'file'>>}
 */
export async function listWindowsReparseTypesInDir(parentDir) {
  const result = new Map();
  if (process.platform !== 'win32') return result;
  const comspec = process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const stdout = await new Promise((resolve, reject) => {
    execFile(comspec, ['/d', '/u', '/c', 'dir', '/aL'], {
      cwd: parentDir,
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'buffer',
    }, (error, out) => {
      // `dir /aL` exits with code 1 when no reparse points exist in the directory.
      if (error && (!out || out.length === 0)) {
        resolve(Buffer.alloc(0));
        return;
      }
      resolve(out ?? Buffer.alloc(0));
    });
  });
  const text = stdout.toString('utf16le');
  for (const line of text.split(/\r?\n/)) {
    const match = /<(JUNCTION|SYMLINKD|SYMLINK)>\s+(.+?)\s+\[[^\r\n]+\]\s*$/i.exec(line);
    if (!match) continue;
    const tag = match[1].toUpperCase();
    const name = match[2].trim();
    const type = tag === 'JUNCTION' ? 'junction' : tag === 'SYMLINKD' ? 'dir' : 'file';
    result.set(name.toLowerCase(), type);
  }
  return result;
}

/**
 * Detect symlink vs Windows junction/dir/file type from the NTFS reparse tag itself,
 * NEVER traversing external targets and NEVER spawning PowerShell.
 * Fails closed if the Windows reparse tag cannot be reliably identified.
 * @param {string} absolute
 * @param {string} _target
 * @param {Map<string, Map<string, 'junction' | 'dir' | 'file'>>} [dirCache]
 * @returns {Promise<'file' | 'dir' | 'junction'>}
 */
export async function detectLinkTypeNative(absolute, _target = '', dirCache = null) {
  if (process.platform !== 'win32') return 'file';
  const parent = path.dirname(absolute);
  const parentKey = parent.toLowerCase();
  let map = dirCache?.get(parentKey);
  if (!map) {
    map = await listWindowsReparseTypesInDir(parent);
    dirCache?.set(parentKey, map);
  }
  const found = map.get(path.basename(absolute).toLowerCase());
  if (!found) {
    throw new Error(`无法可靠识别重解析点类型（${path.basename(absolute)}），已拒绝生成不完整恢复点。`);
  }
  return found;
}

/**
 * Verify whether `root` is a self-contained Git repository (rejects external .git links/worktrees & split-index).
 * @param {string} root
 * @param {string} disabledHooks
 * @returns {Promise<boolean>}
 */
export async function detectSelfContainedGitRepo(root, disabledHooks) {
  const gitPath = path.join(root, '.git');
  const gitEntry = await fs.lstat(gitPath).catch(err => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (!gitEntry) return false;
  if (gitEntry.isSymbolicLink()) {
    throw new Error('项目 Git 元数据位于外部链接目标，无法完整保存 Git 状态，请使用独立 Git 目录。');
  }
  if (gitEntry.isFile()) {
    const handle = await fs.open(gitPath, 'r');
    try {
      const header = Buffer.alloc(256);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      if (/^gitdir:\s*/i.test(header.subarray(0, bytesRead).toString('utf8'))) {
        throw new Error('此项目使用外部 Git 工作树，外部 Git 状态无法完整备份，请改用独立项目目录。');
      }
    } finally {
      await handle.close();
    }
    return false;
  }
  if (!gitEntry.isDirectory()) return false;
  try {
    const insideWorkTree = (await execGit(root, ['rev-parse', '--is-inside-work-tree'], { hooksPath: disabledHooks })).trim();
    if (insideWorkTree !== 'true') return false;
    const top = (await execGit(root, ['rev-parse', '--show-toplevel'], { hooksPath: disabledHooks })).trim();
    const [realTop, realRoot] = await Promise.all([fs.realpath(top), fs.realpath(root)]);
    return path.relative(realTop, realRoot) === '';
  } catch {
    return false;
  }
}

/**
 * Compute a deterministic canonical Git tree OID (40-hex SHA-1) purely from snapshot entries
 * without running `git update-index` or invoking repository filters.
 * @param {Array<{ path: string, sha256: string, mode: number }>} files
 * @param {Array<{ path: string, target: string }>} links
 * @returns {string}
 */
export function computeCanonicalGitTreeOid(files, links) {
  const rootNode = new Map(); // name -> { mode, oidBuf } or sub-Map
  const insert = (rel, mode, oidHex) => {
    const parts = rel.split('/');
    let cur = rootNode;
    for (let i = 0; i < parts.length - 1; i++) {
      let next = cur.get(parts[i]);
      if (!(next instanceof Map)) {
        next = new Map();
        cur.set(parts[i], next);
      }
      cur = next;
    }
    cur.set(parts.at(-1), { mode, oidBuf: Buffer.from(oidHex, 'hex') });
  };

  for (const f of files) {
    const execBit = (f.mode & 0o111) !== 0 ? '100755' : '100644';
    const blobOid = createHash('sha1').update(`blob-sha256:${f.sha256}`).digest('hex');
    insert(f.path, execBit, blobOid);
  }
  for (const l of links) {
    const linkBuf = Buffer.from(l.target, 'utf8');
    const linkOid = createHash('sha1').update(`blob ${linkBuf.length}\0`).update(linkBuf).digest('hex');
    insert(l.path, '120000', linkOid);
  }

  function hashTree(node) {
    const entries = [];
    for (const [name, value] of node.entries()) {
      if (value instanceof Map) {
        entries.push({ sortKey: `${name}/`, mode: '40000', name, oidBuf: hashTree(value) });
      } else {
        entries.push({ sortKey: name, mode: value.mode, name, oidBuf: value.oidBuf });
      }
    }
    entries.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
    const chunks = entries.map(e => Buffer.concat([Buffer.from(`${e.mode} ${e.name}\0`, 'utf8'), e.oidBuf]));
    const body = Buffer.concat(chunks);
    return createHash('sha1').update(`tree ${body.length}\0`).update(body).digest();
  }

  return hashTree(rootNode).toString('hex');
}

/**
 * Stream a Git blob object directly from `.git/objects` to a temporary file while computing its SHA-256
 * (zero `maxBuffer` cap — handles arbitrarily large staged objects cleanly).
 * @param {string} root
 * @param {string} oid
 * @param {string} destFile
 * @param {string} disabledHooks
 * @returns {Promise<{ sha256: string, size: number }>}
 */
export async function streamGitBlobToFile(root, oid, destFile, disabledHooks) {
  if (!GIT_OID_RE.test(oid ?? '')) throw new Error('无效的 Git 对象编号。');
  const fullArgs = [
    '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=false',
    '-c', `core.hooksPath=${disabledHooks}`,
    '-c', 'core.quotepath=false',
    'cat-file', 'blob', oid,
  ];
  const child = spawn('git', fullArgs, {
    cwd: root,
    env: cleanGitEnv(),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const errChunks = [];
  child.stderr.on('data', chunk => { if (errChunks.length < 32) errChunks.push(chunk); });
  const hash = createHash('sha256');
  let size = 0;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  const exitPromise = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
  try {
    await pipeline(child.stdout, meter, createWriteStream(destFile, { flags: 'wx', mode: 0o600 }));
    const code = await exitPromise;
    if (code !== 0) {
      throw new Error(`读取 Git 暂存对象失败（${oid.slice(0, 12)}）：${Buffer.concat(errChunks).toString('utf8').slice(0, 200)}`);
    }
    return { sha256: hash.digest('hex'), size };
  } catch (err) {
    try { child.kill(); } catch {}
    await fs.unlink(destFile).catch(() => {});
    throw err;
  }
}

/**
 * Ensure a staged Git blob exists in `.git/objects` by streaming from a verified checkpoint blob file
 * into `git hash-object -t blob -w --stdin` when absent (restores GC'd staged objects cleanly!).
 * @param {string} root
 * @param {string} expectedOid
 * @param {string} blobFile
 * @param {string} disabledHooks
 */
export async function ensureGitBlobFromFile(root, expectedOid, blobFile, disabledHooks) {
  if (!GIT_OID_RE.test(expectedOid ?? '')) throw new Error('无效的 Git 暂存对象编号。');
  try {
    await execGit(root, ['cat-file', '-e', `${expectedOid}^{blob}`], { hooksPath: disabledHooks });
    return; // Object already present in repo
  } catch { /* Missing (e.g. GC'd) — restore from verified checkpoint blob */ }

  const fullArgs = [
    '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=false',
    '-c', `core.hooksPath=${disabledHooks}`,
    'hash-object', '-t', 'blob', '-w', '--stdin',
  ];
  const child = spawn('git', fullArgs, {
    cwd: root,
    env: cleanGitEnv(),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const out = [];
  const err = [];
  child.stdout.on('data', d => out.push(d));
  child.stderr.on('data', d => err.push(d));
  const exitPromise = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
  await pipeline(createReadStream(blobFile), child.stdin);
  const code = await exitPromise;
  const writtenOid = Buffer.concat(out).toString('utf8').trim();
  if (code !== 0 || writtenOid !== expectedOid) {
    throw new Error(`恢复 Git 暂存对象失败（预期 ${expectedOid.slice(0, 12)}，实际 ${writtenOid || code}）：${Buffer.concat(err).toString('utf8').slice(0, 200)}`);
  }
}

/**
 * Read current Git HEAD commit OID (or null on an unborn repo) and raw `.git/HEAD` ref text.
 * Also rejects unsupported split-index repos (`.git/sharedindex.*`).
 * @param {string} root
 * @param {string} disabledHooks
 */
export async function readGitRepoState(root, disabledHooks) {
  const gitDir = path.join(root, '.git');
  await assertNoLinks(gitDir);
  const gitEntries = await fs.readdir(gitDir).catch(() => []);
  if (gitEntries.some(name => name.startsWith('sharedindex.'))) {
    throw new Error('项目启用了 Git 分离索引（split-index），当前版本暂不支持分离索引的完整恢复，请关闭 core.splitIndex 后重试。');
  }
  const gitHeadRef = await fs.readFile(path.join(gitDir, 'HEAD'), 'utf8').catch(() => null);
  let gitHeadOid = null;
  try {
    const resolved = (await execGit(root, ['rev-parse', '--verify', 'HEAD'], { hooksPath: disabledHooks })).trim();
    if (!GIT_OID_RE.test(resolved)) throw new Error(`无效的 Git HEAD 提交号：${resolved}`);
    gitHeadOid = resolved;
  } catch (err) {
    // Distinguish genuine unborn repository (no commits yet) from real Git execution errors!
    const stderr = String(err?.stderr || err?.message || '');
    if (err?.code === 128 && /Needed a single revision|unknown revision|not a valid object name/i.test(stderr)) {
      gitHeadOid = null;
    } else {
      throw new Error(`无法读取 Git HEAD 提交状态：${stderr.slice(0, 200)}`);
    }
  }

  let gitIndexBytes = null;
  let gitIndexVersion = null;
  const realIndexPath = path.join(gitDir, 'index');
  const idxStat = await fs.lstat(realIndexPath).catch(() => null);
  if (idxStat) {
    if (idxStat.isSymbolicLink() || !idxStat.isFile() || idxStat.nlink !== 1) {
      throw new Error('.git/index 文件类型异常，已拒绝生成恢复点。');
    }
    gitIndexBytes = await fs.readFile(realIndexPath);
    gitIndexVersion = version(idxStat);
  }

  // Parse staged index entries (`<mode> <oid> <stage>\t<path>`) — NEVER silently ignore enumeration failure!
  const stagedEntries = [];
  const stageRaw = await execGit(root, ['ls-files', '--stage', '-z'], { hooksPath: disabledHooks });
  for (const rec of stageRaw.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const parts = rec.slice(0, tab).trim().split(/\s+/);
    const filePath = rec.slice(tab + 1);
    if (parts.length >= 3 && GIT_OID_RE.test(parts[1]) && parts[0] !== '160000') {
      stagedEntries.push({ mode: parts[0], gitOid: parts[1], stage: Number(parts[2]), path: filePath });
    }
  }

  return {
    gitHeadRef: gitHeadRef ? gitHeadRef.trim() : null,
    gitHeadOid,
    gitIndexBytes,
    gitIndexVersion,
    stagedEntries,
  };
}

function buildAlwaysSets(scanOptions) {
  const paths = new Set();
  const dirs = new Set();
  if (!scanOptions) return { paths, dirs };
  for (const p of scanOptions.alwaysIncludePaths ?? []) paths.add(keyOf(p));
  for (const d of scanOptions.alwaysIncludeDirs ?? []) dirs.add(keyOf(d));
  return { paths, dirs };
}

/**
 * Fast Git-accelerated repository inventory:
 * - Enumerates tracked + untracked files via `git ls-files` (skipping `.git/` and ignored subtrees).
 * - Walks non-ignored directories to capture empty directories & directory versions for TOCTOU checks.
 * - Never includes unrelated ignored sibling files under an existing directory (`alwaysIncludeDirs`
 *   only tracks directory existence/conflicts, NEVER overrides `.gitignore` for sibling files!).
 * - Deduplicates Windows case-insensitive paths cleanly and detects reparse tags without traversing targets.
 */
export async function inventoryGitRepo({
  root,
  disabledHooks,
  limits,
  untrackedMaxBytes,
  scanOptions = null,
  validateRelativePath,
}) {
  await assertNoLinks(root);
  const rootStat = await fs.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('项目目录不存在或已变化。');
  }

  const always = buildAlwaysSets(scanOptions);
  const [trackedRaw, untrackedRaw, ignoredRaw] = await Promise.all([
    execGit(root, ['ls-files', '--cached', '-z'], { hooksPath: disabledHooks }),
    execGit(root, ['ls-files', '--others', '--exclude-standard', '-z'], { hooksPath: disabledHooks }),
    execGit(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { hooksPath: disabledHooks }),
  ]);

  const trackedSet = new Set(trackedRaw.split('\0').filter(Boolean));
  const untrackedSet = new Set(untrackedRaw.split('\0').filter(Boolean));
  const ignoredEntries = ignoredRaw.split('\0').filter(Boolean);

  const ignoredDirKeys = new Set();
  const ignoredFileKeys = new Set();
  const skippedPaths = [];

  for (const raw of ignoredEntries) {
    const isDir = raw.endsWith('/');
    const rel = isDir ? raw.slice(0, -1) : raw;
    if (!rel) continue;
    const k = keyOf(rel);
    if (isDir) ignoredDirKeys.add(k);
    else ignoredFileKeys.add(k);
  }

  // Helper: check if any explicit target path lives strictly inside `dirKey/`
  const hasExplicitUnder = dirKey => {
    const prefix = dirKey + '/';
    for (const p of always.paths) if (p.startsWith(prefix)) return true;
    for (const d of always.dirs) if (d === dirKey || d.startsWith(prefix)) return true;
    return false;
  };

  // Build candidate sets using case-normalized map on win32 (fixes P1-32)
  const candidateMap = new Map(); // keyOf(rel) -> rel
  const addCandidate = rel => {
    const k = keyOf(rel);
    if (!candidateMap.has(k)) candidateMap.set(k, rel);
  };
  for (const rel of trackedSet) addCandidate(rel);
  for (const rel of untrackedSet) addCandidate(rel);

  async function walkIgnoredTargetDir(relDir) {
    const queue = [relDir];
    while (queue.length) {
      const curRel = queue.shift();
      const abs = path.join(root, ...curRel.split('/'));
      const st = await fs.lstat(abs).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      dirMap.set(keyOf(curRel), { path: curRel, mode: st.mode });
      const names = (await fs.readdir(abs)).sort();
      checkedDirectories.push([abs, st, names.length]);
      for (const name of names) {
        const childRel = `${curRel}/${name}`;
        validateRelativePath(childRel);
        const childAbs = path.join(abs, name);
        const childSt = await fs.lstat(childAbs).catch(() => null);
        if (!childSt) continue;
        if (childSt.isDirectory() && !childSt.isSymbolicLink()) {
          queue.push(childRel);
        } else if (childSt.isFile() || childSt.isSymbolicLink()) {
          addCandidate(childRel);
        }
      }
    }
  }

  // Lightweight directory-only walk of non-ignored directories to capture empty directories & TOCTOU directory versions! (fixes P1-26, P1-30)
  const dirMap = new Map(); // keyOf(rel) -> { path: rel, mode }
  const checkedDirectories = [];
  const versions = [];

  // Process ignored entries strictly:
  // - Ignored individual FILE (e.g. src/cache.log): include ONLY if explicitly in always.paths (fixes P1-27!).
  // - Ignored whole DIRECTORY (e.g. build/ newly added to .gitignore): if build itself is in always.dirs,
  //   walk it so newly created files inside formerly non-ignored dirs agree across preview/restore/safety!
  for (const raw of ignoredEntries) {
    const isDir = raw.endsWith('/');
    const rel = isDir ? raw.slice(0, -1) : raw;
    if (!rel) continue;
    const k = keyOf(rel);
    if (isDir) {
      if (always.dirs.has(k)) {
        await walkIgnoredTargetDir(rel);
      } else if (!hasExplicitUnder(k)) {
        skippedPaths.push(rel);
      }
    } else if (always.paths.has(k)) {
      addCandidate(rel);
    } else {
      skippedPaths.push(rel);
    }
  }

  // Verify no ancestor segment under root is a symlink BEFORE probing any explicit target path!
  const parentLinkCache = new Map();
  async function parentHasSymlink(rel) {
    const parts = rel.split('/');
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      const ck = keyOf(cur);
      if (!parentLinkCache.has(ck)) {
        const st = await fs.lstat(path.join(root, ...cur.split('/'))).catch(() => null);
        parentLinkCache.set(ck, !st || st.isSymbolicLink() || !st.isDirectory());
      }
      if (parentLinkCache.get(ck)) return true;
    }
    return false;
  }

  // Add ONLY explicit target files/links from scanOptions that actually exist on disk (checking ancestor links FIRST!)
  for (const rel of scanOptions?.alwaysIncludePaths ?? []) {
    const k = keyOf(rel);
    if (candidateMap.has(k)) continue;
    validateRelativePath(rel);
    if (await parentHasSymlink(rel)) continue;
    const abs = path.join(root, ...rel.split('/'));
    const st = await fs.lstat(abs).catch(() => null);
    if (st && (st.isFile() || st.isSymbolicLink())) {
      addCandidate(rel);
    }
  }

  async function walkDirs(relDir, absDir, beforeStat) {
    if (dirMap.size >= limits.directories) {
      throw new Error('项目目录数量超过工程暂定上限，任务未发送。');
    }
    if (relDir) {
      dirMap.set(keyOf(relDir), { path: relDir, mode: beforeStat.mode });
    }
    versions.push([relDir, ...version(beforeStat)]);
    const names = (await fs.readdir(absDir)).sort();
    checkedDirectories.push([absDir, beforeStat, names.length]);

    for (const name of names) {
      if (!relDir && name === '.git') continue;
      const childRel = relDir ? `${relDir}/${name}` : name;
      const childKey = keyOf(childRel);
      if (ignoredDirKeys.has(childKey) && !hasExplicitUnder(childKey)) {
        continue; // Fast-skip massive ignored trees like node_modules/!
      }
      const childAbs = path.join(absDir, name);
      const childSt = await fs.lstat(childAbs).catch(() => null);
      if (!childSt || childSt.isSymbolicLink() || !childSt.isDirectory()) continue;
      validateRelativePath(childRel);
      if (ignoredDirKeys.has(childKey)) {
        // Inside an ignored dir that happens to hold an explicit target path/dir: ONLY record explicitly targeted dirs
        if (always.dirs.has(childKey)) {
          dirMap.set(childKey, { path: childRel, mode: childSt.mode });
          versions.push([childRel, ...version(childSt)]);
        }
        continue;
      }
      await walkDirs(childRel, childAbs, childSt);
    }
    const afterListing = await fs.lstat(absDir);
    if (!sameVersion(version(beforeStat), version(afterListing))) {
      throw new Error('项目在备份期间变化，请保存文件后重新发送。');
    }
  }
  await walkDirs('', root, rootStat);

  // Also ensure explicit alwaysIncludeDirs that exist on disk (checking ancestor links FIRST!)
  for (const rel of scanOptions?.alwaysIncludeDirs ?? []) {
    const k = keyOf(rel);
    if (dirMap.has(k)) continue;
    validateRelativePath(rel);
    if (await parentHasSymlink(rel)) continue;
    const abs = path.join(root, ...rel.split('/'));
    const st = await fs.lstat(abs).catch(() => null);
    if (st && st.isDirectory() && !st.isSymbolicLink()) {
      dirMap.set(k, { path: rel, mode: st.mode });
    }
  }

  const files = [];
  const links = [];
  const linkDirCache = new Map();
  let totalBytes = 0;

  // Detect Windows case conflicts inside git tracked/untracked index before processing
  if (process.platform === 'win32') {
    const seenTracked = new Map();
    for (const rel of trackedSet) {
      const k = rel.toLowerCase();
      if (seenTracked.has(k) && seenTracked.get(k) !== rel) {
        throw new Error(`检测到 Windows 大小写冲突路径（${seenTracked.get(k)} 与 ${rel}），无法安全生成恢复点。`);
      }
      seenTracked.set(k, rel);
    }
  }

  const sortedCandidates = [...candidateMap.values()].sort(byPath);
  for (const rel of sortedCandidates) {
    validateRelativePath(rel);
    if (await parentHasSymlink(rel)) continue;
    const abs = path.join(root, ...rel.split('/'));
    const st = await fs.lstat(abs).catch(err => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (!st) continue;
    const k = keyOf(rel);
    const protectedByTarget = always.paths.has(k);

    if (st.isSymbolicLink()) {
      const target = await fs.readlink(abs);
      const type = await detectLinkTypeNative(abs, target, linkDirCache);
      links.push({ path: rel, target, type, mode: st.mode });
      versions.push([rel, ...version(st), target]);
      if (files.length + links.length > limits.files) {
        throw new Error('项目条目超过工程暂定上限。');
      }
      // Ensure parent dirs of link exist in dirMap
      let slash = rel.indexOf('/');
      while (slash !== -1) {
        const d = rel.slice(0, slash);
        const dk = keyOf(d);
        if (!dirMap.has(dk)) {
          const dst = await fs.lstat(path.join(root, ...d.split('/'))).catch(() => null);
          if (dst && dst.isDirectory() && !dst.isSymbolicLink()) dirMap.set(dk, { path: d, mode: dst.mode });
        }
        slash = rel.indexOf('/', slash + 1);
      }
      continue;
    }
    if (!st.isFile()) continue;
    if (st.nlink !== 1) throw new Error('项目含链接、硬链接或特殊文件，无法生成完整恢复点。');

    if (!trackedSet.has(rel) && untrackedSet.has(rel) && !protectedByTarget && st.size > untrackedMaxBytes) {
      skippedPaths.push(rel);
      continue;
    }
    if (files.length + links.length >= limits.files || st.size > limits.fileBytes || totalBytes + st.size > limits.totalBytes) {
      throw new Error('项目文件大小或数量超过工程暂定上限，任务未发送；没有生成不完整恢复点。');
    }
    totalBytes += st.size;
    files.push({ path: rel, size: st.size, mode: st.mode, mtimeMs: st.mtimeMs, version: version(st) });
    versions.push([rel, ...version(st)]);

    let slash = rel.indexOf('/');
    while (slash !== -1) {
      const d = rel.slice(0, slash);
      const dk = keyOf(d);
      if (!dirMap.has(dk)) {
        const dst = await fs.lstat(path.join(root, ...d.split('/'))).catch(() => null);
        if (dst && dst.isDirectory() && !dst.isSymbolicLink()) dirMap.set(dk, { path: d, mode: dst.mode });
      }
      slash = rel.indexOf('/', slash + 1);
    }
  }

  // Final directory lstat re-verification before returning inventory (TOCTOU guard)
  for (const [absDir, before] of checkedDirectories) {
    const after = await fs.lstat(absDir);
    if (after.isSymbolicLink() || !after.isDirectory() || !sameVersion(version(before), version(after))) {
      throw new Error('项目在备份期间变化，请保存文件后重新发送。');
    }
  }

  const directories = [...dirMap.values()].sort((a, b) => byPath(a.path, b.path));
  files.sort((a, b) => byPath(a.path, b.path));
  links.sort((a, b) => byPath(a.path, b.path));
  versions.sort((a, b) => byPath(a[0], b[0]));
  const uniqueSkipped = [...new Set(skippedPaths)].sort(byPath);

  return {
    files,
    directories,
    links,
    skippedPaths: uniqueSkipped,
    isGit: true,
    totalBytes,
    rootMode: rootStat.mode,
    identity: identity(rootStat),
    checkedDirectories,
    versions,
  };
}
