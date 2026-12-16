// P0 核心循环与体验重构验收（审批归一、折叠 diff、说人话范围、红绿计数、收活卡与边界修复）。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';
import { createPreviewServer } from '../src/http-preview.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import { diffCounts, splitDiffFiles } from '../ui/messages.mjs';
import { testHost } from './helpers.mjs';

async function openWindow(t, permission) {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread', permission ? { permission } : {});
  const server = await createPreviewServer(host); let browser;
  const { executable: executablePath } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } }); page.setDefaultTimeout(8000);
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(server.url); await page.locator('#message-input').waitFor();
  t.after(async () => { await browser?.close(); await server.close(); });
  const send = async text => { await page.locator('#message-input').fill(text); await page.locator('#send').click(); };
  const waitText = text => page.waitForFunction(expected => document.querySelector('#messages')?.textContent.includes(expected), text);
  return { host, settings, root, page, errors, send, waitText };
}

test('diffCounts accurately counts Markdown horizontal rules and skips unified headers', () => {
  const mdDiff = [
    'diff --git a/README.md b/README.md',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1,3 +1,3 @@',
    ' # Title',
    '----',
    '+---',
    '+New line',
  ].join('\n');
  assert.deepEqual(diffCounts(mdDiff), { add: 2, del: 1 });
});

test('splitDiffFiles handles quoted Git paths with UTF-8 octal escapes and spaces', () => {
  const quoted = [
    'diff --git "a/\\344\\270\\255\\346\\226\\207 \\346\\226\\207\\344\\273\\266.md" "b/\\344\\270\\255\\346\\226\\207 \\346\\226\\207\\344\\273\\266.md"',
    '--- /dev/null',
    '+++ "b/\\344\\270\\255\\346\\226\\207 \\346\\226\\207\\344\\273\\266.md"',
    '@@ -0,0 +1,1 @@',
    '+你好世界',
    'diff --git a/src/app.mjs b/src/app.mjs',
    '--- a/src/app.mjs',
    '+++ b/src/app.mjs',
    '@@ -1,1 +1,1 @@',
    '-old',
    '+new',
  ].join('\n');
  const files = splitDiffFiles(quoted);
  assert.equal(files.length, 2);
  assert.equal(files[0].path, '中文 文件.md');
  assert.equal(files[0].kind, 'add');
  assert.equal(files[1].path, 'src/app.mjs');
});

test('A 只读发写入任务：多文件审批卡仅默认展开首文件、范围说人话、按钮不离屏，允许后收活', { timeout: 45_000 }, async t => {
  const { settings, page, errors, send, waitText } = await openWindow(t, 'read-only');
  assert.equal(await page.locator('#permission-label').innerText(), '只读 · 写入需审批');
  await send('file-approval');
  const card = page.locator('#messages .approval-card');
  await card.waitFor();
  assert.equal(await card.count(), 1, '审批卡只出现一次');
  assert.equal(await page.locator('#approvals').count(), 0, '独立审批区已移除');
  const text = await card.innerText();
  assert.match(text, /请求修改 3 个文件/);
  assert.match(text, /写入范围：当前项目/, '当前项目根不显示晦涩的 "."');
  assert.ok(!text.includes(settings.workspacePath), '审批卡不复述绝对工作目录');
  assert.match(text, /src\/欢迎 页面\.md/);
  assert.equal(await card.locator('.file-change-list details[open]').count(), 1, '多文件审批默认只展开首文件避免把按钮顶出屏幕');
  assert.equal(await card.locator('.file-counts .count-add').count(), 3, '每文件均有绿增红删计数');
  const approveBtn = card.getByRole('button', { name: '允许本次', exact: true });
  const box = await approveBtn.boundingBox();
  assert.ok(box && box.y + box.height <= 900, '允许本次按钮应在首屏视口内可见');
  await approveBtn.click();
  await waitText('夹具：本次审批已允许');
  await page.waitForFunction(() => !document.querySelector('#messages .approval-card'));
  const summary = page.locator('#messages .turn-summary');
  await summary.waitFor();
  assert.match(await summary.innerText(), /(?:已编辑|改动) 3 个文件/);
  assert.deepEqual(errors, []);
});

test('B 本会话始终允许：同会话第二次同类操作不再询问', { timeout: 45_000 }, async t => {
  const { page, errors, send, waitText } = await openWindow(t);
  await send('file-approval');
  await page.locator('#messages .approval-card').waitFor();
  await page.locator('#messages .approval-card').getByRole('button', { name: '本会话始终允许', exact: true }).click();
  await waitText('夹具：本次审批已允许');
  await page.waitForFunction(() => !document.querySelector('#messages .approval-card'));
  await send('file-approval');
  await page.waitForFunction(() => document.querySelectorAll('#messages .message-name').length >= 4);
  assert.equal(await page.locator('#messages .approval-card').count(), 0, '会话授权后不再弹审批');
  assert.equal(await page.locator('#messages .turn-summary').count(), 1);
  assert.deepEqual(errors, []);
});

test('C 拒绝：Agent 收到拒绝并收尾，不卡死', { timeout: 45_000 }, async t => {
  const { page, errors, send, waitText } = await openWindow(t);
  await send('file-approval');
  await page.locator('#messages .approval-card').waitFor();
  await page.locator('#messages .approval-card').getByRole('button', { name: '拒绝', exact: true }).click();
  await waitText('夹具：本次审批已拒绝');
  await page.waitForFunction(() => !document.querySelector('#messages .approval-card'));
  await page.locator('#chat-activity-toggle').click();
  assert.match(await page.locator('#messages').innerText(), /已拒绝/);
  await page.locator('#message-input').fill('继续');
  await page.waitForFunction(() => !document.querySelector('#send').disabled);
  assert.deepEqual(errors, []);
});

test('D 多文件改动：收活卡内直接展开/收起全部改动，不强行掀开原始执行详情', { timeout: 45_000 }, async t => {
  const { page, errors, send, waitText } = await openWindow(t);
  await send('execution-demo');
  await waitText('执行结果预览');
  const summary = page.locator('#messages .turn-summary');
  await summary.waitFor();
  const summaryText = await summary.innerText();
  assert.match(summaryText, /(?:已编辑|改动) 3 个文件/);
  assert.match(summaryText, /\+5/);
  assert.match(summaryText, /−2/);
  assert.match(summaryText, /执行 2 条命令（1 条失败）/);
  const files = summary.locator('.file-change-list > .turn-summary-file-row');
  assert.equal(await files.count(), 3);
  await summary.getByRole('button', { name: '审阅', exact: true }).click();
  assert.equal(await page.locator('#chat-activity-toggle').getAttribute('aria-pressed'), 'false', '不强行掀开整段原始执行日志');
  await page.locator('#right-pane #right-diff-view').waitFor({ state: 'visible' });
  assert.deepEqual(errors, []);
});

test('E 运行中一行人话＋停止：停止后收活卡注明被停止', { timeout: 45_000 }, async t => {
  const { page, errors, send } = await openWindow(t);
  await send('execution-running');
  const running = page.locator('#messages .running-line');
  await running.waitFor();
  await page.waitForFunction(() => document.querySelector('#messages .running-line')?.textContent.includes('正在执行命令…'));
  await page.locator('#send').click();
  await page.waitForFunction(() => !document.querySelector('#messages .running-line'));
  const summary = page.locator('#messages .turn-summary');
  await summary.waitFor();
  assert.match(await summary.innerText(), /本轮被停止/);
  assert.match(await summary.innerText(), /执行 1 条命令/);
  assert.deepEqual(errors, []);
});

test('F 冷重开：旧执行记录与收活卡不坏，开启执行详情后不重复画第三份文件清单', { timeout: 45_000 }, async t => {
  const { page, errors, send, waitText } = await openWindow(t);
  await send('execution-demo');
  await waitText('执行结果预览');
  await page.locator('#messages .turn-summary').waitFor();
  await page.reload();
  await page.locator('#chat-activity-toggle').waitFor();
  await page.locator('#messages .turn-summary').waitFor();
  assert.match(await page.locator('#messages .turn-summary').innerText(), /(?:已编辑|改动) 3 个文件/);
  await page.locator('#chat-activity-toggle').click();
  assert.equal(await page.locator('#messages .turn-summary .file-change-list').count(), 0, '展开执行详情时收活卡不重复画文件清单');
  const turnDiff = page.locator('#messages details[data-disclosure="turn-diff"]');
  await turnDiff.waitFor();
  await turnDiff.locator('> summary').click();
  assert.equal(await turnDiff.locator('.file-change-list > details').count(), 3);
  assert.deepEqual(errors, []);
});
