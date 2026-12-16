import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { BROWSER_MCP_VERSION, PLAYWRIGHT_VERSION, BROWSER_REVISION, browserPaths, browserEnvironment, assertBrowserInstallation } from '../src/builtin-browser.mjs';
import { assertNoLinks, safeDirectory, writeJson } from '../src/profile-store.mjs';

export async function prepareBrowser({ clientRoot = path.resolve(import.meta.dirname, '..'), nodeCommand = process.execPath } = {}) {
  if (process.versions.electron) throw new Error('请使用 Node 运行浏览器准备脚本。');
  const locations = browserPaths(clientRoot, path.join(clientRoot, '.runtime', 'browser-install'));
  await assertNoLinks(nodeCommand);
  for (const [name, expected] of [['@playwright/mcp', BROWSER_MCP_VERSION], ['playwright', PLAYWRIGHT_VERSION], ['playwright-core', PLAYWRIGHT_VERSION]]) {
    const file = path.join(clientRoot, 'node_modules', ...name.split('/'), 'package.json');
    await assertNoLinks(file);
    const pkg = JSON.parse(await fs.readFile(file, 'utf8'));
    if (pkg.name !== name || pkg.version !== expected) throw new Error(`请先安装锁定依赖 ${name}@${expected}。`);
  }
  for (const directory of [locations.cache, locations.home, locations.temp]) await safeDirectory(directory);
  const env = browserEnvironment(process.env, locations, nodeCommand);
  const cli = path.join(clientRoot, 'node_modules', 'playwright', 'cli.js');
  await new Promise((resolve, reject) => {
    const child = spawn(nodeCommand, [cli, 'install', 'chromium', '--no-shell', '--no-progress', '--no-remove'], { env, cwd: clientRoot, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`私有 Chromium 下载失败，退出码 ${code}。`)));
  });
  // The pinned package's registry determines its exact platform layout. This
  // process imports Playwright only after selecting the private browser cache.
  process.env.PLAYWRIGHT_BROWSERS_PATH = locations.cache;
  const { chromium } = await import(pathToFileURL(path.join(clientRoot, 'node_modules', 'playwright', 'index.mjs')).href);
  const executable = chromium.executablePath();
  const relative = path.relative(locations.cache, executable);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('下载程序没有位于私有浏览器目录。');
  await assertNoLinks(executable);
  const info = await fs.lstat(executable);
  if (!info.isFile() || info.nlink > 1) throw new Error('下载程序必须是普通独立文件。');
  const manifest = {
    schema: 1, mcpVersion: BROWSER_MCP_VERSION, playwrightVersion: PLAYWRIGHT_VERSION,
    revision: BROWSER_REVISION, platform: process.platform, arch: process.arch,
    executable: relative, sha256: createHash('sha256').update(await fs.readFile(executable)).digest('hex'),
    browserVersion: '155.0.8059.12', source: 'https://github.com/microsoft/playwright-mcp',
    installedAt: new Date().toISOString(),
  };
  await writeJson(locations.manifest, manifest);
  await assertBrowserInstallation(clientRoot);
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  prepareBrowser().then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
