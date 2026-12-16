/**
 * On-demand installer, integrity verifier, safe archive extractor, and managed Node
 * runtime resolver for optional heavy external components (`playwright-chromium`, `codex-engine`).
 *
 * Components are stored in a user-writable shared cache directory outside the
 * read-only application bundle, pre-validated for pinned SHA-256 digests before any
 * download begins, verified via FD-bound `O_NOFOLLOW` streaming SHA-256, extracted
 * safely against ZipSlip / symlinks, and committed atomically with zero leftovers on failure.
 */
import fs from 'node:fs/promises';
import { constants as fsConstants, createReadStream, createWriteStream, existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';
import { assertNoLinks, safeDirectory } from './profile-store.mjs';
import { DEFAULT_ENGINE_VERSION, OFFICIAL_ENTRY, OFFICIAL_PACKAGE_FILES } from './engine-support.mjs';

const DEFAULT_CLIENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const COMPONENT_BROWSER = 'playwright-chromium';
export const COMPONENT_ENGINE = 'codex-engine';
export const PLAYWRIGHT_CHROMIUM_REVISION = '1247';
export const PLAYWRIGHT_MCP_VERSION = '0.0.83';
export const PLAYWRIGHT_CORE_VERSION = '1.64.0-alpha-1790635538000';
export const MIN_SYSTEM_NODE_MAJOR = 20;
export const RUN_AS_NODE_FLAG = '--thecode-run-as-node';
export const ERROR_COMPONENT_CHECKSUM_REQUIRED = 'COMPONENT_CHECKSUM_REQUIRED';

export const VALID_PACKAGE_KINDS = Object.freeze(['binary', 'archive-zip', 'archive-tar-gz', 'archive-tar-zst']);

const HASH_HIGH_WATER_MARK = 256 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const MAX_ARCHIVE_FILES = 20_000;
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB safety ceiling against zip bombs
const MAX_CHECKSUMS_FILE_BYTES = 1024 * 1024;

// Standard IEEE 802.3 CRC-32 pure-JS table fallback for Node 20.0 - 20.14 (before zlib.crc32 existed).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Pure-JS IEEE 802.3 CRC-32 fallback compatible with Node 20.0+ and identical to `zlib.crc32`.
 * @param {Uint8Array} buffer
 * @returns {number}
 */
export function crc32Fallback(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC32_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function crc32(buffer) {
  return typeof zlib.crc32 === 'function' ? (zlib.crc32(buffer) >>> 0) : crc32Fallback(buffer);
}

/**
 * Registry of pinned optional external components.
 * Archive `sha256` must be pinned by a verified release checksums manifest or supplied via
 * `options.expectedSha256` / `options.checksumManifest` before any download starts (fail-closed).
 */
export const COMPONENT_CATALOG = Object.freeze({
  [COMPONENT_BROWSER]: Object.freeze({
    kind: COMPONENT_BROWSER,
    displayName: 'Isolated Playwright Chromium',
    revision: PLAYWRIGHT_CHROMIUM_REVISION,
    mcpVersion: PLAYWRIGHT_MCP_VERSION,
    playwrightVersion: PLAYWRIGHT_CORE_VERSION,
    manifestFile: 'component.json',
    legacyManifestFile: 'bai-browser.json',
    approxSizeBytes: 441 * 1024 * 1024,
    defaultFiles: Object.freeze({
      win32: 'chromium-1247/chrome-win64/chrome.exe',
      darwin: 'chromium-1247/chrome-mac/Chromium.app/Contents/MacOS/Chromium',
      linux: 'chromium-1247/chrome-linux/chrome',
    }),
    checksums: Object.freeze({
      schema: 1,
      channel: 'playwright-chromium',
      revision: PLAYWRIGHT_CHROMIUM_REVISION,
      algorithm: 'sha256',
      platforms: Object.freeze({
        'win32-x64': Object.freeze({
          packageKind: 'archive-zip',
          archive: `chromium-win64-${PLAYWRIGHT_CHROMIUM_REVISION}.zip`,
          executable: 'chromium-1247/chrome-win64/chrome.exe',
          archiveWrapPrefix: `chromium-${PLAYWRIGHT_CHROMIUM_REVISION}`,
          archiveRootDirs: Object.freeze(['chrome-win64']),
          url: `https://cdn.playwright.dev/dbazure/chromium/builds/${PLAYWRIGHT_CHROMIUM_REVISION}/chromium-win64.zip`,
          sha256: null,
          executableSha256: '74222067d9e6a3ab417a6b1ba00688baded1c7807bb6ef8d1fdf8b6e74d725b8',
        }),
        'darwin-arm64': Object.freeze({
          packageKind: 'archive-zip',
          archive: `chromium-mac-arm64-${PLAYWRIGHT_CHROMIUM_REVISION}.zip`,
          executable: 'chromium-1247/chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium',
          archiveWrapPrefix: `chromium-${PLAYWRIGHT_CHROMIUM_REVISION}`,
          archiveRootDirs: Object.freeze(['chrome-mac-arm64', 'chrome-mac']),
          url: `https://cdn.playwright.dev/dbazure/chromium/builds/${PLAYWRIGHT_CHROMIUM_REVISION}/chromium-mac-arm64.zip`,
          sha256: null,
          executableSha256: null,
        }),
        'darwin-x64': Object.freeze({
          packageKind: 'archive-zip',
          archive: `chromium-mac-${PLAYWRIGHT_CHROMIUM_REVISION}.zip`,
          executable: 'chromium-1247/chrome-mac/Chromium.app/Contents/MacOS/Chromium',
          archiveWrapPrefix: `chromium-${PLAYWRIGHT_CHROMIUM_REVISION}`,
          archiveRootDirs: Object.freeze(['chrome-mac']),
          url: `https://cdn.playwright.dev/dbazure/chromium/builds/${PLAYWRIGHT_CHROMIUM_REVISION}/chromium-mac.zip`,
          sha256: null,
          executableSha256: null,
        }),
        'linux-x64': Object.freeze({
          packageKind: 'archive-zip',
          archive: `chromium-linux-${PLAYWRIGHT_CHROMIUM_REVISION}.zip`,
          executable: 'chromium-1247/chrome-linux/chrome',
          archiveWrapPrefix: `chromium-${PLAYWRIGHT_CHROMIUM_REVISION}`,
          archiveRootDirs: Object.freeze(['chrome-linux']),
          url: `https://cdn.playwright.dev/dbazure/chromium/builds/${PLAYWRIGHT_CHROMIUM_REVISION}/chromium-linux.zip`,
          sha256: null,
          executableSha256: null,
        }),
      }),
    }),
  }),
  [COMPONENT_ENGINE]: Object.freeze({
    kind: COMPONENT_ENGINE,
    displayName: 'Codex App Server Engine',
    revision: DEFAULT_ENGINE_VERSION,
    version: DEFAULT_ENGINE_VERSION,
    variant: 'codex-app-server',
    manifestFile: 'component.json',
    legacyManifestFile: 'codex-package.json',
    approxSizeBytes: 450 * 1024 * 1024,
    defaultFiles: Object.freeze({
      win32: OFFICIAL_ENTRY,
      darwin: 'bin/codex-app-server',
      linux: 'bin/codex-app-server',
    }),
    requiredFiles: Object.freeze({
      win32: OFFICIAL_PACKAGE_FILES,
      darwin: Object.freeze(['codex-package.json', 'bin/codex-app-server']),
      linux: Object.freeze(['codex-package.json', 'bin/codex-app-server']),
    }),
    checksums: Object.freeze({
      schema: 1,
      channel: 'openai-codex-official',
      version: DEFAULT_ENGINE_VERSION,
      tag: `rust-v${DEFAULT_ENGINE_VERSION}`,
      algorithm: 'sha256',
      platforms: Object.freeze({
        'win32-x64': Object.freeze({
          packageKind: 'archive-tar-zst',
          target: 'x86_64-pc-windows-msvc',
          archive: 'codex-app-server-package-x86_64-pc-windows-msvc.tar.zst',
          entrypoint: OFFICIAL_ENTRY,
          executable: OFFICIAL_ENTRY,
          requiredFiles: OFFICIAL_PACKAGE_FILES,
          archiveExecutableAliases: Object.freeze([
            'codex-x86_64-pc-windows-msvc.exe',
            'codex.exe',
            'codex-app-server.exe',
          ]),
          url: `https://github.com/openai/codex/releases/download/rust-v${DEFAULT_ENGINE_VERSION}/codex-app-server-package-x86_64-pc-windows-msvc.tar.zst`,
          sha256: null,
          executableSha256: null,
        }),
        'darwin-arm64': Object.freeze({
          packageKind: 'archive-tar-gz',
          target: 'aarch64-apple-darwin',
          archive: `codex-aarch64-apple-darwin-${DEFAULT_ENGINE_VERSION}.tar.gz`,
          entrypoint: 'bin/codex-app-server',
          executable: 'bin/codex-app-server',
          archiveExecutableAliases: Object.freeze([
            'codex-aarch64-apple-darwin',
            'codex',
            'codex-app-server',
          ]),
          url: `https://github.com/openai/codex/releases/download/rust-v${DEFAULT_ENGINE_VERSION}/codex-aarch64-apple-darwin.tar.gz`,
          sha256: null,
          executableSha256: null,
        }),
        'darwin-x64': Object.freeze({
          packageKind: 'archive-tar-gz',
          target: 'x86_64-apple-darwin',
          archive: `codex-x86_64-apple-darwin-${DEFAULT_ENGINE_VERSION}.tar.gz`,
          entrypoint: 'bin/codex-app-server',
          executable: 'bin/codex-app-server',
          archiveExecutableAliases: Object.freeze([
            'codex-x86_64-apple-darwin',
            'codex',
            'codex-app-server',
          ]),
          url: `https://github.com/openai/codex/releases/download/rust-v${DEFAULT_ENGINE_VERSION}/codex-x86_64-apple-darwin.tar.gz`,
          sha256: null,
          executableSha256: null,
        }),
        'linux-x64': Object.freeze({
          packageKind: 'archive-tar-gz',
          target: 'x86_64-unknown-linux-musl',
          archive: `codex-x86_64-unknown-linux-musl-${DEFAULT_ENGINE_VERSION}.tar.gz`,
          entrypoint: 'bin/codex-app-server',
          executable: 'bin/codex-app-server',
          archiveExecutableAliases: Object.freeze([
            'codex-x86_64-unknown-linux-musl',
            'codex-x86_64-unknown-linux-gnu',
            'codex',
            'codex-app-server',
          ]),
          url: `https://github.com/openai/codex/releases/download/rust-v${DEFAULT_ENGINE_VERSION}/codex-x86_64-unknown-linux-musl.tar.gz`,
          sha256: null,
          executableSha256: null,
        }),
      }),
    }),
  }),
});

/**
 * Validate and normalize an absolute path with no control characters.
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
 * Normalize and validate a relative POSIX entry path (strict ZipSlip / path-traversal guard).
 * @param {string} rawPath
 * @param {string} label
 * @returns {string}
 */
function assertSafeRelativeEntry(rawPath, label = '归档条目路径') {
  if (typeof rawPath !== 'string' || !rawPath) {
    throw new Error(`${label}不能为空。`);
  }
  if (/[\x00-\x1f\x7f]/.test(rawPath) || /^[a-zA-Z]:/.test(rawPath) || rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    throw new Error(`${label}包含绝对路径或非法控制字符：${rawPath}`);
  }
  const posixPath = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!posixPath) return '';
  const segments = posixPath.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..' || /[:*?"<>|]/.test(seg))) {
    throw new Error(`${label}包含非法路径穿越片段（ZipSlip）：${rawPath}`);
  }
  return segments.join('/');
}

/**
 * Look up a component definition from `COMPONENT_CATALOG`.
 * @param {string} kind
 */
export function getComponentSpec(kind) {
  const spec = COMPONENT_CATALOG[kind];
  if (!spec) {
    throw new Error(`未知的外置组件类型：${String(kind)}（仅支持 ${Object.keys(COMPONENT_CATALOG).join(', ')}）。`);
  }
  return spec;
}

/**
 * Resolve the shared user-writable cache root for optional components.
 * Priority: explicit `opts.componentsDir` -> `THECODE_COMPONENTS_DIR` -> `opts.dataRoot/components` -> OS user cache dir.
 * @param {{ componentsDir?: string, dataRoot?: string, env?: Record<string, string | undefined>, platform?: string, homedir?: string }} [opts]
 * @returns {string}
 */
export function resolveComponentsDir(opts = {}) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  if (opts.componentsDir) {
    return assertAbsolutePath(opts.componentsDir, '组件缓存目录');
  }
  const envOverride = typeof env.THECODE_COMPONENTS_DIR === 'string' ? env.THECODE_COMPONENTS_DIR.trim() : '';
  if (envOverride) {
    return assertAbsolutePath(envOverride, 'THECODE_COMPONENTS_DIR');
  }
  if (opts.dataRoot) {
    return path.join(assertAbsolutePath(opts.dataRoot, '数据根目录'), 'components');
  }
  const home = opts.homedir ?? os.homedir();
  if (platform === 'win32') {
    const localAppData = (typeof env.LOCALAPPDATA === 'string' && path.isAbsolute(env.LOCALAPPDATA))
      ? env.LOCALAPPDATA
      : path.join(home, 'AppData', 'Local');
    return path.join(localAppData, 'TheCode', 'components');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Caches', 'TheCode', 'components');
  }
  const xdgCache = (typeof env.XDG_CACHE_HOME === 'string' && path.isAbsolute(env.XDG_CACHE_HOME))
    ? env.XDG_CACHE_HOME
    : path.join(home, '.cache');
  return path.join(xdgCache, 'the-code', 'components');
}

/**
 * Resolve the installation directory for a single component kind.
 * @param {string} kind
 * @param {{ componentsDir?: string, dataRoot?: string, targetDir?: string, env?: Record<string, string | undefined>, platform?: string }} [opts]
 * @returns {string}
 */
export function componentDirectory(kind, opts = {}) {
  getComponentSpec(kind);
  if (opts.targetDir) {
    return assertAbsolutePath(opts.targetDir, '组件目标目录');
  }
  const root = resolveComponentsDir(opts);
  const dir = path.join(root, kind);
  if (!isStrictlyInside(root, dir)) {
    throw new Error('组件目录逃逸共享缓存根。');
  }
  return dir;
}

/**
 * Map a path inside an Electron `app.asar` archive to its sibling `app.asar.unpacked` file if present.
 * @param {string} filePath
 * @returns {string}
 */
export function resolveUnpackedPath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return filePath;
  const marker = `${path.sep}app.asar${path.sep}`;
  const lower = filePath.toLowerCase();
  const idx = lower.indexOf(marker.toLowerCase());
  if (idx >= 0) {
    const unpacked = `${filePath.slice(0, idx)}${path.sep}app.asar.unpacked${filePath.slice(idx + `${path.sep}app.asar`.length)}`;
    if (existsSync(unpacked)) return unpacked;
  } else if (lower.endsWith(`${path.sep}app.asar`)) {
    const unpacked = `${filePath}.unpacked`;
    if (existsSync(unpacked)) return unpacked;
  }
  return filePath;
}

/**
 * Stream SHA-256 directly from an opened `FileHandle` in bounded chunks.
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
 * Compare two `BigIntStats` snapshots for exact regular-file identity (TOCTOU guard).
 * @param {import('node:fs').BigIntStats} a
 * @param {import('node:fs').BigIntStats | null} b
 * @returns {boolean}
 */
function sameRegularFile(a, b) {
  return Boolean(
    b
    && b.isFile()
    && !b.isSymbolicLink()
    && b.nlink === 1n
    && b.dev === a.dev
    && b.ino === a.ino
    && b.size === a.size
    && b.mtimeNs === a.mtimeNs
    && b.ctimeNs === a.ctimeNs,
  );
}

/**
 * Compute streaming SHA-256 of an ordinary file with `O_NOFOLLOW` and symlink rejection.
 * @param {string} filePath
 * @returns {Promise<{ sha256: string, sizeBytes: number }>}
 */
async function hashRegularFileSafe(filePath) {
  const normalizedPath = assertAbsolutePath(filePath, '待校验文件');
  await assertNoLinks(normalizedPath);
  const preStat = await fs.lstat(normalizedPath, { bigint: true });
  if (!preStat.isFile() || preStat.isSymbolicLink() || preStat.nlink !== 1n) {
    throw new Error('目标必须是独立普通文件。');
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await fs.open(normalizedPath, openFlags);
  try {
    const fdBefore = await handle.stat({ bigint: true });
    if (!sameRegularFile(preStat, fdBefore)) {
      throw new Error('文件在校验期间被替换。');
    }
    const sha256 = await hashHandleStreaming(handle);
    const fdAfter = await handle.stat({ bigint: true });
    await assertNoLinks(normalizedPath);
    const pathAfter = await fs.lstat(normalizedPath, { bigint: true }).catch(() => null);
    if (!sameRegularFile(preStat, fdAfter) || !sameRegularFile(preStat, pathAfter)) {
      throw new Error('文件在校验期间发生变化。');
    }
    return { sha256, sizeBytes: Number(preStat.size) };
  } finally {
    await handle.close();
  }
}

/**
 * Verify a component file's SHA-256 digest using `O_NOFOLLOW` FD-bound streaming I/O
 * and ancestor symlink rejection. Fails closed on any link, tampering, or mismatch.
 *
 * @param {string} filePath
 * @param {string} expectedSha256
 * @returns {Promise<{ ok: boolean, sha256: string | null, expectedSha256: string, sizeBytes: number, reason: string | null }>}
 */
export async function verifyComponentIntegrity(filePath, expectedSha256) {
  const normalizedPath = assertAbsolutePath(filePath, '待校验组件文件');
  if (typeof expectedSha256 !== 'string' || !SHA256_RE.test(expectedSha256.trim())) {
    throw new Error('expectedSha256 必须是 64 位十六进制 SHA-256 摘要。');
  }
  const expected = expectedSha256.trim().toLowerCase();

  try {
    await assertNoLinks(normalizedPath);
  } catch (error) {
    return { ok: false, sha256: null, expectedSha256: expected, sizeBytes: 0, reason: error.message || 'link-detected' };
  }

  let preStat;
  try {
    preStat = await fs.lstat(normalizedPath, { bigint: true });
  } catch (error) {
    return {
      ok: false,
      sha256: null,
      expectedSha256: expected,
      sizeBytes: 0,
      reason: error.code === 'ENOENT' ? 'missing' : (error.message || 'stat-failed'),
    };
  }
  if (!preStat.isFile() || preStat.isSymbolicLink() || preStat.nlink !== 1n) {
    return { ok: false, sha256: null, expectedSha256: expected, sizeBytes: 0, reason: 'not-independent-regular-file' };
  }

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await fs.open(normalizedPath, openFlags);
  } catch (error) {
    return { ok: false, sha256: null, expectedSha256: expected, sizeBytes: 0, reason: error.message || 'open-failed' };
  }

  try {
    const fdBefore = await handle.stat({ bigint: true });
    if (!sameRegularFile(preStat, fdBefore)) {
      return { ok: false, sha256: null, expectedSha256: expected, sizeBytes: 0, reason: 'toctou-before-hash' };
    }
    const actualSha256 = await hashHandleStreaming(handle);
    const fdAfter = await handle.stat({ bigint: true });
    await assertNoLinks(normalizedPath);
    const pathAfter = await fs.lstat(normalizedPath, { bigint: true }).catch(() => null);
    if (!sameRegularFile(preStat, fdAfter) || !sameRegularFile(preStat, pathAfter)) {
      return { ok: false, sha256: null, expectedSha256: expected, sizeBytes: 0, reason: 'toctou-after-hash' };
    }
    const sizeBytes = Number(preStat.size);
    if (actualSha256 !== expected) {
      return {
        ok: false,
        sha256: actualSha256,
        expectedSha256: expected,
        sizeBytes,
        reason: `sha256-mismatch: expected ${expected}, got ${actualSha256}`,
      };
    }
    return { ok: true, sha256: actualSha256, expectedSha256: expected, sizeBytes, reason: null };
  } catch (error) {
    return { ok: false, sha256: null, expectedSha256: expected, sizeBytes: 0, reason: error.message || 'integrity-error' };
  } finally {
    await handle.close();
  }
}

/**
 * Safely extract a standard ZIP archive into an isolated directory using zero-dependency
 * Node `zlib`, enforcing strict ZipSlip path-traversal protection, symlink rejection,
 * CRC-32 validation, and size/entry-count limits before writing any file.
 *
 * @param {string} zipPath
 * @param {string} extractDir
 * @param {{ maxFiles?: number, maxBytes?: number }} [opts]
 * @returns {Promise<{ extractedFiles: string[], totalBytes: number }>}
 */
export async function extractZipSafe(zipPath, extractDir, opts = {}) {
  const maxFiles = opts.maxFiles ?? MAX_ARCHIVE_FILES;
  const maxBytes = opts.maxBytes ?? MAX_ARCHIVE_BYTES;
  const targetRoot = assertAbsolutePath(extractDir, '解压目标目录');
  await safeDirectory(targetRoot);

  const buf = await fs.readFile(zipPath);
  if (buf.length < 22) {
    throw new Error('无效的 ZIP 归档：文件过短。');
  }

  // Locate End of Central Directory (EOCD: 0x06054b50) scanning backwards within max 64KiB comment window.
  const minEocdPos = Math.max(0, buf.length - 65557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minEocdPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdPos = i;
        break;
      }
    }
  }
  if (eocdPos < 0) {
    throw new Error('无效的 ZIP 归档：缺少中央目录结束标记（EOCD）。');
  }

  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('不支持 ZIP64 扩展归档头，请使用标准 ZIP 或提供预验证解包器。');
  }
  if (totalEntries > maxFiles) {
    throw new Error(`ZIP 归档条目数超限：${totalEntries} > ${maxFiles}`);
  }
  if (cdOffset + cdSize > eocdPos) {
    throw new Error('无效的 ZIP 归档：中央目录越界。');
  }

  /** @type {Array<{ safeRel: string, isDir: boolean, method: number, expectedCrc: number, compSize: number, uncompSize: number, localOffset: number, mode: number }>} */
  const parsedEntries = [];
  let cursor = cdOffset;
  let plannedBytes = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > cdOffset + cdSize || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`无效的 ZIP 中央目录条目 #${idx}`);
    }
    const versionMadeBy = buf.readUInt16LE(cursor + 4);
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    const localOffset = buf.readUInt32LE(cursor + 42);

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > cdOffset + cdSize) {
      throw new Error(`无效的 ZIP 中央目录条目长度 #${idx}`);
    }
    if (flags & 0x0001) {
      throw new Error('拒绝解压加密的 ZIP 归档。');
    }

    const rawName = buf.subarray(cursor + 46, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    // Reject UNIX symlinks embedded in ZIP archives (`S_IFLNK = 0o120000`).
    const unixMode = (versionMadeBy >>> 8) === 3 ? ((externalAttr >>> 16) & 0xffff) : 0;
    if ((unixMode & 0o170000) === 0o120000) {
      throw new Error(`ZIP 归档包含禁止的符号链接条目：${rawName}`);
    }

    const isDir = rawName.endsWith('/') || rawName.endsWith('\\') || ((unixMode & 0o170000) === 0o040000);
    const safeRel = assertSafeRelativeEntry(rawName, 'ZIP 条目路径');
    if (!safeRel) continue;

    if (!isDir) {
      if (method !== 0 && method !== 8) {
        throw new Error(`不支持的 ZIP 压缩方式（method=${method}）：${safeRel}`);
      }
      plannedBytes += uncompSize;
      if (plannedBytes > maxBytes) {
        throw new Error(`ZIP 解压总体积超限（>${maxBytes} 字节）。`);
      }
    }

    parsedEntries.push({
      safeRel,
      isDir,
      method,
      expectedCrc,
      compSize,
      uncompSize,
      localOffset,
      mode: unixMode & 0o777,
    });
  }

  const extractedFiles = [];
  let totalBytes = 0;

  for (const entry of parsedEntries) {
    const destPath = path.resolve(targetRoot, ...entry.safeRel.split('/'));
    if (!isStrictlyInside(targetRoot, destPath)) {
      throw new Error(`ZIP 条目逃逸解压目录（ZipSlip）：${entry.safeRel}`);
    }
    if (entry.isDir) {
      await fs.mkdir(destPath, { recursive: true });
      continue;
    }

    if (entry.localOffset + 30 > buf.length || buf.readUInt32LE(entry.localOffset) !== 0x04034b50) {
      throw new Error(`无效的 ZIP 本地文件头：${entry.safeRel}`);
    }
    const localNameLen = buf.readUInt16LE(entry.localOffset + 26);
    const localExtraLen = buf.readUInt16LE(entry.localOffset + 28);
    const dataStart = entry.localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compSize;
    if (dataEnd > buf.length) {
      throw new Error(`ZIP 数据段越界：${entry.safeRel}`);
    }
    const compressed = buf.subarray(dataStart, dataEnd);
    const content = entry.method === 0 ? compressed : zlib.inflateRawSync(compressed, { maxOutputLength: maxBytes });
    if (content.length !== entry.uncompSize) {
      throw new Error(`ZIP 解压大小不匹配：${entry.safeRel}`);
    }
    if (crc32(content) !== entry.expectedCrc) {
      throw new Error(`ZIP CRC-32 校验失败：${entry.safeRel}`);
    }

    await fs.mkdir(path.dirname(destPath), { recursive: true });
    await assertNoLinks(path.dirname(destPath));
    const fileMode = entry.mode ? (entry.mode | 0o600) : 0o644;
    await fs.writeFile(destPath, content, { flag: 'wx', mode: fileMode });
    extractedFiles.push(entry.safeRel);
    totalBytes += content.length;
  }

  return { extractedFiles, totalBytes };
}

/**
 * Locate the bundled default component checksums manifest, preferring `app.asar.unpacked/config/component-checksums.json`
 * over `clientRoot/config/component-checksums.json`.
 *
 * @param {string} [clientRoot]
 * @returns {string | null}
 */
export function resolveDefaultChecksumsFile(clientRoot = DEFAULT_CLIENT_ROOT) {
  const client = assertAbsolutePath(clientRoot, '客户端目录');
  const candidates = [];
  const seen = new Set();
  const add = candidate => {
    const norm = path.resolve(candidate);
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(norm);
  };

  if (path.basename(client).toLowerCase() === 'app.asar') {
    add(path.join(`${client}.unpacked`, 'config', 'component-checksums.json'));
  }
  add(path.join(resolveUnpackedPath(client), 'config', 'component-checksums.json'));
  add(path.join(client, 'app.asar.unpacked', 'config', 'component-checksums.json'));
  add(path.join(client, 'config', 'component-checksums.json'));

  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
      throw error;
    }
  }
  return null;
}

/**
 * Post-extraction recursive filesystem audit: rejects symlinks, hardlinks (`nlink !== 1`),
 * special files, and entry-count / byte-size limit violations.
 *
 * @param {string} targetRoot
 * @param {string} label
 * @param {{ maxFiles?: number, maxBytes?: number }} [opts]
 * @returns {Promise<{ extractedFiles: string[], totalBytes: number }>}
 */
async function auditExtractedTree(targetRoot, label, opts = {}) {
  const maxFiles = opts.maxFiles ?? MAX_ARCHIVE_FILES;
  const maxBytes = opts.maxBytes ?? MAX_ARCHIVE_BYTES;
  const extractedFiles = [];
  let totalBytes = 0;

  async function walk(dir, relPrefix = '') {
    for (const name of (await fs.readdir(dir)).sort()) {
      const full = path.join(dir, name);
      if (!isStrictlyInside(targetRoot, full)) {
        throw new Error(`${label} 解压条目逃逸目标目录：${name}`);
      }
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = await fs.lstat(full);
      if (st.isSymbolicLink()) {
        throw new Error(`${label} 归档包含禁止的符号链接：${rel}`);
      }
      if (st.isDirectory()) {
        await walk(full, rel);
      } else if (st.isFile()) {
        if (st.nlink !== 1) throw new Error(`${label} 归档包含禁止的硬链接：${rel}`);
        extractedFiles.push(rel);
        if (extractedFiles.length > maxFiles) {
          throw new Error(`${label} 归档条目数超限：${extractedFiles.length} > ${maxFiles}`);
        }
        totalBytes += st.size;
        if (totalBytes > maxBytes) {
          throw new Error(`${label} 解压总体积超限（>${maxBytes} 字节）。`);
        }
      } else {
        throw new Error(`${label} 归档包含不支持的特殊文件类型：${rel}`);
      }
    }
  }

  await walk(targetRoot);
  return { extractedFiles, totalBytes };
}

/**
 * Pre-audit a `.tar` or `.tar.gz` archive via `tar -tf` + `tar -tvf` (rejecting ZipSlip,
 * absolute paths, symlinks, hardlinks, and special entries BEFORE extraction), extract into
 * `targetRoot`, and run a strict post-extraction tree audit.
 *
 * @param {string} archivePath
 * @param {string} targetRoot
 * @param {{ gzip?: boolean, label?: string, maxFiles?: number, maxBytes?: number }} [opts]
 * @returns {Promise<{ extractedFiles: string[], totalBytes: number }>}
 */
async function auditAndExtractTarSafe(archivePath, targetRoot, opts = {}) {
  const gzip = Boolean(opts.gzip);
  const label = opts.label ?? (gzip ? 'tar.gz' : 'tar');
  const maxFiles = opts.maxFiles ?? MAX_ARCHIVE_FILES;
  const maxBytes = opts.maxBytes ?? MAX_ARCHIVE_BYTES;

  const tarCmd = process.platform === 'win32'
    ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar';

  const listFlag = gzip ? '-tzf' : '-tf';
  const verboseFlag = gzip ? '-tzvf' : '-tvf';
  const extractFlag = gzip ? '-xzf' : '-xf';

  const listRes = spawnSync(tarCmd, [listFlag, archivePath], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (listRes.status !== 0) {
    throw new Error(`无法读取 ${label} 归档清单：${(listRes.stderr || '').trim() || `exit ${listRes.status}`}`);
  }
  const lines = listRes.stdout.split(/\r?\n/).filter(Boolean);
  if (lines.length > maxFiles) {
    throw new Error(`${label} 归档条目数超限：${lines.length}`);
  }
  for (const line of lines) {
    const clean = line.replace(/^\.\//, '');
    if (!clean || clean === '.') continue;
    assertSafeRelativeEntry(clean, `${label} 条目路径`);
  }

  const verboseRes = spawnSync(tarCmd, [verboseFlag, archivePath], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (verboseRes.status !== 0) {
    throw new Error(`无法审计 ${label} 归档条目类型：${(verboseRes.stderr || '').trim() || `exit ${verboseRes.status}`}`);
  }
  const detailLines = verboseRes.stdout.split(/\r?\n/).filter(Boolean);
  if (detailLines.length !== lines.length) {
    throw new Error(`${label} 归档清单与详单条目数不一致（${lines.length} vs ${detailLines.length}）。`);
  }
  for (let i = 0; i < detailLines.length; i++) {
    const modeChar = detailLines[i][0];
    if (modeChar === 'l') {
      throw new Error(`${label} 归档包含禁止的符号链接条目：${lines[i]}`);
    }
    if (modeChar === 'h') {
      throw new Error(`${label} 归档包含禁止的硬链接条目：${lines[i]}`);
    }
    if (modeChar !== '-' && modeChar !== 'd') {
      throw new Error(`${label} 归档包含不支持的特殊文件类型（${modeChar || '?'}）：${lines[i]}`);
    }
  }

  const extractRes = spawnSync(tarCmd, [extractFlag, archivePath, '-C', targetRoot], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (extractRes.status !== 0) {
    throw new Error(`${label} 解压失败：${(extractRes.stderr || '').trim() || `exit ${extractRes.status}`}`);
  }

  return auditExtractedTree(targetRoot, label, { maxFiles, maxBytes });
}

/**
 * Safely extract a `.tar.gz` archive by pre-auditing all entry paths & types with `tar -tzf`/`-tzvf`
 * (rejecting absolute paths, `..` traversal, symlinks, and hardlinks) and post-verifying zero links inside `extractDir`.
 *
 * @param {string} archivePath
 * @param {string} extractDir
 * @param {{ maxFiles?: number, maxBytes?: number }} [opts]
 * @returns {Promise<{ extractedFiles: string[], totalBytes: number }>}
 */
export async function extractTarGzSafe(archivePath, extractDir, opts = {}) {
  const normArchive = assertAbsolutePath(archivePath, 'tar.gz 归档文件');
  await assertNoLinks(normArchive);
  const targetRoot = assertAbsolutePath(extractDir, '解压目标目录');
  await safeDirectory(targetRoot);
  return auditAndExtractTarSafe(normArchive, targetRoot, {
    gzip: true,
    label: 'tar.gz',
    maxFiles: opts.maxFiles,
    maxBytes: opts.maxBytes,
  });
}

/**
 * Safely extract a `.tar.zst` archive using native `zlib.createZstdDecompress()` (Node >= 22.15)
 * with zero dependency on external `zstd` CLI, streaming into an isolated temporary `.tar`
 * with byte-ceiling enforcement, pre-auditing all entry paths & types via `tar -tf`/`-tvf`,
 * and post-verifying zero symlinks/hardlinks/escapes inside `extractDir`.
 *
 * @param {string} archivePath
 * @param {string} extractDir
 * @param {{ maxFiles?: number, maxBytes?: number }} [opts]
 * @returns {Promise<{ extractedFiles: string[], totalBytes: number }>}
 */
export async function extractTarZstSafe(archivePath, extractDir, opts = {}) {
  if (typeof zlib.createZstdDecompress !== 'function') {
    throw new Error('当前 Node.js 运行环境不支持 .tar.zst 组件解压（需要 Node >= 22.15）。');
  }
  const normArchive = assertAbsolutePath(archivePath, 'tar.zst 归档文件');
  await assertNoLinks(normArchive);
  const archiveStat = await fs.lstat(normArchive);
  if (!archiveStat.isFile() || archiveStat.isSymbolicLink() || archiveStat.nlink !== 1) {
    throw new Error('tar.zst 归档必须是独立普通文件。');
  }
  const targetRoot = assertAbsolutePath(extractDir, '解压目标目录');
  await safeDirectory(targetRoot);

  const maxBytes = opts.maxBytes ?? MAX_ARCHIVE_BYTES;
  const maxFiles = opts.maxFiles ?? MAX_ARCHIVE_FILES;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thecode-tar-zst-'));
  const tempTarPath = path.join(tempDir, 'package.tar');

  try {
    let decompressedBytes = 0;
    const sizeGuard = new Transform({
      transform(chunk, _encoding, callback) {
        decompressedBytes += chunk.byteLength;
        if (decompressedBytes > maxBytes) {
          callback(new Error(`tar.zst 解压后 TAR 体积超限（>${maxBytes} 字节）。`));
          return;
        }
        callback(null, chunk);
      },
    });

    await pipeline(
      createReadStream(normArchive),
      zlib.createZstdDecompress(),
      sizeGuard,
      createWriteStream(tempTarPath, { flags: 'wx', mode: 0o600 }),
    );

    return await auditAndExtractTarSafe(tempTarPath, targetRoot, {
      gzip: false,
      label: 'tar.zst',
      maxFiles,
      maxBytes,
    });
  } finally {
    try {
      await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    } catch {
      // Ignore temporary `.tar` cleanup errors so a primary extraction failure is never masked.
    }
  }
}

/**
 * Inspect a single candidate directory for a component's manifest and payload integrity.
 * @param {string} kind
 * @param {string} dir
 * @param {'bundled' | 'shared-cache' | 'custom'} source
 */
async function inspectComponentAtDir(kind, dir, source) {
  const spec = getComponentSpec(kind);
  const baseResult = {
    kind,
    status: 'missing',
    path: dir,
    executablePath: null,
    manifestPath: path.join(dir, spec.manifestFile),
    expectedRevision: spec.revision,
    installedRevision: null,
    sizeBytes: 0,
    sha256: null,
    source,
    reason: null,
  };

  let dirStat;
  try {
    await assertNoLinks(dir);
    dirStat = await fs.lstat(dir);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return baseResult;
    return { ...baseResult, status: 'corrupted', reason: error.message || 'invalid-directory' };
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return { ...baseResult, status: 'corrupted', reason: 'not-directory' };
  }

  const componentManifestPath = path.join(dir, spec.manifestFile);
  const legacyManifestPath = path.join(dir, spec.legacyManifestFile);
  let activeManifestPath = null;
  let isLegacy = false;
  if (existsSync(componentManifestPath)) {
    activeManifestPath = componentManifestPath;
  } else if (existsSync(legacyManifestPath)) {
    activeManifestPath = legacyManifestPath;
    isLegacy = true;
  } else {
    return baseResult;
  }

  let manifest;
  try {
    await assertNoLinks(activeManifestPath);
    const mfStat = await fs.lstat(activeManifestPath);
    if (!mfStat.isFile() || mfStat.isSymbolicLink() || mfStat.nlink > 1) {
      return { ...baseResult, status: 'corrupted', manifestPath: activeManifestPath, reason: 'manifest-not-plain-file' };
    }
    manifest = JSON.parse(await fs.readFile(activeManifestPath, 'utf8'));
  } catch (error) {
    return { ...baseResult, status: 'corrupted', manifestPath: activeManifestPath, reason: `manifest-unreadable: ${error.message}` };
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ...baseResult, status: 'corrupted', manifestPath: activeManifestPath, reason: 'manifest-invalid-json' };
  }

  let installedRevision = null;
  let relativeFile = null;
  let expectedSha256 = null;

  if (!isLegacy) {
    if (manifest.schema !== 1 || manifest.kind !== kind || typeof manifest.file !== 'string' || !manifest.file) {
      return { ...baseResult, status: 'corrupted', manifestPath: activeManifestPath, reason: 'manifest-schema-mismatch' };
    }
    installedRevision = typeof manifest.revision === 'string' ? manifest.revision : null;
    if (installedRevision !== spec.revision) {
      return {
        ...baseResult,
        status: 'corrupted',
        manifestPath: activeManifestPath,
        installedRevision,
        reason: `revision-mismatch: expected ${spec.revision}, got ${installedRevision}`,
      };
    }
    relativeFile = manifest.file;
    expectedSha256 = typeof manifest.sha256 === 'string' ? manifest.sha256 : null;
    if (!expectedSha256 || !SHA256_RE.test(expectedSha256)) {
      return { ...baseResult, status: 'corrupted', manifestPath: activeManifestPath, installedRevision, reason: 'manifest-missing-sha256' };
    }
  } else if (kind === COMPONENT_BROWSER) {
    installedRevision = typeof manifest.revision === 'string' ? manifest.revision : null;
    relativeFile = typeof manifest.executable === 'string' ? manifest.executable : null;
    expectedSha256 = typeof manifest.sha256 === 'string' ? manifest.sha256 : null;
    if (
      manifest.schema !== 1
      || installedRevision !== spec.revision
      || manifest.platform !== process.platform
      || manifest.arch !== process.arch
      || !relativeFile
      || !expectedSha256
      || !SHA256_RE.test(expectedSha256)
    ) {
      return { ...baseResult, status: 'corrupted', manifestPath: activeManifestPath, installedRevision, reason: 'legacy-browser-manifest-mismatch' };
    }
  } else if (kind === COMPONENT_ENGINE) {
    installedRevision = typeof manifest.version === 'string' ? manifest.version : null;
    relativeFile = typeof manifest.entrypoint === 'string' ? manifest.entrypoint : null;
    if (manifest.layoutVersion !== 1 || installedRevision !== spec.revision || !relativeFile) {
      return { ...baseResult, status: 'corrupted', manifestPath: activeManifestPath, installedRevision, reason: 'legacy-engine-manifest-mismatch' };
    }
    const required = spec.requiredFiles[process.platform] ?? [relativeFile];
    for (const rel of required) {
      const target = path.resolve(dir, rel);
      if (!isStrictlyInside(dir, target)) {
        return { ...baseResult, status: 'corrupted', manifestPath: activeManifestPath, installedRevision, reason: `engine-file-escape: ${rel}` };
      }
      try {
        await assertNoLinks(target);
        const st = await fs.lstat(target);
        if (!st.isFile() || st.isSymbolicLink()) {
          return { ...baseResult, status: 'corrupted', manifestPath: activeManifestPath, installedRevision, reason: `engine-file-missing: ${rel}` };
        }
      } catch {
        return { ...baseResult, status: 'corrupted', manifestPath: activeManifestPath, installedRevision, reason: `engine-file-missing: ${rel}` };
      }
    }
  }

  const targetFile = path.resolve(dir, relativeFile);
  if (!isStrictlyInside(dir, targetFile)) {
    return { ...baseResult, status: 'corrupted', manifestPath: activeManifestPath, installedRevision, reason: 'payload-path-escape' };
  }

  if (expectedSha256) {
    const check = await verifyComponentIntegrity(targetFile, expectedSha256);
    if (!check.ok) {
      return {
        ...baseResult,
        status: 'corrupted',
        manifestPath: activeManifestPath,
        executablePath: targetFile,
        installedRevision,
        sizeBytes: check.sizeBytes,
        sha256: check.sha256,
        reason: check.reason,
      };
    }
    return {
      kind,
      status: 'installed',
      path: dir,
      executablePath: targetFile,
      manifestPath: activeManifestPath,
      expectedRevision: spec.revision,
      installedRevision,
      sizeBytes: check.sizeBytes,
      sha256: check.sha256,
      source,
      reason: null,
    };
  }

  try {
    await assertNoLinks(targetFile);
    const st = await fs.lstat(targetFile);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink > 1) {
      return { ...baseResult, status: 'corrupted', manifestPath: activeManifestPath, executablePath: targetFile, installedRevision, reason: 'payload-not-plain-file' };
    }
    return {
      kind,
      status: 'installed',
      path: dir,
      executablePath: targetFile,
      manifestPath: activeManifestPath,
      expectedRevision: spec.revision,
      installedRevision,
      sizeBytes: st.size,
      sha256: null,
      source,
      reason: null,
    };
  } catch (error) {
    return { ...baseResult, status: 'corrupted', manifestPath: activeManifestPath, executablePath: targetFile, installedRevision, reason: error.message || 'payload-missing' };
  }
}

/**
 * Query installation status (`installed` | `missing` | `corrupted`), location,
 * expected revision, and size of an optional heavy component.
 *
 * @param {string} kind
 * @param {{ targetDir?: string, componentsDir?: string, dataRoot?: string, clientRoot?: string, env?: Record<string, string | undefined> }} [opts]
 */
export async function getComponentStatus(kind, opts = {}) {
  getComponentSpec(kind);
  if (opts.targetDir) {
    return inspectComponentAtDir(kind, assertAbsolutePath(opts.targetDir, '组件目标目录'), 'custom');
  }

  if (opts.clientRoot) {
    const client = assertAbsolutePath(opts.clientRoot, '客户端目录');
    const bundledCandidates = kind === COMPONENT_BROWSER
      ? [path.join(resolveUnpackedPath(client), 'tools', 'playwright'), path.join(client, 'tools', 'playwright')]
      : [path.join(resolveUnpackedPath(client), 'engine'), path.join(client, 'engine')];
    const seen = new Set();
    for (const candidate of bundledCandidates) {
      const key = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
      if (seen.has(key)) continue;
      seen.add(key);
      const bundled = await inspectComponentAtDir(kind, candidate, 'bundled');
      if (bundled.status !== 'missing') return bundled;
    }
  }

  const cacheDir = componentDirectory(kind, opts);
  return inspectComponentAtDir(kind, cacheDir, 'shared-cache');
}

/**
 * Normalize various mock/real fetch responses into an async iterable of `Uint8Array` chunks.
 * @param {unknown} response
 * @returns {{ chunks: AsyncIterable<Uint8Array>, totalBytes: number | null, metadata: Record<string, unknown> }}
 */
function normalizeFetchedPayload(response) {
  if (response == null) {
    throw new Error('组件下载源未返回任何内容。');
  }
  if (Buffer.isBuffer(response) || response instanceof Uint8Array) {
    const buf = Buffer.isBuffer(response) ? response : Buffer.from(response.buffer, response.byteOffset, response.byteLength);
    return {
      chunks: (async function* () { yield buf; })(),
      totalBytes: buf.byteLength,
      metadata: {},
    };
  }
  if (typeof response === 'string') {
    const buf = Buffer.from(response, 'utf8');
    return {
      chunks: (async function* () { yield buf; })(),
      totalBytes: buf.byteLength,
      metadata: {},
    };
  }
  if (typeof response === 'object') {
    if ('ok' in response && typeof response.ok === 'boolean') {
      if (!response.ok) {
        throw new Error(`组件下载失败：HTTP ${response.status ?? 'error'}`);
      }
      const lenHeader = typeof response.headers?.get === 'function' ? response.headers.get('content-length') : null;
      const totalBytes = lenHeader && /^\d+$/.test(lenHeader) ? Number.parseInt(lenHeader, 10) : null;
      if (response.body) {
        const iterable = typeof response.body[Symbol.asyncIterator] === 'function'
          ? response.body
          : Readable.fromWeb(response.body);
        return { chunks: iterable, totalBytes, metadata: {} };
      }
      if (typeof response.arrayBuffer === 'function') {
        return {
          chunks: (async function* () { yield Buffer.from(await response.arrayBuffer()); })(),
          totalBytes,
          metadata: {},
        };
      }
    }
    if ('body' in response) {
      const inner = normalizeFetchedPayload(response.body);
      const totalBytes = Number.isFinite(response.totalBytes) ? Number(response.totalBytes) : inner.totalBytes;
      return {
        chunks: inner.chunks,
        totalBytes,
        metadata: {
          ...(response.metadata && typeof response.metadata === 'object' ? response.metadata : {}),
          ...(typeof response.fileName === 'string' ? { fileName: response.fileName } : {}),
        },
      };
    }
    if (typeof response[Symbol.asyncIterator] === 'function') {
      return { chunks: response, totalBytes: null, metadata: {} };
    }
    if (typeof response.getReader === 'function') {
      return { chunks: Readable.fromWeb(response), totalBytes: null, metadata: {} };
    }
  }
  throw new Error('不支持的组件下载响应类型。');
}

/**
 * Safely load and validate an external component checksums JSON file
 * (rejects symlinks, hardlinks, oversized files, and malformed entries).
 *
 * Supported JSON layouts:
 *  - `{ schema: 1, components: { [kind]: { [platformKey]: { sha256, ... } } } }`
 *  - `{ [kind]: { [platformKey]: { sha256, ... } } }`
 *  - `{ [platformKey]: { sha256, ... } }`
 *
 * @param {string} filePath
 * @returns {Promise<Record<string, unknown>>}
 */
export async function loadComponentChecksumsFile(filePath) {
  const absPath = assertAbsolutePath(filePath, '组件校验清单文件');
  await assertNoLinks(absPath);
  const stat = await fs.lstat(absPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new Error('组件校验清单必须是独立普通文件，不能为符号链接或硬链接。');
  }
  if (stat.size > MAX_CHECKSUMS_FILE_BYTES) {
    throw new Error(`组件校验清单文件过大（>${MAX_CHECKSUMS_FILE_BYTES} 字节）。`);
  }
  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(absPath, 'utf8'));
  } catch (error) {
    throw new Error(`组件校验清单 JSON 解析失败：${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('组件校验清单顶层必须是 JSON 对象。');
  }
  if ('schema' in parsed && parsed.schema !== 1) {
    throw new Error(`不支持的组件校验清单 schema 版本：${String(parsed.schema)}`);
  }
  return parsed;
}

/**
 * Extract and validate a platform override record from a checksums manifest object.
 * @param {unknown} manifestObj
 * @param {string} kind
 * @param {string} platformKey
 */
function resolveChecksumOverrideEntry(manifestObj, kind, platformKey) {
  if (!manifestObj || typeof manifestObj !== 'object' || Array.isArray(manifestObj)) return null;
  let candidate = null;
  if (manifestObj.components && typeof manifestObj.components === 'object' && !Array.isArray(manifestObj.components)) {
    const byKind = manifestObj.components[kind];
    if (byKind && typeof byKind === 'object' && !Array.isArray(byKind)) {
      candidate = byKind[platformKey] ?? null;
    }
  } else if (manifestObj[kind] && typeof manifestObj[kind] === 'object' && !Array.isArray(manifestObj[kind])) {
    candidate = manifestObj[kind][platformKey] ?? null;
  } else if (manifestObj[platformKey] && typeof manifestObj[platformKey] === 'object' && !Array.isArray(manifestObj[platformKey])) {
    candidate = manifestObj[platformKey];
  }
  if (!candidate) return null;
  if (typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new Error(`校验清单中 ${kind}/${platformKey} 条目必须是对象。`);
  }
  if (candidate.sha256 !== undefined && candidate.sha256 !== null && (typeof candidate.sha256 !== 'string' || !SHA256_RE.test(candidate.sha256.trim()))) {
    throw new Error(`校验清单中 ${kind}/${platformKey} 的 sha256 格式无效。`);
  }
  if (candidate.executableSha256 !== undefined && candidate.executableSha256 !== null && (typeof candidate.executableSha256 !== 'string' || !SHA256_RE.test(candidate.executableSha256.trim()))) {
    throw new Error(`校验清单中 ${kind}/${platformKey} 的 executableSha256 格式无效。`);
  }
  if (candidate.packageKind !== undefined && !VALID_PACKAGE_KINDS.includes(candidate.packageKind)) {
    throw new Error(`校验清单中 ${kind}/${platformKey} 的 packageKind 无效：${String(candidate.packageKind)}`);
  }
  if (candidate.url !== undefined) {
    let parsedUrl;
    try { parsedUrl = new URL(String(candidate.url)); } catch { throw new Error(`校验清单中 ${kind}/${platformKey} 的 url 无效。`); }
    if (parsedUrl.protocol !== 'https:') throw new Error(`校验清单中 ${kind}/${platformKey} 仅允许 HTTPS URL。`);
  }
  if (candidate.requiredFiles !== undefined) {
    if (!Array.isArray(candidate.requiredFiles) || candidate.requiredFiles.some(item => typeof item !== 'string' || !assertSafeRelativeEntry(item, '校验清单必需文件'))) {
      throw new Error(`校验清单中 ${kind}/${platformKey} 的 requiredFiles 格式无效。`);
    }
  }
  return candidate;
}

/**
 * Safely normalize upstream archive directory layouts inside `payloadDir` BEFORE executable validation:
 *  1. Upstream Playwright zips extract `chrome-win64/...` without `chromium-1247/` prefix -> atomically wrap
 *     matching root directories under `archiveWrapPrefix` inside `payloadDir`.
 *  2. Upstream OpenAI Codex release archives extract a flat binary (e.g. `codex-x86_64-pc-windows-msvc.exe`
 *     or `codex-aarch64-apple-darwin`) -> safely move the matched alias to `relativeExecutable` (`0o755`).
 *
 * Every path operation strictly enforces `isStrictlyInside(payloadDir, ...)` and `assertNoLinks(...)`.
 *
 * @param {string} payloadDir
 * @param {{
 *   relativeExecutable: string,
 *   archiveWrapPrefix?: string | null,
 *   archiveRootDirs?: readonly string[] | null,
 *   archiveExecutableAliases?: readonly string[] | null,
 * }} opts
 */
async function normalizeExtractedLayout(payloadDir, {
  relativeExecutable,
  archiveWrapPrefix = null,
  archiveRootDirs = null,
  archiveExecutableAliases = null,
}) {
  const stagedExecPath = path.resolve(payloadDir, ...relativeExecutable.split('/'));
  if (!isStrictlyInside(payloadDir, stagedExecPath)) {
    throw new Error('目标可执行文件路径逃逸暂存目录。');
  }
  if (existsSync(stagedExecPath)) return;

  // Rule A: Wrap unprefixed upstream root directory under `archiveWrapPrefix` (e.g. `chrome-win64` -> `chromium-1247/chrome-win64`).
  if (typeof archiveWrapPrefix === 'string' && archiveWrapPrefix) {
    const cleanPrefix = assertSafeRelativeEntry(archiveWrapPrefix, '归档包装前缀');
    if (cleanPrefix && relativeExecutable.startsWith(`${cleanPrefix}/`)) {
      const unwrappedRel = relativeExecutable.slice(cleanPrefix.length + 1);
      const unwrappedExecPath = path.resolve(payloadDir, ...unwrappedRel.split('/'));
      if (isStrictlyInside(payloadDir, unwrappedExecPath) && existsSync(unwrappedExecPath)) {
        await assertNoLinks(unwrappedExecPath);
        const unwrappedStat = await fs.lstat(unwrappedExecPath);
        if (unwrappedStat.isFile() && !unwrappedStat.isSymbolicLink() && unwrappedStat.nlink === 1) {
          const topDirFromExec = unwrappedRel.split('/')[0];
          const candidateDirs = new Set([
            ...(Array.isArray(archiveRootDirs) ? archiveRootDirs : []),
            ...(topDirFromExec ? [topDirFromExec] : []),
          ]);
          const prefixDir = path.resolve(payloadDir, ...cleanPrefix.split('/'));
          if (!isStrictlyInside(payloadDir, prefixDir)) {
            throw new Error('归档包装前缀逃逸暂存目录。');
          }
          await fs.mkdir(prefixDir, { recursive: true });
          await assertNoLinks(prefixDir);
          for (const rawDir of candidateDirs) {
            const cleanDir = assertSafeRelativeEntry(rawDir, '归档根目录');
            if (!cleanDir || cleanDir === cleanPrefix) continue;
            const srcPath = path.resolve(payloadDir, ...cleanDir.split('/'));
            const dstPath = path.resolve(prefixDir, ...cleanDir.split('/'));
            if (!isStrictlyInside(payloadDir, srcPath) || !isStrictlyInside(prefixDir, dstPath)) {
              throw new Error(`归档归一化路径越界：${cleanDir}`);
            }
            if (!existsSync(srcPath) || existsSync(dstPath)) continue;
            await assertNoLinks(srcPath);
            const srcStat = await fs.lstat(srcPath);
            if (srcStat.isSymbolicLink()) throw new Error(`归档归一化检测到符号链接：${cleanDir}`);
            await fs.mkdir(path.dirname(dstPath), { recursive: true });
            await fs.rename(srcPath, dstPath);
          }
          if (existsSync(stagedExecPath)) return;
        }
      }
    }
  }

  // Rule B: Relocate flat upstream executable alias (e.g. `codex-x86_64-pc-windows-msvc.exe` -> `bin/codex-app-server.exe`).
  if (Array.isArray(archiveExecutableAliases) && archiveExecutableAliases.length > 0) {
    for (const rawAlias of archiveExecutableAliases) {
      const cleanAlias = assertSafeRelativeEntry(rawAlias, '上游可执行文件别名');
      if (!cleanAlias) continue;
      const aliasPath = path.resolve(payloadDir, ...cleanAlias.split('/'));
      if (!isStrictlyInside(payloadDir, aliasPath)) {
        throw new Error(`上游可执行文件别名路径越界：${rawAlias}`);
      }
      if (!existsSync(aliasPath)) continue;
      await assertNoLinks(aliasPath);
      const st = await fs.lstat(aliasPath);
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) continue;
      const destParent = path.dirname(stagedExecPath);
      if (!isStrictlyInside(payloadDir, destParent) && path.resolve(destParent) !== path.resolve(payloadDir)) {
        throw new Error('目标可执行文件父目录逃逸暂存目录。');
      }
      await fs.mkdir(destParent, { recursive: true });
      await assertNoLinks(destParent);
      await fs.rename(aliasPath, stagedExecPath);
      if (process.platform !== 'win32') {
        await fs.chmod(stagedExecPath, 0o755);
      }
      return;
    }
  }
}

/**
 * Download an optional heavy component into an isolated temporary staging directory,
 * verify its pinned SHA-256 digest (`O_NOFOLLOW`) BEFORE extraction, safely unpack
 * ZIP/TAR.GZ archives against ZipSlip/symlinks (or place verified bare binaries),
 * normalize upstream archive layouts safely, validate the target executable + companion
 * layout, and atomically commit into `destDir`.
 *
 * Pre-flight fails closed BEFORE any network/fetcher request if the pinned SHA-256 digest
 * or `packageKind` is missing or invalid (`code = COMPONENT_CHECKSUM_REQUIRED`).
 * Any error cleans up all temporary artifacts.
 *
 * @param {string} kind
 * @param {{
 *   onProgress?: (event: { phase: 'downloading' | 'verifying' | 'extracting' | 'committing' | 'installed', kind: string, receivedBytes: number, totalBytes: number | null, percent: number | null, path?: string }) => void,
 *   fetcher?: (context: { kind: string, url: string, revision: string, packageKind: string, platform: string, arch: string, signal?: AbortSignal }) => Promise<unknown>,
 *   targetDir?: string,
 *   componentsDir?: string,
 *   dataRoot?: string,
 *   clientRoot?: string,
 *   expectedSha256?: string,
 *   expectedExecutableSha256?: string | null,
 *   checksumManifest?: Record<string, any>,
 *   checksumsFile?: string | null,
 *   ignoreDefaultChecksums?: boolean,
 *   packageKind?: 'binary' | 'archive-zip' | 'archive-tar-gz' | 'archive-tar-zst',
 *   archiveWrapPrefix?: string | null,
 *   archiveRootDirs?: string[],
 *   archiveExecutableAliases?: string[],
 *   url?: string,
 *   fileName?: string,
 *   requiredFiles?: string[],
 *   revision?: string,
 *   metadata?: Record<string, unknown>,
 *   signal?: AbortSignal,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 */
export async function installComponent(kind, options = {}) {
  const spec = getComponentSpec(kind);
  const env = options.env ?? process.env;
  const platformKey = `${process.platform}-${process.arch}`;
  const platformEntry = spec.checksums.platforms[platformKey] ?? null;

  // Priority: options.expectedSha256 -> options.checksumManifest -> options.checksumsFile
  //           -> env.THECODE_COMPONENT_CHECKSUMS_FILE -> bundled default component-checksums.json
  const memOverride = resolveChecksumOverrideEntry(options.checksumManifest, kind, platformKey);
  const explicitFilePath = typeof options.checksumsFile === 'string' && options.checksumsFile.trim()
    ? options.checksumsFile.trim()
    : null;
  const envFilePath = typeof env.THECODE_COMPONENT_CHECKSUMS_FILE === 'string' && env.THECODE_COMPONENT_CHECKSUMS_FILE.trim()
    ? env.THECODE_COMPONENT_CHECKSUMS_FILE.trim()
    : null;
  const skipDefaultChecksums = options.checksumsFile === null || options.ignoreDefaultChecksums === true;
  const defaultFilePath = !skipDefaultChecksums
    ? resolveDefaultChecksumsFile(options.clientRoot ?? DEFAULT_CLIENT_ROOT)
    : null;

  const explicitFileOverride = explicitFilePath
    ? resolveChecksumOverrideEntry(await loadComponentChecksumsFile(explicitFilePath), kind, platformKey)
    : null;
  const envFileOverride = envFilePath && envFilePath !== explicitFilePath
    ? resolveChecksumOverrideEntry(await loadComponentChecksumsFile(envFilePath), kind, platformKey)
    : null;
  const defaultOverride = defaultFilePath && defaultFilePath !== explicitFilePath && defaultFilePath !== envFilePath
    ? resolveChecksumOverrideEntry(await loadComponentChecksumsFile(defaultFilePath), kind, platformKey)
    : null;

  const explicitOverride = (envFileOverride || explicitFileOverride || memOverride)
    ? { ...(envFileOverride ?? {}), ...(explicitFileOverride ?? {}), ...(memOverride ?? {}) }
    : null;
  const manifestOverride = (defaultOverride || explicitOverride)
    ? { ...(defaultOverride ?? {}), ...(explicitOverride ?? {}) }
    : null;

  const pickOwnField = (sources, field) => {
    for (const src of sources) {
      if (src && Object.hasOwn(src, field) && src[field] !== undefined) {
        return { found: true, value: src[field] };
      }
    }
    return { found: false, value: null };
  };

  const effectiveRevision = options.revision ?? spec.revision;
  const downloadUrl = options.url ?? explicitOverride?.url ?? defaultOverride?.url ?? platformEntry?.url ?? '';

  // Pre-flight 1: Determine & validate packageKind BEFORE any download.
  const inferredKind = options.packageKind
    ?? explicitOverride?.packageKind
    ?? (options.fetcher && options.fileName && !/\.(?:zip|tar\.gz|tgz|tar\.zst|tzst)$/i.test(options.fileName)
      ? 'binary'
      : (defaultOverride?.packageKind ?? platformEntry?.packageKind ?? 'binary'));
  if (!VALID_PACKAGE_KINDS.includes(inferredKind)) {
    throw new Error(`不支持的组件包格式 packageKind=${String(inferredKind)}（仅支持 ${VALID_PACKAGE_KINDS.join(', ')}）。`);
  }

  // Pre-flight 2: Require pinned 64-char SHA-256 BEFORE initiating any fetch (never fabricate or blindly download unverified artifacts).
  let expectedSha256 = null;
  let shaFromExplicitSource = false;
  if (options.expectedSha256 !== undefined) {
    expectedSha256 = options.expectedSha256;
    shaFromExplicitSource = true;
  } else {
    const explicitSha = pickOwnField([memOverride, explicitFileOverride, envFileOverride], 'sha256');
    if (explicitSha.found) {
      expectedSha256 = explicitSha.value;
      shaFromExplicitSource = true;
    } else {
      const defaultSha = pickOwnField([defaultOverride, platformEntry], 'sha256');
      expectedSha256 = defaultSha.value;
      shaFromExplicitSource = false;
    }
  }
  if (typeof expectedSha256 !== 'string' || !SHA256_RE.test(expectedSha256.trim())) {
    const err = new Error(
      `组件 ${kind}（${platformKey}）缺少预先固定的 64 位 SHA-256 校验摘要，已在下载前拒绝请求。请通过 options.expectedSha256、options.checksumManifest、options.checksumsFile 或环境变量 THECODE_COMPONENT_CHECKSUMS_FILE 提供已核验的发布校验清单。`,
    );
    err.code = ERROR_COMPONENT_CHECKSUM_REQUIRED;
    throw err;
  }
  const pinnedArchiveOrBinarySha = expectedSha256.trim().toLowerCase();

  // Optional pinned executable SHA-256 for archive extractions (applied from explicit overrides or bundled default when using default checksum).
  const usingOfficialDefaultUrl = !options.url && !options.fetcher;
  let expectedExecSha = null;
  if (options.expectedExecutableSha256 !== undefined) {
    expectedExecSha = options.expectedExecutableSha256;
  } else {
    const explicitExecSha = pickOwnField([memOverride, explicitFileOverride, envFileOverride], 'executableSha256');
    if (explicitExecSha.found) {
      expectedExecSha = explicitExecSha.value;
    } else if (!shaFromExplicitSource) {
      expectedExecSha = defaultOverride?.executableSha256 ?? (usingOfficialDefaultUrl ? (platformEntry?.executableSha256 ?? null) : null);
    }
  }
  if (expectedExecSha !== null && (typeof expectedExecSha !== 'string' || !SHA256_RE.test(expectedExecSha.trim()))) {
    throw new Error(`组件 ${kind} 的 executableSha256 摘要格式无效。`);
  }

  if (!options.fetcher) {
    let parsed;
    try { parsed = new URL(downloadUrl); } catch { throw new Error(`组件 ${kind} 缺少有效的 HTTPS 下载地址。`); }
    if (parsed.protocol !== 'https:') throw new Error('组件下载仅允许 HTTPS 来源。');
  }

  const relativeExecutable = assertSafeRelativeEntry(
    options.fileName ?? manifestOverride?.executable ?? platformEntry?.executable ?? spec.defaultFiles[process.platform] ?? `${kind}.bin`,
    '组件可执行文件名',
  );
  if (!relativeExecutable) {
    throw new Error(`组件 ${kind} 缺少目标可执行文件相对路径。`);
  }

  const destDir = componentDirectory(kind, {
    targetDir: options.targetDir,
    componentsDir: options.componentsDir,
    dataRoot: options.dataRoot,
    env: options.env,
  });
  const parentDir = path.dirname(destDir);
  await safeDirectory(parentDir);

  const stageName = `.installing-${kind}-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const stageRoot = path.join(parentDir, stageName);
  const payloadDir = path.join(stageRoot, 'payload');
  await fs.mkdir(payloadDir, { recursive: true, mode: 0o700 });

  const emit = payload => {
    if (typeof options.onProgress === 'function') {
      options.onProgress({ kind, ...payload });
    }
  };

  let backupDir = null;
  let committed = false;

  try {
    const rawResponse = options.fetcher
      ? await options.fetcher({
          kind,
          url: downloadUrl,
          revision: effectiveRevision,
          packageKind: inferredKind,
          platform: process.platform,
          arch: process.arch,
          signal: options.signal,
        })
      : await fetch(downloadUrl, { redirect: 'follow', signal: options.signal });

    const { chunks, totalBytes } = normalizeFetchedPayload(rawResponse);

    // Download to isolated file (either directly into payloadDir for `binary`, or outside payloadDir for archives).
    const archiveName = inferredKind === 'archive-zip'
      ? 'artifact.zip'
      : inferredKind === 'archive-tar-zst'
        ? 'artifact.tar.zst'
        : 'artifact.tar.gz';
    const downloadedPath = inferredKind === 'binary'
      ? path.resolve(payloadDir, ...relativeExecutable.split('/'))
      : path.join(stageRoot, archiveName);
    if (inferredKind === 'binary' && !isStrictlyInside(payloadDir, downloadedPath)) {
      throw new Error('组件文件路径逃逸暂存目录。');
    }
    await fs.mkdir(path.dirname(downloadedPath), { recursive: true });

    const handle = await fs.open(downloadedPath, 'wx', 0o755);
    let receivedBytes = 0;
    try {
      for await (const rawChunk of chunks) {
        if (options.signal?.aborted) {
          throw new Error('组件下载已取消。');
        }
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (chunk.byteLength === 0) continue;
        let written = 0;
        while (written < chunk.byteLength) {
          const res = await handle.write(chunk, written, chunk.byteLength - written);
          if (res.bytesWritten <= 0) throw new Error('组件写入临时文件中断。');
          written += res.bytesWritten;
        }
        receivedBytes += chunk.byteLength;
        const percent = totalBytes && totalBytes > 0
          ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100))
          : null;
        emit({ phase: 'downloading', receivedBytes, totalBytes, percent });
      }
      await handle.sync();
    } finally {
      await handle.close();
    }

    emit({ phase: 'verifying', receivedBytes, totalBytes: totalBytes ?? receivedBytes, percent: 100 });
    const artifactIntegrity = await verifyComponentIntegrity(downloadedPath, pinnedArchiveOrBinarySha);
    if (!artifactIntegrity.ok) {
      throw new Error(`组件 ${kind} SHA-256 完整性校验失败：${artifactIntegrity.reason}`);
    }

    let finalExecutableSha256 = artifactIntegrity.sha256;
    let finalExecutableSize = artifactIntegrity.sizeBytes;
    let extractedFilesCount = 1;

    if (inferredKind !== 'binary') {
      emit({ phase: 'extracting', receivedBytes, totalBytes: artifactIntegrity.sizeBytes, percent: 100 });
      const extracted = inferredKind === 'archive-zip'
        ? await extractZipSafe(downloadedPath, payloadDir)
        : inferredKind === 'archive-tar-zst'
          ? await extractTarZstSafe(downloadedPath, payloadDir)
          : await extractTarGzSafe(downloadedPath, payloadDir);
      extractedFilesCount = extracted.extractedFiles.length;

      // Normalize upstream archive layout (e.g. unprefixed Playwright chrome-win64/ or flat Codex binary alias).
      await normalizeExtractedLayout(payloadDir, {
        relativeExecutable,
        archiveWrapPrefix: options.archiveWrapPrefix !== undefined
          ? options.archiveWrapPrefix
          : (manifestOverride?.archiveWrapPrefix ?? platformEntry?.archiveWrapPrefix ?? null),
        archiveRootDirs: options.archiveRootDirs ?? manifestOverride?.archiveRootDirs ?? platformEntry?.archiveRootDirs ?? null,
        archiveExecutableAliases: options.archiveExecutableAliases ?? manifestOverride?.archiveExecutableAliases ?? platformEntry?.archiveExecutableAliases ?? null,
      });

      // Verify target executable & any required companion files exist inside extracted tree.
      const stagedExecPath = path.resolve(payloadDir, ...relativeExecutable.split('/'));
      if (!isStrictlyInside(payloadDir, stagedExecPath)) {
        throw new Error('解包后目标可执行文件路径逃逸。');
      }
      const requiredList = Array.isArray(options.requiredFiles)
        ? options.requiredFiles
        : Array.isArray(explicitOverride?.requiredFiles)
          ? explicitOverride.requiredFiles
          : (!shaFromExplicitSource && Array.isArray(defaultOverride?.requiredFiles ?? platformEntry?.requiredFiles)
            ? (defaultOverride?.requiredFiles ?? platformEntry?.requiredFiles)
            : []);
      for (const relReq of [relativeExecutable, ...requiredList]) {
        const cleanReq = assertSafeRelativeEntry(relReq, '组件必需配套文件');
        const reqPath = path.resolve(payloadDir, ...cleanReq.split('/'));
        if (!isStrictlyInside(payloadDir, reqPath)) {
          throw new Error(`组件必需文件路径逃逸：${relReq}`);
        }
        await assertNoLinks(reqPath);
        const st = await fs.lstat(reqPath).catch(() => null);
        if (!st || !st.isFile() || st.isSymbolicLink() || st.nlink !== 1) {
          throw new Error(`归档解包后缺少必需文件：${cleanReq}`);
        }
      }

      if (expectedExecSha) {
        const execCheck = await verifyComponentIntegrity(stagedExecPath, expectedExecSha);
        if (!execCheck.ok) {
          throw new Error(`解包后主程序 SHA-256 校验失败：${execCheck.reason}`);
        }
        finalExecutableSha256 = execCheck.sha256;
        finalExecutableSize = execCheck.sizeBytes;
      } else {
        const hashed = await hashRegularFileSafe(stagedExecPath);
        finalExecutableSha256 = hashed.sha256;
        finalExecutableSize = hashed.sizeBytes;
      }
    }

    const manifestPayload = {
      schema: 1,
      kind,
      packageKind: inferredKind,
      revision: effectiveRevision,
      platform: process.platform,
      arch: process.arch,
      file: relativeExecutable,
      sha256: finalExecutableSha256,
      archiveSha256: inferredKind === 'binary' ? null : artifactIntegrity.sha256,
      sizeBytes: finalExecutableSize,
      extractedFiles: extractedFilesCount,
      installedAt: new Date().toISOString(),
      ...(options.metadata && typeof options.metadata === 'object' ? { metadata: options.metadata } : {}),
    };
    const stagedManifest = path.join(payloadDir, spec.manifestFile);
    await fs.writeFile(stagedManifest, `${JSON.stringify(manifestPayload, null, 2)}\n`, { flag: 'wx', mode: 0o600 });

    emit({ phase: 'committing', receivedBytes, totalBytes: finalExecutableSize, percent: 100 });

    let destExists = false;
    try {
      await assertNoLinks(destDir);
      await fs.lstat(destDir);
      destExists = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    if (destExists) {
      backupDir = path.join(parentDir, `.replacing-${kind}-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`);
      await fs.rename(destDir, backupDir);
    }

    try {
      await fs.rename(payloadDir, destDir);
      committed = true;
    } catch (renameErr) {
      if (backupDir) {
        await fs.rename(backupDir, destDir).catch(() => {});
        backupDir = null;
      }
      throw renameErr;
    }

    if (backupDir) {
      await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      backupDir = null;
    }

    const finalPayload = path.resolve(destDir, ...relativeExecutable.split('/'));
    const finalManifest = path.join(destDir, spec.manifestFile);
    emit({ phase: 'installed', receivedBytes: finalExecutableSize, totalBytes: finalExecutableSize, percent: 100, path: destDir });

    return {
      kind,
      packageKind: inferredKind,
      status: 'installed',
      path: destDir,
      executablePath: finalPayload,
      manifestPath: finalManifest,
      expectedRevision: spec.revision,
      installedRevision: effectiveRevision,
      sizeBytes: finalExecutableSize,
      sha256: finalExecutableSha256,
      archiveSha256: inferredKind === 'binary' ? null : artifactIntegrity.sha256,
      extractedFiles: extractedFilesCount,
    };
  } finally {
    // Always remove the entire outer stageRoot (archive download + unused staging dir).
    await fs.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
    if (backupDir) {
      await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
    if (!committed) {
      // Defensive guarantee: destination never receives partial artifacts on failure.
    }
  }
}

/**
 * Parse a `v24.16.0` style Node version string into `{ raw, major }`.
 * @param {string} output
 * @returns {{ raw: string, major: number } | null}
 */
function parseNodeVersion(output) {
  const match = /^v(\d+)\.(\d+)\.(\d+)/.exec(String(output ?? '').trim());
  if (!match) return null;
  return { raw: match[0], major: Number.parseInt(match[1], 10) };
}

/**
 * Probe a candidate Node binary for version compatibility (`>= MIN_SYSTEM_NODE_MAJOR`).
 * @param {string} candidate
 * @returns {{ command: string, version: string, major: number } | null}
 */
function defaultProbeNode(candidate) {
  if (!candidate || !path.isAbsolute(candidate) || !existsSync(candidate)) return null;
  try {
    const res = spawnSync(candidate, ['-v'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      maxBuffer: 4096,
      env: {
        SYSTEMROOT: process.env.SYSTEMROOT || 'C:\\Windows',
        PATH: path.dirname(candidate),
      },
    });
    if (res.status !== 0) return null;
    const parsed = parseNodeVersion(res.stdout);
    if (!parsed || parsed.major < MIN_SYSTEM_NODE_MAJOR) return null;
    return { command: candidate, version: parsed.raw, major: parsed.major };
  } catch {
    return null;
  }
}

/**
 * Collect safe system Node binary candidates across Windows / macOS / Linux.
 * @param {{ env?: Record<string, string | undefined>, platform?: string }} [opts]
 * @returns {string[]}
 */
function systemNodeCandidates({ env = process.env, platform = process.platform } = {}) {
  const exeName = platform === 'win32' ? 'node.exe' : 'node';
  const candidates = [];
  const seen = new Set();
  const add = file => {
    if (!file || !path.isAbsolute(file)) return;
    const norm = path.normalize(file);
    const key = platform === 'win32' ? norm.toLowerCase() : norm;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(norm);
  };

  const pathEnv = env.PATH || env.Path || '';
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    if (path.isAbsolute(dir)) add(path.join(dir, exeName));
  }
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    add(path.join(pf, 'nodejs', 'node.exe'));
  } else {
    add('/opt/homebrew/bin/node');
    add('/usr/local/bin/node');
    add('/usr/bin/node');
  }
  return candidates;
}

/**
 * Check whether an absolute path points to an independent ordinary file without symlinks.
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
async function isPlainExecutableFile(filePath) {
  try {
    await assertNoLinks(filePath);
    const stat = await fs.lstat(filePath);
    return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1;
  } catch {
    return false;
  }
}

/**
 * Resolve the cross-platform Node runtime used for foundation and helper tools:
 *  1. Bundled private `tools/bin/node(.exe)` (if shipped and plain file)
 *  2. If `clientRoot` lives inside an Electron `.asar` archive, prefer `process.execPath`
 *     with `ELECTRON_RUN_AS_NODE=1` so the child process can read modules directly from `app.asar`
 *  3. Compatible system Node (`>= 20`)
 *  4. Fallback to `process.execPath` (marking `runAsNode: true` + `ELECTRON_RUN_AS_NODE=1` when Electron)
 *
 * @param {string} clientRoot
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   execPath?: string,
 *   isElectron?: boolean,
 *   probeSystemNode?: (candidate: string) => { command: string, version: string, major: number } | null,
 *   systemCandidates?: string[],
 *   skipSystemProbe?: boolean,
 * }} [opts]
 * @returns {Promise<{ command: string, env: Record<string, string>, source: 'bundled' | 'system' | 'electron-as-node' | 'current-node', version: string | null, runAsNode: boolean }>}
 */
export async function resolveManagedNodeRuntime(clientRoot, opts = {}) {
  const client = assertAbsolutePath(clientRoot, '客户端目录');
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const execPath = assertAbsolutePath(opts.execPath ?? process.execPath, '当前可执行程序');
  const isElectron = opts.isElectron ?? (Boolean(process.versions?.electron) || !/^node(?:\.exe)?$/i.test(path.basename(execPath)));
  const exeName = platform === 'win32' ? 'node.exe' : 'node';
  const insideAsar = /(?:^|[\\/])app\.asar(?:$|[\\/])/i.test(client);

  // 1. Check bundled private tools/bin/node(.exe) (both direct and unpacked sibling).
  const bundledCandidates = [
    path.join(resolveUnpackedPath(client), 'tools', 'bin', exeName),
    path.join(client, 'tools', 'bin', exeName),
  ];
  for (const candidate of bundledCandidates) {
    if (/(?:^|[\\/])app\.asar(?:$|[\\/])/i.test(candidate)) continue;
    if (await isPlainExecutableFile(candidate)) {
      return {
        command: candidate,
        env: {},
        source: 'bundled',
        version: null,
        runAsNode: false,
      };
    }
  }

  // 2. When executing scripts packed inside `app.asar`, external system Node cannot
  // traverse `.asar` virtual paths; Electron itself with ELECTRON_RUN_AS_NODE=1 can.
  if (insideAsar && isElectron) {
    return {
      command: execPath,
      env: { ELECTRON_RUN_AS_NODE: '1' },
      source: 'electron-as-node',
      version: process.version ?? null,
      runAsNode: true,
    };
  }

  // 3. Probe compatible system Node >= 20.
  if (!opts.skipSystemProbe) {
    const probe = opts.probeSystemNode ?? defaultProbeNode;
    const candidates = opts.systemCandidates ?? systemNodeCandidates({ env, platform });
    for (const candidate of candidates) {
      const probed = probe(candidate);
      if (probed && probed.major >= MIN_SYSTEM_NODE_MAJOR) {
        const realPath = await fs.realpath(probed.command).catch(() => probed.command);
        if (await isPlainExecutableFile(realPath)) {
          return {
            command: realPath,
            env: {},
            source: 'system',
            version: probed.version,
            runAsNode: false,
          };
        }
      }
    }
  }

  // 4. Universal fallback: Electron binary with ELECTRON_RUN_AS_NODE=1, or current Node directly.
  if (isElectron) {
    return {
      command: execPath,
      env: { ELECTRON_RUN_AS_NODE: '1' },
      source: 'electron-as-node',
      version: process.version ?? null,
      runAsNode: true,
    };
  }
  return {
    command: execPath,
    env: {},
    source: 'current-node',
    version: process.version ?? null,
    runAsNode: false,
  };
}

/**
 * Build a validated stdio MCP `{ command, args }` launch tuple that honors `nodeRuntime.runAsNode`
 * even when the upstream MCP config schema (`config.toml` / `mcp-store.mjs`) only serializes
 * `command` + `args` without a custom `env` map:
 *  - Normal Node (`!runAsNode`): `[scriptPath, ...scriptArgs]` directly under `nodeRuntime.command`.
 *  - POSIX Electron (`runAsNode` on macOS/Linux with `/usr/bin/env`): `/usr/bin/env ELECTRON_RUN_AS_NODE=1 <electron> <script> ...`.
 *  - Windows Electron (`runAsNode`): `<TheCode.exe> --thecode-run-as-node <script> ...` (intercepted
 *    at the top of `desktop/main.mjs` before any GUI window or lock, re-execing with `ELECTRON_RUN_AS_NODE=1`).
 *
 * @param {{ command: string, env?: Record<string, string>, runAsNode?: boolean }} nodeRuntime
 * @param {{ clientRoot: string, scriptPath: string, scriptArgs?: string[], platform?: string, envBinPath?: string }} opts
 * @returns {{ command: string, args: string[], runAsNode: boolean }}
 */
export function buildManagedMcpLaunch(nodeRuntime, {
  clientRoot,
  scriptPath,
  scriptArgs = [],
  platform = process.platform,
  envBinPath = '/usr/bin/env',
}) {
  const command = assertAbsolutePath(nodeRuntime.command, 'Node 运行时');
  const script = assertAbsolutePath(scriptPath, 'MCP 脚本路径');
  if (!nodeRuntime.runAsNode) {
    return { command, args: [script, ...scriptArgs], runAsNode: false };
  }

  if (platform !== 'win32' && envBinPath && existsSync(envBinPath)) {
    return {
      command: envBinPath,
      args: ['ELECTRON_RUN_AS_NODE=1', command, script, ...scriptArgs],
      runAsNode: true,
    };
  }

  const execDir = path.dirname(command);
  const hasPackagedApp = existsSync(path.join(execDir, 'resources', 'app.asar'))
    || existsSync(path.join(execDir, 'resources', 'app'));
  const needsClientRootArg = !hasPackagedApp && /^electron(?:\.exe)?$/i.test(path.basename(command));
  const prefixArgs = needsClientRootArg
    ? [assertAbsolutePath(clientRoot, '客户端目录'), RUN_AS_NODE_FLAG]
    : [RUN_AS_NODE_FLAG];

  return {
    command,
    args: [...prefixArgs, script, ...scriptArgs],
    runAsNode: true,
  };
}
