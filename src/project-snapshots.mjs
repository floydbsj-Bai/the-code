import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assertNoLinks, cleanJsonTemps, optionalJson, safeDirectory, writeJson } from './profile-store.mjs';
import { requireDiskBudget } from './resource-guard.mjs';
import {
  GIT_OID_RE,
  execGit,
  detectLinkTypeNative,
  detectSelfContainedGitRepo,
  inventoryGitRepo,
  computeCanonicalGitTreeOid,
  readGitRepoState,
  streamGitBlobToFile,
  ensureGitBlobFromFile,
} from './v3/git-tree-snapshot.mjs';

export const PROJECT_SNAPSHOT_LIMITS = Object.freeze({ totalBytes: 16 * 1024 ** 3, fileBytes: 8 * 1024 ** 3, files: 100000, directories: 25000, reserveBytes: 256 * 1024 ** 2 });
export const PROJECT_SNAPSHOT_METHODS = new Set(['projectSnapshotList', 'projectSnapshotPreview', 'projectSnapshotRestore']);
export const UNTRACKED_MAX_BYTES = 2 * 1024 * 1024;
const PRODUCT = 'thecode-project-snapshots';
const ID = /^pc-[a-f0-9-]{36}$/;
const sha = value => createHash('sha256').update(value).digest('hex');
const byPath = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
};
const identity = stat => ({ dev: stat.dev, ino: stat.ino });
const sameIdentity = (left, right) => left.dev === right.dev && left.ino === right.ino;
const version = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode];
const sameVersion = (left, right) => left.length === right.length && left.every((value, index) => value === right[index]);
const fail = message => new Error(message);
const SMALL_FILE_BYTES = 128 * 1024;
const pathKey = value => (process.platform === 'win32' ? value.toLowerCase() : value);

async function inBatches(items, operation, width = 32) {
  const results = [];
  for (let offset = 0; offset < items.length; offset += width) {
    const batch = await Promise.allSettled(items.slice(offset, offset + width).map(operation));
    for (const result of batch) {
      if (result.status === 'rejected') throw result.reason;
      results.push(result.value);
    }
  }
  return results;
}

function relativePath(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\\\x00-\x1f:*?<>|"]/.test(value)
    || value.split('/').some(part => !part || ['.', '..'].includes(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) throw fail('恢复点含无效或越界文件路径。');
  return value;
}

async function removeOwned(directory, expected) {
  await assertNoLinks(directory);
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || !sameIdentity(stat, expected)) throw fail('临时目录归属已改变，保留现场供检查。');
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

function buildAlwaysInclude(scanOptions) {
  const exact = new Set();
  const subtrees = new Set();
  if (!scanOptions) return { exact, subtrees };
  for (const p of scanOptions.alwaysIncludePaths ?? []) {
    const lower = p.toLowerCase();
    exact.add(lower);
    subtrees.add(lower);
  }
  for (const d of scanOptions.alwaysIncludeDirs ?? []) {
    exact.add(d.toLowerCase());
  }
  return { exact, subtrees };
}

function isAlwaysIncluded(relative, always) {
  if (!always.exact.size && !always.subtrees.size) return false;
  const lower = relative.toLowerCase();
  if (always.exact.has(lower)) return true;
  if (!always.subtrees.size) return false;
  let slash = lower.indexOf('/');
  while (slash !== -1) {
    if (always.subtrees.has(lower.slice(0, slash))) return true;
    slash = lower.indexOf('/', slash + 1);
  }
  return false;
}

export class ProjectSnapshots {
  constructor(runtimeRoot, { limits = PROJECT_SNAPSHOT_LIMITS, diskBudget } = {}) {
    this.runtimeRoot = path.resolve(runtimeRoot);
    this.diskBudget = diskBudget;
    this.root = path.join(path.resolve(runtimeRoot), 'project-checkpoints');
    this.limits = limits;
    this.journal = path.join(this.root, 'restore-journal.json');
    this.blobs = path.join(this.root, 'blobs');
    this.disabledHooks = path.join(this.root, '.disabled-git-hooks');
    this.cache = {};
    this.cacheDirty = false;
    this.cacheWrite = Promise.resolve();
    this.linkTypes = new Map();
    this.recoveryWarnings = [];
  }

  // 后台异步刷盘 file-cache.json（参考 OpenCode 异步维护思路），不阻塞发消息主路径。
  scheduleCacheFlush() {
    if (!this.cacheDirty) return;
    this.cacheDirty = false;
    const payload = { owner: this.owner, entries: { ...this.cache } };
    this.cacheWrite = this.cacheWrite
      .then(() => writeJson(path.join(this.root, 'file-cache.json'), payload))
      .catch(() => {});
  }

  async init() {
    await safeDirectory(this.root);
    await cleanJsonTemps(this.root);
    const file = path.join(this.root, 'store.json');
    await assertNoLinks(file);
    let marker = await optionalJson(file, undefined);
    if (marker === undefined) {
      if ((await fs.readdir(this.root)).length) throw fail('项目恢复点目录缺少归属标记，已保留现场。');
      marker = { schema: 1, product: PRODUCT, owner: randomUUID() };
      await writeJson(file, marker);
    }
    if (marker?.schema !== 1 || marker.product !== PRODUCT || !/^[a-f0-9-]{36}$/.test(marker.owner)) throw fail('项目恢复点归属无效。');
    this.owner = marker.owner;
    await safeDirectory(this.blobs);
    try {
      const file = path.join(this.root, 'file-cache.json');
      await assertNoLinks(file);
      const saved = await optionalJson(file, null);
      if (saved?.owner === this.owner && saved.entries && typeof saved.entries === 'object') this.cache = saved.entries;
    } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    await this.recover();
    return this;
  }

  async projectRoot(input) {
    if (typeof input !== 'string' || !path.isAbsolute(input)) throw fail('项目恢复需要绝对目录。');
    const root = path.resolve(input);
    if (root === path.parse(root).root || inside(root, this.root) || inside(this.root, root)) throw fail('项目与恢复点存储目录必须分开，不能互相包含或使用磁盘根目录。');
    await assertNoLinks(root);
    if (!(await fs.lstat(root)).isDirectory()) throw fail('项目目录不存在。');
    return root;
  }

  targetScanOptions(manifest) {
    return {
      alwaysIncludePaths: [...manifest.files.map(item => item.path), ...manifest.links.map(item => item.path)],
      alwaysIncludeDirs: manifest.directories.map(item => item.path),
    };
  }

  async detectGitFilter(root) {
    const gitEntry = await fs.lstat(path.join(root, '.git')).catch(() => null);
    // Only optimize self-contained Git directories; let symlinks/gitdir files
    // hit inventory()'s existing strict rejection rules.
    if (!gitEntry || gitEntry.isSymbolicLink() || !gitEntry.isDirectory()) return null;
    try {
      const insideWorkTree = (await execGit(root, ['rev-parse', '--is-inside-work-tree'], { hooksPath: this.disabledHooks })).trim();
      if (insideWorkTree !== 'true') return null;
      const top = (await execGit(root, ['rev-parse', '--show-toplevel'], { hooksPath: this.disabledHooks })).trim();
      const [realTop, realRoot] = await Promise.all([fs.realpath(top), fs.realpath(root)]);
      if (path.relative(realTop, realRoot) !== '') return null;
      const [ignoredRaw, untrackedRaw] = await Promise.all([
        execGit(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { hooksPath: this.disabledHooks }),
        execGit(root, ['ls-files', '--others', '--exclude-standard', '-z'], { hooksPath: this.disabledHooks }),
      ]);
      const ignoredDirs = new Set();
      const ignoredFiles = new Set();
      for (const entry of ignoredRaw.split('\0')) {
        if (!entry) continue;
        if (entry.endsWith('/')) ignoredDirs.add(entry.slice(0, -1));
        else ignoredFiles.add(entry);
      }
      const untrackedFiles = new Set(untrackedRaw.split('\0').filter(Boolean));
      return { isGit: true, ignoredDirs, ignoredFiles, untrackedFiles };
    } catch {
      return null;
    }
  }

  computePreservePaths(manifest, current) {
    const manifestExact = new Set([
      ...manifest.files.map(item => item.path.toLowerCase()),
      ...manifest.directories.map(item => item.path.toLowerCase()),
      ...manifest.links.map(item => item.path.toLowerCase()),
    ]);
    const manifestFileOrLink = new Set([
      ...manifest.files.map(item => item.path.toLowerCase()),
      ...manifest.links.map(item => item.path.toLowerCase()),
    ]);
    const manifestAll = [...manifestExact];
    // Preserve only entries currently skipped during scan (disjoint from
    // current.files/links and non-conflicting with target manifest) so preview
    // and full restore always agree.
    const candidates = [...new Set(current.skippedPaths ?? [])].sort(byPath);
    const preserved = [];
    for (const rel of candidates) {
      const lower = rel.toLowerCase();
      if (preserved.some(parent => lower.startsWith(parent.toLowerCase() + '/'))) continue;
      if (manifestExact.has(lower) || manifestAll.some(entry => entry.startsWith(lower + '/'))) continue;
      let underFileOrLink = false;
      let slash = lower.indexOf('/');
      while (slash !== -1) {
        if (manifestFileOrLink.has(lower.slice(0, slash))) { underFileOrLink = true; break; }
        slash = lower.indexOf('/', slash + 1);
      }
      if (underFileOrLink) continue;
      preserved.push(rel);
    }
    return preserved;
  }

  async preserveSkippedEntries(fromRoot, toRoot, preservePaths) {
    const realFromRoot = await fs.realpath(fromRoot);
    const realToRoot = await fs.realpath(toRoot);
    const preserved = [];
    const warnings = [];
    for (const rel of preservePaths) {
      relativePath(rel);
      const segments = rel.split('/');
      const src = path.join(fromRoot, ...segments);
      const dst = path.join(toRoot, ...segments);
      if (!inside(fromRoot, src) || !inside(toRoot, dst)) {
        warnings.push(`跳过迁回越界路径：${rel}`);
        continue;
      }
      // Walk every segment under fromRoot with lstat to reject any symlink/junction escape.
      let curSrc = fromRoot;
      let missing = false;
      let linkBlocked = false;
      for (const seg of segments) {
        curSrc = path.join(curSrc, seg);
        const st = await fs.lstat(curSrc).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
        if (!st) { missing = true; break; }
        if (st.isSymbolicLink()) { linkBlocked = true; break; }
      }
      if (missing) continue;
      if (linkBlocked) {
        warnings.push(`跳过迁回符号链接或联接路径（外部目标保持未动）：${rel}`);
        continue;
      }
      const realSrc = await fs.realpath(src).catch(() => null);
      if (!realSrc || realSrc === realFromRoot || !inside(realFromRoot, realSrc)) {
        warnings.push(`跳过迁回目标位于项目之外的路径：${rel}`);
        continue;
      }
      // Check existing destination parent segments for links or file/dir conflicts.
      let curDst = toRoot;
      let dstConflict = false;
      for (let i = 0; i < segments.length - 1; i++) {
        curDst = path.join(curDst, segments[i]);
        const st = await fs.lstat(curDst).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
        if (!st) break;
        if (st.isSymbolicLink() || !st.isDirectory()) { dstConflict = true; break; }
      }
      if (dstConflict) {
        warnings.push(`跳过迁回与恢复目标冲突的路径：${rel}`);
        continue;
      }
      const dstExists = await fs.lstat(dst).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
      if (dstExists) continue;
      const dstParent = path.dirname(dst);
      await fs.mkdir(dstParent, { recursive: true });
      await assertNoLinks(dstParent);
      const realDstParent = await fs.realpath(dstParent);
      if (!inside(realToRoot, realDstParent)) {
        warnings.push(`跳过迁回目标父目录越界的路径：${rel}`);
        continue;
      }
      await fs.rename(src, dst);
      preserved.push(rel);
    }
    return { preserved, warnings };
  }

  async inventory(root, scanOptions = null) {
    const files = [], directories = [], links = [], versions = [], checkedDirectories = [], skippedPaths = [];
    await assertNoLinks(root);
    const initial = await fs.lstat(root);
    if (!initial.isDirectory()) throw fail('项目目录不存在或已变化。');
    const gitFilter = await this.detectGitFilter(root);
    const always = buildAlwaysInclude(scanOptions);
    let totalBytes = 0;
    const walk = async (relative, absolute, before) => {
      const protectedByTarget = Boolean(relative && isAlwaysIncluded(relative, always));
      if (before.isSymbolicLink()) {
        if (relative === '.git') throw fail('项目 Git 元数据位于外部链接目标，无法完整保存 Git 状态，请使用独立 Git 目录。');
        if (gitFilter && !protectedByTarget && !relative.startsWith('.git/') && (gitFilter.ignoredFiles.has(relative) || gitFilter.ignoredDirs.has(relative))) {
          skippedPaths.push(relative);
          return;
        }
        await assertNoLinks(path.dirname(absolute));
        const target = await fs.readlink(absolute);
        const key = sha(JSON.stringify([absolute, version(before), target]));
        let type = this.linkTypes.get(key);
        if (!type) {
          type = await detectLinkTypeNative(absolute, target);
          this.linkTypes.set(key, type);
        }
        links.push({ path: relative, target, type, mode: before.mode });
        versions.push([relative, ...version(before), target]);
        if (files.length + links.length > this.limits.files) throw fail('项目条目超过工程暂定上限。');
        return;
      }
      if (before.isDirectory()) {
        if (gitFilter && !protectedByTarget && relative && relative !== '.git' && !relative.startsWith('.git/') && gitFilter.ignoredDirs.has(relative)) {
          skippedPaths.push(relative);
          return;
        }
        if (directories.length >= this.limits.directories) throw fail('项目目录数量超过工程暂定上限，任务未发送。');
        if (relative) {
          directories.push({ path: relative, mode: before.mode });
        }
        versions.push([relative, ...version(before)]);
        // 根目录已在 inventory() 入口经 assertNoLinks(root) 核验，每个子目录均由
        // fs.lstat 逐级确认非符号链接后才进入，无需在每个子目录重复遍历全部祖先路径。
        const names = (await fs.readdir(absolute)).sort();
        if (files.length + links.length + directories.length + names.length > this.limits.files + this.limits.directories) throw fail('项目条目超过工程暂定上限。');
        const entries = await inBatches(names, async name => {
          const child = relativePath(relative ? relative + '/' + name : name);
          const childPath = path.join(absolute, name);
          return [child, childPath, await fs.lstat(childPath)];
        }, 64);
        const afterListing = await fs.lstat(absolute);
        if (!sameVersion(version(before), version(afterListing))) throw fail('项目在备份期间变化，请保存文件后重新发送。');
        checkedDirectories.push([absolute, before, names.length]);
        return entries;
      }
      if (gitFilter && !protectedByTarget && relative !== '.git' && !relative.startsWith('.git/') && gitFilter.ignoredFiles.has(relative)) {
        skippedPaths.push(relative);
        return;
      }
      if (!before.isFile() || before.nlink !== 1) throw fail('项目含链接、硬链接或特殊文件，无法生成完整恢复点。');
      if (gitFilter && !protectedByTarget && relative !== '.git' && !relative.startsWith('.git/') && before.size > UNTRACKED_MAX_BYTES && gitFilter.untrackedFiles.has(relative)) {
        skippedPaths.push(relative);
        return;
      }
      if (files.length + links.length >= this.limits.files || before.size > this.limits.fileBytes || totalBytes + before.size > this.limits.totalBytes) throw fail('项目文件大小或数量超过工程暂定上限，任务未发送；没有生成不完整恢复点。');
      if (relative === '.git') {
        await assertNoLinks(absolute);
        const handle = await fs.open(absolute, 'r');
        try {
          const header = Buffer.alloc(256); const { bytesRead } = await handle.read(header, 0, header.length, 0);
          if (/^gitdir:\s*/i.test(header.subarray(0, bytesRead).toString('utf8'))) throw fail('此项目使用外部 Git 工作树，外部 Git 状态无法完整备份，请改用独立项目目录。');
        } finally { await handle.close(); }
      }
      totalBytes += before.size;
      files.push({ path: relative, size: before.size, mode: before.mode, mtimeMs: before.mtimeMs, version: version(before) });
      versions.push([relative, ...version(before)]);
    };
    let pending = [['', root, initial]];
    while (pending.length) {
      const children = await inBatches(pending, entry => walk(...entry), 32);
      pending = children.flatMap(entries => entries ?? []);
      if (pending.length > this.limits.files + this.limits.directories) throw fail('项目条目超过工程暂定上限。');
    }
    await inBatches(checkedDirectories, async ([absolute, before]) => {
      const after = await fs.lstat(absolute);
      if (after.isSymbolicLink() || !after.isDirectory() || !sameVersion(version(before), version(after))) throw fail('项目在备份期间变化，请保存文件后重新发送。');
    }, 64);
    for (const records of [files, directories, links]) records.sort((left, right) => byPath(left.path, right.path));
    skippedPaths.sort(byPath);
    versions.sort((left, right) => byPath(left[0], right[0]));
    return {
      files,
      directories,
      links,
      skippedPaths,
      isGit: Boolean(gitFilter),
      totalBytes,
      rootMode: initial.mode,
      identity: identity(initial),
      versionDigest: sha(JSON.stringify(versions)),
      checkedDirectories,
    };
  }

  blobPath(digest) {
    if (!/^[a-f0-9]{64}$/.test(digest ?? '')) throw fail('恢复点内容编号无效。');
    return path.join(this.blobs, digest);
  }

  async cached(file, key, blobStats) {
    const entry = this.cache[key];
    if (!entry || !Array.isArray(entry.sourceVersion) || !sameVersion(entry.sourceVersion, file.version) || !Array.isArray(entry.blobVersion)) return null;
    if (!blobStats.has(entry.sha256)) blobStats.set(entry.sha256, this.blobStat(entry.sha256));
    const stat = await blobStats.get(entry.sha256);
    return stat?.isFile() && stat.nlink === 1 && stat.size === file.size && sameVersion(entry.blobVersion, version(stat)) ? entry : null;
  }

  blobStat(digest) {
    return fs.lstat(this.blobPath(digest)).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  }

  async checkSpace(bytes) {
    const info = await fs.statfs(this.root, { bigint: true });
    const needed = BigInt(bytes) + BigInt(this.limits.reserveBytes ?? 0);
    if (info.bavail * info.bsize < needed) throw fail('磁盘可用空间不足以保存完整恢复点及工程暂定安全余量；任务未发送。');
  }

  async fingerprint(file, destination = null, expected = null) {
    await assertNoLinks(file);
    const before = await fs.lstat(file), digest = createHash('sha256');
    if (!before.isFile() || before.nlink !== 1) throw fail('备份内容不是普通独立文件。');
    if (expected && !sameVersion(expected, version(before))) throw fail('项目文件在备份期间变化，请保存后重试。');
    if (destination) {
      const meter = new Transform({ transform(chunk, encoding, callback) { digest.update(chunk); callback(null, chunk); } });
      await pipeline(createReadStream(file), meter, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
    } else {
      for await (const chunk of createReadStream(file)) digest.update(chunk);
    }
    const after = await fs.lstat(file);
    if (!sameVersion(version(before), version(after))) throw fail('项目文件在备份期间变化，请保存后重试。');
    return digest.digest('hex');
  }

  async readSmall(file, expected, parentReady) {
    await parentReady;
    const handle = await fs.open(file, 'r');
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.nlink !== 1 || !sameVersion(expected, version(before))) throw fail('项目文件在备份期间变化，请保存后重试。');
      const bytes = Buffer.alloc(before.size);
      if (bytes.length && (await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) throw fail('项目文件在备份期间变化，请保存后重试。');
      if (!sameVersion(expected, version(await handle.stat()))) throw fail('项目文件在备份期间变化，请保存后重试。');
      return bytes;
    } finally { await handle.close(); }
  }

  async storeBlob(digest, size, bytes, temporary) {
    const target = this.blobPath(digest);
    await assertNoLinks(target);
    const existing = await this.blobStat(digest);
    if (existing) {
      if (!existing.isFile() || existing.nlink !== 1 || existing.size !== size || await this.fingerprint(target) !== digest) throw fail('已有备份内容指纹不符，请保留恢复点目录检查。');
      return version(existing);
    }
    if (bytes) {
      const staging = path.join(this.blobs, '.building-' + randomUUID());
      try {
        await fs.writeFile(staging, bytes, { flag: 'wx', mode: 0o600 });
        await fs.rename(staging, target);
      } finally { await fs.unlink(staging).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
    } else await fs.rename(temporary, target);
    return version(await fs.lstat(target));
  }

  async scan(root, capture = false, scanOptions = null, preInventory = null) {
    const tree = preInventory ?? await this.inventory(root, scanOptions);
    await assertNoLinks(this.blobs);
    const blobDirectory = await fs.lstat(this.blobs);
    if (!blobDirectory.isDirectory()) throw fail('恢复点内容目录无效。');
    const blobStats = new Map(), stored = new Map(), parentChecks = new Map();
    const checkParent = source => {
      const parent = path.dirname(source);
      if (!parentChecks.has(parent)) {
        // Share only overlapping checks. Each open file must still match
        // the identity and attributes recorded by the initial inventory.
        const check = assertNoLinks(parent).finally(() => parentChecks.delete(parent));
        parentChecks.set(parent, check);
      }
      return parentChecks.get(parent);
    };
    const entries = await inBatches(tree.files, async file => {
      const source = path.join(root, ...file.path.split('/'));
      const key = sha(source);
      return { file, source, key, existing: await this.cached(file, key, blobStats) };
    }, 64);
    if (capture) await this.checkSpace(entries.reduce((total, entry) => total + (entry.existing ? 0 : entry.file.size), 0));
    let capturedCount = 0;
    const files = await inBatches(entries, async ({ file, source, key, existing }) => {
      let digest = existing?.sha256;
      if (!existing) {
        capturedCount += 1;
        const small = file.size <= SMALL_FILE_BYTES;
        const temporary = capture && !small ? path.join(this.blobs, '.building-' + randomUUID()) : null;
        try {
          const bytes = small ? await this.readSmall(source, file.version, checkParent(source)) : null;
          digest = bytes ? sha(bytes) : await this.fingerprint(source, temporary, file.version);
          if (capture) {
            if (!stored.has(digest)) stored.set(digest, this.storeBlob(digest, file.size, bytes, temporary));
            this.cache[key] = { sha256: digest, sourceVersion: file.version, blobVersion: await stored.get(digest) };
            this.cacheDirty = true;
          }
        } finally { if (temporary) await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
      }
      const { version: ignored, ...record } = file;
      return { ...record, sha256: digest };
    }, 16);
    await assertNoLinks(this.blobs);
    if (!sameIdentity(blobDirectory, identity(await fs.lstat(this.blobs)))) throw fail('恢复点内容目录在备份期间变化。');
    return { ...tree, files, capturedCount, digest: sha(JSON.stringify({ files, directories: tree.directories, links: tree.links })) };
  }

  // 快速一致性复核：避免在 create() 末尾再做一遍完整递归 inventory + 全文件重排哈希。
  // 校验根目录归属与链接、全部已遍历目录的 lstat（防目录被替换为符号链接/联接）及条目数变化（防增删文件）。
  async verifyUnchanged(root, tree) {
    await assertNoLinks(root);
    const rootStat = await fs.lstat(root);
    if (!rootStat.isDirectory() || !sameIdentity(tree.identity, identity(rootStat))) throw fail('项目在备份期间变化，请保存文件后重新发送。');
    const dirs = tree.checkedDirectories ?? [];
    await inBatches(dirs, async ([absolute, before, expectedCount]) => {
      const after = await fs.lstat(absolute);
      if (after.isSymbolicLink()) throw fail('项目目录在备份期间变为链接或联接，已拒绝生成恢复点。');
      if (!after.isDirectory() || !sameVersion(version(before), version(after))) throw fail('项目在备份期间变化，请保存文件后重新发送。');
      if (typeof expectedCount === 'number') {
        const names = await fs.readdir(absolute);
        if (names.length !== expectedCount) throw fail('项目在备份期间变化，请保存文件后重新发送。');
      }
    }, 64);
  }

  async create({ projectId, root: input, task, kind = 'before-task', scanOptions = null }) {
    await requireDiskBudget(this.runtimeRoot, this.diskBudget);
    const root = await this.projectRoot(input);
    const id = 'pc-' + randomUUID();
    const building = path.join(this.root, '.building-' + id), destination = path.join(this.root, id);
    await fs.mkdir(building, { mode: 0o700 });
    const owned = identity(await fs.lstat(building));
    try {
      const isGitRepo = await detectSelfContainedGitRepo(root, this.disabledHooks);
      if (isGitRepo) {
        const inv = await inventoryGitRepo({
          root,
          disabledHooks: this.disabledHooks,
          limits: this.limits,
          untrackedMaxBytes: UNTRACKED_MAX_BYTES,
          scanOptions,
          validateRelativePath: relativePath,
        });
        const tree = await this.scan(root, true, scanOptions, inv);
        const gitState = await readGitRepoState(root, this.disabledHooks);

        let gitIndexBlob = null;
        if (gitState.gitIndexBytes) {
          await this.checkSpace(gitState.gitIndexBytes.length);
          const digest = sha(gitState.gitIndexBytes);
          await this.storeBlob(digest, gitState.gitIndexBytes.length, gitState.gitIndexBytes, null);
          gitIndexBlob = { sha256: digest, size: gitState.gitIndexBytes.length };
        }

        // Preserve all unique staged Git blob objects in checkpoint blobs/ so `git gc` can NEVER break restore!
        const gitStagedBlobs = [];
        const seenStagedOids = new Set();
        for (const entry of gitState.stagedEntries) {
          if (seenStagedOids.has(entry.gitOid)) continue;
          seenStagedOids.add(entry.gitOid);
          const tmpBlob = path.join(this.blobs, '.building-' + randomUUID());
          try {
            const { sha256, size } = await streamGitBlobToFile(root, entry.gitOid, tmpBlob, this.disabledHooks);
            if (size > this.limits.fileBytes) throw fail('Git 暂存对象超过单文件大小上限。');
            await this.storeBlob(sha256, size, null, tmpBlob);
            gitStagedBlobs.push({ gitOid: entry.gitOid, sha256, size });
          } finally {
            await fs.unlink(tmpBlob).catch(err => { if (err.code !== 'ENOENT') throw err; });
          }
        }

        // Full post-capture TOCTOU check on workspace directories AND `.git/index`!
        await this.verifyUnchanged(root, tree);
        if (gitState.gitIndexVersion) {
          const afterIdx = await fs.lstat(path.join(root, '.git', 'index')).catch(() => null);
          if (!afterIdx || !afterIdx.isFile() || !sameVersion(gitState.gitIndexVersion, version(afterIdx))) {
            throw fail('Git 暂存区在备份期间变化，请完成 Git 操作后重试。');
          }
        }

        const gitTreeOid = computeCanonicalGitTreeOid(tree.files, tree.links);
        const treeDigest = sha(JSON.stringify({
          files: tree.files,
          directories: tree.directories,
          links: tree.links,
          gitHeadOid: gitState.gitHeadOid,
          gitIndexSha: gitIndexBlob?.sha256 ?? null,
        }));
        const manifest = {
          schema: 2,
          strategy: 'git-tree',
          product: PRODUCT,
          id,
          projectId,
          root,
          createdAt: new Date().toISOString(),
          kind,
          task,
          rootMode: tree.rootMode,
          gitTreeOid,
          gitHeadOid: gitState.gitHeadOid,
          ...(gitState.gitHeadRef ? { gitHead: gitState.gitHeadRef } : {}),
          ...(gitIndexBlob ? { gitIndexBlob } : {}),
          ...(gitStagedBlobs.length ? { gitStagedBlobs } : {}),
          files: tree.files,
          directories: tree.directories,
          links: tree.links,
          totalBytes: tree.totalBytes,
          treeDigest,
          ...(tree.skippedPaths?.length ? { skippedPaths: tree.skippedPaths } : {}),
        };
        if (Buffer.byteLength(JSON.stringify(manifest)) > 32 * 1024 ** 2) throw fail('恢复点清单超过工程暂定上限，任务未发送。');
        await writeJson(path.join(building, 'manifest.json'), manifest);
        await fs.rename(building, destination);
        this.scheduleCacheFlush();
        return this.summary(manifest);
      }
      const tree = await this.scan(root, true, scanOptions);
      await this.verifyUnchanged(root, tree);
      const manifest = {
        schema: 1,
        product: PRODUCT,
        id,
        projectId,
        root,
        createdAt: new Date().toISOString(),
        kind,
        task,
        rootMode: tree.rootMode,
        files: tree.files,
        directories: tree.directories,
        links: tree.links,
        totalBytes: tree.totalBytes,
        treeDigest: tree.digest,
        ...(tree.skippedPaths?.length ? { skippedPaths: tree.skippedPaths } : {}),
      };
      if (Buffer.byteLength(JSON.stringify(manifest)) > 32 * 1024 ** 2) throw fail('恢复点清单超过工程暂定上限，任务未发送。');
      await writeJson(path.join(building, 'manifest.json'), manifest);
      await fs.rename(building, destination);
      this.scheduleCacheFlush();
      return this.summary(manifest);
    } catch (error) { await removeOwned(building, owned); throw error; }
  }

  summary(manifest) {
    return {
      id: manifest.id,
      projectId: manifest.projectId,
      root: manifest.root,
      createdAt: manifest.createdAt,
      kind: manifest.kind,
      task: manifest.task,
      strategy: manifest.strategy ?? 'blob-copy',
      ...(manifest.gitTreeOid ? { gitTreeOid: manifest.gitTreeOid } : {}),
      files: manifest.files.length,
      links: manifest.links.length,
      totalBytes: manifest.totalBytes,
      ...(manifest.skippedPaths?.length ? { skipped: manifest.skippedPaths.length } : {}),
    };
  }

  async manifest(id) {
    if (!ID.test(id ?? '')) throw fail('恢复点编号无效。');
    const file = path.join(this.root, id, 'manifest.json');
    await assertNoLinks(file);
    if ((await fs.stat(file)).size > 32 * 1024 * 1024) throw fail('恢复点清单超过上限。');
    const manifest = await optionalJson(file, null);
    const isGitTree = manifest?.schema === 2 && manifest?.strategy === 'git-tree';
    if ((!isGitTree && manifest?.schema !== 1) || manifest.product !== PRODUCT || manifest.id !== id || !Array.isArray(manifest.files)
      || !Array.isArray(manifest.directories) || !Array.isArray(manifest.links) || !Number.isInteger(manifest.rootMode)
      || manifest.files.length + manifest.links.length > this.limits.files || manifest.directories.length > this.limits.directories) throw fail('恢复点清单无效。');
    if (isGitTree && !GIT_OID_RE.test(manifest.gitTreeOid ?? '')) throw fail('Git 恢复点树编号无效。');
    if (manifest.skippedPaths !== undefined) {
      if (!Array.isArray(manifest.skippedPaths)) throw fail('恢复点清单无效。');
      for (const skipped of manifest.skippedPaths) relativePath(skipped);
    }
    const names = new Set();
    for (const item of [...manifest.files, ...manifest.directories, ...manifest.links]) {
      const name = relativePath(item.path).toLowerCase();
      if (names.has(name)) throw fail('恢复点含重复路径。');
      names.add(name);
      if (!Number.isInteger(item.mode)) throw fail('恢复点文件属性无效。');
    }
    for (const item of manifest.files) {
      // Support current raw-byte SHA-256 (64 hex) AND recognize legacy schema-2 gitOid entries without crashing list()
      const isLegacyGitEntry = isGitTree && GIT_OID_RE.test(item.gitOid ?? '') && item.sha256 === item.gitOid;
      const validHash = /^[a-f0-9]{64}$/.test(item.sha256 ?? '') || isLegacyGitEntry;
      if (!Number.isSafeInteger(item.size) || item.size < 0 || item.size > this.limits.fileBytes
        || !validHash || !Number.isFinite(item.mtimeMs)) throw fail('恢复点文件记录无效。');
    }
    if (isGitTree && Array.isArray(manifest.gitStagedBlobs)) {
      for (const sb of manifest.gitStagedBlobs) {
        if (!GIT_OID_RE.test(sb?.gitOid ?? '') || !/^[a-f0-9]{64}$/.test(sb?.sha256 ?? '') || !Number.isSafeInteger(sb?.size) || sb.size < 0) {
          throw fail('恢复点 Git 暂存对象记录无效。');
        }
      }
    }
    for (const item of manifest.links) if (typeof item.target !== 'string' || !item.target || /\x00/.test(item.target) || !['file', 'dir', 'junction'].includes(item.type)) throw fail('恢复点链接记录无效。');
    const directories = new Set(manifest.directories.map(item => item.path.toLowerCase()));
    for (const item of [...manifest.files, ...manifest.directories, ...manifest.links]) {
      const parent = path.posix.dirname(item.path).toLowerCase();
      if (parent !== '.' && !directories.has(parent)) throw fail('恢复点路径穿过链接、文件或缺失目录。');
    }
    return manifest;
  }

  async list(projectId) {
    const records = [];
    for (const id of await fs.readdir(this.root)) {
      if (!ID.test(id)) continue;
      const manifest = await this.manifest(id);
      if (manifest.projectId === projectId) records.push(this.summary(manifest));
    }
    return records.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async read(id) {
    const manifest = await this.manifest(id);
    if ((await fs.readdir(path.join(this.root, id))).join(',') !== 'manifest.json') throw fail('恢复点目录含未识别文件。');
    let total = 0;
    const verified = new Set();
    for (const file of manifest.files) {
      if (manifest.schema === 2 && manifest.strategy === 'git-tree' && !/^[a-f0-9]{64}$/.test(file.sha256 ?? '')) {
        throw fail('该恢复点由旧版实验格式生成（缺少独立 SHA-256 原始内容块），无法保证字节级安全恢复，请重新生成恢复点。');
      }
      const blob = this.blobPath(file.sha256);
      await assertNoLinks(blob);
      if ((await fs.stat(blob)).size !== file.size || (!verified.has(file.sha256) && await this.fingerprint(blob) !== file.sha256)) {
        throw fail('恢复点文件指纹不符，已拒绝恢复。');
      }
      verified.add(file.sha256);
      total += file.size;
    }
    if (manifest.schema === 2 && manifest.strategy === 'git-tree') {
      if (manifest.gitIndexBlob) {
        const blob = this.blobPath(manifest.gitIndexBlob.sha256);
        await assertNoLinks(blob);
        if ((await fs.stat(blob)).size !== manifest.gitIndexBlob.size || (!verified.has(manifest.gitIndexBlob.sha256) && await this.fingerprint(blob) !== manifest.gitIndexBlob.sha256)) {
          throw fail('恢复点 Git 索引指纹不符，已拒绝恢复。');
        }
        verified.add(manifest.gitIndexBlob.sha256);
      }
      for (const sb of manifest.gitStagedBlobs ?? []) {
        const blob = this.blobPath(sb.sha256);
        await assertNoLinks(blob);
        if ((await fs.stat(blob)).size !== sb.size || (!verified.has(sb.sha256) && await this.fingerprint(blob) !== sb.sha256)) {
          throw fail('恢复点 Git 暂存对象指纹不符，已拒绝恢复。');
        }
        verified.add(sb.sha256);
      }
    }
    if (total !== manifest.totalBytes || total > this.limits.totalBytes) throw fail('恢复点容量记录无效。');
    return manifest;
  }

  async preview({ id, projectId, root: input }) {
    const root = await this.projectRoot(input), manifest = await this.read(id);
    if (manifest.projectId !== projectId) throw fail('恢复点属于其他项目。');
    const scanOptions = this.targetScanOptions(manifest);
    const isGitTree = manifest.schema === 2 && manifest.strategy === 'git-tree';
    let current;
    let currentDigest;
    if (isGitTree) {
      const inv = await inventoryGitRepo({
        root,
        disabledHooks: this.disabledHooks,
        limits: this.limits,
        untrackedMaxBytes: UNTRACKED_MAX_BYTES,
        scanOptions,
        validateRelativePath: relativePath,
      });
      current = await this.scan(root, false, scanOptions, inv);
      const gitState = await readGitRepoState(root, this.disabledHooks);
      currentDigest = sha(JSON.stringify({
        files: current.files,
        directories: current.directories,
        links: current.links,
        gitHeadOid: gitState.gitHeadOid,
        gitIndexSha: gitState.gitIndexBytes ? sha(gitState.gitIndexBytes) : null,
      }));
    } else {
      current = await this.scan(root, false, scanOptions);
      currentDigest = current.digest;
    }
    const preservePaths = this.computePreservePaths(manifest, current);
    const preserveSet = new Set(preservePaths.map(p => p.toLowerCase()));
    const isPreserved = rel => {
      const lower = rel.toLowerCase();
      if (preserveSet.has(lower)) return true;
      for (const p of preserveSet) if (lower.startsWith(p + '/')) return true;
      return false;
    };
    const originals = [...manifest.files, ...manifest.links], present = [...current.files, ...current.links];
    const before = new Map(originals.map(file => [pathKey(file.path), file]));
    const now = new Map(present.map(file => [pathKey(file.path), file]));
    const overwrite = originals
      .filter(file => {
        const cur = now.get(pathKey(file.path));
        return cur && (cur.sha256 !== file.sha256 || cur.mode !== file.mode || cur.target !== file.target || cur.type !== file.type || cur.path !== file.path);
      })
      .map(file => file.path);
    const recreate = originals.filter(file => !now.has(pathKey(file.path))).map(file => file.path);
    const remove = present.filter(file => !before.has(pathKey(file.path)) && !isPreserved(file.path)).map(file => file.path);

    const beforeDirs = new Map(manifest.directories.map(d => [pathKey(d.path), d]));
    const nowDirs = new Map(current.directories.map(d => [pathKey(d.path), d]));
    const recreateDirs = manifest.directories.filter(d => !nowDirs.has(pathKey(d.path))).map(d => d.path);
    const removeDirs = current.directories.filter(d => {
      const k = pathKey(d.path);
      if (beforeDirs.has(k) || isPreserved(d.path)) return false;
      // Do not remove a directory that is an ancestor of a preserved path
      const lower = d.path.toLowerCase() + '/';
      for (const p of preserveSet) if (p.startsWith(lower)) return false;
      return true;
    }).map(d => d.path);

    return {
      snapshot: this.summary(manifest),
      root,
      overwrite,
      recreate,
      remove,
      recreateDirs,
      removeDirs,
      directories: manifest.directories.map(item => item.path),
      skipped: manifest.skippedPaths ?? [],
      preserved: preservePaths,
      token: sha(JSON.stringify([id, projectId, root, currentDigest, manifest, preservePaths])),
      currentDigest,
    };
  }

  async restoreGitTree({ id, projectId, root, manifest, preview, paths }) {
    const scanOptions = this.targetScanOptions(manifest);
    const partial = paths !== null;
    let targetOverwrite = preview.overwrite;
    let targetRecreate = preview.recreate;
    let targetRemove = preview.remove;
    let targetRecreateDirs = partial ? [] : (preview.recreateDirs ?? []);
    let targetRemoveDirs = partial ? [] : (preview.removeDirs ?? []);
    if (partial) {
      if (!Array.isArray(paths) || !paths.length) throw fail('请至少选择一个要恢复的文件。');
      const requested = [...new Set(paths.map(relativePath))];
      const allowed = new Set([...preview.overwrite, ...preview.recreate, ...preview.remove]);
      for (const rel of requested) if (!allowed.has(rel)) throw fail(`文件不在本次恢复差异范围内：${rel}`);
      const reqSet = new Set(requested);
      targetOverwrite = preview.overwrite.filter(p => reqSet.has(p));
      targetRecreate = preview.recreate.filter(p => reqSet.has(p));
      targetRemove = preview.remove.filter(p => reqSet.has(p));
    }

    // Verify HEAD matches snapshot HEAD on full restore before mutating workspace or `.git/index`! (fixes P1-28)
    if (!partial && manifest.gitHeadOid !== undefined) {
      const curGit = await readGitRepoState(root, this.disabledHooks);
      if ((curGit.gitHeadOid ?? null) !== (manifest.gitHeadOid ?? null)) {
        throw fail('恢复点创建后项目发生了新的提交或分支切换，为避免破坏 Git 历史，已拒绝直接覆盖暂存区；请先切回原提交或仅选择局部文件恢复。');
      }
    }

    // Create safety snapshot AND verify workspace did not change between preview and restore! (fixes P1-30)
    const safety = await this.create({
      projectId,
      root,
      kind: 'before-restore',
      task: { label: partial ? '局部恢复前的当前状态' : '恢复前的当前状态', restoreTarget: id },
      scanOptions,
    });
    const safetyManifest = await this.manifest(safety.id);
    if (safetyManifest.treeDigest !== preview.currentDigest) {
      throw fail('项目在恢复准备期间变化，请重新预览后确认。');
    }

    const beforeFiles = new Map(manifest.files.map(item => [item.path, item]));
    const beforeLinks = new Map(manifest.links.map(item => [item.path, item]));
    const beforeDirModes = new Map(manifest.directories.map(item => [item.path, item.mode]));

    const tx = randomUUID();
    const stageDir = path.join(this.root, '.restore-stage-' + tx);
    const undoDir = path.join(path.dirname(root), '.thecode-undo-' + tx);
    await assertNoLinks(path.dirname(root));
    await fs.mkdir(stageDir, { mode: 0o700 });
    await fs.mkdir(undoDir, { mode: 0o700 });
    const stageOwned = identity(await fs.lstat(stageDir));
    const undoOwned = identity(await fs.lstat(undoDir));

    // Phase 1: Pre-stage & verify ALL target file blobs BEFORE touching a single file in workspace! (fixes P0-09)
    const stagedFiles = new Map();
    const safetyFileByKey = new Map(safetyManifest.files.map(f => [pathKey(f.path), f]));
    const safetyFileKeys = new Set(safetyFileByKey.keys());
    const undoActions = [];
    let undoCounter = 0;
    const gitDir = path.join(root, '.git');
    const indexLockPath = path.join(gitDir, 'index.lock');
    let indexLockHandle = null;
    let indexLockOwned = false;
    let committed = false;

    const assertFileUnchangedSinceSafety = async (absTarget, rel, st) => {
      if (!st || st.isSymbolicLink() || !st.isFile()) return;
      const expected = safetyFileByKey.get(pathKey(rel));
      if (!expected) {
        throw fail(`目标文件 ${rel} 在恢复准备期间新增或未被安全快照收录，已中止恢复。`);
      }
      if (st.size !== expected.size || Math.trunc(st.mtimeMs) !== Math.trunc(expected.mtimeMs)) {
        throw fail(`目标文件 ${rel} 在恢复准备期间发生原位修改，已中止恢复。`);
      }
      if (st.size <= SMALL_FILE_BYTES && await this.fingerprint(absTarget) !== expected.sha256) {
        throw fail(`目标文件 ${rel} 内容在恢复准备期间变化，已中止恢复。`);
      }
    };

    const assertNoUncapturedChildrenInDir = async (absDir, relPrefix) => {
      const queue = [[absDir, relPrefix]];
      while (queue.length) {
        const [curAbs, curRel] = queue.shift();
        const names = await fs.readdir(curAbs);
        for (const name of names) {
          const childAbs = path.join(curAbs, name);
          const childRel = `${curRel}/${name}`;
          const st = await fs.lstat(childAbs);
          if (st.isSymbolicLink()) {
            throw fail(`目录 ${relPrefix} 内含符号链接（${childRel}），为防止越界或丢失已拒绝用同名文件覆盖。`);
          }
          if (st.isDirectory()) {
            queue.push([childAbs, childRel]);
          } else if (st.isFile() && !safetyFileKeys.has(pathKey(childRel))) {
            throw fail(`目录 ${relPrefix} 内含未被安全恢复点收录的忽略或超大文件（${childRel}），为防止永久丢失已拒绝覆盖。`);
          }
        }
      }
    };

    const assertParentsSafe = async absTarget => {
      const rel = path.relative(root, absTarget);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw fail(`越界路径：${rel}`);
      const parts = rel.split(path.sep).filter(Boolean);
      let cur = root;
      for (let i = 0; i < parts.length - 1; i++) {
        cur = path.join(cur, parts[i]);
        const st = await fs.lstat(cur).catch(err => { if (err.code === 'ENOENT') return null; throw err; });
        if (!st) break;
        if (st.isSymbolicLink()) throw fail(`恢复路径穿过符号链接：${parts.slice(0, i + 1).join('/')}`);
      }
    };

    const moveToUndo = async absTarget => {
      const st = await fs.lstat(absTarget).catch(err => { if (err.code === 'ENOENT') return null; throw err; });
      if (!st) return false;
      const backup = path.join(undoDir, `u-${++undoCounter}`);
      await fs.rename(absTarget, backup);
      undoActions.push({ kind: 'restore-moved', target: absTarget, backup });
      return true;
    };

    const ensureParentDirs = async (absParent, { replaceTerminalLink = false } = {}) => {
      const rel = path.relative(root, absParent);
      if (!rel || rel === '.') return;
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw fail(`越界父目录：${rel}`);
      const parts = rel.split(path.sep).filter(Boolean);
      let cur = root;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const isFinal = i === parts.length - 1;
        cur = path.join(cur, part);
        const st = await fs.lstat(cur).catch(err => { if (err.code === 'ENOENT') return null; throw err; });
        if (st) {
          if (st.isSymbolicLink()) {
            if (isFinal && replaceTerminalLink) {
              await moveToUndo(cur);
              await fs.mkdir(cur, { mode: 0o700 });
              undoActions.push({ kind: 'remove-created-dir', target: cur });
              continue;
            }
            throw fail(`恢复路径穿过符号链接：${part}`);
          }
          if (!st.isDirectory()) {
            await moveToUndo(cur);
            await fs.mkdir(cur, { mode: 0o700 });
            undoActions.push({ kind: 'remove-created-dir', target: cur });
          }
        } else {
          await fs.mkdir(cur, { mode: 0o700 });
          undoActions.push({ kind: 'remove-created-dir', target: cur });
        }
      }
    };

    try {
      // Acquire `.git/index.lock` BEFORE modifying workspace on full restore, and ONLY track ownership AFTER `wx` succeeds! (fixes P0-09 A!)
      if (!partial) {
        await assertNoLinks(gitDir);
        try {
          indexLockHandle = await fs.open(indexLockPath, 'wx', 0o600);
          indexLockOwned = true;
        } catch (err) {
          if (err.code === 'EEXIST') throw fail('Git 暂存区正在被其他 Git 进程锁定（存在 .git/index.lock），已取消恢复。');
          throw err;
        }
        // Re-verify HEAD inside the lock! (fixes P1-28)
        if (manifest.gitHeadOid !== undefined) {
          const lockedGit = await readGitRepoState(root, this.disabledHooks);
          if ((lockedGit.gitHeadOid ?? null) !== (manifest.gitHeadOid ?? null)) {
            throw fail('在取得 Git 索引锁期间分支或提交已变化，已取消恢复。');
          }
        }
      }

      for (const rel of [...targetOverwrite, ...targetRecreate]) {
        const fileEntry = beforeFiles.get(rel);
        if (!fileEntry) continue;
        const stagedPath = path.join(stageDir, `f-${stagedFiles.size + 1}`);
        await fs.copyFile(this.blobPath(fileEntry.sha256), stagedPath);
        if (await this.fingerprint(stagedPath) !== fileEntry.sha256) {
          throw fail('恢复点文件在读取期间变化，原工作区未改动。');
        }
        await fs.utimes(stagedPath, fileEntry.mtimeMs / 1000, fileEntry.mtimeMs / 1000);
        await fs.chmod(stagedPath, fileEntry.mode & 0o777);
        stagedFiles.set(rel, stagedPath);
      }

      // Check directory->file swaps for uncaptured ignored/oversized children BEFORE mutating anything! (fixes P0-09 C!)
      for (const rel of [...targetOverwrite, ...targetRecreate]) {
        if (!stagedFiles.has(rel)) continue;
        const target = path.join(root, ...rel.split('/'));
        const existingStat = await fs.lstat(target).catch(err => { if (err.code === 'ENOENT') return null; throw err; });
        if (existingStat && existingStat.isDirectory() && !existingStat.isSymbolicLink()) {
          await assertNoUncapturedChildrenInDir(target, rel);
        }
      }

      // Phase 2: Move removed entries into undoDir (never irreversible delete before completion!)
      for (const rel of targetRemove) {
        relativePath(rel);
        const target = path.join(root, ...rel.split('/'));
        if (!inside(root, target)) throw fail(`越界文件路径：${rel}`);
        await assertParentsSafe(target);
        const existingStat = await fs.lstat(target).catch(err => { if (err.code === 'ENOENT') return null; throw err; });
        await assertFileUnchangedSinceSafety(target, rel, existingStat);
        await moveToUndo(target);
      }

      // Phase 3: Recreate missing directories (handles empty dirs, file->dir swaps, and link->dir swaps!)
      const sortedCreateDirs = [...targetRecreateDirs].sort((a, b) => a.split('/').length - b.split('/').length);
      for (const dirRel of sortedCreateDirs) {
        relativePath(dirRel);
        const targetDir = path.join(root, ...dirRel.split('/'));
        if (!inside(root, targetDir)) throw fail(`越界目录路径：${dirRel}`);
        await assertParentsSafe(targetDir);
        await ensureParentDirs(targetDir, { replaceTerminalLink: true });
        const mode = beforeDirModes.get(dirRel);
        if (Number.isInteger(mode)) await fs.chmod(targetDir, mode & 0o777).catch(() => {});
      }

      // Phase 4: Install verified files
      for (const rel of [...targetOverwrite, ...targetRecreate]) {
        const stagedPath = stagedFiles.get(rel);
        if (!stagedPath) continue;
        relativePath(rel);
        const target = path.join(root, ...rel.split('/'));
        if (!inside(root, target)) throw fail(`越界文件路径：${rel}`);
        await assertParentsSafe(target);
        await ensureParentDirs(path.dirname(target));
        const existingStat = await fs.lstat(target).catch(err => { if (err.code === 'ENOENT') return null; throw err; });
        await assertFileUnchangedSinceSafety(target, rel, existingStat);
        if (existingStat) await moveToUndo(target);
        const tempInRoot = path.join(path.dirname(target), `.thecode-file-${randomUUID()}`);
        try {
          await fs.copyFile(stagedPath, tempInRoot);
          const fileEntry = beforeFiles.get(rel);
          await fs.utimes(tempInRoot, fileEntry.mtimeMs / 1000, fileEntry.mtimeMs / 1000);
          await fs.chmod(tempInRoot, fileEntry.mode & 0o777);
          await fs.rename(tempInRoot, target);
          undoActions.push({ kind: 'remove-created-file', target });
        } catch (err) {
          await fs.unlink(tempInRoot).catch(() => {});
          throw err;
        }
      }

      // Phase 5: Recreate symlinks/junctions LAST
      for (const rel of [...targetOverwrite, ...targetRecreate]) {
        const linkEntry = beforeLinks.get(rel);
        if (!linkEntry) continue;
        relativePath(rel);
        const target = path.join(root, ...rel.split('/'));
        if (!inside(root, target)) throw fail(`越界链接路径：${rel}`);
        await assertParentsSafe(target);
        await ensureParentDirs(path.dirname(target));
        await moveToUndo(target);
        await fs.symlink(linkEntry.target, target, linkEntry.type);
        undoActions.push({ kind: 'remove-created-file', target });
      }

      // Phase 6: Remove newly added directories deepest-first ONLY when empty
      const sortedRemoveDirs = [...targetRemoveDirs].sort((a, b) => b.split('/').length - a.split('/').length);
      for (const dirRel of sortedRemoveDirs) {
        relativePath(dirRel);
        const targetDir = path.join(root, ...dirRel.split('/'));
        if (!inside(root, targetDir)) continue;
        await assertParentsSafe(targetDir);
        const st = await fs.lstat(targetDir).catch(() => null);
        if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
        const entries = await fs.readdir(targetDir).catch(() => []);
        if (entries.length === 0) {
          await moveToUndo(targetDir);
        }
      }

      // Phase 7: Restore missing staged blobs and commit `.git/index` using the owned lock handle!
      if (!partial) {
        for (const sb of manifest.gitStagedBlobs ?? []) {
          await ensureGitBlobFromFile(root, sb.gitOid, this.blobPath(sb.sha256), this.disabledHooks);
        }
        const indexPath = path.join(gitDir, 'index');
        if (manifest.gitIndexBlob) {
          const indexBytes = await fs.readFile(this.blobPath(manifest.gitIndexBlob.sha256));
          if (sha(indexBytes) !== manifest.gitIndexBlob.sha256) throw fail('恢复点 Git 索引指纹不符。');
          await indexLockHandle.writeFile(indexBytes);
          await indexLockHandle.close();
          indexLockHandle = null;
          await moveToUndo(indexPath);
          await fs.rename(indexLockPath, indexPath);
          indexLockOwned = false;
        } else {
          await indexLockHandle.close();
          indexLockHandle = null;
          await moveToUndo(indexPath);
          await fs.rm(indexLockPath, { force: true });
          indexLockOwned = false;
        }
      }
      committed = true;
    } catch (error) {
      if (indexLockHandle) await indexLockHandle.close().catch(() => {});
      // ONLY unlink index.lock if WE actually created it! (fixes P0-09 A!)
      if (indexLockOwned) await fs.rm(indexLockPath, { force: true }).catch(() => {});
      const rollbackFailures = [];
      for (const action of [...undoActions].reverse()) {
        try {
          if (action.kind === 'remove-created-file') {
            await fs.rm(action.target, { force: true, recursive: true });
          } else if (action.kind === 'remove-created-dir') {
            await fs.rmdir(action.target).catch(() => {});
          } else if (action.kind === 'restore-moved') {
            await fs.rm(action.target, { force: true, recursive: true }).catch(() => {});
            await fs.rename(action.backup, action.target);
          }
        } catch (rbErr) {
          rollbackFailures.push(`${action.target}: ${rbErr.message}`);
        }
      }
      await removeOwned(stageDir, stageOwned).catch(() => {});
      // NEVER delete undoDir if any rollback action failed! (fixes P0-09 B!)
      if (rollbackFailures.length === 0) {
        await removeOwned(undoDir, undoOwned).catch(() => {});
        throw error;
      }
      throw fail(`恢复失败且部分回滚未能自动完成，已完整保留撤销现场目录 ${undoDir} 供人工核对（原错误：${error.message}；回滚失败：${rollbackFailures.slice(0, 3).join('；')}）。`);
    }

    // Post-commit cleanup isolated from rollback branch! (fixes P0-09 B!)
    let cleanupWarning = null;
    if (committed) {
      try {
        await removeOwned(stageDir, stageOwned);
        await removeOwned(undoDir, undoOwned);
      } catch {
        cleanupWarning = `文件已恢复，临时撤销目录 ${undoDir} 清理失败，可确认后手动删除。`;
      }
    }
    return {
      restored: true,
      ...(partial ? { partial: true, restoredPaths: [...new Set(paths.map(relativePath))] } : {}),
      snapshotId: id,
      safetySnapshotId: safety.id,
      root,
      ...(cleanupWarning ? { warning: cleanupWarning } : {}),
    };
  }

  async restore({ id, projectId, root, token, paths = null }) {
    const preview = await this.preview({ id, projectId, root });
    if (preview.token !== token) throw fail('项目或恢复点已变化，请重新预览后确认。');
    const manifest = await this.read(id);
    if (manifest.schema === 2 && manifest.strategy === 'git-tree') {
      return this.restoreGitTree({ id, projectId, root: preview.root, manifest, preview, paths });
    }
    const scanOptions = this.targetScanOptions(manifest);
    if (paths !== null) {
      if (!Array.isArray(paths) || !paths.length) throw fail('请至少选择一个要恢复的文件。');
      const requested = [...new Set(paths.map(relativePath))];
      const allowed = new Set([...preview.overwrite, ...preview.recreate, ...preview.remove]);
      for (const rel of requested) if (!allowed.has(rel)) throw fail(`文件不在本次恢复差异范围内：${rel}`);
      const beforeFiles = new Map(manifest.files.map(item => [item.path, item]));
      const beforeLinks = new Map(manifest.links.map(item => [item.path, item]));
      const safety = await this.create({
        projectId,
        root,
        kind: 'before-restore',
        task: { label: '局部恢复前的当前状态', restoreTarget: id },
        scanOptions,
      });
      for (const rel of requested) {
        const target = path.join(root, ...rel.split('/'));
        if (!inside(root, target)) throw fail(`越界文件路径：${rel}`);
        const fileEntry = beforeFiles.get(rel);
        const linkEntry = beforeLinks.get(rel);
        if (fileEntry) {
          const parentDir = path.dirname(target);
          await fs.mkdir(parentDir, { recursive: true });
          await assertNoLinks(parentDir);
          const temp = path.join(parentDir, `.thecode-file-${randomUUID()}`);
          try {
            await fs.copyFile(this.blobPath(fileEntry.sha256), temp);
            if (await this.fingerprint(temp) !== fileEntry.sha256) throw fail('恢复点在读取期间变化。');
            await fs.utimes(temp, fileEntry.mtimeMs / 1000, fileEntry.mtimeMs / 1000);
            await fs.chmod(temp, fileEntry.mode & 0o777);
            await fs.rename(temp, target);
          } catch (error) {
            await fs.unlink(temp).catch(() => {});
            throw error;
          }
        } else if (linkEntry) {
          const parentDir = path.dirname(target);
          await fs.mkdir(parentDir, { recursive: true });
          await assertNoLinks(parentDir);
          await fs.rm(target, { force: true, recursive: true }).catch(() => {});
          await fs.symlink(linkEntry.target, target, linkEntry.type);
        } else {
          await assertNoLinks(path.dirname(target));
          await fs.rm(target, { force: true, recursive: true });
        }
      }
      return { restored: true, partial: true, restoredPaths: requested, snapshotId: id, safetySnapshotId: safety.id, root };
    }
    await this.checkSpace(manifest.totalBytes);
    const safety = await this.create({
      projectId,
      root,
      kind: 'before-restore',
      task: { label: '恢复前的当前状态', restoreTarget: id },
      scanOptions,
    });
    const parent = path.dirname(root), transaction = randomUUID();
    const staging = path.join(parent, '.thecode-restore-' + transaction), rollback = path.join(parent, '.thecode-before-restore-' + transaction);
    await assertNoLinks(parent);
    await fs.mkdir(staging, { mode: 0o700 });
    const stagedIdentity = identity(await fs.lstat(staging)), originalIdentity = identity(await fs.lstat(root));
    let moved = false, installed = false;
    try {
      for (const item of manifest.directories) await fs.mkdir(path.join(staging, ...item.path.split('/')), { recursive: true, mode: 0o700 });
      for (const item of manifest.files) {
        const target = path.join(staging, ...item.path.split('/'));
        await fs.copyFile(this.blobPath(item.sha256), target);
        if (await this.fingerprint(target) !== item.sha256) throw fail('恢复点在读取期间变化。');
        await fs.utimes(target, item.mtimeMs / 1000, item.mtimeMs / 1000);
        await fs.chmod(target, item.mode & 0o777);
      }
      for (const item of [...manifest.directories].reverse()) await fs.chmod(path.join(staging, ...item.path.split('/')), item.mode & 0o777);
      // Links are created last. File writes never traverse their targets.
      for (const item of manifest.links) await fs.symlink(item.target, path.join(staging, ...item.path.split('/')), item.type);
      await fs.chmod(staging, manifest.rootMode & 0o777);
      const current = await this.scan(root, false, scanOptions);
      if (current.digest !== preview.currentDigest || !sameIdentity(current.identity, originalIdentity)) throw fail('项目在恢复准备期间变化，请重新预览。');
      const preservePaths = this.computePreservePaths(manifest, current);
      await writeJson(this.journal, {
        schema: 1,
        owner: this.owner,
        transaction,
        projectId,
        root,
        staging,
        rollback,
        stagedIdentity,
        originalIdentity,
        safetyId: safety.id,
        ...(preservePaths.length ? { preservePaths } : {}),
      });
      await fs.rename(root, rollback); moved = true;
      await fs.rename(staging, root); installed = true;
      let preserveWarnings = [];
      if (preservePaths.length) {
        const preserved = await this.preserveSkippedEntries(rollback, root, preservePaths);
        preserveWarnings = preserved.warnings;
      }
      await removeOwned(rollback, originalIdentity);
      await fs.unlink(this.journal);
      return {
        restored: true,
        snapshotId: id,
        safetySnapshotId: safety.id,
        root,
        ...(preserveWarnings.length ? { warning: preserveWarnings.join('；') } : {}),
      };
    } catch (error) {
      if (installed) return { restored: true, snapshotId: id, safetySnapshotId: safety.id, root, warning: '文件已恢复，临时旧目录将在下次启动时核对清理。' };
      if (moved) await fs.rename(rollback, root);
      await removeOwned(staging, stagedIdentity);
      await fs.unlink(this.journal).catch(issue => { if (issue.code !== 'ENOENT') throw issue; });
      if (['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw fail('项目目录仍被程序占用或无法写入。请关闭占用该目录的终端或其他程序，再重新预览恢复。原项目已保留。');
      throw error;
    }
  }

  async recover() {
    await assertNoLinks(this.journal);
    let journal;
    try { journal = JSON.parse(await fs.readFile(this.journal, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (journal.schema !== 1 || journal.owner !== this.owner || !/^[a-f0-9-]{36}$/.test(journal.transaction)
      || !path.isAbsolute(journal.root) || inside(journal.root, this.root) || inside(this.root, journal.root)) throw fail('项目恢复事务归属无效，已保留现场。');
    const parent = path.dirname(journal.root);
    if (journal.staging !== path.join(parent, '.thecode-restore-' + journal.transaction)
      || journal.rollback !== path.join(parent, '.thecode-before-restore-' + journal.transaction)) throw fail('项目恢复事务路径无效。');
    const safety = await this.read(journal.safetyId);
    if (safety.projectId !== journal.projectId || safety.root !== journal.root) throw fail('项目恢复事务与安全恢复点不符。');
    const stat = async file => {
      await assertNoLinks(file);
      try { return await fs.lstat(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    };
    const target = await stat(journal.root), rollback = await stat(journal.rollback), staging = await stat(journal.staging);
    if (!target && rollback && sameIdentity(rollback, journal.originalIdentity)) await fs.rename(journal.rollback, journal.root);
    else if (target && sameIdentity(target, journal.stagedIdentity)) {
      if (rollback) {
        let preserveFailed = false;
        if (Array.isArray(journal.preservePaths) && journal.preservePaths.length) {
          try {
            const result = await this.preserveSkippedEntries(journal.rollback, journal.root, journal.preservePaths);
            if (result.warnings.length) this.recoveryWarnings.push(...result.warnings);
          } catch (error) {
            preserveFailed = true;
            this.recoveryWarnings.push(`重启恢复未能迁回部分跳过条目，已保留旧目录 ${journal.rollback} 供人工核对：${error.message}`);
          }
        }
        if (!preserveFailed) await removeOwned(journal.rollback, journal.originalIdentity);
      }
    } else if (!target || !sameIdentity(target, journal.originalIdentity) || rollback) throw fail('项目恢复现场已变化，请保留事务目录核对。');
    if (staging) await removeOwned(journal.staging, journal.stagedIdentity);
    await fs.unlink(this.journal);
  }
}
