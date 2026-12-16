import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createZstdDecompress } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ENGINE_VERSION, OFFICIAL_PACKAGE_FILES, readEnginePackage } from '../src/engine-support.mjs';
import { assertNoLinks } from '../src/profile-store.mjs';
import { hashFile } from './build-portable.mjs';

const clientRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assetName = 'codex-app-server-package-x86_64-pc-windows-msvc.tar.zst';
const run = promisify(execFile);

async function fetchEngine(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('用法：node scripts/fetch-engine.mjs [0.177.4]');
  const cache = path.resolve(clientRoot, '../engine-cache');
  const destination = path.join(cache, `codex-${version}`);
  await assertNoLinks(cache);
  if (await fs.lstat(destination).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) {
    if ((await readEnginePackage(destination)).version !== version) throw new Error('现有缓存版本不符。');
    return { destination, version, cached: true };
  }
  await fs.mkdir(cache, { recursive: true });
  const staging = await fs.mkdtemp(path.join(cache, `.fetch-${version}-`));
  try {
    const controller = AbortSignal.timeout(600000);
    const url = `https://github.com/openai/codex/releases/download/rust-v${version}/${assetName}`;
    const response = await fetch(url, { signal: controller });
    if (!response.ok || !response.body) throw new Error(`GitHub 下载失败（HTTP ${response.status}）。`);
    const archive = path.join(staging, assetName), tar = path.join(staging, 'package.tar');
    const unpacked = path.join(staging, 'unpacked');
    await fs.mkdir(unpacked);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(archive, { flags: 'wx' }), { signal: controller });
    const sha256 = await hashFile(archive);
    await pipeline(createReadStream(archive), createZstdDecompress(), createWriteStream(tar, { flags: 'wx' }), { signal: controller });
    const windowsTar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    const tarCommand = process.platform === 'win32' ? windowsTar : 'tar';
    const options = { windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024 };
    const { stdout } = await run(tarCommand, ['-tf', tar], options);
    const { stdout: listing } = await run(tarCommand, ['-tvf', tar], options);
    const normalize = name => name.replace(/^\.\//, '').replace(/\/$/, '');
    const names = stdout.trim().split(/\r?\n/).map(normalize);
    const allowedDirs = new Set(['', 'bin', 'codex-path', 'codex-resources']);
    const details = listing.trim().split(/\r?\n/);
    if (new Set(names).size !== names.length || details.length !== names.length
      || details.some((line, index) => !(line.startsWith('d') ? allowedDirs.has(names[index]) : line.startsWith('-') && OFFICIAL_PACKAGE_FILES.includes(names[index])))
      || !OFFICIAL_PACKAGE_FILES.every(name => names.includes(name))) throw new Error('官方归档布局无效。');
    await run(tarCommand, ['-xf', tar, '-C', unpacked], options);
    if ((await readEnginePackage(unpacked)).version !== version) throw new Error('下载套装版本不符。');
    await fs.writeFile(path.join(unpacked, 'download-sha256.json'), JSON.stringify({ version, url, sha256 }, null, 2) + '\n', { flag: 'wx' });
    await fs.rename(unpacked, destination);
    return { destination, version, sha256, cached: false };
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length > 3) throw new Error('用法：node scripts/fetch-engine.mjs [0.177.4]');
    console.log(JSON.stringify(await fetchEngine(process.argv[2] ?? DEFAULT_ENGINE_VERSION), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
