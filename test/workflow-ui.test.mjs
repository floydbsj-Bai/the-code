import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { createPreviewServer } from '../src/http-preview.mjs';
import { AgentHost } from '../src/agent-host.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import { testHost, waitFor } from './helpers.mjs';

test('an explicit chat preference saves without navigating or interrupting a running turn', { timeout: 30_000 }, async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  await host.invoke('connect');
  const threadId = (await host.invoke('newThread')).activeThread;
  await host.invoke('send', { threadId, text: 'wait-for-stop', requestId: randomUUID() });
  await waitFor(() => host.state().activeTurn && host.state().activeTurn !== 'starting');
  const turnId = host.state().activeTurn;
  const server = await createPreviewServer(host);
  let browser;
  try {
    const { executable } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
    browser = await chromium.launch({ executablePath: executable, headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(server.url);
    const nav = page.locator('#open-knowledge');
    await nav.evaluate(button => button.click());
    await page.locator('#conversation-view').waitFor({ state: 'visible' });
    const input = page.locator('#message-input');
    await input.fill('/记住全局 交付时先报告实际验证结果。');
    await page.getByRole('button', { name: '保存偏好', exact: true }).click();
    await page.getByText('全局偏好已保存，下次任务生效。', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), '');
    assert.equal(await page.locator('#knowledge-page').isVisible(), false);
    assert.equal(host.state().activeThread, threadId);
    assert.equal(host.state().activeTurn, turnId);
    assert.ok(host.knowledge.context(settings.workspacePath).instructions.includes('交付时先报告实际验证结果。'));
    await input.fill('/记住全局');
    await input.press('Enter');
    await page.getByText(/偏好保存失败，原文已保留/).waitFor();
    assert.equal(await input.inputValue(), '/记住全局');
    await page.locator('#open-settings').click();
    await nav.click();
    await page.locator('#knowledge-page').waitFor({ state: 'visible' });
    assert.match(await page.locator('#global-rules').inputValue(), /交付时先报告实际验证结果/);
  } finally {
    await browser?.close();
    await server.close();
  }
});

test('a project backup lets the user open a new chat and keep its draft after the old send returns', { timeout: 30_000 }, async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  await host.invoke('connect');
  const originalThread = (await host.invoke('newThread')).activeThread;
  await host.invoke('conversationUpdate', { profileId: host.state().profileId, threadId: originalThread, title: 'Original chat' });
  const backup = host.projectSnapshots.create.bind(host.projectSnapshots);
  const release = Promise.withResolvers();
  host.projectSnapshots.create = async params => {
    await release.promise;
    return backup(params);
  };
  const server = await createPreviewServer(host);
  let browser;
  try {
    const { executable } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
    browser = await chromium.launch({ executablePath: executable, headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(server.url);
    await page.locator('.thread-row').filter({ hasText: 'Original chat' }).locator('.thread-button').click();
    const input = page.locator('#message-input');
    await input.fill('wait-for-stop');
    await input.press('Enter');
    await page.getByText('正在备份项目文件…', { exact: true }).waitFor();
    await page.locator('#new-thread').click();
    await input.fill('A separate draft');
    assert.equal(host.state().projectSnapshots.busy, true);
    release.resolve();
    await waitFor(() => host.state().runningThreads.some(thread => thread.threadId === originalThread));
    await page.locator('#send:enabled').waitFor();
    assert.equal(await input.inputValue(), 'A separate draft');
  } finally {
    release.resolve();
    await browser?.close();
    await server.close();
  }
});

test('renderer sends a new chat while another chat runs and stops only the open chat', { timeout: 30_000 }, async t => {
  const { host, settings, root } = await testHost(t, { memoryBudget: { free: () => 8 * 1024 ** 3 } });
  await host.invoke('configure', settings);
  await host.invoke('connect');
  const first = (await host.invoke('newThread')).activeThread;
  const profileId = host.state().profileId;
  await host.invoke('conversationUpdate', { profileId, threadId: first, title: 'First running chat' });
  await host.invoke('send', { threadId: first, text: 'wait-for-stop', requestId: randomUUID() });
  const server = await createPreviewServer(host);
  const request = host.rpc.request.bind(host.rpc);
  const steers = [];
  const firstReceipt = Promise.withResolvers();
  const lostReceipt = Promise.withResolvers();
  host.rpc.request = async (method, params, ...rest) => {
    if (method !== 'turn/steer') return request(method, params, ...rest);
    steers.push(params);
    if (steers.length === 1) await firstReceipt.promise;
    if (params.input[0]?.text === 'receipt lost after delivery') {
      await request(method, params, ...rest);
      await lostReceipt.promise;
      throw new Error('fixture lost the receipt');
    }
    return request(method, params, ...rest);
  };
  let browser;
  try {
    const { executable: executablePath } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(6000);
    await page.addInitScript(() => localStorage.setItem('independent-agent.show-readonly-permission', '1'));
    await page.goto(server.url);
    const firstRow = page.locator('.thread-row').filter({ hasText: 'First running chat' });
    await firstRow.locator('[aria-label="运行中"]').waitFor();
    assert.equal(await page.getByText('任务正在进行', { exact: true }).count(), 0);
    await page.locator('#new-thread').click();
    await page.locator('#composer-permission').click();
    await page.getByText('只读审批', { exact: true }).click();
    await page.locator('#message-input').fill('wait-for-stop');
    await page.locator('#send').click();
    await waitFor(() => host.state().runningThreads.length === 2);
    const second = host.state().activeThread;
    assert.notEqual(second, first);
    const secondRow = page.locator('.thread-row').filter({ hasText: 'wait-for-stop' });
    await secondRow.locator('[aria-label="运行中"]').waitFor();
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAIAAAAW4yFwAAAADklEQVR4nGP4z8DAAMQACf4B/4PiLjgAAAAASUVORK5CYII=';
    const paste = async () => page.locator('#message-input').evaluate((input, encoded) => {
      const data = new DataTransfer();
      data.items.add(new File([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], 'fixture.png', { type: 'image/png' }));
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, png);
    const input = page.locator('#message-input');
    await input.fill('first instruction in the same turn');
    await page.locator('#send[data-mode="queue"]:enabled').waitFor();
    await input.press('Enter');
    const firstQueued = page.locator('.composer-followup').filter({ hasText: 'first instruction in the same turn' });
    await firstQueued.waitFor();
    await firstQueued.locator('[data-queued-action="steer"]').click();
    await page.locator('.composer-followup[data-status=sending]').waitFor();
    await paste();
    await page.locator('#send[data-mode="queue"]:enabled').waitFor();
    await input.fill('second instruction in the same turn');
    await input.press('Enter');
    const secondQueued = page.locator('.composer-followup[data-status=waiting]').filter({ hasText: 'second instruction in the same turn' });
    await secondQueued.waitFor();
    assert.equal(await input.inputValue(), '');
    assert.equal(steers.length, 1);
    await input.fill('third instruction in the same turn');
    await page.locator('#send[data-mode="queue"]:enabled').click();
    const thirdQueued = page.locator('.composer-followup[data-status=waiting]').filter({ hasText: 'third instruction in the same turn' });
    await thirdQueued.waitFor();
    await secondQueued.locator('[data-queued-action="steer"]').click();
    await thirdQueued.locator('[data-queued-action="steer"]').click();
    // Allow Sidebar's 450ms ShiftGuard anti-misclick window after recent catalog reorder to settle.
    await page.waitForTimeout(500);
    await firstRow.locator('.thread-button').click();
    await firstRow.locator('[aria-current=true]').waitFor();
    firstReceipt.resolve();
    await waitFor(() => steers.length === 3);
    assert.deepEqual(steers.map(steer => steer.threadId), [second, second, second]);
    assert.deepEqual(steers.map(steer => steer.input[0].text), ['first', 'second', 'third'].map(order => `${order} instruction in the same turn`));
    const image = page.locator('#messages .user .message-image');
    assert.equal(await image.count(), 0);
    await secondRow.locator('.thread-button').click();
    await secondRow.locator('[aria-current=true]').waitFor();
    await image.waitFor();
    await image.evaluate(node => node.decode());
    await page.locator('#messages .user').getByText('third instruction in the same turn', { exact: true }).waitFor();
    const wideImage = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 2400;
      canvas.height = 900;
      canvas.getContext('2d').fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL();
    });
    await page.locator('#message-input').evaluate((input, url) => {
      const data = new DataTransfer();
      const bytes = Uint8Array.from(atob(url.split(',')[1]), c => c.charCodeAt(0));
      data.items.add(new File([bytes], 'wide.png', { type: 'image/png' }));
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, wideImage);
    await page.locator('#send[data-mode="queue"]:enabled').click();
    const wideQueued = page.locator('.composer-followup[data-status=waiting]').filter({ hasText: '1 个附件' });
    await wideQueued.waitFor();
    await wideQueued.locator('[data-queued-action="steer"]').click();
    const wide = page.locator('#messages .user .message-image').nth(1);
    await wide.waitFor();
    for (const width of [1600, 768, 480]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await wide.evaluate(async img => {
        await img.decode();
        const view = img.closest('.conversation-scroll');
        return img.naturalWidth === 2400 && img.getBoundingClientRect().width <= 220
          && img.getBoundingClientRect().height <= 144 && view.scrollWidth === view.clientWidth;
      }), true, `large photos must fit the conversation at width ${width}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await wide.click();
    await page.getByRole('dialog', { name: '图片预览' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: '图片预览' }).waitFor({ state: 'detached' });
    await input.fill('receipt lost after delivery');
    await input.press('Enter');
    const lostQueued = page.locator('.composer-followup[data-status=waiting]').filter({ hasText: 'receipt lost after delivery' });
    await lostQueued.waitFor();
    await lostQueued.locator('[data-queued-action="steer"]').click();
    await page.locator('#messages .user').getByText('receipt lost after delivery', { exact: true }).waitFor();
    await paste();
    await input.fill('unsent picture');
    await input.press('Enter');
    await page.locator('.composer-followup[data-status=waiting]').waitFor();
    lostReceipt.resolve();
    await page.locator('.composer-followup[data-status=uncertain]').waitFor();
    assert.equal(steers.length, 5);
    const stop = page.getByRole('button', { name: '停止本轮', exact: true });
    await page.locator('#message-input').press('Enter');
    assert.equal(host.state().runningThreads.length, 2);
    await stop.click();
    await waitFor(() => host.state().runningThreads.length === 1 && !host.state().activeTurn);
    const held = page.locator('.composer-followup[data-status=held]').filter({ hasText: 'unsent picture' });
    await held.waitFor();
    await firstRow.locator('[aria-label="运行中"]').waitFor();
    await secondRow.locator('[aria-label="运行中"]').waitFor({ state: 'hidden' });
    assert.equal(host.state().runningThreads[0].threadId, first);
    assert.equal(steers.length, 5);
    await host.localConversations.flush();
    const cached = await host.invoke('conversationRead', { profileId, threadId: second });
    assert.equal(cached.items.find(item => item.images?.length).images[0].url, `data:image/png;base64,${png}`);
    const original = await host.invoke('followupList');
    assert.deepEqual(original.map(item => [item.text, item.status]), [
      ['receipt lost after delivery', 'uncertain'],
      ['unsent picture', 'held'],
    ]);
    await page.close();
    await host.close();
    const reopened = await new AgentHost({ runtimeRoot: root, engineVerifier: async () => {} }).init();
    const reopenedServer = await createPreviewServer(reopened);
    try {
      const reopenedPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      reopenedPage.setDefaultTimeout(6000);
      await reopenedPage.goto(reopenedServer.url);
      const reopenedRow = reopenedPage.locator('.thread-row').filter({ hasText: 'wait-for-stop' });
      await reopenedRow.locator('.thread-button').click();
      const queue = reopenedPage.locator('#composer-followups');
      await queue.locator('[data-status=uncertain]').getByText('receipt lost after delivery', { exact: true }).waitFor();
      const restored = queue.locator('[data-status=held]').filter({ hasText: 'unsent picture' });
      const reopenedInput = reopenedPage.locator('#message-input');
      await reopenedInput.fill('keep this existing draft');
      assert.equal(await restored.getByRole('button', { name: '编辑' }).isDisabled(), true);
      await reopenedInput.fill('');
      await restored.getByRole('button', { name: '编辑' }).click();
      await restored.waitFor({ state: 'detached' });
      assert.equal(await reopenedInput.inputValue(), 'unsent picture');
      assert.equal(await reopenedPage.locator('#composer-attachments img').getAttribute('src'), `data:image/png;base64,${png}`);
      assert.deepEqual((await reopened.invoke('followupList')).map(item => item.status), ['uncertain']);
      assert.equal(reopened.state().runningThreads.length, 0);
    } finally {
      await reopenedServer.close();
      await reopened.close();
    }
  } finally {
    firstReceipt.resolve();
    lostReceipt.resolve();
    await browser?.close();
    await server.close();
  }
});

test('opening an unloaded chat stays quiet and a failed restore can retry the original send', { timeout: 20_000 }, async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  await host.invoke('connect');
  const { activeThread } = await host.invoke('newThread');
  host.loadedContexts.delete(activeThread);
  const resume = host.resumeThread.bind(host);
  const gate = Promise.withResolvers();
  let attempts = 0;
  host.resumeThread = async params => {
    if (++attempts === 1) {
      await gate.promise;
      throw new Error('测试恢复失败');
    }
    return resume(params);
  };
  const server = await createPreviewServer(host);
  let browser;
  try {
    const { executable } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
    browser = await chromium.launch({ executablePath: executable, headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(server.url);
    const input = page.locator('#message-input');
    const stage = page.locator('#composer-send-stage');
    await page.locator('#threads .thread-row').first().waitFor();
    assert.equal(await page.locator('#composer-action-note').isVisible(), false);
    await input.fill('send after restoring');
    await input.press('Enter');
    await page.waitForFunction(() => document.getElementById('composer-send-stage')?.textContent === '正在恢复会话…');
    gate.resolve();
    await page.locator('#composer-notice').getByText('无法恢复会话：测试恢复失败', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), 'send after restoring');
    assert.equal(await page.locator('#error-banner').isVisible(), false);
    await page.locator('#composer-resume-retry').click();
    await page.locator('#messages .user').getByText('send after restoring', { exact: true }).waitFor();
    assert.equal(attempts, 2);
    assert.equal(await page.locator('#composer-resume-retry').count(), 0);
  } finally {
    gate.resolve();
    await browser?.close();
    await server.close();
  }
});

test('parallel read-only sends cannot escalate while a writable turn is running', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  const first = (await host.invoke('newThread')).activeThread;
  await host.invoke('send', { threadId: first, text: 'wait-for-stop', requestId: randomUUID() });
  await host.invoke('setThreadPermission', { threadId: first, mode: 'read-only' });
  const second = (await host.invoke('newThread')).activeThread;
  const message = { threadId: second, text: 'wait-for-stop', requestId: randomUUID() };
  // Managed execution with no auto-enabled tools permits safe parallel reading.
  await host.invoke('setThreadPermission', { threadId: second, mode: 'read-only' });
  const rpc = host.rpc.request.bind(host.rpc);
  let turn;
  host.rpc.request = (method, params) => {
    if (method === 'turn/start') turn = params;
    return rpc(method, params);
  };
  const receipt = await host.invoke('send', message);
  assert.equal(turn.sandboxPolicy.type, 'readOnly');
  assert.equal(turn.approvalPolicy, 'never');
  assert.equal(receipt.projectSnapshotId, undefined);
  assert.equal(host.runningConversationCount, 2);
});

test('existing and new chats cannot write to the same directory while another writer runs, even with spare slots', async t => {
  const { host, settings } = await testHost(t, { heavySlots: 3, memoryBudget: { free: () => 8 * 1024 ** 3 } });
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  const waiting = (await host.invoke('newThread')).activeThread;
  const owner = (await host.invoke('newThread')).activeThread;
  const { profileId } = host.state();
  for (const threadId of [waiting, owner]) {
    await host.invoke('conversationUpdate', { profileId, threadId, title: '相同标题' });
  }
  await host.invoke('send', { threadId: owner, text: 'wait-for-stop', requestId: randomUUID() });
  await host.invoke('openLocalThread', { profileId, threadId: waiting });
  assert.equal(host.state().activeThread, waiting);
  for (const threadId of [waiting, (await host.invoke('newThread')).activeThread]) {
    await host.invoke('resumeThread', { threadId });
    await assert.rejects(host.invoke('send', { threadId, text: 'wait-for-stop', requestId: randomUUID() }), { code: 'WORKSPACE_BUSY' });
  }
  assert.deepEqual([...host.runningTurns.keys()], [owner]);
});

test('choosing an independent Git workspace keeps the new chat draft and access', { timeout: 30_000 }, async t => {
  const { host, settings, root } = await testHost(t, { heavySlots: 2, memoryBudget: { free: () => 8 * 1024 ** 3 } });
  const source = settings.workspacePath;
  const git = (...args) => execFileSync('git', args, { cwd: source, windowsHide: true, stdio: 'pipe' });
  git('init', '-q');
  await fs.writeFile(path.join(source, 'sample.txt'), 'committed');
  git('add', 'sample.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  await fs.writeFile(path.join(source, 'sample.txt'), 'unsaved edit');
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  const first = (await host.invoke('newThread')).activeThread;
  await host.invoke('send', { threadId: first, text: 'wait-for-stop', requestId: randomUUID() });
  const server = await createPreviewServer(host);
  let browser;
  try {
    const { executable: executablePath } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(8000);
    await page.goto(server.url);
    await page.locator('#new-thread').click();
    await page.locator('#composer-permission').click();
    await page.getByText('完全访问', { exact: true }).click();
    const input = page.locator('#message-input');
    await input.fill('wait-for-stop');
    await input.evaluate(element => {
      const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAIAAAAW4yFwAAAADklEQVR4nGP4z8DAAMQACf4B/4PiLjgAAAAASUVORK5CYII=';
      const data = new DataTransfer();
      data.items.add(new File([Uint8Array.from(atob(image), c => c.charCodeAt(0))], 'fixture.png', { type: 'image/png' }));
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await page.locator('#composer-attachments:not([hidden])').waitFor();
    assert.equal(await page.getByText('工作目录选项', { exact: true }).count(), 0);
    const project = page.locator('#chip-project');
    const selectWorktree = async () => {
      await project.click();
      await page.getByText('在独立工作区运行', { exact: true }).click();
    };
    await selectWorktree();
    assert.equal(await project.textContent(), '独立工作区');
    assert.equal(host.state().threads.length, 1);
    await project.click();
    await page.getByText('使用当前项目目录', { exact: true }).click();
    assert.equal(await page.locator('#chip-project-name').textContent(), host.state().currentProject.name);
    await selectWorktree();
    assert.equal(await input.inputValue(), 'wait-for-stop');
    assert.equal(await page.locator('#permission-label').textContent(), '完全访问');
    const manager = host.projectService.worktrees;
    const create = manager.create.bind(manager);
    manager.create = async () => { throw new Error('fixture failure'); };
    await page.locator('#send').click();
    await page.getByText('创建 Git 工作区失败。草稿已保留，可以重试或另选目录。', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), 'wait-for-stop');
    assert.equal(await page.locator('#composer-attachments').isVisible(), true);
    assert.equal(await project.textContent(), '独立工作区');
    manager.create = create;
    await page.locator('#send').click();
    await waitFor(() => host.state().runningThreads.length === 2).catch(async error => {
      throw new Error(`${error.message}: ${host.state().lastError ?? ''} ${await page.locator('#composer-send-stage').textContent()}`);
    });
    const { activeThread, settings: activeSettings, threads } = host.state();
    assert.notEqual(activeThread, first);
    assert.equal(threads.find(thread => thread.id === activeThread).permission, 'full');
    assert.equal(await fs.readFile(path.join(activeSettings.workspacePath, 'sample.txt'), 'utf8'), 'committed');
    assert.equal(await fs.readFile(path.join(source, 'sample.txt'), 'utf8'), 'unsaved edit');
    assert.equal((await fs.lstat(path.join(activeSettings.workspacePath, '.git'))).isFile(), true);
    assert.equal(Object.values(host.store.selected.submissions).find(entry => entry.threadId === activeThread)?.projectSnapshotId, undefined);
    await page.locator('#messages .user .message-image').waitFor();
  } finally {
    await browser?.close();
    await server.close();
  }
});

test('a non-Git first send can use its current directory or an existing independent directory', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  const first = (await host.invoke('newThread')).activeThread;
  await host.invoke('send', { threadId: first, text: 'wait-for-stop', requestId: randomUUID() });
  assert.match((await host.invoke('newThread', { firstSend: true, workspace: 'worktree' })).workspaceConflict.message, /无法创建 Git 工作区/);
  const shared = await host.invoke('newThread', { firstSend: true, permission: 'full' });
  assert.equal(shared.currentProject.path, await fs.realpath(settings.workspacePath));
  assert.equal(shared.threads.find(thread => thread.id === shared.activeThread).permission, 'full');
  const nested = path.join(settings.workspacePath, 'nested');
  await fs.mkdir(nested);
  assert.ok((await host.invoke('newThread', { firstSend: true, workspace: { path: nested } })).workspaceConflict);
  const other = path.join(root, 'independent');
  await fs.mkdir(other);
  const second = await host.invoke('newThread', { firstSend: true, workspace: { path: other }, permission: 'full' });
  assert.equal(second.currentProject.path, await fs.realpath(other));
  assert.equal(second.runningThreads[0].threadId, first);
  await host.invoke('resumeThread', { threadId: first });
  await host.invoke('interrupt', { threadId: first, expectedTurnId: host.state().activeTurn });
  await waitFor(() => !host.state().runningThreads.length);
});

test('chat continues from the composer after explicit intent review of a lost submission', { timeout: 30_000 }, async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  await host.invoke('connect');
  const threadId = (await host.invoke('newThread')).activeThread;
  const server = await createPreviewServer(host);
  let browser;
  try {
    const { executable: executablePath } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(server.url);
    const input = page.locator('#message-input');
    await input.fill('exit-during-turn');
    await input.press('Enter');
    await page.waitForFunction(() => document.getElementById('composer-send-stage')?.textContent === '上次任务出现错误，可以发新消息继续。');
    assert.equal(await input.inputValue(), 'exit-during-turn');
    await page.getByRole('button', { name: '已核对，继续' }).click();
    await waitFor(() => host.state().intentReview.length === 0);
    await input.fill('请检查上次任务');
    await input.press('Enter');
    await waitFor(() => host.state().requestOutcome === 'completed');
    assert.equal(host.state().activeThread, threadId);
    assert.deepEqual(host.state().items.filter(item => item.role === 'user').map(item => item.text), ['请检查上次任务']);
  } finally {
    await browser?.close();
    await server.close();
  }
});

test('desktop renderer preserves project and archive behavior', { timeout: 60_000 }, async t => {
  const { host, settings, root } = await testHost(t);
  const projectB = path.join(root, 'project-b');
  const movedB = path.join(root, 'project-b-moved');
  await fs.mkdir(projectB);
  await fs.mkdir(movedB);
  await host.invoke('configure', settings);
  const projectA = host.state().currentProject;
  const saveRules = text => host.invoke('saveRules', {
    revision: host.state().knowledge.revision, personalization: '', globalRules: '', projectRules: text,
  });
  await saveRules('Only project A');
  await host.invoke('connect');
  await host.invoke('newThread');
  const threadId = host.state().activeThread;
  await host.invoke('send', { threadId, text: 'Archive regression sample', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  await host.invoke('disconnect');
  await host.invoke('projectCreate', { path: projectB });
  const projectBId = host.state().currentProject.id;
  await saveRules('Only project B');
  await host.invoke('projectSwitch', { projectId: projectA.id });
  const server = await createPreviewServer(host);
  let browser;
  try {
    const { executable: executablePath } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(6000);
    await page.goto(server.url);
    const rules = page.locator('#project-rules');
    const row = page.locator('.thread-row').filter({ hasText: 'Archive regression sample' });
    const switchProject = async projectPath => {
      if (await page.evaluate(() => document.body.dataset.page !== 'conversation')) {
        await page.evaluate(() => document.activeElement?.blur?.());
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => document.body.dataset.page === 'conversation');
      }
      await page.locator('#chip-project').click();
      await page.locator('#project-menu').getByRole('menuitem').filter({ hasText: projectPath }).click();
    };
    const expectValue = (id, value) => page.waitForFunction(([key, text]) => document.getElementById(key).value === text, [id, value]);
    const expectProject = async projectPath => {
      await waitFor(() => host.state().currentProject.path === projectPath);
      await page.waitForFunction(name => document.getElementById('chip-project-name').textContent === name, host.state().currentProject.name);
      assert.equal(host.state().settings.workspacePath, projectPath);
    };

    const openKnowledge = async () => {
      await page.locator('#open-settings').click();
      await page.locator('#open-knowledge').click();
    };

    await t.test('dirty rules survive switching and cannot be saved to another project', async () => {
      await openKnowledge();
      await expectValue('project-rules', 'Only project A');
      await rules.fill('Unsaved draft from A');
      await switchProject(projectB);
      await expectProject(projectB);
      await openKnowledge();
      assert.equal(await rules.inputValue(), 'Unsaved draft from A');
      await page.locator('#knowledge-error').waitFor();
      await page.locator('#save-rules').click();
      assert.equal(host.state().knowledge.projectRules, 'Only project B');
      await switchProject(projectA.path);
      await expectProject(projectA.path);
      await openKnowledge();
      await expectValue('project-rules', 'Unsaved draft from A');
      await rules.fill('Only project A');
      await page.locator('#save-rules').click();
      await expectValue('project-rules', 'Only project A');
    });

    await t.test('archive management updates the sidebar and topbar search in both directions', async () => {
      if (await page.evaluate(() => document.body.dataset.page !== 'conversation')) {
        await page.locator('#nav-home').click();
        await page.waitForFunction(() => document.body.dataset.page === 'conversation');
      }
      await page.locator('#titlebar-search-btn').click();
      await page.locator('#top-search-input').fill('Archive regression sample');
      await page.locator('#top-search-popover [data-search-thread]').filter({ hasText: 'Archive regression sample' }).click();
      await page.locator('#btn-more').click();
      await page.locator('#more-menu').getByRole('menuitem', { name: /归档/ }).click();
      await row.waitFor({ state: 'hidden' });
      await page.locator('#open-settings').click();
      await page.locator('[data-settings-nav="data"]').click();
      const archived = page.locator('#archived-list').getByRole('button', { name: '恢复会话' });
      await archived.click();
      await archived.waitFor({ state: 'hidden' });
      await page.evaluate(() => document.activeElement?.blur?.());
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.body.dataset.page === 'conversation');
      await row.waitFor();
      await page.locator('#titlebar-search-btn').click();
      assert.equal(await page.locator('#top-search-input').inputValue(), 'Archive regression sample');
      await page.locator('#top-search-popover [data-search-thread]').filter({ hasText: 'Archive regression sample' }).waitFor();
      await page.locator('#top-search-input').fill('');
      await page.keyboard.press('Escape');
    });

    await t.test('opening an A conversation from B restores its composer and project without starting the engine', async () => {
      await page.locator('#new-thread').click();
      await switchProject(projectB);
      await expectProject(projectB);
      await page.locator('#new-thread').click();
      await page.locator('#message-input').fill('B 项目的未发新聊草稿');
      await host.invoke('connect');
      const rpcBefore = host.rpc;
      await row.locator('.thread-button').click();
      await expectProject(projectA.path);
      assert.equal(host.state().activeThread, threadId);
      assert.equal(host.state().phase, 'ready');
      assert.equal(host.rpc, rpcBefore);
      assert.equal(await page.locator('#message-input').isEditable(), true);
      assert.equal(await page.locator('#message-input').inputValue(), '');
      await page.locator('#messages').getByText('Archive regression sample', { exact: true }).waitFor();
      const collapse = page.getByRole('button', { name: '收起会话：' + projectA.path, exact: true });
      await collapse.press('Enter');
      await row.waitFor({ state: 'hidden' });
      assert.equal(host.state().activeThread, threadId);
      assert.equal(host.state().currentProject.id, projectA.id);
      await page.getByRole('button', { name: '展开会话：' + projectA.path, exact: true }).press('Enter');
      await row.locator('.thread-button[aria-current=true]').waitFor();
    });

    await t.test('switching and repointing update the active project and its displayed directory', async () => {
      await host.invoke('disconnect');
      await page.locator('#new-thread').click();
      await switchProject(projectB);
      await expectProject(projectB);
      assert.equal(await page.locator('#message-input').inputValue(), 'B 项目的未发新聊草稿');
      await page.locator('#open-settings').click();
      await page.locator('[data-settings-nav="connection"]').click();
      await page.locator('#conn-advanced-toggle').click();
      await page.locator('#workspace').fill(movedB);
      await page.locator('#settings-form').evaluate(form => form.requestSubmit());
      await expectProject(movedB);
      await expectValue('workspace', movedB);
      assert.equal(host.state().currentProject.id, projectBId);
      assert.equal(host.state().knowledge.projectRules, 'Only project B');
    });
  } finally {
    await browser?.close();
    await server.close();
  }
});
