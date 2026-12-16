#!/usr/bin/env node
/**
 * Cross-platform unsigned installer wrapper for `electron-builder` that:
 *  1. Generates a fresh `build-info.json` at the repo root before packing so `app.asar` embeds
 *     full build identity provenance (eliminating `development` fallback in NSIS / DMG / AppImage).
 *  2. Invokes pinned `electron-builder@26.0.12` for `--target=win|mac|linux`.
 *  3. Always cleans up the temporary root `build-info.json` in `finally` so the git tree stays clean.
 *
 * Usage:
 *   node scripts/dist-with-build-info.mjs --target=win [--channel=candidate] [--tag=v3-wave5] [-- <extra electron-builder args>]
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_INFO_FILE } from '../src/build-identity.mjs';
import { writeBuildInfoFile } from './write-build-info.mjs';

const CLIENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ELECTRON_BUILDER_PKG = 'electron-builder@26.0.12';

const TARGET_ARGS = Object.freeze({
  win: ['--win', '--x64'],
  mac: ['--mac', '--arm64', '--x64'],
  linux: ['--linux', '--x64'],
});

function parseArgs(argv) {
  const opts = { target: null, channel: null, tag: null, dryRun: false, extraArgs: [] };
  let passthrough = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (passthrough) {
      opts.extraArgs.push(a);
      continue;
    }
    if (a === '--') {
      passthrough = true;
    } else if (a.startsWith('--target=')) {
      opts.target = a.slice(9).trim().toLowerCase();
    } else if (a === '--target' && argv[i + 1]) {
      opts.target = argv[++i].trim().toLowerCase();
    } else if (a.startsWith('--channel=')) {
      opts.channel = a.slice(10).trim();
    } else if (a.startsWith('--tag=')) {
      opts.tag = a.slice(6).trim();
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else {
      opts.extraArgs.push(a);
    }
  }
  return opts;
}

function runCommand(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32';
    const child = spawn(command, args, {
      cwd,
      stdio: 'inherit',
      shell: isWin && !path.isAbsolute(command),
      windowsHide: false,
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (signal) resolve(128);
      else resolve(code ?? 1);
    });
  });
}

function resolveBuilderInvocation(target, extraArgs) {
  const localBin = path.join(
    CLIENT_ROOT,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder',
  );
  const coreArgs = [
    ...TARGET_ARGS[target],
    '--config',
    'electron-builder.yml',
    '--publish',
    'never',
    ...extraArgs,
  ];
  if (existsSync(localBin)) {
    return { command: localBin, args: coreArgs };
  }
  return { command: 'npx', args: ['--yes', ELECTRON_BUILDER_PKG, ...coreArgs] };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.target || !Object.hasOwn(TARGET_ARGS, opts.target)) {
    console.error('用法：node scripts/dist-with-build-info.mjs --target=win|mac|linux [--channel=stable|candidate] [--tag=<tag>] [--dry-run] [-- <electron-builder args>]');
    process.exit(2);
  }

  const buildInfoPath = path.join(CLIENT_ROOT, BUILD_INFO_FILE);
  const rootHash = createHash('sha256').update(CLIENT_ROOT).digest('hex').slice(0, 12);
  const lockPath = path.join(os.tmpdir(), `the-code-dist-${rootHash}.lock`);
  let lockHandle = null;
  try {
    lockHandle = await fs.open(lockPath, 'wx');
    await lockHandle.writeFile(`${process.pid}\n${opts.target}\n${new Date().toISOString()}\n`, 'utf8');
  } catch (err) {
    if (err?.code === 'EEXIST') {
      console.error(`[dist] 检测到另一个打包进程正在运行（锁文件：${lockPath}），已中止以避免 build-info.json 并发冲突。`);
      process.exit(1);
    }
    throw err;
  }

  // Snapshot any pre-existing build-info.json so we restore it faithfully instead of deleting user state.
  let previousBuildInfo = null;
  if (existsSync(buildInfoPath)) {
    previousBuildInfo = await fs.readFile(buildInfoPath);
  }

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (previousBuildInfo !== null) {
        await fs.writeFile(buildInfoPath, previousBuildInfo);
      } else if (existsSync(buildInfoPath)) {
        await fs.rm(buildInfoPath, { force: true });
      }
    } catch { /* best-effort restore */ }
    try {
      await lockHandle?.close();
    } catch { /* ignore */ }
    await fs.rm(lockPath, { force: true }).catch(() => {});
  };

  const onSignal = sig => {
    void cleanup().finally(() => process.exit(sig === 'SIGINT' ? 130 : 143));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const { payload } = await writeBuildInfoFile({
      clientRoot: CLIENT_ROOT,
      outPath: buildInfoPath,
      channel: opts.channel,
      tag: opts.tag,
      profile: 'lite',
    });
    console.log(`[dist] 已注入 ${BUILD_INFO_FILE}：${payload.display}`);

    const invocation = resolveBuilderInvocation(opts.target, opts.extraArgs);
    if (opts.dryRun) {
      console.log(JSON.stringify({ dryRun: true, buildInfo: payload, command: invocation.command, args: invocation.args }));
      process.exitCode = 0;
    } else {
      const exitCode = await runCommand(invocation.command, invocation.args, CLIENT_ROOT);
      process.exitCode = exitCode;
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await cleanup();
  }
}
