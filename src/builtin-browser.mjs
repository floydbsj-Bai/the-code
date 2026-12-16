/**
 * Isolated built-in Chromium MCP launcher and fast streaming binary integrity verifier.
 *
 * Uses FD-bound `O_NOFOLLOW` streaming SHA-256 (`handle.createReadStream` -> `createHash('sha256')`)
 * paired with a generation-guarded, single-flight `(path + dev + ino + size + mtimeNs + ctimeNs)`
 * verification cache (skipping `ino === 0n` or recently modified <2s files), and fails closed by
 * throwing immediately if any post-hash integrity/link/stat re-check detects tampering.
 */
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { assertNoLinks, safeDirectory } from './profile-store.mjs';
import { COMPONENT_BROWSER, buildManagedMcpLaunch, componentDirectory } from './component-installer.mjs';

export const BROWSER_MCP_ID = 'mc-62726f7773657230';
export const BROWSER_MCP_VERSION = '0.0.83';
export const PLAYWRIGHT_VERSION = '1.64.0-alpha-1790635538000';
export const BROWSER_REVISION = '1247';

const HASH_STREAM_HIGH_WATER_MARK = 256 * 1024;
const VERIFICATION_CACHE_MAX_ENTRIES = 64;
const RECENT_MTIME_GUARD_NS = 2_000_000_000n;

/**
 * @type {Map<string, {
 *   key: string,
 *   dev: bigint,
 *   ino: bigint,
 *   size: bigint,
 *   mtimeNs: bigint,
 *   ctimeNs: bigint,
 *   sha256: string,
 * }>}
 */
const verificationCache = new Map();
/** @type {Map<string, Promise<string>>} */
const inFlightVerifications = new Map();
let cacheGeneration = 0;
let verificationCacheHits = 0;
let verificationCacheMisses = 0;

/**
 * Normalize a file path into a platform-canonical cache key.
 * @param {string} filePath
 * @returns {string}
 */
function cacheKeyFor(filePath) {
  const normalized = path.normalize(filePath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Check whether two `BigIntStats` snapshots represent the exact same unchanged independent regular file.
 * @param {import('node:fs').BigIntStats} expected
 * @param {import('node:fs').BigIntStats | null} actual
 * @returns {boolean}
 */
function sameRegularFileSnapshot(expected, actual) {
  return Boolean(
    actual
    && actual.isFile()
    && !actual.isSymbolicLink()
    && actual.nlink === 1n
    && actual.dev === expected.dev
    && actual.ino === expected.ino
    && actual.size === expected.size
    && actual.mtimeNs === expected.mtimeNs
    && actual.ctimeNs === expected.ctimeNs,
  );
}

/**
 * Determine whether a file stat snapshot is safe to memoize in the verification cache
 * (requires non-zero inode and mtime at least 2s in the past to avoid coarse-timestamp races).
 * @param {import('node:fs').BigIntStats} st
 * @returns {boolean}
 */
function isStatCacheable(st) {
  if (st.ino === 0n) return false;
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  return (nowNs - st.mtimeNs) >= RECENT_MTIME_GUARD_NS;
}

/**
 * Clear the in-memory browser executable verification cache, bump generation, and reset hit/miss counters.
 */
export function clearBrowserVerificationCache() {
  cacheGeneration++;
  verificationCache.clear();
  inFlightVerifications.clear();
  verificationCacheHits = 0;
  verificationCacheMisses = 0;
}

/**
 * Inspect browser executable verification cache telemetry.
 * @returns {{ size: number, hits: number, misses: number, generation: number }}
 */
export function getBrowserVerificationCacheStats() {
  return {
    size: verificationCache.size,
    hits: verificationCacheHits,
    misses: verificationCacheMisses,
    generation: cacheGeneration,
  };
}

/**
 * Stream SHA-256 directly from an already-opened `FileHandle` without closing it.
 * @param {import('node:fs/promises').FileHandle} handle
 * @returns {Promise<string>}
 */
function hashHandleStreaming(handle) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = handle.createReadStream({
      start: 0,
      highWaterMark: HASH_STREAM_HIGH_WATER_MARK,
      autoClose: false,
    });
    stream.on('data', chunk => {
      hash.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => {
      resolve(hash.digest('hex'));
    });
  });
}

/**
 * Compute SHA-256 hex digest of a file using `O_NOFOLLOW` FD-bound bounded streaming chunks
 * (never buffers the full binary in RAM).
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export async function hashFileStreaming(filePath) {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await fs.open(filePath, openFlags);
  try {
    return await hashHandleStreaming(handle);
  } finally {
    await handle.close();
  }
}

/**
 * Verify a file's SHA-256 using the generation-guarded `(key + dev + ino + size + mtimeNs + ctimeNs)`
 * cache and single-flight deduplication, falling back to FD-bound `O_NOFOLLOW` streaming SHA-256.
 * Fails closed by throwing immediately if any pre- or post-hash stat/link check detects tampering.
 *
 * @param {string} executablePath
 * @param {import('node:fs').BigIntStats | import('node:fs').Stats} [statInfo]
 * @returns {Promise<{ sha256: string, cached: boolean }>}
 */
export async function verifyExecutableHashCached(executablePath, statInfo) {
  const gen = cacheGeneration;
  const key = cacheKeyFor(executablePath);
  /** @type {import('node:fs').BigIntStats} */
  const st = statInfo && typeof statInfo.mtimeNs === 'bigint'
    ? statInfo
    : await fs.lstat(executablePath, { bigint: true });

  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n) {
    if (gen === cacheGeneration) verificationCache.delete(key);
    throw new Error('私有 Chromium 必须是本应用的独立普通文件。');
  }

  const cached = verificationCache.get(key);
  if (
    cached
    && st.ino !== 0n
    && cached.key === key
    && cached.dev === st.dev
    && cached.ino === st.ino
    && cached.size === st.size
    && cached.mtimeNs === st.mtimeNs
    && cached.ctimeNs === st.ctimeNs
  ) {
    verificationCacheHits++;
    return { sha256: cached.sha256, cached: true };
  }

  const flightKey = `${gen}:${key}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  const existingFlight = inFlightVerifications.get(flightKey);
  if (existingFlight) {
    const sha256 = await existingFlight;
    return { sha256, cached: false };
  }

  verificationCacheMisses++;
  const flight = (async () => {
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    let handle;
    try {
      handle = await fs.open(executablePath, openFlags);
    } catch {
      if (gen === cacheGeneration) verificationCache.delete(key);
      throw new Error('私有 Chromium 无法安全打开，请保留现场重新准备。');
    }
    try {
      const fdBefore = await handle.stat({ bigint: true });
      if (!sameRegularFileSnapshot(st, fdBefore)) {
        if (gen === cacheGeneration) verificationCache.delete(key);
        throw new Error('私有 Chromium 在校验期间发生变化或被替换，请保留现场重新准备。');
      }

      const sha256 = await hashHandleStreaming(handle);

      // Fail-closed post-hash verification on BOTH the open FD and filesystem path
      const fdAfter = await handle.stat({ bigint: true });
      await assertNoLinks(executablePath);
      const pathAfter = await fs.lstat(executablePath, { bigint: true }).catch(() => null);
      if (!sameRegularFileSnapshot(st, fdAfter) || !sameRegularFileSnapshot(st, pathAfter)) {
        if (gen === cacheGeneration) verificationCache.delete(key);
        throw new Error('私有 Chromium 在校验期间发生变化或被替换，请保留现场重新准备。');
      }

      if (gen === cacheGeneration && isStatCacheable(st)) {
        if (verificationCache.size >= VERIFICATION_CACHE_MAX_ENTRIES && !verificationCache.has(key)) {
          const oldestKey = verificationCache.keys().next().value;
          if (oldestKey !== undefined) verificationCache.delete(oldestKey);
        }
        verificationCache.set(key, {
          key,
          dev: st.dev,
          ino: st.ino,
          size: st.size,
          mtimeNs: st.mtimeNs,
          ctimeNs: st.ctimeNs,
          sha256,
        });
      }
      return sha256;
    } finally {
      await handle.close();
    }
  })().finally(() => {
    if (inFlightVerifications.get(flightKey) === flight) {
      inFlightVerifications.delete(flightKey);
    }
  });

  inFlightVerifications.set(flightKey, flight);
  const sha256 = await flight;
  return { sha256, cached: false };
}

function absolute(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f]/.test(value)) throw new Error(`${label}必须是绝对路径。`);
  return path.normalize(value);
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

export function browserPaths(clientRoot, profileRoot, opts = {}) {
  const client = absolute(clientRoot, '客户端目录');
  const profile = absolute(profileRoot, '浏览器配置目录');
  const cache = opts.cacheDir ? absolute(opts.cacheDir, '浏览器缓存目录') : path.join(client, 'tools', 'playwright');
  const runtime = path.join(profile, 'browser-runtime');
  const mcpRoot = opts.mcpRoot ? absolute(opts.mcpRoot, '浏览器依赖目录') : client;
  return {
    clientRoot: client, profileRoot: profile, cache, runtime, mcpRoot,
    manifest: path.join(cache, 'bai-browser.json'),
    componentManifest: path.join(cache, 'component.json'),
    artifacts: path.join(profile, 'browser-artifacts'),
    home: path.join(runtime, 'home'), temp: path.join(runtime, 'temp'),
    cli: path.join(mcpRoot, 'node_modules', '@playwright', 'mcp', 'cli.js'),
    wrapper: path.join(client, 'src', 'builtin-browser.mjs'),
  };
}

// Use a new environment: no relay/MCP keys, browser attachment endpoints, proxy,
// Playwright overrides, Node hooks or user browser directories survive here.
export function browserEnvironment(parent, locations, nodeCommand = process.execPath) {
  const env = {};
  const allowed = new Set(['SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'PATHEXT',
    'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'LANG', 'LC_ALL', 'TZ']);
  for (const [name, value] of Object.entries(parent)) {
    if (allowed.has(name.toUpperCase()) && typeof value === 'string' && !/[\x00-\x1f]/.test(value)) env[name] = value;
  }
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
  env.PATH = process.platform === 'win32'
    ? [path.dirname(nodeCommand), path.join(systemRoot, 'System32'), systemRoot].join(path.delimiter)
    : [path.dirname(nodeCommand), '/usr/bin', '/bin'].join(path.delimiter);
  env.HOME = locations.home;
  env.USERPROFILE = locations.home;
  env.APPDATA = path.join(locations.home, 'AppData', 'Roaming');
  env.LOCALAPPDATA = path.join(locations.home, 'AppData', 'Local');
  env.XDG_CONFIG_HOME = path.join(locations.home, '.config');
  env.XDG_CACHE_HOME = path.join(locations.home, '.cache');
  env.TEMP = locations.temp;
  env.TMP = locations.temp;
  env.TMPDIR = locations.temp;
  env.PLAYWRIGHT_BROWSERS_PATH = locations.cache;
  env.PLAYWRIGHT_SKIP_BROWSER_GC = '1';
  return env;
}

/**
 * Verify a file has no symlink ancestors and is an independent regular file, returning its `BigIntStats`.
 * @param {string} file
 * @param {string} label
 * @returns {Promise<import('node:fs').BigIntStats>}
 */
async function ordinaryFile(file, label) {
  await assertNoLinks(file);
  const info = await fs.lstat(file, { bigint: true }).catch(err => {
    const error = new Error(`${label}不存在，请重新准备本应用的浏览器。`);
    if (err?.code === 'ENOENT') error.code = 'BROWSER_NOT_INSTALLED';
    throw error;
  });
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw new Error(`${label}必须是本应用的独立普通文件。`);
  return info;
}

async function fileExistsPlain(file) {
  try {
    const st = await fs.lstat(file);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

async function verifyBrowserAtLocations(locations) {
  for (const [name, expected] of [['@playwright/mcp', BROWSER_MCP_VERSION], ['playwright', PLAYWRIGHT_VERSION], ['playwright-core', PLAYWRIGHT_VERSION]]) {
    const file = path.join(locations.mcpRoot, 'node_modules', ...name.split('/'), 'package.json');
    await ordinaryFile(file, '固定浏览器依赖');
    const pkg = JSON.parse(await fs.readFile(file, 'utf8'));
    if (pkg.name !== name || pkg.version !== expected) throw new Error('内置浏览器依赖版本不匹配，请使用锁定版本重新构建。');
  }

  let manifestPath = locations.manifest;
  let isComponentManifest = false;
  if (!(await fileExistsPlain(manifestPath)) && (await fileExistsPlain(locations.componentManifest))) {
    manifestPath = locations.componentManifest;
    isComponentManifest = true;
  }
  await ordinaryFile(manifestPath, '私有浏览器清单');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  let executableRel;
  let expectedSha256;
  if (isComponentManifest) {
    if (
      manifest.schema !== 1
      || manifest.kind !== COMPONENT_BROWSER
      || manifest.revision !== BROWSER_REVISION
      || manifest.platform !== process.platform
      || manifest.arch !== process.arch
      || typeof manifest.file !== 'string'
      || !/^[a-f0-9]{64}$/.test(manifest.sha256)
    ) {
      throw new Error('私有浏览器清单与当前程序不匹配。');
    }
    executableRel = manifest.file;
    expectedSha256 = manifest.sha256;
  } else {
    if (
      manifest.schema !== 1
      || manifest.mcpVersion !== BROWSER_MCP_VERSION
      || manifest.playwrightVersion !== PLAYWRIGHT_VERSION
      || manifest.revision !== BROWSER_REVISION
      || manifest.platform !== process.platform
      || manifest.arch !== process.arch
      || typeof manifest.executable !== 'string'
      || !/^[a-f0-9]{64}$/.test(manifest.sha256)
    ) {
      throw new Error('私有浏览器清单与当前程序不匹配。');
    }
    executableRel = manifest.executable;
    expectedSha256 = manifest.sha256;
  }
  const executable = path.resolve(locations.cache, executableRel);
  if (!inside(locations.cache, executable)) throw new Error('浏览器程序必须位于本应用私有目录。');
  const executableStat = await ordinaryFile(executable, '私有 Chromium');
  const gen = cacheGeneration;
  const { sha256 } = await verifyExecutableHashCached(executable, executableStat);
  if (sha256 !== expectedSha256) {
    if (gen === cacheGeneration) verificationCache.delete(cacheKeyFor(executable));
    throw new Error('私有 Chromium 摘要不匹配，请保留现场重新准备。');
  }
  await ordinaryFile(locations.cli, '固定浏览器入口');
  await ordinaryFile(locations.wrapper, '内置浏览器包装器');
  return { ...locations, executable, manifestData: manifest };
}

export async function assertBrowserInstallation(clientRoot, profileRoot = path.join(clientRoot, '.runtime'), opts = {}) {
  const bundledLocations = browserPaths(clientRoot, profileRoot);
  const bundledManifestExists = await fileExistsPlain(bundledLocations.manifest);
  if (bundledManifestExists || opts.allowSharedCache === false) {
    return { ...(await verifyBrowserAtLocations(bundledLocations)), source: 'bundled' };
  }

  // Fallback to shared user component cache when bundled `tools/playwright` is absent (lite builds).
  const sharedCacheDir = opts.cacheDir
    ? absolute(opts.cacheDir, '共享浏览器缓存目录')
    : componentDirectory(COMPONENT_BROWSER, { componentsDir: opts.componentsDir, dataRoot: opts.dataRoot, env: opts.env });
  const sharedHasManifest = (await fileExistsPlain(path.join(sharedCacheDir, 'bai-browser.json')))
    || (await fileExistsPlain(path.join(sharedCacheDir, 'component.json')));
  if (sharedHasManifest) {
    const sharedMcpExists = await fileExistsPlain(path.join(sharedCacheDir, 'node_modules', '@playwright', 'mcp', 'package.json'));
    const sharedLocations = browserPaths(clientRoot, profileRoot, {
      cacheDir: sharedCacheDir,
      mcpRoot: sharedMcpExists ? sharedCacheDir : clientRoot,
    });
    return { ...(await verifyBrowserAtLocations(sharedLocations)), source: 'shared-cache' };
  }

  // Neither bundled nor shared cache is installed: still raise structured BROWSER_NOT_INSTALLED for direct callers.
  const err = new Error('私有浏览器尚未安装，请按需下载或运行 prepare:browser。');
  err.code = 'BROWSER_NOT_INSTALLED';
  throw err;
}

/**
 * Non-throwing readiness probe for cold-start initialization.
 * Distinguishes `installed`, `needs-download`, `corrupted`, and `unavailable` without ever throwing.
 *
 * @param {string} clientRoot
 * @param {string} [profileRoot]
 * @param {{ cacheDir?: string, componentsDir?: string, dataRoot?: string, env?: Record<string, string | undefined>, allowSharedCache?: boolean }} [opts]
 */
export async function inspectBrowserAvailability(clientRoot, profileRoot = path.join(clientRoot, '.runtime'), opts = {}) {
  let sharedCacheDir = null;
  try {
    sharedCacheDir = opts.cacheDir
      ? absolute(opts.cacheDir, '共享浏览器缓存目录')
      : componentDirectory(COMPONENT_BROWSER, { componentsDir: opts.componentsDir, dataRoot: opts.dataRoot, env: opts.env });
  } catch (error) {
    const message = error?.message || '共享浏览器缓存路径无效';
    return {
      status: 'unavailable',
      component: COMPONENT_BROWSER,
      expectedRevision: BROWSER_REVISION,
      source: 'none',
      cacheDir: null,
      executable: null,
      locations: null,
      reason: message,
      error: message,
    };
  }

  try {
    const locations = await assertBrowserInstallation(clientRoot, profileRoot, { ...opts, cacheDir: sharedCacheDir });
    return {
      status: 'installed',
      component: COMPONENT_BROWSER,
      expectedRevision: BROWSER_REVISION,
      source: locations.source,
      cacheDir: locations.cache,
      executable: locations.executable,
      locations,
      reason: null,
    };
  } catch (error) {
    if (error?.code === 'BROWSER_NOT_INSTALLED') {
      return {
        status: 'needs-download',
        component: COMPONENT_BROWSER,
        expectedRevision: BROWSER_REVISION,
        source: 'none',
        cacheDir: sharedCacheDir,
        executable: null,
        locations: null,
        reason: error.message,
      };
    }
    return {
      status: 'corrupted',
      component: COMPONENT_BROWSER,
      expectedRevision: BROWSER_REVISION,
      source: 'none',
      cacheDir: sharedCacheDir,
      executable: null,
      locations: null,
      reason: error?.message || '浏览器完整性校验失败',
    };
  }
}

export function browserCliArgs(locations) {
  return ['--browser', 'chromium', '--headless', '--isolated', '--sandbox',
    '--executable-path', locations.executable,
    '--output-dir', locations.artifacts, '--output-max-size', '52428800',
    '--block-service-workers', '--no-webmcp', '--image-responses', 'omit', '--codegen', 'none',
    '--timeout-action', '10000', '--timeout-navigation', '30000', '--idle-timeout', '300000'];
}

export async function builtinBrowserConfig({
  clientRoot,
  profileRoot,
  workspaceRoot,
  nodeCommand,
  nodeRuntime,
  componentsDir,
  dataRoot,
  cacheDir,
  env,
}) {
  const effectiveNodeCommand = nodeRuntime?.command ?? nodeCommand;
  const command = absolute(effectiveNodeCommand, 'Node 解释器');
  const workspace = absolute(workspaceRoot, '浏览器工作目录');
  const locations = await assertBrowserInstallation(clientRoot, profileRoot, { componentsDir, dataRoot, cacheDir, env });
  await ordinaryFile(command, 'Node 解释器');
  await assertNoLinks(workspace);
  const workspaceStat = await fs.stat(workspace).catch(error => {
    if (error.code === 'ENOENT') throw new Error('浏览器工作目录不存在。');
    throw error;
  });
  if (!workspaceStat.isDirectory()) throw new Error('浏览器工作目录不存在。');
  const launch = buildManagedMcpLaunch(
    nodeRuntime ?? { command, runAsNode: false, env: {} },
    {
      clientRoot: locations.clientRoot,
      scriptPath: locations.wrapper,
      scriptArgs: ['--serve', '--client-root', locations.clientRoot, '--profile-root', locations.profileRoot, '--workspace-root', '@session-cwd'],
    },
  );
  return {
    id: BROWSER_MCP_ID, name: '内置网页浏览器', transport: 'stdio',
    command: launch.command,
    args: launch.args,
    auth: 'none', enabled: true,
  };
}

/**
 * Guard the browser MCP wrapper process so it runs either under a standalone Node runtime
 * or under Electron explicitly switched into controlled Node mode (`ELECTRON_RUN_AS_NODE=1`).
 * @param {NodeJS.ProcessVersions} [versions]
 * @param {Record<string, string | undefined>} [env]
 */
export function assertBrowserRuntimeAllowed(versions = process.versions, env = process.env) {
  if (versions?.electron && env?.ELECTRON_RUN_AS_NODE !== '1') {
    throw new Error('浏览器 MCP 必须由受控 Node 运行时或 ELECTRON_RUN_AS_NODE=1 启动。');
  }
}

async function serve(argv) {
  assertBrowserRuntimeAllowed(process.versions, process.env);
  const values = {};
  if (argv[0] !== '--serve' || argv.length !== 7) throw new Error('内置浏览器启动参数无效。');
  for (let i = 1; i < argv.length; i += 2) {
    if (!['--client-root', '--profile-root', '--workspace-root'].includes(argv[i]) || Object.hasOwn(values, argv[i])) throw new Error('内置浏览器启动参数无效。');
    values[argv[i]] = argv[i + 1];
  }
  const locations = await assertBrowserInstallation(values['--client-root'], values['--profile-root']);
  const workspace = absolute(values['--workspace-root'] === '@session-cwd' ? process.cwd() : values['--workspace-root'], '浏览器工作目录');
  await assertNoLinks(workspace);
  const workspaceStat = await fs.stat(workspace).catch(error => {
    if (error.code === 'ENOENT') throw new Error('浏览器工作目录不存在。');
    throw error;
  });
  if (!workspaceStat.isDirectory()) throw new Error('浏览器工作目录不存在。');
  for (const directory of [locations.runtime, locations.artifacts, locations.home, locations.temp,
    path.join(locations.home, 'AppData', 'Roaming'), path.join(locations.home, 'AppData', 'Local')]) await safeDirectory(directory);
  const clean = browserEnvironment(process.env, locations);
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, clean);
  process.chdir(workspace);
  process.argv = [process.execPath, locations.cli, ...browserCliArgs(locations)];
  // Upstream owns stdio and its close/SIGTERM watchdog. Import rather than spawn:
  // stdin closure disposes the browser directly without an orphan wrapper child.
  await import(pathToFileURL(locations.cli).href);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  serve(process.argv.slice(2)).catch(error => { console.error(`内置浏览器：${error.message}`); process.exitCode = 1; });
}
