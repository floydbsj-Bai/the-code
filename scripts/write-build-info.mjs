#!/usr/bin/env node
/**
 * Generate a canonical `build-info.json` payload matching `src/build-identity.mjs`
 * so cross-platform `electron-builder` installers (NSIS / DMG / AppImage / DEB)
 * embed real build provenance inside `resources/app.asar/build-info.json`.
 *
 * Usage:
 *   node scripts/write-build-info.mjs [--out <path>] [--channel <stable|candidate>] [--tag <tag>] [--profile <lite|bundled>]
 */
import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_INFO_FILE, normalizeBuildIdentity, readGitHead } from '../src/build-identity.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAFE_TAG_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/;

function formatBuildStamp(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  return `${y}${m}${d}-${hh}${mm}`;
}

function readGitMetadata(clientRoot) {
  const fallback = readGitHead(clientRoot);
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: clientRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: clientRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    const statusOut = execFileSync('git', ['status', '--porcelain'], {
      cwd: clientRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    return {
      commit: /^[0-9a-f]{40}$/.test(commit) ? commit : (fallback?.commit ?? null),
      branch: branch && branch !== 'HEAD' ? branch : (fallback?.branch ?? null),
      dirty: statusOut.length > 0,
    };
  } catch {
    return {
      commit: fallback?.commit ?? null,
      branch: fallback?.branch ?? null,
      dirty: null,
    };
  }
}

/**
 * Create a normalized `build-info.json` object for packaged installers.
 * @param {{
 *   clientRoot?: string,
 *   channel?: 'stable' | 'candidate',
 *   tag?: string | null,
 *   profile?: 'lite' | 'bundled',
 *   now?: Date,
 * }} [options]
 */
export async function generateBuildInfo({
  clientRoot = DEFAULT_ROOT,
  channel = null,
  tag = null,
  profile = 'lite',
  now = new Date(),
} = {}) {
  const resolvedRoot = path.resolve(clientRoot);
  const pkg = JSON.parse(await fs.readFile(path.join(resolvedRoot, 'package.json'), 'utf8'));
  const pkgBuild = pkg.theCodeBuild && typeof pkg.theCodeBuild === 'object' ? pkg.theCodeBuild : {};
  const effChannel = channel === 'stable' || channel === 'candidate'
    ? channel
    : (pkgBuild.channel === 'stable' || pkgBuild.channel === 'candidate' ? pkgBuild.channel : 'stable');
  const rawTag = tag ?? pkgBuild.tag ?? (effChannel === 'stable' ? 'oss' : 'candidate');
  const effTag = typeof rawTag === 'string' && SAFE_TAG_RE.test(rawTag) ? rawTag : 'oss';
  const git = readGitMetadata(resolvedRoot);
  const buildId = `${effTag}.${formatBuildStamp(now)}`;

  const identity = normalizeBuildIdentity({
    version: pkg.version,
    channel: effChannel,
    tag: effTag,
    buildId,
    builtAt: now.toISOString(),
    git,
  }, { fallbackVersion: pkg.version, source: 'package' });

  return {
    ...identity,
    profile: profile === 'bundled' ? 'bundled' : 'lite',
    electronVersion: pkg.devDependencies?.electron ?? null,
  };
}

/**
 * Write `build-info.json` to `outPath` (defaults to `<clientRoot>/build-info.json`).
 * @param {{
 *   clientRoot?: string,
 *   outPath?: string,
 *   channel?: 'stable' | 'candidate',
 *   tag?: string | null,
 *   profile?: 'lite' | 'bundled',
 * }} [options]
 */
export async function writeBuildInfoFile(options = {}) {
  const resolvedRoot = path.resolve(options.clientRoot ?? DEFAULT_ROOT);
  const outPath = path.resolve(options.outPath ?? path.join(resolvedRoot, BUILD_INFO_FILE));
  const payload = await generateBuildInfo({ ...options, clientRoot: resolvedRoot });
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return { outPath, payload };
}

function parseArgs(argv) {
  const opts = { clientRoot: DEFAULT_ROOT, outPath: null, channel: null, tag: null, profile: 'lite' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' && argv[i + 1]) opts.outPath = argv[++i];
    else if (a.startsWith('--out=')) opts.outPath = a.slice(6);
    else if (a === '--channel' && argv[i + 1]) opts.channel = argv[++i];
    else if (a.startsWith('--channel=')) opts.channel = a.slice(10);
    else if (a === '--tag' && argv[i + 1]) opts.tag = argv[++i];
    else if (a.startsWith('--tag=')) opts.tag = a.slice(6);
    else if (a === '--profile' && argv[i + 1]) opts.profile = argv[++i];
    else if (a.startsWith('--profile=')) opts.profile = a.slice(10);
  }
  return opts;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const opts = parseArgs(process.argv.slice(2));
  const { outPath, payload } = await writeBuildInfoFile(opts);
  console.log(JSON.stringify({ ok: true, outPath, display: payload.display, buildId: payload.buildId, shortCommit: payload.git?.shortCommit ?? null }));
}
