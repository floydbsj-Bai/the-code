import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { browserPaths, browserEnvironment, browserCliArgs, builtinBrowserConfig,
  assertBrowserInstallation, BROWSER_MCP_VERSION, PLAYWRIGHT_VERSION, BROWSER_REVISION } from '../src/builtin-browser.mjs';
import { testDirectory } from './helpers.mjs';

const clientRoot = path.resolve(import.meta.dirname, '..');

test('browser environment has private home/cache/temp and excludes credentials, user sessions and launch hooks', () => {
  const locations = browserPaths(clientRoot, path.join(clientRoot, 'test-results', 'environment-only'));
  const env = browserEnvironment({ SystemRoot: 'C:\\Windows', LANG: 'zh_CN.UTF-8',
    PATH: 'C:\\untrusted', HOME: 'old-home', USERPROFILE: 'old-profile', APPDATA: 'old-appdata',
    BAI_RELAY_API_KEY: 'fake-relay-key', OPENAI_API_KEY: 'fake-official-key', BAI_MCP_X_TOKEN: 'fake-token',
    HTTPS_PROXY: 'http://untrusted.invalid', NODE_OPTIONS: '--require=untrusted', NODE_PATH: 'untrusted',
    PLAYWRIGHT_MCP_CDP_ENDPOINT: 'http://untrusted.invalid', PLAYWRIGHT_MCP_STORAGE_STATE: 'old-session.json',
    PLAYWRIGHT_BROWSERS_PATH: 'old-cache', ELECTRON_RUN_AS_NODE: '1',
  }, locations);
  for (const key of ['BAI_RELAY_API_KEY', 'OPENAI_API_KEY', 'BAI_MCP_X_TOKEN', 'HTTPS_PROXY', 'NODE_OPTIONS', 'NODE_PATH', 'PLAYWRIGHT_MCP_CDP_ENDPOINT', 'PLAYWRIGHT_MCP_STORAGE_STATE', 'ELECTRON_RUN_AS_NODE']) assert.equal(env[key], undefined, key);
  assert.equal(env.HOME, locations.home);
  assert.equal(env.USERPROFILE, locations.home);
  assert.equal(env.TEMP, locations.temp);
  assert.equal(env.PLAYWRIGHT_BROWSERS_PATH, locations.cache);
  assert.ok(!env.PATH.includes('untrusted'));
  assert.equal(env.LANG, 'zh_CN.UTF-8');
  const args = browserCliArgs({ ...locations, executable: path.join(locations.cache, 'chrome.exe') });
  for (const option of ['--headless', '--isolated', '--sandbox', '--no-webmcp', '--block-service-workers']) assert.ok(args.includes(option));
  for (const option of ['--cdp-endpoint', '--extension', '--storage-state', '--allow-unrestricted-file-access', '--no-sandbox']) assert.ok(!args.includes(option));
});

test('browser refuses dependency drift, cache escape and executable tampering', async t => {
  const root = await testDirectory(t);
  const locations = browserPaths(root, path.join(root, 'profile'));
  for (const [name, version] of [['@playwright/mcp', BROWSER_MCP_VERSION], ['playwright', PLAYWRIGHT_VERSION], ['playwright-core', PLAYWRIGHT_VERSION]]) {
    const dir = path.join(root, 'node_modules', ...name.split('/'));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
  }
  await fs.mkdir(locations.cache, { recursive: true });
  await fs.mkdir(path.dirname(locations.wrapper), { recursive: true });
  await fs.writeFile(locations.wrapper, 'test fixture');
  await fs.writeFile(locations.cli, 'test fixture');
  await fs.writeFile(path.join(locations.cache, 'chrome.exe'), 'test browser, never executed');
  const manifest = { schema: 1, mcpVersion: BROWSER_MCP_VERSION, playwrightVersion: PLAYWRIGHT_VERSION,
    revision: BROWSER_REVISION, platform: process.platform, arch: process.arch, executable: 'chrome.exe',
    sha256: createHash('sha256').update('test browser, never executed').digest('hex') };
  await fs.writeFile(locations.manifest, JSON.stringify(manifest));
  await assertBrowserInstallation(root);
  await fs.writeFile(locations.manifest, JSON.stringify({ ...manifest, executable: '../outside.exe' }));
  await assert.rejects(assertBrowserInstallation(root), /私有目录/);
  await fs.writeFile(locations.manifest, JSON.stringify(manifest));
  await fs.writeFile(path.join(locations.cache, 'chrome.exe'), 'changed browser');
  await assert.rejects(assertBrowserInstallation(root), /摘要/);
  await fs.writeFile(path.join(root, 'node_modules', '@playwright', 'mcp', 'package.json'), JSON.stringify({ name: '@playwright/mcp', version: '0.0.1' }));
  await assert.rejects(assertBrowserInstallation(root), /版本/);
});

test('real isolated Chromium uses MCP accessibility refs, fills a local form and forgets browser state after close', { timeout: 90_000 }, async t => {
  try { await fs.access(browserPaths(clientRoot, clientRoot).manifest); }
  catch { t.skip('Run node scripts/prepare-browser.mjs to install this application private Chromium.'); return; }
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const testRoot = path.join(clientRoot, 'test-results');
  await fs.mkdir(testRoot, { recursive: true });
  const root = await fs.mkdtemp(path.join(testRoot, 'browser-'));
  const sessions = [];
  let server;
  t.after(async () => {
    for (const session of sessions) await session.client.close().catch(() => {});
    server?.closeAllConnections();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    assert.ok(path.relative(testRoot, root).startsWith('browser-'));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const workspace = path.join(root, 'workspace');
  const profile = path.join(root, 'private-profile');
  await fs.mkdir(workspace);
  let submissions = 0;
  server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/submitted') { submissions++; res.end('ok'); return; }
    res.end('<!doctype html><html lang="zh-CN"><title>隔离浏览器验收</title><h1>本地表单</h1><form><label>名字<input name="name"></label><button>提交</button></form><p role="status"></p><script>document.querySelector("form").addEventListener("submit",async e=>{e.preventDefault();await fetch("/submitted");document.cookie="private_session=yes; SameSite=Lax";document.querySelector("[role=status]").textContent="你好，"+document.querySelector("input").value+"，已在本地完成。";});</script></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const text = result => result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
  async function connect() {
    const config = await builtinBrowserConfig({ clientRoot, profileRoot: profile, workspaceRoot: workspace, nodeCommand: process.execPath });
    const transport = new StdioClientTransport({ command: config.command, args: config.args,
      env: { ...process.env, BAI_RELAY_API_KEY: 'fake-inherited-key-never-forward', PLAYWRIGHT_MCP_CDP_ENDPOINT: 'http://untrusted.invalid' }, stderr: 'pipe' });
    let stderr = '';
    transport.stderr.on('data', chunk => { stderr += chunk.toString(); });
    const client = new Client({ name: 'independent-browser-local-qa', version: '1.0.0' });
    await client.connect(transport);
    const session = { client, transport, stderr: () => stderr };
    sessions.push(session);
    return session;
  }
  const first = await connect();
  const call = async (session, name, args) => {
    const result = await session.client.callTool({ name, arguments: args }, undefined, { timeout: 40_000 });
    assert.ok(!result.isError, `${name}: ${text(result)}\n${session.stderr()}`);
    return text(result);
  };
  const tools = await first.client.listTools();
  assert.ok(tools.tools.some(tool => tool.name === 'browser_snapshot'));
  assert.match(await call(first, 'browser_navigate', { url }), /隔离浏览器验收/);
  const snapshot = await call(first, 'browser_snapshot', {});
  const nameRef = snapshot.match(/textbox "名字" \[ref=([^\]]+)\]/)?.[1];
  const buttonRef = snapshot.match(/button "提交" \[ref=([^\]]+)\]/)?.[1];
  assert.ok(nameRef, snapshot);
  assert.ok(buttonRef, snapshot);
  await call(first, 'browser_fill_form', { fields: [{ name: '名字', type: 'textbox', target: nameRef, value: '松桥' }] });
  await call(first, 'browser_click', { element: '提交', target: buttonRef });
  const completed = await call(first, 'browser_snapshot', {});
  assert.match(completed, /你好，松桥，已在本地完成/);
  assert.equal(submissions, 1);
  assert.match(await call(first, 'browser_evaluate', { function: '() => document.cookie' }), /private_session=yes/);
  const blocked = await first.client.callTool({ name: 'browser_navigate', arguments: { url: new URL('file:///' + path.join(root, 'outside-secret.html').replaceAll('\\', '/')).href } });
  assert.ok(blocked.isError, text(blocked));
  await first.client.close();
  const second = await connect();
  await call(second, 'browser_navigate', { url });
  const cookies = await call(second, 'browser_evaluate', { function: '() => document.cookie' });
  assert.ok(!cookies.includes('private_session=yes'), cookies);
  await second.client.close();
  t.diagnostic(JSON.stringify({ chromium: '155.0.8059.12', revision: BROWSER_REVISION, mcp: BROWSER_MCP_VERSION,
    accessibilityAndLocalForm: true, submissions, externalFileNavigationBlocked: true, newSessionCookieEmpty: true, modelCalls: 0 }));
});
