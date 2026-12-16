import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import http from 'node:http';
import { Automations, nextAutomationRun } from '../src/automations.mjs';
import { CLIENT_ROOT } from '../src/agent-host.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import { createPreviewServer } from '../src/http-preview.mjs';
import { renderConfig } from '../src/policy.mjs';
import { testDirectory, testHost, waitFor } from './helpers.mjs';

const HOUR = 3_600_000;
const readSource = name => fs.readFile(path.join(CLIENT_ROOT, name), 'utf8');
const clean = value => value;

async function readyHost(t) {
  const { host, root, settings } = await testHost(t, { localBridgePort: 0 });
  const projectPath = await testDirectory(t);
  await host.invoke('configure', { ...settings, workspacePath: projectPath });
  await host.invoke('connect');
  return { host, root, projectPath, projectId: host.state().currentProject.id };
}

test('2.13 exit contract: flush drafts and close without a confirmation', async () => {
  const main = await readSource('desktop/main.mjs');
  const close = main.split('async function requestClose()')[1].split('function notifyMainError')[0];
  assert.doesNotMatch(close, /showMessageBox|CloseReport|继续使用/);
  assert.ok(close.indexOf('independentAgentFlushDrafts') < close.indexOf('shutdown(\'user\')'));
  assert.match(main, /unlock\?\.now\(\)[\s\S]*?app\.exit\(0\)/);
});

test('2.13 terminology contract: session entry, search, title, menu and archive', async () => {
  const files = [
    'ui-src/pages/ConversationPage.jsx', 'ui-src/components/Sidebar.jsx', 'ui-src/components/Titlebar.jsx',
    'ui-src/components/Topbar.jsx', 'ui-src/pages/SettingsPage.jsx', 'ui-src/store/app-store.js',
  ];
  for (const source of await Promise.all(files.map(readSource))) {
    const visible = source.split('\n').filter(line => !/^\s*(?:\/\/|\/\*|\{\/\*)/.test(line)).join('\n');
    assert.doesNotMatch(visible, /新对话|置顶对话|创建对话分叉|归档对话|聊天记录/);
  }
  assert.match(await readSource(files[1]), /<span>新的会话<\/span>[\s\S]*?id="nav-automations"/);
  assert.match(await readSource(files[4]), /title="已归档会话"/);
});

test('2.13 scheduler: missed cycles are skipped after restart, manual runs persist and do not re-enter', async t => {
  const root = await testDirectory(t);
  let now = new Date(2026, 11, 10, 8).getTime();
  let runs = 0;
  let complete;
  const options = {
    clock: () => now, clean, onChange: () => {},
    authorizeProject: async () => ({ id: 'test-project', path: root }),
    launch: async () => {
      runs++;
      return { threadId: 'thread-test', profileId: 'profile-test', completion: new Promise(resolve => { complete = resolve; }) };
    },
  };
  let engine = new Automations(root, options);
  await engine.init();
  t.after(async () => { complete?.({ status: 'error', summary: 'teardown' }); await engine.close(); });
  const saved = await engine.invoke('automationSave', { name: '例行任务', projectId: 'test-project', prompt: '检查', schedule: { kind: 'interval', hours: 1 } });
  const id = saved.rules[0].id;
  assert.equal(saved.rules[0].nextRun, now + HOUR);
  await engine.close();
  now += 5 * HOUR + 120_000;
  engine = new Automations(root, options);
  await engine.init();
  await engine.tick();
  assert.equal(runs, 0);
  assert.equal(engine.view().rules[0].nextRun, now + HOUR - 120_000);
  await engine.invoke('automationRunNow', { id });
  await assert.rejects(engine.invoke('automationRunNow', { id }), /正在运行/);
  assert.equal(runs, 1);
  complete({ status: 'completed', summary: '实测结果' });
  await waitFor(() => engine.summary().unread === 1);
  assert.equal(engine.view().inbox[0].threadId, 'thread-test');
  await engine.invoke('automationMarkRead', { id: engine.view().inbox[0].id });
  assert.equal(engine.summary().unread, 0);
  await engine.invoke('automationDelete', { id });
  now += HOUR * 10;
  await engine.tick();
  assert.equal(runs, 1);
  assert.equal(engine.view().rules.length, 0);
  await engine.close();
  engine = new Automations(root, options);
  await engine.init();
  assert.equal(engine.view().inbox[0].unread, false);
  assert.equal(engine.view().rules.length, 0);
  assert.equal(nextAutomationRun({ kind: 'manual' }, now), null);
  const monday = new Date(2026, 11, 7, 9).getTime();
  assert.equal(nextAutomationRun({ kind: 'weekly', day: 1, time: '10:00' }, monday), monday + HOUR);
  assert.equal(nextAutomationRun({ kind: 'daily', time: '10:00' }, monday), monday + HOUR);
});

test('2.13 host: manual automation creates a real host session and declines unattended approval', async t => {
  const { host, projectId } = await readyHost(t);
  const { activeThread, profileId } = await host.invoke('newThread');
  const { rules: [rule] } = await host.invoke('automationSave', {
    name: '越界反测', projectId, prompt: 'approval', schedule: { kind: 'manual' },
  });
  assert.equal(rule.permission, 'project');
  await host.invoke('automationRunNow', { id: rule.id });
  await waitFor(() => host.automations.summary().unread === 1, 8000);
  const { inbox: [result] } = await host.invoke('automationList');
  assert.equal(result.status, 'blocked');
  assert.match(result.summary, /自动拒绝/);
  assert.notEqual(result.threadId, activeThread);
  assert.equal(result.profileId, profileId);
  assert.equal(host.state().activeThread, activeThread);
  assert.equal(host.state().runningThreads.length, 0);
  assert.deepEqual(host.state().approvalThreads, []);
  assert.match(host.items.get(result.threadId).findLast(item => item.type === 'agentMessage').text, /审批已拒绝/);
});

test('2.13 renderer: two-tier default, setting persists, automation dialog and history work', { timeout: 30000 }, async t => {
  const { host, root, projectId } = await readyHost(t);
  const server = await createPreviewServer(host);
  const { executable } = await assertBrowserInstallation(CLIENT_ROOT, root);
  const browser = await chromium.launch({ executablePath: executable, headless: true });
  t.after(async () => { await browser.close(); await server.close(); });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(server.url);
  page.setDefaultTimeout(8000);
  await page.locator('#composer-permission').waitFor();
  assert.match(await page.locator('#composer-permission').innerText(), /项目内自动/);
  await page.locator('#composer-permission').click();
  assert.equal(await page.locator('#permission-menu [role^="menuitem"]').count(), 2);
  await page.keyboard.press('Escape');
  await page.locator('#nav-automations').click();
  const create = page.getByRole('button', { name: '新建自动化' });
  await create.click();
  assert.equal(await page.locator('#automation-permission option').count(), 2);
  await page.waitForFunction(() => document.activeElement?.id === 'automation-name');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.textContent.includes('新建自动化'));
  await page.keyboard.press('Escape');
  await page.locator('#conversation-view').waitFor({ state: 'visible' });
  const { rules: [rule] } = await host.invoke('automationSave', {
    name: '收件箱跳转反测', projectId, prompt: '自动化跳转夹具', schedule: { kind: 'manual' },
  });
  await page.locator('#nav-automations').click();
  await page.getByRole('button', { name: '立即运行' }).click();
  await waitFor(() => host.automations.summary().unread === 1, 8000);
  const result = host.automations.view().inbox[0];
  await page.getByRole('button', { name: /执行收件箱/ }).click();
  const inboxItem = page.locator('.automation-result[data-unread="true"]');
  assert.equal(await inboxItem.getAttribute('data-unread'), 'true');
  await inboxItem.click();
  await page.locator('#conversation-view').waitFor({ state: 'visible' });
  assert.equal(host.state().activeThread, result.threadId);
  assert.equal(result.ruleId, rule.id);
  assert.equal(host.automations.summary().unread, 0);
  await page.locator('#open-settings').click();
  const showReadOnly = page.locator('#show-readonly-permission');
  assert.equal(await showReadOnly.getAttribute('aria-checked'), 'false');
  await showReadOnly.click();
  assert.equal(await showReadOnly.getAttribute('aria-checked'), 'true');
  await page.keyboard.press('Escape');
  await page.locator('#composer-permission').click();
  assert.equal(await page.locator('#permission-menu [role^="menuitem"]').count(), 3);
  assert.match(await page.locator('#permission-menu').innerText(), /只读审批/);
  await page.reload();
  await page.locator('#composer-permission').click();
  assert.equal(await page.locator('#permission-menu [role^="menuitem"]').count(), 3);
});

test('2.13 recognizes and upgrades the exact 2.12 relay baseline while rejecting edited policy', async t => {
  const { host } = await readyHost(t);
  const record = host.store.selected;
  const file = path.join(host.store.profileRoot(record.id), 'config.toml');
  const current = await fs.readFile(file, 'utf8');
  assert.match(current, /^request_max_retries = 3$/m);
  assert.match(current, /^stream_max_retries = 4$/m);
  assert.match(current, /^model_auto_compact_token_limit = 160000$/m);
  assert.match(renderConfig({ ...record.settings, contextWindow: 64000 }), /^model_auto_compact_token_limit = 64000$/m);
  assert.match(renderConfig({ ...record.settings, contextWindow: 64000, autoCompactTokenLimit: 32000 }), /^model_auto_compact_token_limit = 32000$/m);
  const baseline = current.replace('request_max_retries = 3', 'request_max_retries = 0')
    .replace('stream_max_retries = 4', 'stream_max_retries = 0')
    .replace(/^model_auto_compact_token_limit = 160000\n/m, '');
  assert.equal(host.store.isTrustedManagedConfigBase(baseline, record.settings, []), true);
  await fs.writeFile(file, baseline.replace('request_max_retries = 0', 'request_max_retries = 9'));
  await assert.rejects(host.store.assertProfile(record), /引擎配置被外部修改/);
  await fs.writeFile(file, baseline);
  await host.store.assertProfile(record);
  assert.equal(await fs.readFile(file, 'utf8'), current);
});

test('2.13 renderer folds 12 changes and retries gateway failures in the original conversation', { timeout: 30000 }, async t => {
  const { host, root } = await readyHost(t);
  await host.invoke('newThread');
  const server = await createPreviewServer(host);
  const { executable } = await assertBrowserInstallation(CLIENT_ROOT, root);
  const browser = await chromium.launch({ executablePath: executable, headless: true });
  t.after(async () => { await browser.close(); await server.close(); });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(8000);
  await page.goto(server.url);
  const input = page.locator('#message-input');
  const send = async text => {
    await input.fill(text);
    await page.locator('#send').click();
  };
  await send('batch213-many-files');
  const card = page.locator('.turn-summary-many-files');
  const list = card.locator('.turn-summary-file-rows');
  const expand = card.getByRole('button', { name: /展开列表/ });
  await expand.waitFor();
  assert.equal(await list.isVisible(), false);
  assert.match(await card.innerText(), /已编辑 12 个文件/);
  assert.equal(await card.getByRole('button', { name: '审阅' }).count(), 1);
  await expand.click();
  assert.equal(await list.locator('.turn-summary-file-row').count(), 12);
  const layout = await list.evaluate(element => ({
    height: element.clientHeight, scrollHeight: element.scrollHeight,
    maxHeight: getComputedStyle(element).maxHeight, overflow: getComputedStyle(element).overflowY,
  }));
  assert.equal(layout.maxHeight, '220px');
  assert.equal(layout.overflow, 'auto');
  assert.ok(layout.height <= 220 && layout.scrollHeight > layout.height);
  await card.getByRole('button', { name: /收起列表/ }).click();
  assert.equal(await list.isVisible(), false);
  const notice = page.locator('#composer-notice');
  const details = notice.locator('details');
  const retry = notice.getByRole('button', { name: '直接重试' });
  const compact = notice.getByRole('button', { name: '压缩上下文并重试' });
  await send('batch213-gateway');
  await notice.getByText(/中转网关响应超时（504）/).waitFor();
  assert.equal(await details.locator('pre').isVisible(), false);
  await details.locator('summary').click();
  assert.match(await details.locator('pre').innerText(), /504 Gateway Timeout.*cf-ray/);
  await input.fill('新草稿应保留');
  await retry.click();
  await notice.getByText(/无法连接上游（502）/).waitFor();
  assert.equal(await input.inputValue(), '新草稿应保留');
  await compact.click();
  await page.getByText('夹具：重试成功且上下文已压缩').waitFor();
  assert.equal(await input.inputValue(), '新草稿应保留');
  assert.equal(host.state().harness.compaction.status, 'completed');
});

test('2.13 stdio and HTTP: old scope is readonly, project scope cannot escalate or leave whitelist, both write scopes dispatch and continue', { timeout: 30000 }, async t => {
  const { host, projectPath } = await readyHost(t);
  const { activeThread } = await host.invoke('newThread');
  const legacy = await host.localBridge.createToken({ name: '旧令牌', scope: 'readonly' });
  const project = await host.localBridge.createToken({ name: '项目令牌' });
  const full = await host.localBridge.createToken({ name: '全权令牌', scope: 'full' });
  const tokenFile = host.localBridge.file;
  const stored = JSON.parse(await fs.readFile(tokenFile, 'utf8'));
  delete stored.tokens.find(token => token.id === legacy.token.id).scope;
  await fs.writeFile(tokenFile, JSON.stringify(stored));
  await host.localBridge.init();
  assert.equal(host.localBridge.view().tokens.find(token => token.id === legacy.token.id).scope, 'readonly');
  const { baseUrl } = await host.localBridge.setEnabled({ enabled: true });
  const request = (token, endpoint, body) => new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${endpoint}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token.rawToken}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)) });
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  const payload = { projectPath, prompt: 'wait-for-stop' };
  assert.equal((await request(legacy, '/v1/sessions', payload)).status, 403);
  assert.equal((await request(project, '/v1/sessions', { ...payload, permission: 'full' })).status, 403);
  assert.equal((await request(project, '/v1/sessions', { ...payload, projectPath: path.dirname(projectPath) })).status, 403);
  assert.equal((await request(project, '/v1/sessions', { ...payload, prompt: project.rawToken })).status, 403);
  const child = spawn(process.execPath, [path.join(CLIENT_ROOT, 'tools/local-bridge-mcp.mjs')], {
    env: { ...process.env, THECODE_LOCAL_URL: baseUrl, THECODE_LOCAL_TOKEN: project.rawToken },
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(() => child.kill());
  let seq = 0;
  const mcp = async (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) + '\n');
    const { value } = await lines.next();
    return JSON.parse(value).result;
  };
  const call = async (name, args) => {
    const response = await mcp('tools/call', { name, arguments: args });
    assert.equal(response.isError, false, response.content[0].text);
    return JSON.parse(response.content[0].text);
  };
  const listed = await mcp('tools/list');
  assert.equal(listed.tools.length, 10);
  const session = await call('dispatch_session', { ...payload, prompt: 'execution-demo' });
  assert.notEqual(session.threadId, activeThread);
  assert.equal(session.status, 'running');
  assert.equal(host.state().activeThread, activeThread);
  await waitFor(() => !host.runningTurns.has(session.threadId));
  const status = await call('get_session_status', { threadId: session.threadId });
  assert.equal(status.status, 'completed');
  assert.equal(status.changedFiles, 3);
  assert.match(status.reply, /执行结果预览/);
  await call('send_session_message', { threadId: session.threadId, prompt: '继续检查' });
  await waitFor(() => !host.runningTurns.has(session.threadId));
  const dispatched = await request(full, '/v1/sessions', { ...payload, permission: 'full' });
  assert.equal(dispatched.status, 201);
  const fullRoute = `/v1/sessions/${dispatched.body.threadId}`;
  assert.equal((await request(full, fullRoute)).body.status, 'running');
  assert.equal((await request(project, `${fullRoute}/messages`, { prompt: '越权续发' })).status, 403);
  assert.equal((await request(full, `${fullRoute}/messages`, { prompt: '忙时续发' })).status, 409);
  assert.equal(host.state().activeThread, activeThread);
  const logs = host.localBridge.view().logs;
  assert.ok(logs.some(log => log.ok && log.detail.startsWith('dispatch_session')));
  assert.ok(logs.some(log => log.ok && log.detail.startsWith('send_session_message')));
  const serialized = JSON.stringify(logs);
  for (const token of [legacy, project, full]) assert.ok(!serialized.includes(token.rawToken));
});
