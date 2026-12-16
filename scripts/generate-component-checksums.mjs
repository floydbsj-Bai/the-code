#!/usr/bin/env node
/**
 * Generate or update a schema-1 component checksums manifest (`config/component-checksums.json`)
 * by computing real streaming `O_NOFOLLOW` SHA-256 digests from local verified component archives
 * and/or extracted installation directories.
 *
 * Security invariants:
 *  - Never fabricates SHA-256 digests; unmeasured platforms stay `null` (fail-closed).
 *  - Never embeds local machine paths, usernames, or host metadata in generated JSON.
 *  - Rejects symlinks, directory junctions, hardlinks (`nlink !== 1`), and path traversal.
 */
import fs from 'node:fs/promises';
import { constants as fsConstants, existsSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  COMPONENT_BROWSER,
  COMPONENT_CATALOG,
  COMPONENT_ENGINE,
  VALID_PACKAGE_KINDS,
  loadComponentChecksumsFile,
} from '../src/component-installer.mjs';
import { assertNoLinks, safeDirectory } from '../src/profile-store.mjs';

const SHA256_RE = /^[a-f0-9]{64}$/i;
const PLATFORM_KEY_RE = /^[a-z0-9]+-[a-z0-9_]+$/;
const HASH_HIGH_WATER_MARK = 256 * 1024;

/**
 * Validate an absolute filesystem path without control characters.
 * @param {string} value
 * @param {string} label
 * @returns {string}
 */
function assertAbsolutePath(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${label}必须是有效的绝对路径。`);
  }
  return path.resolve(value);
}

/**
 * Check whether `target` stays strictly inside `root`.
 * @param {string} root
 * @param {string} target
 * @returns {boolean}
 */
function isStrictlyInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
}

/**
 * Normalize and validate a relative POSIX entry path.
 * @param {string} rawPath
 * @param {string} label
 * @returns {string}
 */
function assertSafeRelativePath(rawPath, label) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error(`${label}不能为空。`);
  }
  if (/[\x00-\x1f\x7f]/.test(rawPath) || /^[a-zA-Z]:/.test(rawPath) || rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    throw new Error(`${label}不能是绝对路径或包含控制字符：${rawPath}`);
  }
  const posix = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const segments = posix.split('/');
  if (!segments.length || segments.some(seg => !seg || seg === '.' || seg === '..' || /[:*?"<>|]/.test(seg))) {
    throw new Error(`${label}包含非法路径穿越片段：${rawPath}`);
  }
  return segments.join('/');
}

/**
 * Stream SHA-256 directly from an opened `FileHandle`.
 * @param {import('node:fs/promises').FileHandle} handle
 * @returns {Promise<string>}
 */
function hashHandleStreaming(handle) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = handle.createReadStream({
      start: 0,
      highWaterMark: HASH_HIGH_WATER_MARK,
      autoClose: false,
    });
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Compute streaming `O_NOFOLLOW` SHA-256 of an independent ordinary file with TOCTOU checks.
 * @param {string} filePath
 * @returns {Promise<{ sha256: string, sizeBytes: number }>}
 */
export async function hashFileSafe(filePath) {
  const normalized = assertAbsolutePath(filePath, '待哈希文件');
  await assertNoLinks(normalized);
  const pre = await fs.lstat(normalized, { bigint: true });
  if (!pre.isFile() || pre.isSymbolicLink() || pre.nlink !== 1n) {
    throw new Error(`目标必须是独立普通文件（禁止符号链接或硬链接）：${path.basename(normalized)}`);
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await fs.open(normalized, flags);
  try {
    const before = await handle.stat({ bigint: true });
    if (before.dev !== pre.dev || before.ino !== pre.ino || before.size !== pre.size || before.mtimeNs !== pre.mtimeNs) {
      throw new Error('文件在校验期间发生变化。');
    }
    const sha256 = await hashHandleStreaming(handle);
    const after = await handle.stat({ bigint: true });
    await assertNoLinks(normalized);
    if (after.dev !== pre.dev || after.ino !== pre.ino || after.size !== pre.size || after.mtimeNs !== pre.mtimeNs) {
      throw new Error('文件在读取期间发生变化。');
    }
    return { sha256, sizeBytes: Number(pre.size) };
  } finally {
    await handle.close();
  }
}

/**
 * Build a clean schema-1 skeleton from `COMPONENT_CATALOG` with no fabricated archive hashes.
 * @returns {{ schema: 1, algorithm: 'sha256', components: Record<string, Record<string, Record<string, unknown>>> }}
 */
function buildCatalogSkeleton() {
  const components = {};
  for (const kind of [COMPONENT_ENGINE, COMPONENT_BROWSER]) {
    const spec = COMPONENT_CATALOG[kind];
    const platforms = {};
    for (const [platformKey, entry] of Object.entries(spec.checksums.platforms)) {
      const record = {
        packageKind: entry.packageKind,
        ...(kind === COMPONENT_ENGINE ? { version: spec.version } : { revision: spec.revision }),
        archive: entry.archive,
        url: entry.url,
        sha256: null,
        executable: entry.executable,
        executableSha256: null,
        ...(Array.isArray(entry.requiredFiles) ? { requiredFiles: [...entry.requiredFiles] } : {}),
      };
      platforms[platformKey] = record;
    }
    components[kind] = platforms;
  }
  return { schema: 1, algorithm: 'sha256', components };
}

/**
 * Merge verified fields from an existing schema-1 manifest into the skeleton.
 * @param {{ schema: 1, algorithm: 'sha256', components: Record<string, Record<string, Record<string, unknown>>> }} target
 * @param {Record<string, any>} base
 */
function mergeBaseManifest(target, base) {
  if (!base || typeof base !== 'object' || Array.isArray(base)) {
    throw new Error('基础校验清单必须是 JSON 对象。');
  }
  if ('schema' in base && base.schema !== 1) {
    throw new Error(`不支持的基础校验清单 schema：${String(base.schema)}`);
  }
  const sourceComponents = base.components && typeof base.components === 'object' ? base.components : base;
  for (const kind of Object.keys(COMPONENT_CATALOG)) {
    const byKind = sourceComponents[kind];
    if (!byKind || typeof byKind !== 'object' || Array.isArray(byKind)) continue;
    for (const [platformKey, item] of Object.entries(byKind)) {
      if (!PLATFORM_KEY_RE.test(platformKey) || !item || typeof item !== 'object' || Array.isArray(item)) continue;
      const existing = target.components[kind][platformKey] ?? {};
      if (item.sha256 !== undefined && item.sha256 !== null) {
        if (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256.trim())) {
          throw new Error(`基础校验清单中 ${kind}/${platformKey} 的 sha256 无效。`);
        }
        existing.sha256 = item.sha256.trim().toLowerCase();
      }
      if (item.executableSha256 !== undefined && item.executableSha256 !== null) {
        if (typeof item.executableSha256 !== 'string' || !SHA256_RE.test(item.executableSha256.trim())) {
          throw new Error(`基础校验清单中 ${kind}/${platformKey} 的 executableSha256 无效。`);
        }
        existing.executableSha256 = item.executableSha256.trim().toLowerCase();
      }
      if (typeof item.packageKind === 'string' && VALID_PACKAGE_KINDS.includes(item.packageKind)) {
        existing.packageKind = item.packageKind;
      }
      if (typeof item.url === 'string' && item.url) {
        const parsed = new URL(item.url);
        if (parsed.protocol !== 'https:') throw new Error(`基础校验清单中 ${kind}/${platformKey} 仅允许 HTTPS URL。`);
        existing.url = item.url;
      }
      if (typeof item.executable === 'string' && item.executable) {
        existing.executable = assertSafeRelativePath(item.executable, 'executable');
      }
      if (typeof item.archive === 'string' && item.archive) {
        existing.archive = assertSafeRelativePath(item.archive, 'archive');
      }
      if (Array.isArray(item.requiredFiles)) {
        existing.requiredFiles = item.requiredFiles.map(rel => assertSafeRelativePath(rel, 'requiredFiles'));
      }
      target.components[kind][platformKey] = existing;
    }
  }
}

/**
 * Extract candidate archive filenames for a catalog platform entry.
 * @param {Record<string, any>} entry
 * @returns {string[]}
 */
function archiveCandidateNames(entry) {
  const names = new Set();
  if (typeof entry.archive === 'string' && entry.archive) {
    names.add(path.basename(entry.archive));
  }
  if (typeof entry.url === 'string' && entry.url) {
    try {
      const parsed = new URL(entry.url);
      const base = path.posix.basename(parsed.pathname);
      if (base) names.add(base);
    } catch {
      // Ignore malformed url when deriving candidate filenames.
    }
  }
  return [...names];
}

/**
 * Generate or update a schema-1 component checksums manifest by scanning local archives
 * and/or installation directories and computing real SHA-256 digests.
 *
 * @param {{
 *   baseManifest?: Record<string, any> | null,
 *   baseManifestPath?: string | null,
 *   entries?: Array<{
 *     component: string,
 *     platform: string,
 *     archivePath?: string | null,
 *     installDir?: string | null,
 *     executablePath?: string | null,
 *     packageKind?: string,
 *     version?: string,
 *     revision?: string,
 *     archive?: string,
 *     url?: string,
 *     executable?: string,
 *     requiredFiles?: string[],
 *   }>,
 *   scanDir?: string | null,
 *   engineDir?: string | null,
 *   browserDir?: string | null,
 *   platform?: string,
 *   outputPath?: string | null,
 * }} [options]
 * @returns {Promise<{ manifest: Record<string, any>, updated: Array<{ component: string, platform: string, sha256: string | null, executableSha256: string | null }>, outputPath: string | null }>}
 */
export async function generateChecksumsManifest(options = {}) {
  const manifest = buildCatalogSkeleton();
  if (options.baseManifestPath) {
    const loaded = await loadComponentChecksumsFile(options.baseManifestPath);
    mergeBaseManifest(manifest, loaded);
  }
  if (options.baseManifest) {
    mergeBaseManifest(manifest, options.baseManifest);
  }

  const targetPlatform = options.platform ?? `${process.platform}-${process.arch}`;
  if (!PLATFORM_KEY_RE.test(targetPlatform)) {
    throw new Error(`无效的平台标识：${String(targetPlatform)}`);
  }

  const updatedMap = new Map();
  const markUpdated = (component, platform, record) => {
    updatedMap.set(`${component}/${platform}`, {
      component,
      platform,
      sha256: record.sha256 ?? null,
      executableSha256: record.executableSha256 ?? null,
    });
  };

  // 1. Auto-scan a directory for matching component archives by filename.
  if (options.scanDir) {
    const scanRoot = assertAbsolutePath(options.scanDir, '扫描目录');
    await assertNoLinks(scanRoot);
    const dirStat = await fs.lstat(scanRoot);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error('扫描目录必须是普通目录。');
    }
    const dirEntries = await fs.readdir(scanRoot, { withFileTypes: true });
    const filesByLowerName = new Map();
    for (const dirent of dirEntries) {
      if (!dirent.isFile() || dirent.isSymbolicLink()) continue;
      filesByLowerName.set(dirent.name.toLowerCase(), path.join(scanRoot, dirent.name));
    }

    for (const [kind, platforms] of Object.entries(manifest.components)) {
      for (const [platformKey, record] of Object.entries(platforms)) {
        for (const candidateName of archiveCandidateNames(record)) {
          const matchedPath = filesByLowerName.get(candidateName.toLowerCase());
          if (!matchedPath) continue;
          const hashed = await hashFileSafe(matchedPath);
          record.sha256 = hashed.sha256;
          markUpdated(kind, platformKey, record);
          break;
        }
      }
    }
  }

  // 2. Build normalized explicit entries list (including convenience `engineDir` / `browserDir`).
  const allEntries = [...(Array.isArray(options.entries) ? options.entries : [])];
  if (options.engineDir) {
    allEntries.push({ component: COMPONENT_ENGINE, platform: targetPlatform, installDir: options.engineDir });
  }
  if (options.browserDir) {
    allEntries.push({ component: COMPONENT_BROWSER, platform: targetPlatform, installDir: options.browserDir });
  }

  for (const entry of allEntries) {
    if (!entry || typeof entry !== 'object') {
      throw new Error('entries 条目必须是对象。');
    }
    const { component, platform } = entry;
    if (!Object.hasOwn(COMPONENT_CATALOG, component)) {
      throw new Error(`未知组件类型：${String(component)}`);
    }
    if (typeof platform !== 'string' || !PLATFORM_KEY_RE.test(platform)) {
      throw new Error(`无效平台标识：${String(platform)}`);
    }
    if (!manifest.components[component][platform]) {
      const spec = COMPONENT_CATALOG[component];
      manifest.components[component][platform] = {
        packageKind: entry.packageKind ?? 'archive-tar-gz',
        ...(component === COMPONENT_ENGINE ? { version: entry.version ?? spec.version } : { revision: entry.revision ?? spec.revision }),
        archive: entry.archive ?? `${component}-${platform}`,
        url: entry.url ?? '',
        sha256: null,
        executable: entry.executable ?? spec.defaultFiles[platform.split('-')[0]] ?? `${component}.bin`,
        executableSha256: null,
      };
    }

    const record = manifest.components[component][platform];
    if (entry.packageKind !== undefined) {
      if (!VALID_PACKAGE_KINDS.includes(entry.packageKind)) {
        throw new Error(`不支持的 packageKind：${String(entry.packageKind)}`);
      }
      record.packageKind = entry.packageKind;
    }
    if (entry.version !== undefined) record.version = String(entry.version);
    if (entry.revision !== undefined) record.revision = String(entry.revision);
    if (entry.archive !== undefined) record.archive = assertSafeRelativePath(entry.archive, 'archive');
    if (entry.url !== undefined) {
      const parsed = new URL(String(entry.url));
      if (parsed.protocol !== 'https:') throw new Error('组件 url 仅允许 HTTPS。');
      record.url = String(entry.url);
    }
    if (entry.executable !== undefined) {
      record.executable = assertSafeRelativePath(entry.executable, 'executable');
    }
    if (entry.requiredFiles !== undefined) {
      if (!Array.isArray(entry.requiredFiles)) throw new Error('requiredFiles 必须是数组。');
      record.requiredFiles = entry.requiredFiles.map(rel => assertSafeRelativePath(rel, 'requiredFiles'));
    }

    let touched = false;
    if (entry.archivePath) {
      const hashed = await hashFileSafe(entry.archivePath);
      record.sha256 = hashed.sha256;
      touched = true;
    }
    if (entry.executablePath) {
      const hashed = await hashFileSafe(entry.executablePath);
      record.executableSha256 = hashed.sha256;
      touched = true;
    } else if (entry.installDir) {
      const installRoot = assertAbsolutePath(entry.installDir, '组件安装目录');
      await assertNoLinks(installRoot);
      const relExec = assertSafeRelativePath(String(record.executable ?? ''), 'executable');
      const execPath = path.resolve(installRoot, ...relExec.split('/'));
      if (!isStrictlyInside(installRoot, execPath)) {
        throw new Error(`可执行文件路径逃逸安装目录：${relExec}`);
      }
      const hashed = await hashFileSafe(execPath);
      record.executableSha256 = hashed.sha256;
      touched = true;
    }

    if (touched) {
      markUpdated(component, platform, record);
    }
  }

  // 3. Optionally write atomically to `outputPath`.
  let writtenPath = null;
  if (options.outputPath) {
    writtenPath = assertAbsolutePath(options.outputPath, '输出清单文件');
    const parent = path.dirname(writtenPath);
    await safeDirectory(parent);
    if (existsSync(writtenPath)) {
      await assertNoLinks(writtenPath);
      const st = await fs.lstat(writtenPath);
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) {
        throw new Error('输出目标必须是独立普通文件，不能为符号链接或目录。');
      }
    }
    const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
    const tmpPath = path.join(parent, `.checksums-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.tmp`);
    try {
      await fs.writeFile(tmpPath, serialized, { flag: 'wx', mode: 0o600 });
      await fs.rename(tmpPath, writtenPath);
    } catch (error) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  return {
    manifest,
    updated: [...updatedMap.values()],
    outputPath: writtenPath,
  };
}

function parseCliArgs(argv) {
  const opts = {
    scanDir: null,
    engineDir: null,
    browserDir: null,
    engineArchive: null,
    browserArchive: null,
    platform: `${process.platform}-${process.arch}`,
    baseManifestPath: null,
    outputPath: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${arg} 缺少值。`);
      return argv[++i];
    };
    if (arg === '--scan-dir') opts.scanDir = next();
    else if (arg === '--engine-dir') opts.engineDir = next();
    else if (arg === '--browser-dir') opts.browserDir = next();
    else if (arg === '--engine-archive') opts.engineArchive = next();
    else if (arg === '--browser-archive') opts.browserArchive = next();
    else if (arg === '--platform') opts.platform = next();
    else if (arg === '--base') opts.baseManifestPath = next();
    else if (arg === '--out') opts.outputPath = next();
    else throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log([
      'Usage: node scripts/generate-component-checksums.mjs [options]',
      '  --scan-dir <absDir>          Scan local archive files and hash matching components',
      '  --engine-dir <absDir>        Hash codex-engine executable inside local install dir',
      '  --browser-dir <absDir>       Hash playwright-chromium executable inside local install dir',
      '  --engine-archive <absFile>   Hash codex-engine archive for --platform',
      '  --browser-archive <absFile>  Hash playwright-chromium archive for --platform',
      '  --platform <os-arch>         Target platform key (default: current platform-arch)',
      '  --base <absFile>             Optional existing schema-1 manifest to merge',
      '  --out <absFile>              Write manifest JSON atomically (prints to stdout if omitted)',
    ].join('\n'));
    return;
  }

  const entries = [];
  if (opts.engineArchive) {
    entries.push({ component: COMPONENT_ENGINE, platform: opts.platform, archivePath: opts.engineArchive });
  }
  if (opts.browserArchive) {
    entries.push({ component: COMPONENT_BROWSER, platform: opts.platform, archivePath: opts.browserArchive });
  }

  const result = await generateChecksumsManifest({
    baseManifestPath: opts.baseManifestPath,
    scanDir: opts.scanDir,
    engineDir: opts.engineDir,
    browserDir: opts.browserDir,
    platform: opts.platform,
    entries,
    outputPath: opts.outputPath,
  });

  if (result.outputPath) {
    console.log(JSON.stringify({ ok: true, outputPath: result.outputPath, updated: result.updated }, null, 2));
  } else {
    process.stdout.write(`${JSON.stringify(result.manifest, null, 2)}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error?.message || String(error));
    process.exit(1);
  }
}
