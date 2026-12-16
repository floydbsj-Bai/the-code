import fs from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertNoLinks } from '../src/profile-store.mjs';
import {
  ENGINE_BASELINE,
  EXECUTABLE_NAME,
  listAsarEntries,
  readAsarFile,
  readAsarHeader,
} from './build-portable.mjs';
import {
  FORBIDDEN_FONT_RULES,
  PERSONAL_LEAK_RULES,
  SECRET_LEAK_RULES,
  scanTextForLeaks,
} from './check-gate.mjs';
import { OFFICIAL_ENTRY, OFFICIAL_PACKAGE_FILES, readEnginePackage } from '../src/engine-support.mjs';

export const DEFAULT_MAX_FILES_LITE = 60;
export const DEFAULT_MAX_FILES_BUNDLED = 90;

const TEXT_ASSET_EXT_RE = /\.(?:mjs|cjs|js|json|css|html|txt|md|cmd|bat|ps1|sh|yml|yaml)$/i;
const FORBIDDEN_MAINTENANCE_FILE = ['maintenance-', 'target.json'].join('');
const STRICT_FONT_WORD_RE = new RegExp(['Harmony', 'OS'].join(''), 'i');
const FORBIDDEN_RELEASE_PATH_RE = new RegExp(
  [
    ['maintenance-', 'target\\.json'].join(''),
    ['Harmony', 'OS'].join(''),
    '\\.env(?:\\.|$)',
    '\\.(?:pem|key|pfx|p12)$',
  ].join('|'),
  'i',
);

function isOwnedAsarTextAsset(relPosix) {
  if (!TEXT_ASSET_EXT_RE.test(relPosix)) return false;
  if (relPosix.startsWith('node_modules/') || relPosix.startsWith('ui/vendor/') || relPosix.startsWith('licenses/')) {
    return false;
  }
  return true;
}

function scanReleaseTextStrict(relPath, content) {
  const hits = scanTextForLeaks(relPath, content, { includeFontRules: true });
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (STRICT_FONT_WORD_RE.test(lines[i])) {
      if (!hits.some(h => h.line === i + 1 && h.rule === 'forbidden-commercial-font')) {
        hits.push({ file: relPath, line: i + 1, rule: 'forbidden-commercial-font' });
      }
    }
  }
  return hits;
}

/**
 * Scan release directory paths, top-level/unpacked text assets, and `resources/app.asar`
 * header + owned text assets for personal leaks, secret literals, and commercial font traces.
 *
 * @param {string} root
 * @param {Array<{ path: string, size: number }>} manifestFiles
 * @param {{ asarPath?: string, asarParsed?: Awaited<ReturnType<typeof readAsarHeader>>, asarEntries?: ReturnType<typeof listAsarEntries> }} [asarInfo]
 */
export async function scanReleaseCompliance(root, manifestFiles, asarInfo = {}) {
  const violations = [];

  // 1. Path-level checks on release directory inventory.
  for (const entry of manifestFiles) {
    if (FORBIDDEN_RELEASE_PATH_RE.test(entry.path)) {
      violations.push({ file: entry.path, line: 0, rule: 'forbidden-release-path' });
    }
    for (const rule of [...PERSONAL_LEAK_RULES, ...FORBIDDEN_FONT_RULES]) {
      if (rule.re.test(entry.path)) {
        violations.push({ file: entry.path, line: 0, rule: rule.id });
      }
    }
  }

  // 2. Content checks on top-level & unpacked text assets (skip multi-MB third-party Chromium credits).
  for (const entry of manifestFiles) {
    if (!TEXT_ASSET_EXT_RE.test(entry.path)) continue;
    if (entry.size > 4 * 1024 * 1024) continue;
    if (/^(?:LICENSES\.chromium\.html|licenses\/)/i.test(entry.path)) continue;
    if (/\/node_modules\//i.test(entry.path) || /\/ui\/vendor\//i.test(entry.path)) continue;
    const abs = path.join(root, ...entry.path.split('/'));
    const text = await fs.readFile(abs, 'utf8');
    violations.push(...scanReleaseTextStrict(entry.path, text));
  }

  // 3. ASAR header manifest & owned text asset scan.
  if (asarInfo.asarPath && asarInfo.asarParsed && Array.isArray(asarInfo.asarEntries)) {
    const headerHits = scanTextForLeaks('resources/app.asar#<header>', asarInfo.asarParsed.headerJson, { includeFontRules: true });
    violations.push(...headerHits);
    for (const entry of asarInfo.asarEntries) {
      if (FORBIDDEN_RELEASE_PATH_RE.test(entry.path)) {
        violations.push({ file: `resources/app.asar/${entry.path}`, line: 0, rule: 'forbidden-asar-entry' });
      }
      if (!isOwnedAsarTextAsset(entry.path) || entry.size > 4 * 1024 * 1024) continue;
      const content = (await readAsarFile(asarInfo.asarPath, entry.path, { parsed: asarInfo.asarParsed })).toString('utf8');
      violations.push(...scanReleaseTextStrict(`resources/app.asar/${entry.path}`, content));
    }
  }

  return violations;
}

export async function verifyPortable(release, options = {}) {
  if (typeof release !== 'string' || !path.isAbsolute(release)) throw new Error('请提供发行目录的绝对路径。');
  const root = path.resolve(release);
  await assertNoLinks(root);

  const manifestBytes = await fs.readFile(path.join(root, 'manifest.json'));
  const sha256 = createHash('sha256').update(manifestBytes).digest('hex');
  if ((await fs.readFile(path.join(root, 'manifest.sha256'), 'utf8')).trim() !== sha256 + '  manifest.json') {
    throw new Error('发行清单指纹不符。');
  }
  const manifest = JSON.parse(manifestBytes);
  const engine = manifest.engine;
  if (!Array.isArray(manifest.files) || !engine) throw new Error('发行清单结构无效。');

  const isAsarPortable = manifest.format === 'electron-asar-portable';
  const profile = isAsarPortable ? (manifest.profile ?? 'lite') : 'legacy';
  if (isAsarPortable && !['lite', 'bundled'].includes(profile)) {
    throw new Error(`发行清单档位无效：${profile}`);
  }

  const expected = new Set(['manifest.json', 'manifest.sha256']);
  const failures = [];
  let bytes = 0;
  let cursor = 0;

  for (const entry of manifest.files) {
    if (
      !entry.path
      || path.posix.isAbsolute(entry.path)
      || /[\\\x00-\x1f:*]/.test(entry.path)
      || entry.path.split('/').some(part => !part || part === '.' || part === '..')
      || expected.has(entry.path)
    ) {
      throw new Error('清单路径无效或重复。');
    }
    expected.add(entry.path);
    bytes += entry.size;
  }

  const inventory = new Map(manifest.files.map(entry => [entry.path, entry]));

  // Enforce strict file-count ceilings for slim ASAR builds.
  if (isAsarPortable) {
    const maxFiles = Number.isInteger(options.maxFiles)
      ? options.maxFiles
      : (profile === 'lite' ? DEFAULT_MAX_FILES_LITE : DEFAULT_MAX_FILES_BUNDLED);
    if (manifest.files.length > maxFiles) {
      failures.push(`payloadFiles(${manifest.files.length}) exceeds ${profile} ceiling (${maxFiles})`);
    }
    if (manifest.executable !== EXECUTABLE_NAME || !inventory.has(EXECUTABLE_NAME)) {
      failures.push(`missing expected executable ${EXECUTABLE_NAME}`);
    }
    if (inventory.has(FORBIDDEN_MAINTENANCE_FILE) || existsSync(path.join(root, FORBIDDEN_MAINTENANCE_FILE))) {
      failures.push(`forbidden ${FORBIDDEN_MAINTENANCE_FILE} present`);
    }
  }

  // Validate engine presence / absence according to profile.
  if (isAsarPortable && profile === 'lite') {
    if (engine.bundled !== false || engine.mode !== 'on-demand') {
      throw new Error('lite 档位清单必须声明引擎为按需下载（mode=on-demand, bundled=false）。');
    }
    if (manifest.files.some(entry => entry.path.includes('/engine/') || entry.path.includes('/playwright/'))) {
      failures.push('lite build must not bundle engine or playwright binaries');
    }
  } else if (isAsarPortable && profile === 'bundled') {
    const engineRoot = 'resources/app.asar.unpacked/engine';
    const enginePath = `${engineRoot}/${OFFICIAL_ENTRY}`;
    if (engine.bundled !== true || engine.bundledPath !== enginePath) {
      throw new Error('bundled 档位发行清单引擎路径无效。');
    }
    if (inventory.get(enginePath)?.sha256 !== engine.sha256) {
      throw new Error('引擎指纹未与负载清单绑定。');
    }
    const metadata = await readEnginePackage(path.join(root, ...engineRoot.split('/')));
    const declared = new Map(engine.files?.map(entry => [entry.path, entry]));
    const payload = manifest.files.filter(entry => entry.path.startsWith(`${engineRoot}/`));
    if (
      metadata.version !== engine.version
      || engine.identity !== `codex-app-server ${metadata.version}`
      || !OFFICIAL_PACKAGE_FILES.every(name => declared.has(name))
      || declared.size !== payload.length
      || payload.some(entry => {
        const match = declared.get(entry.path.slice(engineRoot.length + 1));
        return match?.sha256 !== entry.sha256 || match?.size !== entry.size;
      })
    ) {
      throw new Error('官方引擎套装清单不符。');
    }
  } else {
    // Legacy `electron-resources-app-portable` compatibility path.
    const official = engine.variant === 'codex-app-server';
    const engineRoot = 'resources/app/engine';
    const enginePath = `${engineRoot}/${official ? OFFICIAL_ENTRY : 'bai-agent.exe'}`;
    if (engine.bundledPath !== enginePath || (!official && engine.sha256 !== ENGINE_BASELINE.sha256)) {
      throw new Error('发行清单引擎身份不符。');
    }
    if (inventory.get(enginePath)?.sha256 !== engine.sha256) throw new Error('引擎指纹未与负载清单绑定。');
    if (official) {
      const metadata = await readEnginePackage(path.join(root, engineRoot));
      const declared = new Map(engine.files?.map(entry => [entry.path, entry]));
      const payload = manifest.files.filter(entry => entry.path.startsWith(`${engineRoot}/`));
      if (
        metadata.version !== engine.version
        || engine.identity !== `codex-app-server ${metadata.version}`
        || !OFFICIAL_PACKAGE_FILES.every(name => declared.has(name))
        || declared.size !== payload.length
        || payload.some(entry => {
          const match = declared.get(entry.path.slice(engineRoot.length + 1));
          return match?.sha256 !== entry.sha256 || match?.size !== entry.size;
        })
      ) {
        throw new Error('官方引擎套装清单不符。');
      }
    }
  }

  // Verify every payload file size & streaming SHA-256 concurrently.
  async function verifyWorker() {
    while (cursor < manifest.files.length) {
      const entry = manifest.files[cursor++];
      const file = path.join(root, ...entry.path.split('/'));
      await assertNoLinks(file);
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== entry.size) {
        failures.push(entry.path);
        continue;
      }
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      if (hash.digest('hex') !== entry.sha256) failures.push(entry.path);
    }
  }
  await Promise.all(Array.from({ length: 4 }, verifyWorker));

  // Detect any unlisted extra files or directories (or symlinks).
  const extras = [];
  async function walk(relative = '') {
    for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
      const item = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error('发行目录含链接。');
      if (entry.isDirectory()) {
        if (!relative && entry.name === 'data') extras.push(item);
        else await walk(item);
      } else if (!expected.has(item)) {
        extras.push(item);
      }
    }
  }
  await walk();

  // Validate ASAR structure & build-info.json.
  let build = null;
  let asarPath = null;
  let asarParsed = null;
  let asarEntries = null;
  if (isAsarPortable) {
    asarPath = path.join(root, 'resources', 'app.asar');
    if (!inventory.has('resources/app.asar') || !existsSync(asarPath)) {
      failures.push('resources/app.asar（缺失）');
    } else {
      try {
        asarParsed = await readAsarHeader(asarPath);
        asarEntries = listAsarEntries(asarParsed.header);
        for (const entry of asarEntries) {
          if (entry.unpacked) {
            const unpackedRel = `resources/app.asar.unpacked/${entry.path}`;
            if (!inventory.has(unpackedRel)) {
              failures.push(`missing unpacked entry: ${unpackedRel}`);
            }
          }
        }
        // If ripgrep binary is shipped, its license notices must also be present inside app.asar.
        const shipsRg = inventory.has('resources/app.asar.unpacked/tools/bin/rg.exe');
        if (shipsRg && !asarEntries.some(e => e.path.startsWith('licenses/native-tools/ripgrep/'))) {
          failures.push('missing ripgrep license notices for bundled tools/bin/rg.exe');
        }
        if (manifest.build) {
          const buildInfoRel = String(manifest.build.file).replace(/^resources\/app\.asar\//, '');
          const info = JSON.parse((await readAsarFile(asarPath, buildInfoRel, { parsed: asarParsed })).toString('utf8'));
          if (info.buildId !== manifest.build.buildId || info.version !== manifest.version || info.profile !== profile) {
            failures.push('build-info.json（与清单不一致）');
          }
          build = {
            version: info.version,
            channel: info.channel,
            profile: info.profile,
            buildId: info.buildId,
            display: info.display,
            commit: info.git?.commit ?? null,
            dirty: info.git?.dirty ?? null,
            builtAt: info.builtAt,
          };
        }
      } catch (error) {
        failures.push(`resources/app.asar（解析失败：${error.message}）`);
      }
    }
  } else if (manifest.build) {
    try {
      const info = JSON.parse(await fs.readFile(path.join(root, ...String(manifest.build.file).split('/')), 'utf8'));
      if (info.buildId !== manifest.build.buildId || info.version !== manifest.version) failures.push('build-info.json（与清单不一致）');
      build = {
        version: info.version,
        channel: info.channel,
        buildId: info.buildId,
        display: info.display,
        commit: info.git?.commit ?? null,
        dirty: info.git?.dirty ?? null,
        builtAt: info.builtAt,
      };
    } catch {
      failures.push('build-info.json（缺失或无法读取）');
    }
  }

  // Hard compliance hygiene scan (zero personal paths, zero secrets, zero commercial font assets).
  const hygieneViolations = await scanReleaseCompliance(root, manifest.files, {
    asarPath,
    asarParsed,
    asarEntries,
  });

  const passed = failures.length === 0 && extras.length === 0 && hygieneViolations.length === 0;
  const result = {
    result: passed ? 'passed' : 'failed',
    release: root,
    profile,
    format: manifest.format,
    build: build ?? 'absent-before-0.2.0',
    manifestSha256: sha256,
    payloadFiles: manifest.files.length,
    payloadBytes: bytes,
    asarEntries: asarEntries ? asarEntries.length : null,
    hashFailures: failures,
    unexpectedPaths: extras,
    hygieneViolations: hygieneViolations.slice(0, 32),
    engineSha256: manifest.engine.sha256 ?? null,
    historyArchive: manifest.historyArchive,
    relayInference: manifest.relayInference,
  };
  if (!passed) throw new Error(JSON.stringify(result));
  return result;
}

function parseVerifyArgs(args) {
  let release = null;
  let maxFiles = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--max-files') {
      const next = args[++i];
      if (!/^\d+$/.test(next ?? '')) throw new Error('--max-files 必须是正整数。');
      maxFiles = Number.parseInt(next, 10);
    } else if (arg.startsWith('--max-files=')) {
      const val = arg.slice('--max-files='.length);
      if (!/^\d+$/.test(val)) throw new Error('--max-files 必须是正整数。');
      maxFiles = Number.parseInt(val, 10);
    } else if (!arg.startsWith('--') && release === null) {
      release = arg;
    } else {
      throw new Error('用法：node scripts/verify-portable.mjs <发行目录绝对路径> [--max-files <上限>]');
    }
  }
  if (!release) throw new Error('用法：node scripts/verify-portable.mjs <发行目录绝对路径> [--max-files <上限>]');
  return { release, ...(maxFiles !== null ? { maxFiles } : {}) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { release, maxFiles } = parseVerifyArgs(process.argv.slice(2));
    process.stdout.write(JSON.stringify(await verifyPortable(release, { maxFiles }), null, 2) + '\n');
  } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
