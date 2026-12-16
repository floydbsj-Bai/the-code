import fs from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ENGINE_ID } from '../src/policy.mjs';
import {
  DEFAULT_ENGINE_VERSION,
  enginePackageDirectory,
  OFFICIAL_ENTRY,
  OFFICIAL_PACKAGE_FILES,
  readEnginePackage,
} from '../src/engine-support.mjs';
import { verifyEngine } from '../src/host/engine-verifier.mjs';
import { BROWSER_REVISION } from '../src/builtin-browser.mjs';
import { COMPONENT_BROWSER, COMPONENT_ENGINE } from '../src/component-installer.mjs';
import { RUNTIME_FORMAT } from '../src/runtime-format.mjs';
import { BUILD_INFO_FILE, describeBuild, normalizeBuildIdentity, readGitHead } from '../src/build-identity.mjs';

const CLIENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NATIVE_PACKAGE = '@lydell/node-pty-win32-x64';
const NATIVE_FILES = [
  'LICENSE', 'lib/index.js', 'prebuilds/win32-x64/conpty.node',
  'prebuilds/win32-x64/conpty_console_list.node',
  'prebuilds/win32-x64/conpty/OpenConsole.exe', 'prebuilds/win32-x64/conpty/conpty.dll',
];

export const EXECUTABLE_NAME = 'TheCode.exe';
export const KEEP_ELECTRON_LOCALES = Object.freeze(['en-US.pak', 'zh-CN.pak']);
export const SLIM_EXCLUDED_PACKAGES = Object.freeze([
  '@napi-rs/canvas',
  '@playwright/mcp',
  'playwright',
  'playwright-core',
]);

export const ENGINE_BASELINE = Object.freeze({
  identity: ENGINE_ID,
  sha256: 'f799c148b632f4a179d5ae6f1550548ba6ebc277b9cc23085018bc15983a056b',
  size: 255760896,
  upstream: 'https://github.com/openai/codex',
  tag: 'rust-v0.162.1',
  commit: '092d3acd6bec3e3a14bdc7e7a2810ab628ab759d',
  forkCommit: '95658c80465c29e61ac0c38584661ace13e2a4be',
  source: '../codex-rs/target/dev-small/bai-agent.exe',
  feature: 'bai-relay-only',
});
export const CODE_MODE_BASELINE = Object.freeze({
  sha256: '7171ec573fff8bf3857c1d660d14bd488c0ada0e9afc6280da863667d7038254',
  size: 100126208,
  source: '../codex-rs/target/dev-small/codex-code-mode-host.exe',
  upstreamCommit: ENGINE_BASELINE.commit,
  v8: '150.4.0, upstream sandbox-enabled Windows prebuilt, pinned SHA-256',
});

const FORBIDDEN_FONT_RE = new RegExp(['Harmony', 'OS'].join(''), 'i');
const MAX_ASAR_HEADER_BYTES = 64 * 1024 * 1024;
const KEEP_LOCALES_SET = new Set(KEEP_ELECTRON_LOCALES.map(name => name.toLowerCase()));

const slash = value => value.split(path.sep).join('/');
const isInside = (root, target) => {
  const relative = path.relative(root, target);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
};
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const pathExists = async file => {
  try { await fs.lstat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
};

export function isShippablePath(relative, { packageFiles = false } = {}) {
  const parts = relative.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.some(part => ['.', '..', '.git', '.github', '.runtime', '.codex', '.codex-switcher',
    'test', 'tests', '__tests__', 'test-results', 'output', 'coverage', '.nyc_output',
    '.cache', '.npm', 'credentials', 'secrets'].includes(part.toLowerCase()))) return false;
  if (packageFiles && parts.some(part => part === 'node_modules')) return false;
  return !parts.some(part => /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|auth\.json|credentials?\.json|config\.toml|profiles\.json|.*\.(?:pem|key|pfx|p12))$/i.test(part)
    || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(part));
}

/**
 * Filter applied to `node_modules` packages during slim packaging:
 * strips sourcemaps, TS source/declarations, PDB debug symbols, native build intermediates,
 * and commercial font files while keeping runtime code and license notices intact.
 * @param {string} relative
 * @returns {boolean}
 */
export function isSlimDependencyFile(relative) {
  if (!isShippablePath(relative, { packageFiles: true })) return false;
  const normalized = relative.replace(/\\/g, '/');
  if (!normalized) return true;
  const base = path.posix.basename(normalized);
  if (FORBIDDEN_FONT_RE.test(normalized)) return false;
  if (/\.map$/i.test(base)) return false;
  if (/(?:\.d\.[cm]?ts|\.[cm]?tsx?)$/i.test(base)) return false;
  if (/\.(?:pdb|ipdb|iobj|lib|exp|obj|ilk|cc|cpp|cxx|c|h|hpp|gyp|gypi)$/i.test(base)) return false;
  if (/^(?:licen[sc]e|copying|copyright|notice)(?:[._-].*)?$/i.test(base)) return true;
  if (/\.md$/i.test(base) && !/^(?:licen[sc]e|notice)/i.test(base)) return false;
  return true;
}

/**
 * Decide whether an asset inside `resources/app.asar` must be unpacked beside the archive
 * (OS-executed binaries, native addons, app icons, and external bridge script).
 * @param {string} relativePosix
 * @returns {boolean}
 */
export function shouldUnpackFromAsar(relativePosix) {
  const norm = relativePosix.replace(/\\/g, '/');
  if (norm.startsWith('engine/')) return true;
  if (norm.startsWith('bundled-skills/')) return true;
  if (norm.startsWith('desktop/icons/')) return true;
  if (norm === 'tools/local-bridge-mcp.mjs') return true;
  if (/\.(?:node|dll|exe|dylib|so)$/i.test(norm)) return true;
  return false;
}

function isExcludedPackageName(name, excluded) {
  if (excluded.has(name)) return true;
  if (excluded.has('@napi-rs/canvas') && name.startsWith('@napi-rs/canvas-')) return true;
  return false;
}

function compatible(meta, platform, arch) {
  const matches = (values, actual) => !Array.isArray(values)
    || (!values.includes(`!${actual}`) && (values.every(value => value.startsWith('!')) || values.includes(actual)));
  return matches(meta.os, platform) && matches(meta.cpu, arch);
}

function validatePackageName(name) {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) || name.split('/').some(part => part === '.' || part === '..')) {
    throw new Error(`Invalid production dependency name: ${name}`);
  }
}

async function findPackage(clientRoot, fromDirectory, name) {
  validatePackageName(name);
  let current = fromDirectory;
  while (isInside(clientRoot, current)) {
    if (path.basename(current) !== 'node_modules') {
      const directory = path.join(current, 'node_modules', ...name.split('/'));
      if (await pathExists(path.join(directory, 'package.json'))) return directory;
    }
    if (current === clientRoot) break;
    current = path.dirname(current);
  }
  return null;
}

async function assertPlainAncestors(root, target) {
  if (!isInside(root, target)) throw new Error(`Path escapes application root: ${target}`);
  let current = root;
  for (const segment of ['', ...path.relative(root, target).split(path.sep).filter(Boolean)]) {
    current = segment ? path.join(current, segment) : current;
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) throw new Error(`Linked input is not allowed: ${current}`);
  }
}

export async function resolveProductionDependencies(clientRoot, { platform = 'win32', arch = 'x64', excludePackages = [] } = {}) {
  clientRoot = path.resolve(clientRoot);
  const excluded = new Set(excludePackages);
  const rootPackage = await readJson(path.join(clientRoot, 'package.json'));
  const records = new Map();
  const skippedOptional = [];
  async function visit(name, fromDirectory, optional) {
    if (isExcludedPackageName(name, excluded)) {
      skippedOptional.push({ name, reason: 'excluded-by-profile' });
      return;
    }
    const directory = await findPackage(clientRoot, fromDirectory, name);
    if (!directory) {
      if (optional) { skippedOptional.push({ name, reason: 'not-installed' }); return; }
      throw new Error(`Missing production dependency ${name} required from ${slash(path.relative(clientRoot, fromDirectory)) || '.'}`);
    }
    await assertPlainAncestors(clientRoot, path.join(directory, 'package.json'));
    const meta = await readJson(path.join(directory, 'package.json'));
    if (meta.name !== name || typeof meta.version !== 'string') throw new Error(`Invalid package identity: ${directory}`);
    if (!compatible(meta, platform, arch)) {
      if (optional) { skippedOptional.push({ name, reason: 'incompatible-platform' }); return; }
      throw new Error(`Production dependency ${name} does not support ${platform}-${arch}`);
    }
    const relative = slash(path.relative(clientRoot, directory));
    if (records.has(relative)) return;
    records.set(relative, { name, version: meta.version, license: meta.license ?? null, directory, relative });
    const optionalDeps = meta.optionalDependencies ?? {};
    for (const dep of Object.keys({ ...meta.dependencies, ...optionalDeps }).sort()) {
      await visit(dep, directory, Object.hasOwn(optionalDeps, dep));
    }
  }
  const optionalDeps = rootPackage.optionalDependencies ?? {};
  for (const name of Object.keys({ ...rootPackage.dependencies, ...optionalDeps }).sort()) {
    await visit(name, clientRoot, Object.hasOwn(optionalDeps, name));
  }
  return { packages: [...records.values()].sort((a, b) => a.relative.localeCompare(b.relative)), skippedOptional };
}

export async function reserveReleaseDirectory(destination) {
  if (!path.isAbsolute(destination)) throw new Error('输出目录必须是绝对路径（Release destination must be absolute）。');
  destination = path.resolve(destination);
  if (await pathExists(destination)) throw new Error(`输出目录已存在，不会覆盖或合并（Release destination already exists）：${destination}\n请换一个不存在的新目录名；旧构建可用 node scripts/list-builds.mjs 查看后自行决定是否清理。`);
  let ancestor = path.dirname(destination);
  while (!(await pathExists(ancestor))) ancestor = path.dirname(ancestor);
  let checked = ancestor;
  while (true) {
    if ((await fs.lstat(checked)).isSymbolicLink()) throw new Error(`输出目录的上级是链接或目录联接，不允许（Linked release ancestor is not allowed）：${checked}`);
    if (checked === path.dirname(checked)) break;
    checked = path.dirname(checked);
  }
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.mkdir(destination); // No recursive flag: a second writer cannot reuse it.
  return destination;
}

async function assertPlainFile(source) {
  const stat = await fs.lstat(source);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) throw new Error(`Expected an ordinary unlinked file: ${source}`);
  return stat;
}

export async function copyPlainTree(source, destination, { filter = isShippablePath } = {}) {
  if (!(await fs.lstat(source)).isDirectory() || (await fs.lstat(source)).isSymbolicLink()) {
    throw new Error(`Expected an ordinary input directory: ${source}`);
  }
  async function walk(current, relative) {
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) throw new Error(`Linked input is not allowed: ${current}`);
    if (!filter(slash(relative), stat)) return;
    const target = path.join(destination, relative);
    if (stat.isDirectory()) {
      await fs.mkdir(target, { recursive: true });
      for (const name of (await fs.readdir(current)).sort()) await walk(path.join(current, name), path.join(relative, name));
    } else {
      await assertPlainFile(current);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(current, target, constants.COPYFILE_EXCL);
    }
  }
  await walk(source, '');
}

// --- Zero-dependency Electron-compatible ASAR packer & reader (Chromium Pickle format) ---

/**
 * Write an entire Buffer to a `FileHandle`, looping until every byte is committed
 * (guards against POSIX/Windows partial writes).
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {Buffer} buffer
 * @returns {Promise<number>}
 */
export async function writeAll(handle, buffer) {
  let written = 0;
  while (written < buffer.length) {
    const res = await handle.write(buffer, written, buffer.length - written);
    if (!res || res.bytesWritten <= 0) {
      throw new Error(`Short write stalled at ${written}/${buffer.length} bytes.`);
    }
    written += res.bytesWritten;
  }
  return written;
}

/**
 * Pack `sourceDir` into a standard Electron `.asar` archive using the Chromium Pickle header format.
 * Files matching `unpack(relPosix, stat)` are marked `{ unpacked: true }` and copied to `${asarPath}.unpacked`.
 * Enforces 64 MiB header limit, safe-integer offsets, per-file written byte parity, and final file size parity.
 *
 * @param {string} sourceDir
 * @param {string} asarPath
 * @param {{
 *   unpack?: (relativePosix: string, stat: import('node:fs').Stats) => boolean,
 *   filter?: (relativePosix: string, stat: import('node:fs').Stats) => boolean,
 *   maxHeaderBytes?: number,
 * }} [options]
 */
export async function createAsarArchive(sourceDir, asarPath, {
  unpack = shouldUnpackFromAsar,
  filter = () => true,
  maxHeaderBytes = MAX_ASAR_HEADER_BYTES,
} = {}) {
  const root = path.resolve(sourceDir);
  const rootStat = await fs.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error(`ASAR source must be an ordinary directory: ${root}`);
  }

  const header = { files: {} };
  /** @type {Array<{ absPath: string, size: number, relative: string }>} */
  const packedFiles = [];
  /** @type {Array<{ absPath: string, size: number, relative: string }>} */
  const unpackedFiles = [];
  let offset = 0;

  async function walk(currentDir, relativeDir, targetNode) {
    const names = (await fs.readdir(currentDir)).sort();
    for (const name of names) {
      const absPath = path.join(currentDir, name);
      const relPosix = relativeDir ? `${relativeDir}/${name}` : name;
      const stat = await fs.lstat(absPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`ASAR input cannot contain symlinks: ${relPosix}`);
      }
      if (!filter(relPosix, stat)) continue;
      if (stat.isDirectory()) {
        const childDir = { files: {} };
        await walk(absPath, relPosix, childDir);
        targetNode.files[name] = childDir;
      } else {
        await assertPlainFile(absPath);
        if (!Number.isSafeInteger(stat.size) || stat.size < 0) {
          throw new Error(`ASAR file size out of safe integer range: ${relPosix} (${stat.size})`);
        }
        const isExec = process.platform !== 'win32' && Boolean(stat.mode & 0o111);
        if (unpack(relPosix, stat)) {
          const entry = { size: stat.size, unpacked: true };
          if (isExec) entry.executable = true;
          targetNode.files[name] = entry;
          unpackedFiles.push({ absPath, size: stat.size, relative: relPosix });
        } else {
          if (!Number.isSafeInteger(offset + stat.size)) {
            throw new Error(`ASAR archive payload offset exceeds safe integer limit at: ${relPosix}`);
          }
          const entry = { size: stat.size, offset: String(offset) };
          if (isExec) entry.executable = true;
          targetNode.files[name] = entry;
          packedFiles.push({ absPath, size: stat.size, relative: relPosix });
          offset += stat.size;
        }
      }
    }
  }

  await walk(root, '', header);

  const headerJson = Buffer.from(JSON.stringify(header), 'utf8');
  const alignedJsonLen = (headerJson.length + 3) & ~3;
  const headerPayloadSize = 4 + alignedJsonLen;
  const headerPickleSize = 4 + headerPayloadSize;
  if (headerPickleSize > maxHeaderBytes || headerPickleSize > 0xffffffff) {
    throw new Error(`ASAR header size (${headerPickleSize} bytes) exceeds limit (${maxHeaderBytes} bytes).`);
  }
  const preamble = Buffer.alloc(16 + alignedJsonLen);
  if (!Number.isSafeInteger(preamble.length + offset)) {
    throw new Error('ASAR total archive byte size exceeds safe integer limit.');
  }
  preamble.writeUInt32LE(4, 0);
  preamble.writeUInt32LE(headerPickleSize, 4);
  preamble.writeUInt32LE(headerPayloadSize, 8);
  preamble.writeUInt32LE(headerJson.length, 12);
  headerJson.copy(preamble, 16);

  await fs.mkdir(path.dirname(asarPath), { recursive: true });
  const outHandle = await fs.open(asarPath, 'wx');
  let handleClosed = false;
  try {
    await writeAll(outHandle, preamble);
    for (const item of packedFiles) {
      let fileWritten = 0;
      for await (const chunk of createReadStream(item.absPath, { highWaterMark: 256 * 1024 })) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        fileWritten += await writeAll(outHandle, buf);
      }
      if (fileWritten !== item.size) {
        throw new Error(`ASAR file size changed during packing (${item.relative}): expected ${item.size} bytes, wrote ${fileWritten} bytes.`);
      }
    }
    await outHandle.sync();
    await outHandle.close();
    handleClosed = true;

    const finalStat = await fs.lstat(asarPath);
    const expectedTotalBytes = preamble.length + offset;
    if (finalStat.size !== expectedTotalBytes) {
      throw new Error(`ASAR archive final size mismatch: expected ${expectedTotalBytes} bytes, got ${finalStat.size} bytes.`);
    }
  } catch (error) {
    if (!handleClosed) await outHandle.close().catch(() => {});
    await fs.rm(asarPath, { force: true }).catch(() => {});
    throw error;
  }

  let unpackedDir = null;
  if (unpackedFiles.length > 0) {
    unpackedDir = `${asarPath}.unpacked`;
    await fs.mkdir(unpackedDir, { recursive: true });
    for (const item of unpackedFiles) {
      const dest = path.join(unpackedDir, ...item.relative.split('/'));
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(item.absPath, dest, constants.COPYFILE_EXCL);
    }
  }

  const stat = await fs.lstat(asarPath);
  return {
    asarPath,
    unpackedDir,
    asarBytes: stat.size,
    headerSize: preamble.length,
    packedFiles: packedFiles.length,
    unpackedFiles: unpackedFiles.length,
  };
}

/**
 * Parse and validate the Chromium Pickle header of an `.asar` archive.
 * @param {string} asarPath
 */
export async function readAsarHeader(asarPath) {
  const handle = await fs.open(asarPath, 'r');
  try {
    const fileStat = await handle.stat();
    const sizeBuf = Buffer.alloc(8);
    if ((await handle.read(sizeBuf, 0, 8, 0)).bytesRead !== 8) {
      throw new Error(`Invalid ASAR archive (truncated size pickle): ${asarPath}`);
    }
    const sizePayload = sizeBuf.readUInt32LE(0);
    const headerPickleSize = sizeBuf.readUInt32LE(4);
    if (sizePayload !== 4 || headerPickleSize < 8 || headerPickleSize > MAX_ASAR_HEADER_BYTES || 8 + headerPickleSize > fileStat.size) {
      throw new Error(`Invalid ASAR header dimensions: ${asarPath}`);
    }
    const headerBuf = Buffer.alloc(headerPickleSize);
    if ((await handle.read(headerBuf, 0, headerPickleSize, 8)).bytesRead !== headerPickleSize) {
      throw new Error(`Invalid ASAR archive (truncated header pickle): ${asarPath}`);
    }
    const headerPayloadSize = headerBuf.readUInt32LE(0);
    const jsonLen = headerBuf.readUInt32LE(4);
    if (headerPayloadSize !== headerPickleSize - 4 || jsonLen > headerPayloadSize - 4) {
      throw new Error(`Corrupted ASAR Pickle header: ${asarPath}`);
    }
    const headerJson = headerBuf.subarray(8, 8 + jsonLen).toString('utf8');
    const header = JSON.parse(headerJson);
    if (!header || typeof header !== 'object' || !header.files || typeof header.files !== 'object') {
      throw new Error(`Invalid ASAR JSON file tree: ${asarPath}`);
    }
    return {
      header,
      headerJson,
      headerSize: 8 + headerPickleSize,
      dataOffset: 8 + headerPickleSize,
      fileSize: fileStat.size,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Flatten an ASAR header tree into sorted file entry descriptors.
 * @param {{ files: Record<string, any> }} header
 * @returns {Array<{ path: string, size: number, offset: number | null, unpacked: boolean, executable: boolean }>}
 */
export function listAsarEntries(header) {
  const entries = [];
  function walk(node, prefix) {
    if (!node || typeof node.files !== 'object') return;
    for (const name of Object.keys(node.files).sort()) {
      const child = node.files[name];
      const rel = prefix ? `${prefix}/${name}` : name;
      if (child && typeof child.files === 'object') {
        walk(child, rel);
      } else if (child && typeof child.size === 'number') {
        entries.push({
          path: rel,
          size: child.size,
          offset: child.unpacked ? null : Number(child.offset),
          unpacked: Boolean(child.unpacked),
          executable: Boolean(child.executable),
        });
      }
    }
  }
  walk(header, '');
  return entries;
}

/**
 * Read a single file out of an `.asar` archive (or its `.asar.unpacked` sibling if unpacked).
 * @param {string} asarPath
 * @param {string} relativePosix
 * @param {{ parsed?: Awaited<ReturnType<typeof readAsarHeader>> }} [opts]
 * @returns {Promise<Buffer>}
 */
export async function readAsarFile(asarPath, relativePosix, opts = {}) {
  const parsed = opts.parsed ?? await readAsarHeader(asarPath);
  const segments = relativePosix.replace(/\\/g, '/').split('/').filter(Boolean);
  if (!segments.length || segments.some(seg => seg === '.' || seg === '..')) {
    throw new Error(`Invalid ASAR entry path: ${relativePosix}`);
  }
  let node = parsed.header;
  for (const seg of segments) {
    if (!node || typeof node.files !== 'object' || !Object.hasOwn(node.files, seg)) {
      const err = new Error(`Entry not found in ASAR archive: ${relativePosix}`);
      err.code = 'ENOENT';
      throw err;
    }
    node = node.files[seg];
  }
  if (!node || typeof node.size !== 'number') {
    throw new Error(`ASAR path is not a file: ${relativePosix}`);
  }
  if (node.unpacked) {
    return fs.readFile(path.join(`${asarPath}.unpacked`, ...segments));
  }
  const byteOffset = parsed.dataOffset + Number(node.offset);
  if (!Number.isSafeInteger(byteOffset) || byteOffset + node.size > parsed.fileSize) {
    throw new Error(`ASAR entry out of bounds: ${relativePosix}`);
  }
  const buf = Buffer.alloc(node.size);
  if (node.size === 0) return buf;
  const handle = await fs.open(asarPath, 'r');
  try {
    const { bytesRead } = await handle.read(buf, 0, node.size, byteOffset);
    if (bytesRead !== node.size) throw new Error(`Short read in ASAR entry: ${relativePosix}`);
    return buf;
  } finally {
    await handle.close();
  }
}

export async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function brandExecutable(executable, icon, clientRoot = CLIENT_ROOT) {
  await assertPlainFile(executable);
  await assertPlainFile(icon);
  const script = path.join(clientRoot, 'scripts', 'set-windows-icon.ps1');
  await assertPlainFile(script);
  return new Promise((resolve, reject) => {
    const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
    const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Executable', executable, '-Icon', icon], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env,
    });
    let output = '';
    const collect = chunk => { output = (output + chunk.toString()).slice(-8192); };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    const timeout = setTimeout(() => { child.kill(); reject(new Error('Application icon update timed out.')); }, 30_000);
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('close', code => { clearTimeout(timeout); code === 0 ? resolve(output.trim()) : reject(new Error(`Application icon update failed: ${output.trim()}`)); });
  });
}

async function createZipArchive(sourceDir, archivePath) {
  const parent = path.dirname(sourceDir);
  const folderName = path.basename(sourceDir);
  const tarExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  if (await pathExists(tarExe)) {
    await new Promise((resolve, reject) => {
      const child = spawn(tarExe, ['-a', '-cf', archivePath, '-C', parent, folderName], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let errOut = '';
      child.stderr.on('data', chunk => { errOut = (errOut + chunk.toString()).slice(-4096); });
      child.once('error', reject);
      child.once('close', code => (code === 0 ? resolve() : reject(new Error(`ZIP 压缩失败：${errOut.trim() || `exit ${code}`}`))));
    });
  } else {
    const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    await new Promise((resolve, reject) => {
      const child = spawn(powershell, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        `Compress-Archive -LiteralPath '${sourceDir.replace(/'/g, "''")}' -DestinationPath '${archivePath.replace(/'/g, "''")}' -CompressionLevel Optimal -Force`,
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let errOut = '';
      child.stderr.on('data', chunk => { errOut = (errOut + chunk.toString()).slice(-4096); });
      child.once('error', reject);
      child.once('close', code => (code === 0 ? resolve() : reject(new Error(`ZIP 压缩失败：${errOut.trim() || `exit ${code}`}`))));
    });
  }
  const stat = await fs.lstat(archivePath);
  return { archivePath, archiveBytes: stat.size };
}

export async function hashInventory(root, { exclude = [] } = {}) {
  const omitted = new Set(exclude);
  const files = [];
  async function walk(directory, relative = '') {
    for (const name of (await fs.readdir(directory)).sort()) {
      const file = path.join(directory, name), local = slash(path.join(relative, name));
      const stat = await fs.lstat(file);
      if (stat.isSymbolicLink()) throw new Error(`Linked release file is not allowed: ${local}`);
      if (stat.isDirectory()) await walk(file, local);
      else if (!omitted.has(local)) {
        await assertPlainFile(file);
        files.push({ path: local, size: stat.size, sha256: await hashFile(file) });
      }
    }
  }
  await walk(root);
  return files;
}

export async function assertWindowsX64Pe(file) {
  await assertPlainFile(file);
  const handle = await fs.open(file, 'r');
  try {
    const dos = Buffer.alloc(64);
    if ((await handle.read(dos, 0, dos.length, 0)).bytesRead !== 64 || dos.toString('ascii', 0, 2) !== 'MZ') {
      throw new Error(`Invalid Windows executable: ${file}`);
    }
    const header = Buffer.alloc(6), offset = dos.readUInt32LE(60);
    if ((await handle.read(header, 0, 6, offset)).bytesRead !== 6 || header.readUInt32LE(0) !== 0x00004550 || header.readUInt16LE(4) !== 0x8664) {
      throw new Error(`Expected a Windows x64 executable: ${file}`);
    }
  } finally { await handle.close(); }
}

async function requireLicenses(record, records = [], supplementary = []) {
  const names = await fs.readdir(record.directory);
  const notices = names.filter(name => /^(?:licen[sc]e|copying|copyright|notice)(?:[._-].*)?$/i.test(name));
  if (!notices.length && record.name === '@napi-rs/canvas-win32-x64-msvc') {
    const parent = records.find(item => item.name === '@napi-rs/canvas' && item.version === record.version);
    if (parent) return requireLicenses(parent);
  }
  if (!notices.length) {
    const extra = supplementary.find(item => item.name === record.name && item.version === record.version);
    if (extra) return [`licenses/third-party/${extra.notice}`];
  }
  if (!notices.length) throw new Error(`Production dependency has no bundled license notice: ${record.name}`);
  for (const name of notices) await assertPlainFile(path.join(record.directory, name));
  return notices.map(name => `${record.relative}/${name}`);
}

export function snapshotCommand({
  executable = EXECUTABLE_NAME,
  script = 'resources\\app.asar\\scripts\\runtime-snapshot.mjs',
} = {}) {
  return `@echo off\r\nsetlocal\r\nset "NODE_OPTIONS="\r\nset "NODE_PATH="\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"%~dp0${executable}" "%~dp0${script}" %*\r\nexit /b %errorlevel%\r\n`;
}

// --- 构建身份（F-07）：写进包内 resources/app.asar/build-info.json，宿主读出后给界面 ---

function runGit(clientRoot, args) {
  return new Promise(resolve => {
    let output = '';
    let child;
    try { child = spawn('git', ['-C', clientRoot, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { resolve(null); return; }
    const timer = setTimeout(() => { child.kill(); resolve(null); }, 10_000);
    child.stdout.on('data', chunk => { if (output.length < 1024 * 1024) output += chunk.toString(); });
    child.once('error', () => { clearTimeout(timer); resolve(null); });
    child.once('close', code => { clearTimeout(timer); resolve(code === 0 ? output : null); });
  });
}

export async function sourceRevision(clientRoot) {
  const commit = (await runGit(clientRoot, ['rev-parse', 'HEAD']))?.trim();
  if (commit && /^[0-9a-f]{40}$/.test(commit)) {
    const branch = (await runGit(clientRoot, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() || null;
    const status = await runGit(clientRoot, ['status', '--porcelain', '--untracked-files=no']);
    return { commit, branch: branch === 'HEAD' ? null : branch, dirty: status === null ? null : status.trim().length > 0, source: 'git' };
  }
  const head = readGitHead(clientRoot);
  return head ? { ...head, dirty: null, source: 'git-files' } : { commit: null, branch: null, dirty: null, source: 'unavailable' };
}

const BUILD_TAG = /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/;
export function createBuildInfo({ appPackage, channel, tag, git, now = new Date(), electronVersion = null, profile = 'lite' }) {
  const settings = appPackage?.theCodeBuild ?? {};
  channel = channel ?? settings.channel ?? 'stable';
  tag = tag ?? settings.tag ?? null;
  if (!['stable', 'candidate'].includes(channel)) throw new Error(`构建渠道只能是 stable 或 candidate，收到：${channel}`);
  if (tag !== null && !BUILD_TAG.test(tag)) throw new Error(`构建标识只能用字母、数字、点、下划线和连字符（最长 32 个字符），收到：${tag}`);
  if (typeof appPackage?.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(appPackage.version)) throw new Error('package.json 的 version 不是有效的版本号。');
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, '').replace('T', '-').slice(0, 13);
  const buildId = `${tag ?? channel}.${stamp}`;
  const info = {
    schema: 1, product: 'The Code', version: appPackage.version, channel, tag, profile, buildId,
    builtAt: now.toISOString(),
    git: { commit: git?.commit ?? null, branch: git?.branch ?? null, dirty: git?.dirty ?? null, source: git?.source ?? 'unavailable' },
    electron: electronVersion,
  };
  info.display = describeBuild(normalizeBuildIdentity(info));
  return info;
}

export async function preflightInputs(clientRoot = CLIENT_ROOT, packageRoot = enginePackageDirectory(clientRoot), { profile = 'lite' } = {}) {
  if (!['lite', 'bundled'].includes(profile)) {
    throw new Error(`打包档位仅支持 lite 或 bundled，收到：${profile}`);
  }
  clientRoot = path.resolve(clientRoot);
  const projectRoot = path.dirname(clientRoot);
  const required = [
    [path.join(clientRoot, 'package.json'), '应用 package.json'],
    [path.join(clientRoot, 'node_modules', 'electron', 'dist', 'electron.exe'), 'Electron 运行时（node_modules/electron/dist/electron.exe）'],
    [path.join(clientRoot, 'node_modules', 'electron', 'package.json'), 'Electron 包信息'],
    [path.join(clientRoot, 'tools', 'local-bridge-mcp.mjs'), '本地接口薄 MCP 脚本（tools/local-bridge-mcp.mjs）'],
    [path.join(clientRoot, 'licenses', 'third-party', 'manifest.json'), '第三方许可证清单'],
    [path.join(clientRoot, 'desktop', 'icons', 'independent-agent.ico'), '应用图标'],
    [path.join(clientRoot, 'scripts', 'set-windows-icon.ps1'), '图标写入脚本'],
    [path.join(clientRoot, 'LICENSE'), '应用根目录 Apache-2.0 LICENSE'],
    ...['src', 'ui', 'desktop', 'bundled-skills'].map(name => [path.join(clientRoot, name), `源码目录 ${name}`]),
  ];
  if (profile === 'bundled') {
    required.push(
      ...OFFICIAL_PACKAGE_FILES.map(name => [path.join(packageRoot, name), `官方引擎套装 ${name}`]),
      [path.join(projectRoot, 'LICENSE'), '上级目录的 Codex LICENSE'],
      [path.join(projectRoot, 'NOTICE'), '上级目录的 Codex NOTICE'],
      [path.join(clientRoot, 'licenses', 'code-mode', 'V8-LICENSE'), 'V8 许可证'],
      [path.join(clientRoot, 'licenses', 'code-mode', 'rusty-v8-LICENSE'), 'rusty-v8 许可证'],
    );
  }
  const missing = [];
  for (const [file, label] of required) if (!(await pathExists(file))) missing.push(`- ${label}：${file}`);
  if (missing.length) {
    throw new Error(`打包输入不完整（profile=${profile}），缺少 ${missing.length} 项：\n${missing.join('\n')}`);
  }
}

export const DEFAULT_KEEP_RELEASES = 3;
const RELEASE_DIR_RE = /^TheCode-\d+\.\d+\.\d+-/;

export async function pruneOldReleases(parentDir, { keep = DEFAULT_KEEP_RELEASES, protect = [], dryRun = false } = {}) {
  const result = { kept: [], removed: [], skipped: [] };
  if (!Number.isInteger(keep) || keep < 1) return result;
  const root = path.resolve(parentDir);
  let entries;
  try {
    entries = await fs.readdir(root);
  } catch {
    return result;
  }
  const normalizeKey = value => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
  const protectedSet = new Set();
  for (const target of protect) {
    protectedSet.add(normalizeKey(target));
    const realTarget = await fs.realpath(target).catch(() => null);
    if (realTarget) protectedSet.add(normalizeKey(realTarget));
  }
  for (const name of entries) {
    const full = path.join(root, name);
    const linkStat = await fs.lstat(full).catch(() => null);
    if (!linkStat?.isSymbolicLink()) continue;
    const realTarget = await fs.realpath(full).catch(() => null);
    if (realTarget) protectedSet.add(normalizeKey(realTarget));
  }
  const candidates = [];
  for (const name of entries) {
    if (!RELEASE_DIR_RE.test(name)) continue;
    const full = path.join(root, name);
    let stat;
    try {
      stat = await fs.lstat(full);
    } catch {
      continue;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    const manifestPath = path.join(full, 'manifest.json');
    const hasManifest = await pathExists(manifestPath);
    const hasExe = (await pathExists(path.join(full, EXECUTABLE_NAME))) || (await pathExists(path.join(full, 'IndependentAgent.exe')));
    const hasIncomplete = await pathExists(path.join(full, 'BUILD-INCOMPLETE.json'));
    const hasData = await pathExists(path.join(full, 'data'));
    if (!hasManifest || !hasExe || hasIncomplete || hasData) continue;
    let builtAtMs = Number.NaN;
    try {
      const parsed = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      if (typeof parsed?.builtAt === 'string' && parsed.builtAt) {
        builtAtMs = Date.parse(parsed.builtAt);
      }
    } catch { /* fall back to directory mtimeMs */ }
    const sortTime = Number.isFinite(builtAtMs) ? builtAtMs : stat.mtimeMs;
    candidates.push({ name, full, key: normalizeKey(full), sortTime, mtimeMs: stat.mtimeMs });
  }
  candidates.sort((a, b) => (b.sortTime - a.sortTime) || b.name.localeCompare(a.name));
  const keepSet = new Set(candidates.slice(0, keep).map(item => item.key));
  for (const item of candidates) {
    if (protectedSet.has(item.key)) keepSet.add(item.key);
  }
  for (const item of candidates) {
    if (keepSet.has(item.key)) {
      result.kept.push(item.name);
      continue;
    }
    if (dryRun) {
      result.removed.push(item.name);
      continue;
    }
    const trashPath = path.join(root, `.pruning-${item.name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    try {
      await fs.rename(item.full, trashPath);
    } catch (error) {
      result.skipped.push({ name: item.name, reason: error?.code || error?.message || 'in-use' });
      continue;
    }
    try {
      await fs.rm(trashPath, { recursive: true, force: false });
      result.removed.push(item.name);
    } catch {
      result.skipped.push({ name: item.name, reason: 'partial-remove', trashPath });
    }
  }
  return result;
}

export function parseBuildArguments(args) {
  const usage = '用法：node scripts/build-portable.mjs [--profile lite|bundled] [--destination <不存在的新绝对目录>] [--channel stable|candidate] [--tag <构建标识>] [--engine-package <目录>] [--keep-releases <保留包数,默认3,0关闭>] [--archive]';
  const valueFlags = {
    '--profile': 'profile',
    '--destination': 'destination',
    '--channel': 'channel',
    '--tag': 'tag',
    '--engine-package': 'enginePackage',
    '--keep-releases': 'keepReleases',
  };
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const raw = args[index];
    if (raw === '--help' || raw === '-h') return { help: usage };
    if (raw === '--archive') {
      if (Object.hasOwn(options, 'archive')) throw new Error(`参数重复：--archive\n${usage}`);
      options.archive = true;
      continue;
    }
    const eqIndex = raw.indexOf('=');
    const flag = eqIndex >= 0 ? raw.slice(0, eqIndex) : raw;
    const key = valueFlags[flag];
    if (!key) throw new Error(`不认识的参数：${raw}\n${usage}`);
    if (Object.hasOwn(options, key)) throw new Error(`参数重复：${flag}\n${usage}`);
    const value = eqIndex >= 0 ? raw.slice(eqIndex + 1) : args[++index];
    if (typeof value !== 'string' || !value || value.startsWith('--')) throw new Error(`${flag} 需要一个值。\n${usage}`);
    if (key === 'keepReleases') {
      if (!/^\d+$/.test(value)) throw new Error(`--keep-releases 必须是非负整数：${value}\n${usage}`);
      options[key] = Number.parseInt(value, 10);
    } else if (key === 'profile') {
      if (!['lite', 'bundled'].includes(value)) throw new Error(`--profile 只能是 lite 或 bundled：${value}\n${usage}`);
      options[key] = value;
    } else {
      options[key] = value;
    }
  }
  if (options.destination && !path.isAbsolute(options.destination)) throw new Error(`--destination 必须是绝对路径：${options.destination}\n${usage}`);
  return options;
}

const step = (message) => { if (process.env.BAI_BUILD_QUIET !== '1') process.stderr.write(`[build] ${message}\n`); };

export async function buildPortable(options = {}) {
  const progress = { directoryComplete: false };
  try { return await assemblePortable({ ...options, progress }); }
  catch (error) {
    if (progress.destination) {
      if (progress.directoryComplete) {
        error.message += `\n目录构建已完成并通过清单校验（无 BUILD-INCOMPLETE.json）：${progress.destination}；仅后续收尾步骤失败。`;
      } else {
        error.message += `\n构建已中断：${progress.destination} 中留有不完整的内容（含 BUILD-INCOMPLETE.json）。脚本不会自动删除它；请换一个新的目录名重新打包，确认无用后再自行清理该目录。`;
      }
    }
    throw error;
  }
}

/**
 * Validate optional bundled `tools/bin/rg.exe` along with its license notices and manifest record.
 * Fails closed when `tools/manifest.json` exists but omits a `ripgrep` verification record.
 * @param {string} clientRoot
 */
export async function verifyBundledRipgrep(clientRoot) {
  const rgPath = path.join(clientRoot, 'tools', 'bin', 'rg.exe');
  const hasRg = await pathExists(rgPath);
  const rgLicenseDir = path.join(clientRoot, 'licenses', 'native-tools', 'ripgrep');
  const rgLicenseNotices = [];
  const toolManifestPath = path.join(clientRoot, 'tools', 'manifest.json');
  const nativeToolRecords = [];

  if (!hasRg) {
    return { hasRg: false, rgPath, rgLicenseDir, rgLicenseNotices, toolManifestPath, nativeToolRecords };
  }

  await assertPlainFile(rgPath);
  if (!(await pathExists(rgLicenseDir))) {
    throw new Error(`打包 tools/bin/rg.exe 必须同时包含其开源许可证目录：${rgLicenseDir}`);
  }
  for (const name of (await fs.readdir(rgLicenseDir)).sort()) {
    await assertPlainFile(path.join(rgLicenseDir, name));
    rgLicenseNotices.push(`licenses/native-tools/ripgrep/${name}`);
  }
  if (!rgLicenseNotices.length) {
    throw new Error('licenses/native-tools/ripgrep 中缺少 ripgrep 许可证文件。');
  }
  if (await pathExists(toolManifestPath)) {
    const toolManifest = await readJson(toolManifestPath);
    const rgMeta = Array.isArray(toolManifest?.tools)
      ? toolManifest.tools.find(t => t && t.id === 'ripgrep')
      : null;
    if (!rgMeta || typeof rgMeta.size !== 'number' || typeof rgMeta.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(rgMeta.sha256)) {
      throw new Error('tools/manifest.json 缺少有效的 ripgrep 校验条目，拒绝打入未经登记核验的 tools/bin/rg.exe。');
    }
    const stat = await assertPlainFile(rgPath);
    if (stat.size !== rgMeta.size || await hashFile(rgPath) !== rgMeta.sha256.toLowerCase()) {
      throw new Error('Private native tool integrity failed: ripgrep');
    }
    nativeToolRecords.push({ id: rgMeta.id, version: rgMeta.version ?? null, sha256: rgMeta.sha256.toLowerCase(), notices: rgLicenseNotices });
  } else {
    nativeToolRecords.push({ id: 'ripgrep', version: null, sha256: await hashFile(rgPath), notices: rgLicenseNotices });
  }

  return { hasRg: true, rgPath, rgLicenseDir, rgLicenseNotices, toolManifestPath, nativeToolRecords };
}

async function assemblePortable({
  clientRoot = CLIENT_ROOT,
  profile = 'lite',
  destination,
  channel,
  tag,
  enginePackage,
  keepReleases = DEFAULT_KEEP_RELEASES,
  archive = false,
  archiveBuilder = createZipArchive,
  progress = {},
} = {}) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('离线打包只支持 Windows x64（This offline builder requires Windows x64）。');
  if (!['lite', 'bundled'].includes(profile)) throw new Error(`不支持的打包档位：${profile}`);
  clientRoot = path.resolve(clientRoot);
  step(`检查输入是否齐全（profile=${profile}）`);
  const packageRoot = enginePackageDirectory(clientRoot, enginePackage);
  await preflightInputs(clientRoot, packageRoot, { profile });

  const appPackage = await readJson(path.join(clientRoot, 'package.json'));
  const projectRoot = path.dirname(clientRoot);
  const electronDist = path.join(clientRoot, 'node_modules', 'electron', 'dist');
  const electronPackage = await readJson(path.join(clientRoot, 'node_modules', 'electron', 'package.json'));
  const electronVersion = (await fs.readFile(path.join(electronDist, 'version'), 'utf8')).trim();

  if (destination && (!path.isAbsolute(destination) || await pathExists(path.resolve(destination)))) {
    await reserveReleaseDirectory(destination);
  }

  step('校验 Electron、生产依赖与许可证基线');
  const git = await sourceRevision(clientRoot);
  const buildInfo = createBuildInfo({ appPackage, channel, tag, git, electronVersion: electronPackage.version, profile });
  if (electronVersion !== electronPackage.version) {
    throw new Error('node_modules/electron 的运行时版本与其 package.json 不一致（Installed Electron distribution version differs from its package）。');
  }
  await assertWindowsX64Pe(path.join(electronDist, 'electron.exe'));

  let meta = null;
  let verifiedEngine = null;
  let sourceEngineFiles = null;
  if (profile === 'bundled') {
    meta = await readEnginePackage(packageRoot);
    const engine = path.join(packageRoot, OFFICIAL_ENTRY);
    const codeMode = path.join(packageRoot, 'bin', 'codex-code-mode-host.exe');
    await assertWindowsX64Pe(engine);
    await assertWindowsX64Pe(codeMode);
    verifiedEngine = await verifyEngine(engine);
    if (!verifiedEngine.packagePath || verifiedEngine.version !== meta.version) throw new Error('官方引擎身份与套装清单不符。');
    sourceEngineFiles = await hashInventory(packageRoot);
  }

  // Optional ripgrep binary (node.exe is intentionally NOT bundled in lite/bundled slim profiles!).
  const {
    hasRg,
    rgPath,
    rgLicenseDir,
    rgLicenseNotices,
    toolManifestPath,
    nativeToolRecords,
  } = await verifyBundledRipgrep(clientRoot);

  const dependencies = await resolveProductionDependencies(clientRoot, {
    platform: 'win32',
    arch: 'x64',
    excludePackages: SLIM_EXCLUDED_PACKAGES,
  });
  const native = dependencies.packages.find(record => record.name === NATIVE_PACKAGE);
  if (!native) throw new Error(`Required native terminal package is missing: ${NATIVE_PACKAGE}`);
  for (const name of NATIVE_FILES) await assertPlainFile(path.join(native.directory, name));

  const licenses = [];
  const thirdPartyRoot = path.join(clientRoot, 'licenses', 'third-party');
  const thirdPartyManifest = await readJson(path.join(thirdPartyRoot, 'manifest.json'));
  const supplementary = thirdPartyManifest.packages;
  for (const item of [...supplementary, ...(thirdPartyManifest.additionalNotices ?? [])]) {
    if (typeof item.notice !== 'string' || path.basename(item.notice) !== item.notice) throw new Error('Invalid supplemental notice path.');
    const file = path.join(thirdPartyRoot, item.notice);
    await assertPlainFile(file);
    if (await hashFile(file) !== item.sha256) throw new Error(`Supplemental notice integrity failed: ${item.name}`);
  }
  for (const record of dependencies.packages) licenses.push(...await requireLicenses(record, dependencies.packages, supplementary));
  for (const item of thirdPartyManifest.additionalNotices ?? []) licenses.push(`licenses/third-party/${item.notice}`);
  for (const notice of rgLicenseNotices) licenses.push(notice);
  await assertPlainFile(path.join(clientRoot, 'LICENSE'));

  if (!destination) {
    const suffix = profile === 'lite' ? '' : `-${profile}`;
    destination = path.join(clientRoot, 'output', 'releases', `TheCode-${appPackage.version}${suffix}-${buildInfo.buildId}`);
  }
  destination = await reserveReleaseDirectory(destination);
  progress.destination = destination;
  step(`组装 ${profile} 发行包到 ${destination}（构建 ${buildInfo.display}）`);

  const incomplete = path.join(destination, 'BUILD-INCOMPLETE.json');
  await fs.writeFile(incomplete, JSON.stringify({ state: 'incomplete', profile, createdAt: new Date().toISOString() }, null, 2), { flag: 'wx' });

  // 1. Copy Electron runtime while pruning unused locales (keep only zh-CN.pak & en-US.pak) and default_app.asar.
  await copyPlainTree(electronDist, destination, {
    filter: relative => {
      if (relative === 'resources/default_app.asar') return false;
      if (relative.startsWith('locales/')) {
        return KEEP_LOCALES_SET.has(path.posix.basename(relative).toLowerCase());
      }
      return true;
    },
  });

  // Brand icon via verified set-windows-icon.ps1 (which guards against non-IndependentAgent names), then rename to TheCode.exe.
  const tempBrandExe = path.join(destination, 'IndependentAgent.exe');
  const finalExe = path.join(destination, EXECUTABLE_NAME);
  await fs.rename(path.join(destination, 'electron.exe'), tempBrandExe);
  await brandExecutable(tempBrandExe, path.join(clientRoot, 'desktop', 'icons', 'independent-agent.ico'), clientRoot);
  await fs.rename(tempBrandExe, finalExe);

  // 2. Stage clean app payload into a temporary directory outside destination, then pack into resources/app.asar.
  const stageRoot = await fs.mkdtemp(path.join(os.tmpdir(), `thecode-asar-stage-${randomBytes(3).toString('hex')}-`));
  let asarStats;
  let engineFiles = null;
  let engineEntry = null;
  let codeModeEntry = null;
  try {
    await copyPlainTree(thirdPartyRoot, path.join(stageRoot, 'licenses', 'third-party'));
    for (const name of ['src', 'ui', 'desktop', 'bundled-skills']) {
      await copyPlainTree(path.join(clientRoot, name), path.join(stageRoot, name), {
        filter: relative => isShippablePath(relative) && !FORBIDDEN_FONT_RE.test(relative),
      });
    }
    if (await pathExists(path.join(clientRoot, 'remote-gateway'))) {
      await copyPlainTree(path.join(clientRoot, 'remote-gateway'), path.join(stageRoot, 'remote-gateway'), {
        filter: relative => isShippablePath(relative) && !FORBIDDEN_FONT_RE.test(relative),
      });
    }

    await fs.mkdir(path.join(stageRoot, 'tools'), { recursive: true });
    await fs.copyFile(path.join(clientRoot, 'tools', 'local-bridge-mcp.mjs'), path.join(stageRoot, 'tools', 'local-bridge-mcp.mjs'), constants.COPYFILE_EXCL);
    if (hasRg) {
      await fs.mkdir(path.join(stageRoot, 'tools', 'bin'), { recursive: true });
      await fs.copyFile(rgPath, path.join(stageRoot, 'tools', 'bin', 'rg.exe'), constants.COPYFILE_EXCL);
      await copyPlainTree(rgLicenseDir, path.join(stageRoot, 'licenses', 'native-tools', 'ripgrep'));
      const nativeSources = path.join(clientRoot, 'licenses', 'native-tools', 'SOURCES.md');
      if (await pathExists(nativeSources)) {
        await fs.copyFile(nativeSources, path.join(stageRoot, 'licenses', 'native-tools', 'SOURCES.md'), constants.COPYFILE_EXCL);
      }
    }
    if (await pathExists(toolManifestPath)) {
      await fs.copyFile(toolManifestPath, path.join(stageRoot, 'tools', 'manifest.json'), constants.COPYFILE_EXCL);
    }

    await fs.copyFile(path.join(clientRoot, 'LICENSE'), path.join(stageRoot, 'LICENSE'), constants.COPYFILE_EXCL);
    if (await pathExists(path.join(clientRoot, 'THIRD_PARTY_NOTICES.md'))) {
      await fs.copyFile(path.join(clientRoot, 'THIRD_PARTY_NOTICES.md'), path.join(stageRoot, 'THIRD_PARTY_NOTICES.md'), constants.COPYFILE_EXCL);
    }

    await fs.mkdir(path.join(stageRoot, 'scripts'), { recursive: true });
    await assertPlainFile(path.join(clientRoot, 'scripts', 'runtime-snapshot.mjs'));
    await fs.copyFile(path.join(clientRoot, 'scripts', 'runtime-snapshot.mjs'), path.join(stageRoot, 'scripts', 'runtime-snapshot.mjs'), constants.COPYFILE_EXCL);
    if (await pathExists(path.join(clientRoot, 'scripts', 'acceptance-cleanup.mjs'))) {
      await fs.copyFile(path.join(clientRoot, 'scripts', 'acceptance-cleanup.mjs'), path.join(stageRoot, 'scripts', 'acceptance-cleanup.mjs'), constants.COPYFILE_EXCL);
    }

    const shippedDeps = {};
    for (const [depName, depVer] of Object.entries(appPackage.dependencies ?? {})) {
      if (!isExcludedPackageName(depName, new Set(SLIM_EXCLUDED_PACKAGES))) {
        shippedDeps[depName] = depVer;
      }
    }
    const productionPackage = {
      name: appPackage.name,
      productName: 'The Code',
      version: appPackage.version,
      license: appPackage.license ?? 'Apache-2.0',
      private: true,
      type: 'module',
      main: 'desktop/main.mjs',
      dependencies: shippedDeps,
      engines: appPackage.engines,
    };
    await fs.writeFile(path.join(stageRoot, 'package.json'), JSON.stringify(productionPackage, null, 2) + '\n', { flag: 'wx' });
    await fs.writeFile(path.join(stageRoot, BUILD_INFO_FILE), JSON.stringify(buildInfo, null, 2) + '\n', { flag: 'wx' });

    for (const record of dependencies.packages) {
      await copyPlainTree(record.directory, path.join(stageRoot, record.relative), {
        filter: relative => isSlimDependencyFile(relative),
      });
    }

    if (profile === 'bundled') {
      await copyPlainTree(packageRoot, path.join(stageRoot, 'engine'), { filter: () => true });
    }

    step('打包 resources/app.asar（零散资产归档 + 最小原生解包）');
    const asarTarget = path.join(destination, 'resources', 'app.asar');
    asarStats = await createAsarArchive(stageRoot, asarTarget, {
      unpack: shouldUnpackFromAsar,
    });

    if (profile === 'bundled') {
      const unpackedEngineDir = path.join(destination, 'resources', 'app.asar.unpacked', 'engine');
      engineFiles = await hashInventory(unpackedEngineDir);
      if (JSON.stringify(engineFiles) !== JSON.stringify(sourceEngineFiles)) {
        throw new Error('打包前后引擎套装指纹不符。');
      }
      engineEntry = engineFiles.find(file => file.path === OFFICIAL_ENTRY);
      codeModeEntry = engineFiles.find(file => file.path === 'bin/codex-code-mode-host.exe');
    }
  } finally {
    await fs.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
  }

  // 3. Top-level licenses, snapshot helper & user readme (no browser notices or private target manifests in slim builds).
  if (profile === 'bundled') {
    await fs.mkdir(path.join(destination, 'licenses'), { recursive: true });
    for (const name of ['LICENSE', 'NOTICE']) {
      await fs.copyFile(path.join(projectRoot, name), path.join(destination, 'licenses', `Codex-${name}`), constants.COPYFILE_EXCL);
    }
    await copyPlainTree(path.join(clientRoot, 'licenses', 'code-mode'), path.join(destination, 'licenses', 'code-mode'));
  }
  if (await pathExists(path.join(clientRoot, 'THIRD_PARTY_NOTICES.md'))) {
    await fs.copyFile(path.join(clientRoot, 'THIRD_PARTY_NOTICES.md'), path.join(destination, 'THIRD_PARTY_NOTICES.md'), constants.COPYFILE_EXCL);
  }
  await fs.writeFile(path.join(destination, 'runtime-snapshot.cmd'), snapshotCommand(), { flag: 'wx' });
  await fs.writeFile(path.join(destination, '使用说明.txt'), [
    `The Code — Windows x64 便携版（${profile === 'lite' ? '公版瘦身档 lite' : '离线引擎档 bundled'}）`,
    `构建：${buildInfo.display}（${buildInfo.builtAt}）`, '',
    `双击本目录 ${EXECUTABLE_NAME} 直接启动，无需安装 Node.js 或 npm。`,
    '首次启动的连接为空。请自行配置中转地址/模型/密钥；本包不包含个人配置、历史或凭据。',
    `直接双击时，运行数据位于 ${EXECUTABLE_NAME} 旁 data 目录。移动整个发行文件夹时请一并保留 data。`,
    `固定数据目录：${EXECUTABLE_NAME} --data-root "<程序目录以外的绝对数据目录>"（兼容旧参数 --bai-data-root）。`,
    profile === 'lite'
      ? `按需重组件：Codex 引擎（v${DEFAULT_ENGINE_VERSION}）与隔离 Playwright Chromium（r${BROWSER_REVISION}）均未预打入安装包，首次使用时按需下载并自动做 SHA-256 校验。`
      : `离线引擎已随包附带；隔离 Playwright Chromium（r${BROWSER_REVISION}）未预打入安装包，首次使用时按需下载并自动校验。`,
    '免签放行说明：开源发行版未购买商业 EV 签名证书；若 Windows SmartScreen 提示，点击「更多信息 → 仍要运行」即可。', '',
    '离线快照（先退出应用，所有路径须绝对）：',
    '  runtime-snapshot.cmd create --runtime "<本目录绝对路径>\\data" --destination "<不存在的快照目录>"',
    '  runtime-snapshot.cmd inspect --snapshot "<快照目录绝对路径>"',
    '  runtime-snapshot.cmd restore --snapshot "<快照目录绝对路径>\\snapshot" --destination "<不存在的新data目录>"', '',
    '许可证：Apache-2.0（详见 LICENSE、LICENSES.chromium.html 与 THIRD_PARTY_NOTICES.md）。',
    'manifest.json 记录全部载荷文件 SHA-256；manifest.sha256 单独校验 manifest.json。', '',
  ].join('\r\n'), { flag: 'wx' });

  step('计算全部载荷的 SHA-256 并写出清单');
  const files = await hashInventory(destination, { exclude: ['BUILD-INCOMPLETE.json'] });
  const manifest = {
    schema: 2,
    product: 'The Code',
    profile,
    version: appPackage.version,
    build: {
      channel: buildInfo.channel,
      tag: buildInfo.tag,
      profile,
      buildId: buildInfo.buildId,
      display: buildInfo.display,
      git: buildInfo.git,
      file: `resources/app.asar/${BUILD_INFO_FILE}`,
    },
    builtAt: buildInfo.builtAt,
    platform: 'win32',
    arch: 'x64',
    format: 'electron-asar-portable',
    executable: EXECUTABLE_NAME,
    application: 'resources/app.asar',
    unpackedApplication: asarStats.unpackedDir ? 'resources/app.asar.unpacked' : null,
    locales: KEEP_ELECTRON_LOCALES,
    asar: {
      file: 'resources/app.asar',
      bytes: asarStats.asarBytes,
      packedFiles: asarStats.packedFiles,
      unpackedFiles: asarStats.unpackedFiles,
    },
    runtime: 'data',
    externalRuntime: {
      argument: '--data-root',
      legacyArgument: '--bai-data-root',
      selection: 'explicit_only_no_inherited_CODEX_HOME',
      format: RUNTIME_FORMAT,
      singleWriterLock: 'host.lock',
    },
    historyArchive: {
      format: 1,
      storage: 'data/history-archives',
      source: 'explicit_sessions_only',
      zstd: 'streaming_node_builtin',
      search: 'SQLite_FTS5_trigram',
      continuation: 'selected_quoted_text_draft_only',
      completeBackup: false,
    },
    relayInference: {
      redirects: 'engine_managed',
      automaticRequestRetries: 3,
      automaticStreamRetries: 4,
      hostAutomaticRetries: 0,
      officialAccountAuth: false,
    },
    electron: {
      version: electronVersion,
      source: 'node_modules/electron/dist',
      license: 'LICENSE',
      chromiumNotices: 'LICENSES.chromium.html',
    },
    engine: profile === 'bundled'
      ? {
          ...engineEntry,
          mode: 'bundled',
          bundled: true,
          component: COMPONENT_ENGINE,
          identity: verifiedEngine.identity,
          version: meta.version,
          tag: `rust-v${meta.version}`,
          variant: meta.variant,
          bundledPath: `resources/app.asar.unpacked/engine/${OFFICIAL_ENTRY}`,
          files: engineFiles,
          versionVerified: true,
        }
      : {
          mode: 'on-demand',
          bundled: false,
          component: COMPONENT_ENGINE,
          variant: 'codex-app-server',
          version: DEFAULT_ENGINE_VERSION,
          tag: `rust-v${DEFAULT_ENGINE_VERSION}`,
          bundledPath: null,
          sha256: null,
        },
    codeModeHost: profile === 'bundled'
      ? { ...codeModeEntry, bundledPath: 'resources/app.asar.unpacked/engine/bin/codex-code-mode-host.exe' }
      : { mode: 'on-demand', bundled: false, component: COMPONENT_ENGINE },
    dependencies: dependencies.packages.map(({ name, version, license, relative }) => ({
      name,
      version,
      license,
      path: `resources/app.asar/${relative}`,
    })),
    foundation: {
      skills: ['direct-research', 'local-documents', 'self-maintenance'],
      nodeRuntime: 'managed-electron-as-node-or-system-node',
      nativeTools: nativeToolRecords,
      browser: {
        mode: 'on-demand',
        bundled: false,
        component: COMPONENT_BROWSER,
        revision: BROWSER_REVISION,
      },
    },
    dependencyNotices: licenses.map(name => `resources/app.asar/${name}`),
    skippedOptionalDependencies: dependencies.skippedOptional,
    privacy: {
      sourceRuntimeCopied: false,
      officialResourcesCopied: false,
      credentialsCopied: false,
      initialConnection: 'empty',
    },
    launch: `Double-click ${EXECUTABLE_NAME}; no separately installed Node.js or npm required.`,
    integrity: {
      algorithm: 'sha256',
      payloads: 'files',
      metadata: ['manifest.json', 'manifest.sha256'],
      manifestDigest: 'manifest.sha256',
    },
    files,
  };
  const manifestPath = path.join(destination, 'manifest.json');
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  await fs.writeFile(path.join(destination, 'manifest.sha256'), `${await hashFile(manifestPath)}  manifest.json\n`, { flag: 'wx' });
  await fs.unlink(incomplete);
  progress.directoryComplete = true;

  let archiveInfo = null;
  let archiveFailed = false;
  if (archive) {
    const archivePath = `${destination}.zip`;
    step(`生成便携压缩包 ${archivePath}`);
    try {
      const built = await archiveBuilder(destination, archivePath);
      archiveInfo = { ok: true, ...built, error: null };
    } catch (archiveErr) {
      archiveFailed = true;
      await fs.rm(archivePath, { force: true }).catch(() => {});
      archiveInfo = {
        ok: false,
        archivePath,
        archiveBytes: 0,
        error: archiveErr?.message || String(archiveErr),
      };
    }
  }

  let prunedReleases = { kept: [], removed: [], skipped: [] };
  if (Number.isInteger(keepReleases) && keepReleases > 0) {
    step(`自动裁剪旧构建包（仅留最近 ${keepReleases} 个）`);
    prunedReleases = await pruneOldReleases(path.dirname(destination), { keep: keepReleases, protect: [destination] });
  }

  const totalPayloadBytes = files.reduce((total, entry) => total + entry.size, 0);
  return {
    result: archiveFailed ? 'archive-failed' : 'passed',
    directoryComplete: true,
    profile,
    destination,
    executable: EXECUTABLE_NAME,
    version: buildInfo.version,
    channel: buildInfo.channel,
    buildId: buildInfo.buildId,
    display: buildInfo.display,
    commit: buildInfo.git.commit,
    dirty: buildInfo.git.dirty,
    payloadFiles: files.length,
    totalPayloadBytes,
    totalPayloadMB: Number((totalPayloadBytes / (1024 * 1024)).toFixed(2)),
    asarBytes: asarStats.asarBytes,
    asarPackedFiles: asarStats.packedFiles,
    asarUnpackedFiles: asarStats.unpackedFiles,
    engineSha256: engineEntry?.sha256 ?? null,
    archive: archiveInfo,
    prunedReleases,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseBuildArguments(process.argv.slice(2));
    if (options.help) process.stdout.write(options.help + '\n');
    else {
      const report = await buildPortable(options);
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      if (report.result !== 'passed') process.exitCode = 1;
    }
  } catch (error) { process.stderr.write(`打包失败（Portable build failed）：${error.message}\n`); process.exitCode = 1; }
}
