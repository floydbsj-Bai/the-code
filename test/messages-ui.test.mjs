import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { parseHTML } from 'linkedom';
import { chromium } from 'playwright';
import { createMessageRenderer, messageKey } from '../ui/messages.mjs';
import { readingMessageTarget } from '../ui/workflow.mjs';
import { createPreviewServer } from '../src/http-preview.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import { testHost, waitFor } from './helpers.mjs';

const users = [
  { id: 'reused-user', turnId: 'turn-first', type: 'userMessage', role: 'user', text: 'First user text' },
  { id: 'reused-user', turnId: 'turn-second', type: 'userMessage', role: 'user', text: 'Second user text' },
];
const tools = [
  { id: 'reused-tool', turnId: 'turn-first', type: 'fileChange', role: 'activity', status: 'completed', changes: [{ path: 'first.txt', kind: 'update', diff: '--- first.txt\n+++ first.txt\n@@ -1 +1 @@\n-old\n+first change' }] },
  { id: 'reused-tool', turnId: 'turn-second', type: 'fileChange', role: 'activity', status: 'completed', changes: [{ path: 'second.txt', kind: 'update', diff: '--- second.txt\n+++ second.txt\n@@ -1 +1 @@\n-old\n+second change' }] },
];
const approval = { token: 'approve-second', method: 'item/fileChange/requestApproval', itemId: tools[1].id, turnId: tools[1].turnId };
const items = [users[0], tools[0], users[1], tools[1]];

function dom(t) {
  const { document, window } = parseHTML('<html><body><main id="messages"></main></body></html>');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: document });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'document', previous); else delete globalThis.document; });
  return { container: document.getElementById('messages'), click: element => { assert.ok(element); element.dispatchEvent(new window.Event('click', { bubbles: true })); } };
}

test('message identity scopes reused raw IDs to a turn and preserves legacy raw IDs', () => {
  assert.equal(messageKey(users[0]), JSON.stringify(['turn-first', 'reused-user']));
  assert.notEqual(messageKey(users[0]), messageKey(users[1]));
  for (const turnId of [undefined, null, '', 42]) assert.equal(messageKey({ id: 'legacy', turnId }), 'legacy');
});

test('message DOM retains reused user/tool IDs and actions target their own turn', t => {
  const { container, click } = dom(t), saved = [], edited = [], regenerated = [];
  const renderer = createMessageRenderer(container, { saveMemory: key => saved.push(key), onEditResend: key => edited.push(key), onRegenerate: key => regenerated.push(key) });
  const options = { key: 'profile/thread', phase: 'ready', approvals: [approval], lastUserId: messageKey(users[1]) };
  renderer.render(items, options);
  const byKey = key => [...container.children].find(el => el.dataset.key === key);
  assert.equal(container.querySelectorAll('article').length, 4);
  assert.equal(container.querySelectorAll('[data-id="reused-user"]').length, 2);
  assert.equal(container.querySelectorAll('[data-id="reused-tool"]').length, 2);
  assert.deepEqual([...container.children].map(el => el.dataset.key), items.map(messageKey));
  for (const item of users) {
    const article = byKey(messageKey(item));
    assert.equal(article.dataset.id, item.id);
    assert.equal(article.querySelector('.message-text').textContent, item.text);
    click(article.querySelector('[data-save-memory]'));
    click(article.querySelector('[data-edit-resend]'));
  }
  assert.deepEqual(saved, [], 'a synthetic click cannot open the memory editor');
  assert.deepEqual(edited, users.map(messageKey));
  assert.equal(byKey(messageKey(users[0])).querySelector('[data-regenerate]'), null);
  click(byKey(messageKey(users[1])).querySelector('[data-regenerate]'));
  assert.deepEqual(regenerated, [messageKey(users[1])]);
  assert.equal(byKey(messageKey(tools[0])).querySelector('.execution-status').textContent, '已完成');
  assert.equal(byKey(messageKey(tools[1])).querySelector('.execution-status').textContent, '等待审批');

  const firstUserNode = byKey(messageKey(users[0])), firstToolNode = byKey(messageKey(tools[0]));
  const oldDetails = firstToolNode.querySelector('details'); oldDetails.open = true;
  const changed = [...items]; changed[3] = { ...tools[1], status: 'failed' };
  renderer.render(changed, options);
  assert.equal(byKey(messageKey(users[0])), firstUserNode);
  assert.equal(byKey(messageKey(tools[0])), firstToolNode);
  assert.equal(firstToolNode.querySelector('details'), oldDetails);
  assert.equal(oldDetails.open, true);
  renderer.render([users[1], tools[1], users[0], tools[0]], options);
  assert.deepEqual([...container.children].map(el => el.dataset.key), [users[1], tools[1], users[0], tools[0]].map(messageKey));
  renderer.render([users[0], tools[0]], { ...options, approvals: [], lastUserId: messageKey(users[0]) });
  assert.equal(container.querySelectorAll('article').length, 2);
  assert.equal(byKey(messageKey(users[0])), firstUserNode);
  assert.equal(byKey(messageKey(tools[0])), firstToolNode);
});

test('regenerate state sync uses the scoped key and legacy actions retain raw identity', t => {
  const { container, click } = dom(t), calls = [];
  const renderer = createMessageRenderer(container, { onRegenerate: key => calls.push(key), saveMemory: key => calls.push(key) });
  renderer.render(users, { key: 'thread', lastUserId: messageKey(users[0]) });
  const old = container.querySelector('[data-regenerate]');
  renderer.updateActionStates({ lastUserId: messageKey(users[1]) });
  assert.equal(old.disabled, true, 'a raw-ID match in another turn cannot keep a stale regenerate button enabled');
  renderer.render(users, { key: 'thread', lastUserId: messageKey(users[1]) });
  renderer.updateActionStates({ lastUserId: messageKey(users[1]), canRegenerate: false });
  assert.equal(container.querySelector('[data-regenerate]').disabled, true);
  renderer.updateActionStates({ lastUserId: messageKey(users[1]), canRegenerate: true });
  assert.equal(container.querySelector('[data-regenerate]').disabled, false);
  renderer.render([{ id: 'legacy', role: 'user', type: 'userMessage', text: 'Old history' }], { key: 'thread', lastUserId: 'legacy' });
  assert.equal(container.querySelector('article').dataset.key, 'legacy');
  click(container.querySelector('[data-save-memory]')); click(container.querySelector('[data-regenerate]'));
  assert.deepEqual(calls, ['legacy']);
});

test('reading search locates an exact turn and refuses ambiguous legacy raw IDs', t => {
  const { container } = dom(t), renderer = createMessageRenderer(container);
  renderer.render(items, { key: 'reading-thread' });
  const target = readingMessageTarget(container, { itemId: users[1].id, turnId: users[1].turnId });
  assert.equal(target.dataset.key, messageKey(users[1]));
  assert.match(target.textContent, /Second user text/);
  assert.equal(readingMessageTarget(container, { itemId: users[0].id }), null);
  assert.equal(readingMessageTarget(container, { itemId: users[0].id, turnId: 'missing-turn' }), null);
  renderer.render([users[0]], { key: 'reading-thread' });
  assert.equal(readingMessageTarget(container, { itemId: users[0].id }).dataset.key, messageKey(users[0]));
});

test('actual app routes reused IDs to the selected message and approval turn', { timeout: 45_000 }, async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread');
  const threadId = host.state().activeThread;
  host.items.set(threadId, structuredClone(items));
  host.approvals.set(approval.token, { ...approval, threadId }); host.publish();
  const sent = [], memoryParams = [], originalInvoke = host.invoke.bind(host);
  host.invoke = async (method, params = {}) => {
    if (method === 'send') { sent.push(params); return host.state(); }
    if (method === 'saveMemory') memoryParams.push(structuredClone(params));
    return originalInvoke(method, params);
  };
  const server = await createPreviewServer(host); let browser;
  try {
    const { executable: executablePath } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });page.setDefaultTimeout(6000);
    const errors = [];page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);await page.locator('#chat-activity-toggle').waitFor();
    // 审批卡只在对话内行动点出现一次；隐藏执行详情时带审批的活动仍保留。
    assert.equal(await page.locator('#messages article').count(), 3);
    assert.equal(await page.locator('#messages .approval-card').count(), 1);
    assert.match(await page.locator('#messages .approval-card').innerText(), /second\.txt/);
    await page.locator('#chat-activity-toggle').click();
    await page.locator('#messages article').nth(3).waitFor();
    const message = item => page.locator('#messages article').nth(items.indexOf(item));
    assert.equal(await page.locator('#messages article').count(), 4);
    assert.equal(await page.locator('#messages .approval-card').count(), 1);
    const approvalText = await page.locator('#messages .approval-card').innerText();
    assert.match(approvalText, /second\.txt/);assert.doesNotMatch(approvalText, /first\.txt/);
    assert.equal(await message(tools[0]).locator('.execution-status').first().innerText(), '已完成');
    assert.match(await message(tools[1]).locator('.approval-title').innerText(), /请求修改/);

    for (const user of users) {
      const node = message(user);
      assert.equal(await node.locator('[data-edit-resend]').count(), 0);
      assert.equal(await node.locator('[data-regenerate]').count(), 0);
      await node.hover();
      await node.locator('[data-save-memory]').click();
      await waitFor(() => memoryParams.length === users.indexOf(user) + 1);
      assert.equal(memoryParams.at(-1).text, user.text);
      assert.equal(await page.locator('#knowledge-page').isVisible(), false);
      assert.deepEqual(memoryParams.at(-1).source, { threadId, profileId: host.state().profileId, itemId: user.id, turnId: user.turnId });
    }
    await waitFor(() => host.state().knowledge.memories.length === 2);
    assert.deepEqual(host.state().knowledge.memories.map(m => m.source.turnId).sort(), ['turn-first', 'turn-second']);
    assert.deepEqual(errors, []);
  } finally { await browser?.close();await server.close(); }
});

test('search opens a continuable chat and a blocked chat keeps its record in the conversation view', { timeout: 45_000 }, async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);await host.invoke('connect');await host.invoke('newThread');
  const sourceThreadId = host.state().activeThread;
  await host.invoke('newThread');const executingThreadId = host.state().activeThread;
  assert.notEqual(sourceThreadId, executingThreadId);
  host.items.set(sourceThreadId, structuredClone(items));
  const row = { profileId: host.state().profileId, threadId: sourceThreadId, title: 'Readonly duplicate IDs', model: settings.model, host: 'relay.example', workspacePath: settings.workspacePath, projectId: host.state().currentProject.id, archived: false, availability: 'available' };
  let readRow = row;
  const memoryParams = [], originalInvoke = host.invoke.bind(host);
  host.invoke = async (method, params = {}) => {
    if (method === 'conversationCatalog') return { conversations: [readRow] };
    if (method === 'conversationSearch') return { matches: [{ ...readRow, itemId: users[1].id, turnId: users[1].turnId, snippet: users[1].text }], total: 1 };
    if (method === 'conversationRead') return { ...readRow, items: structuredClone(items), notice: 'Controlled read-only copy' };
    if (method === 'saveMemory') memoryParams.push(structuredClone(params));
    return originalInvoke(method, params);
  };
  const server = await createPreviewServer(host);let browser;
  try {
    const { executable: executablePath } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });page.setDefaultTimeout(6000);
    await page.goto(server.url);await page.waitForFunction(() => !document.documentElement.hasAttribute('data-booting'));
    if (await page.locator('#titlebar-search-btn').getAttribute('aria-expanded') !== 'true') await page.locator('#titlebar-search-btn').click();
    await page.locator('#top-search-input').fill('Second user text');await page.locator('.thread-search-hit').click();
    await page.waitForFunction(key => document.querySelector('#messages .search-flash')?.dataset.key === key, messageKey(users[1]));
    assert.equal(await page.locator('#message-input').isVisible(), true);
    assert.equal(await page.locator('#reading-page').count(), 0);
    const second = page.locator('#messages article[data-key]').filter({ hasText: users[1].text });
    await second.hover();await second.locator('[data-save-memory]').click();
    await waitFor(() => memoryParams.length === 1);
    assert.equal(memoryParams[0].text, users[1].text);
    assert.equal(await page.locator('#knowledge-page').isVisible(), false);
    assert.deepEqual(memoryParams[0].source, { threadId: sourceThreadId, profileId: row.profileId, itemId: users[1].id, turnId: users[1].turnId });
    assert.equal(host.state().activeThread, sourceThreadId);
    await waitFor(() => host.state().knowledge.memories.length > 0);
    assert.equal(host.state().knowledge.memories[0].source.threadId, sourceThreadId);
    await t.test('a different profile search result warns without switching profile or opening a parallel reading page', async () => {
      readRow = { ...row, profileId: 'p-other-profile' };
      if (await page.locator('#titlebar-search-btn').getAttribute('aria-expanded') !== 'true') await page.locator('#titlebar-search-btn').click();
      await page.locator('#top-search-input').fill('Other profile source');await page.locator('.thread-search-hit').click();
      await page.waitForFunction(() => document.body.textContent.includes('该会话属于其他连接'));
      assert.equal(await page.locator('#conversation-view').isVisible(), true);
      assert.equal(await page.locator('#reading-page').count(), 0);
      assert.equal(host.state().profileId, row.profileId);
      assert.equal(host.state().activeThread, sourceThreadId);
    });
  } finally { await browser?.close();await server.close(); }
});
