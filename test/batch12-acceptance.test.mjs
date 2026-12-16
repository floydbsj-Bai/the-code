import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { createPreviewServer } from '../src/http-preview.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import { testHost, waitFor } from './helpers.mjs';

test('P0.1: projectCreate works while connected, threadMoveProject switches in-place with context anchor, and guards running threads', async t => {
  const { host, settings, root } = await testHost(t);
  const projectBDir = path.join(root, 'project-beta');
  const deadDir = path.join(root, 'project-dead');
  await fs.mkdir(projectBDir, { recursive: true });
  await fs.mkdir(deadDir, { recursive: true });

  await host.invoke('configure', settings);
  await host.invoke('connect');
  const projectAId = host.state().currentProject.id;

  // Create Project B while connected (no disconnect needed!)
  const created = await host.invoke('projectCreate', { path: projectBDir });
  assert.equal(created.phase, 'ready');
  const projectBId = created.currentProject.id;
  await host.invoke('saveRules', {
    revision: host.state().knowledge.revision,
    personalization: '',
    globalRules: '',
    projectRules: 'Project Beta Exclusive Rule',
  });

  // Create dead project then remove directory from disk
  const deadCreated = await host.invoke('projectCreate', { path: deadDir });
  const deadId = deadCreated.currentProject.id;
  await host.invoke('projectSwitch', { projectId: projectAId });
  await fs.rm(deadDir, { recursive: true, force: true });

  // Switching to deleted directory throws PROJECT_PATH_INVALID and MUST NOT poison global lastError
  await assert.rejects(
    () => host.invoke('projectSwitch', { projectId: deadId }),
    err => err.code === 'PROJECT_PATH_INVALID'
  );
  assert.equal(host.state().lastError, null);

  // Start a conversation in Project A
  const threadId = (await host.invoke('newThread')).activeThread;
  await host.invoke('send', { threadId, text: 'hello from alpha', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);

  // Move existing conversation in-place to Project B
  const moved = await host.invoke('threadMoveProject', { threadId, projectId: projectBId });
  assert.equal(moved.activeThread, threadId);
  assert.equal(moved.currentProject.id, projectBId);
  assert.equal(moved.threads.find(item => item.id === threadId).projectId, projectBId);
  assert.ok(moved.items.some(item => item.type === 'dirSwitch' && item.cwd === moved.currentProject.path));

  // Verify model developerInstructions includes both the directory-switch anchor and Project B's rules
  const threadEntry = host.store.selected.threads.find(item => item.id === threadId);
  const ctx = host.knowledgeService.taskContext(moved.currentProject.path, projectBId, threadEntry);
  assert.match(ctx.instructions, /Project Beta Exclusive Rule/);
  assert.match(ctx.instructions, /工作目录已切换/);

  // Fork the conversation and verify real forked thread preserves items
  const forked = await host.invoke('threadFork', { threadId });
  assert.notEqual(forked.activeThread, threadId);
  assert.ok(forked.items.some(item => item.role === 'user' && item.text === 'hello from alpha'));

  // Start a running turn on the forked thread, verify cross-project move is blocked without poisoning lastError
  const runningThreadId = forked.activeThread;
  await host.invoke('send', { threadId: runningThreadId, text: 'wait-for-stop', requestId: randomUUID() });
  await waitFor(() => host.state().runningThreads.some(item => item.threadId === runningThreadId));
  await assert.rejects(
    () => host.invoke('threadMoveProject', { threadId: runningThreadId, projectId: projectAId }),
    err => err.code === 'THREAD_RUNNING'
  );
  assert.equal(host.state().lastError, null);

  // Stop running turn and unbind thread to "最近" (projectId: null)
  await host.invoke('interrupt', { threadId: runningThreadId, expectedTurnId: host.state().activeTurn });
  await waitFor(() => !host.state().runningThreads.length);
  const unbound = await host.invoke('threadMoveProject', { threadId: runningThreadId, projectId: null });
  assert.equal(unbound.threads.find(item => item.id === runningThreadId).projectId, null);

  // Cleanup invalid dead project succeeds via cleanupInvalid: true
  const cleaned = await host.invoke('projectRemove', { projectId: deadId, cleanupInvalid: true });
  assert.equal(cleaned.projects.some(p => p.id === deadId), false);
});

test('P0.2: unified Git status, Diff, File Preview, and Terminal work directly with { root } (zero workspaceId coupling)', async t => {
  const { host, settings } = await testHost(t);
  const repoDir = settings.workspacePath;
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, windowsHide: true, stdio: 'pipe' });
  git('init', '-q');
  await fs.writeFile(path.join(repoDir, 'app.html'), '<h1>Hello v1</h1>\n');
  git('add', 'app.html');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');
  await fs.writeFile(path.join(repoDir, 'app.html'), '<h1>Hello v2</h1>\n<p>Added line</p>\n');
  await fs.writeFile(path.join(repoDir, 'notes.txt'), 'untracked file');

  await host.invoke('configure', settings);

  // No workspaceOpen called! Direct { root } protocol must work seamlessly.
  const status = await host.invoke('workspaceGitStatus', { root: repoDir, includeStats: true });
  assert.equal(status.available, true);
  assert.equal(status.isRepo, true);
  assert.ok(status.branch);
  assert.ok(status.entries.some(e => e.path === 'app.html'));
  assert.ok(status.entries.some(e => e.path === 'notes.txt'));
  assert.ok(status.added >= 1);

  const diff = await host.invoke('workspaceGitDiff', { root: repoDir, path: 'app.html', section: 'unstaged' });
  assert.match(diff.diff, /Hello v2/);

  const preview = await host.invoke('workspaceFilePreview', { root: repoDir, path: 'app.html' });
  assert.equal(preview.ext, '.html');
  assert.match(preview.text, /<h1>Hello v2<\/h1>/);

  // Direct { root } terminal start & real command execution (terminalWrite/Stop bound to workspaceId + terminalSessionId)
  const started = await host.invoke('terminalStart', { root: repoDir, cols: 80, rows: 16 });
  const termId = started.id;
  const workspaceId = started.workspaceId;
  assert.ok(termId && workspaceId);
  await host.invoke('terminalWrite', { workspaceId, terminalSessionId: termId, id: termId, data: 'echo BATCH12_TERM_OK\r\n' });
  await waitFor(() => (host.state().workspace?.terminal?.output ?? '').includes('BATCH12_TERM_OK'), 8000);
  await host.invoke('terminalStop', { workspaceId, terminalSessionId: termId, id: termId });

  // Red-team security: unregistered arbitrary root is rejected by runDirect()
  const outsideDir = path.join(path.dirname(repoDir), 'unregistered-outside');
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'nope');
  await assert.rejects(
    () => host.invoke('workspaceFilePreview', { root: outsideDir, path: 'secret.txt' }),
    /只能访问已登记项目目录/
  );
});

test('Red-Team regressions: threadFork redacts secrets, unloaded threadMoveProject preserves history, localFileDestination blocks ADS & encoded controls', async t => {
  const { localFileDestination } = await import('../ui/markdown.mjs');
  assert.equal(localFileDestination('<C:/work/test.txt%00>'), null);
  assert.equal(localFileDestination('<C:/work/test.txt%0a>'), null);
  assert.equal(localFileDestination('<C:/work/test.txt:ads>'), null);
  assert.deepEqual(localFileDestination('<C:/work/demo.html:12>'), { path: 'C:/work/demo.html', line: 12, col: null });

  const { host, settings, root } = await testHost(t);
  const projectBDir = path.join(root, 'project-rt-b');
  await fs.mkdir(projectBDir, { recursive: true });
  await host.invoke('configure', settings);
  await host.invoke('connect');
  const projectAId = host.state().currentProject.id;
  const projectBId = (await host.invoke('projectCreate', { path: projectBDir })).currentProject.id;
  await host.invoke('projectSwitch', { projectId: projectAId });

  const threadId = (await host.invoke('newThread')).activeThread;
  await host.invoke('send', { threadId, text: 'hello with token sk-supersecret12345678 and api_key=MYSECRET999', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);

  // Fork must scrub secrets before saving forkSummary to profiles.json
  const forked = await host.invoke('threadFork', { threadId });
  const forkedEntry = host.store.selected.threads.find(item => item.id === forked.activeThread);
  assert.equal(forkedEntry.forkSummary.includes('sk-supersecret12345678'), false);
  assert.equal(forkedEntry.forkSummary.includes('MYSECRET999'), false);
  assert.match(forkedEntry.forkSummary, /\[已隐藏密钥\]/);

  // Simulate unloaded thread (clear in-memory items map, leaving only local reading copy) then move project
  await host.localConversations.flush();
  host.items.delete(threadId);
  await host.invoke('threadMoveProject', { threadId, projectId: projectBId });
  const movedItems = host.items.get(threadId) ?? [];
  assert.ok(movedItems.some(item => item.role === 'user'), 'unloaded thread history must be preserved on move');
  assert.ok(movedItems.some(item => item.type === 'dirSwitch'));
});

test('P1 + P2 E2E: dual-column shell, pointer drag, topbar 4 keys, task monitor, bottom terminal, right pane preview & local file links', { timeout: 60_000 }, async t => {
  const { host, settings, root } = await testHost(t);
  const projectADir = settings.workspacePath;
  const projectBDir = path.join(root, 'workspace-b');
  const deadDir = path.join(root, 'workspace-gone');
  await fs.mkdir(projectBDir, { recursive: true });
  await fs.mkdir(deadDir, { recursive: true });

  // Initialize Git repo in Project A & create an HTML artifact
  const git = (...args) => execFileSync('git', args, { cwd: projectADir, windowsHide: true, stdio: 'pipe' });
  git('init', '-q');
  const htmlPath = path.join(projectADir, 'parrot.html');
  await fs.writeFile(htmlPath, '<!doctype html><html><body><h1>Parrot Bike</h1></body></html>');
  git('add', 'parrot.html');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');
  await fs.writeFile(htmlPath, '<!doctype html><html><body><h1>Parrot Bike v2</h1></body></html>');

  await host.invoke('configure', settings);
  await host.invoke('connect');
  const projectAId = host.state().currentProject.id;

  await host.invoke('projectCreate', { path: projectBDir });
  const projectBId = host.state().currentProject.id;
  await host.invoke('projectCreate', { path: deadDir });
  await host.invoke('projectSwitch', { projectId: projectAId });
  await fs.rm(deadDir, { recursive: true, force: true });

  // Create thread 1 in Project A with a P2 angle-bracket local file link
  const thread1 = (await host.invoke('newThread')).activeThread;
  await host.invoke('conversationUpdate', { profileId: host.state().profileId, threadId: thread1, title: 'Parrot Demo Chat' });
  await host.invoke('send', { threadId: thread1, text: 'hello', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  const posixHtml = htmlPath.replace(/\\/g, '/');
  host.items.set(thread1, [
    ...(host.items.get(thread1) ?? []),
    { id: 'msg-p2-link', type: 'agentMessage', role: 'assistant', text: `已完成成品：[parrot.html](<${posixHtml}:1>)`, status: 'completed' },
  ]);

  // Create thread 2 running in Project A to test running guard & Scheme C scanline
  const thread2 = (await host.invoke('newThread')).activeThread;
  await host.invoke('conversationUpdate', { profileId: host.state().profileId, threadId: thread2, title: 'Busy Task Chat' });
  await host.invoke('send', { threadId: thread2, text: 'wait-for-stop', requestId: randomUUID() });
  await waitFor(() => host.state().runningThreads.some(item => item.threadId === thread2));

  const server = await createPreviewServer(host);
  let browser;
  try {
    const { executable: executablePath } = await assertBrowserInstallation(path.resolve(import.meta.dirname, '..'), root);
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(8000);
    await page.goto(server.url);
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-booting'));

    // 1. Col 1 has symmetric 3+3 rail capsules (6 total); Topbar has NO #connection-button, NO #error-banner, exact 4 action buttons
    assert.equal(await page.locator('#icon-rail button').count(), 6);
    assert.equal(await page.locator('#connection-button').count(), 0);
    assert.equal(await page.locator('#error-banner').count(), 0);
    assert.equal(await page.locator('.composer-top-handle').count(), 0);
    assert.equal(await page.locator('#topbar .topbar-actions > button, #topbar .topbar-actions > .topbar-more-wrap > button').count(), 4);
    assert.match((await page.locator('#window-build').textContent()).trim(), /^v\d+\.\d+\.\d+ · \d{4}$/);

    // 2. Micro-motion: Busy Task Chat has Scheme C scanline on the FAR RIGHT (.sidebar-thread-right)
    const busyRow = page.locator('.thread-row').filter({ hasText: 'Busy Task Chat' });
    await busyRow.locator('.sidebar-thread-right .sidebar-scan-bars').waitFor();

    // 3. Open Parrot Demo Chat -> P2 angle-bracket local path renders as clickable .local-file-link -> opens Right Pane Preview
    const demoRow = page.locator('.thread-row').filter({ hasText: 'Parrot Demo Chat' });
    await demoRow.locator('.thread-button').click();
    const linkBtn = page.locator('#messages button.local-file-link', { hasText: 'parrot.html' });
    await linkBtn.waitFor();
    await linkBtn.click();
    await page.locator('#right-pane').waitFor({ state: 'visible' });
    await page.locator('#right-pane iframe.right-preview-iframe').waitFor();

    // Switch Right Pane to Diff tab and verify real Git diff loads (zero workspaceId error!)
    await page.locator('#right-pane').getByRole('tab', { name: /改动审阅|代码改动/ }).click();
    await page.locator('#right-pane').getByText('parrot.html').first().waitFor();
    assert.equal(await page.locator('#composer-notice').isVisible(), false);

    // Close Right Pane manually
    await page.locator('#right-pane button[aria-label="关闭右侧面板"]').click();
    await page.locator('#right-pane').waitFor({ state: 'detached' });

    // 4. Task Monitor (☑≡): opens floating, then pins to right side
    await page.locator('#btn-monitor').click();
    await page.locator('#monitor-floating').waitFor({ state: 'visible' });
    await page.locator('#monitor-floating button[aria-label="钉住到右侧"]').click();
    await page.locator('#monitor-pinned').waitFor({ state: 'visible' });
    await page.locator('#monitor-pinned button[aria-label="收起任务监控"]').click();

    // 5. Bottom Terminal (⬓): strictly below .composer-area
    await page.locator('#btn-terminal').click();
    await page.locator('#bottom-terminal').waitFor({ state: 'visible' });
    const rects = await page.evaluate(() => ({
      composer: document.querySelector('.composer-area')?.getBoundingClientRect().toJSON(),
      terminal: document.querySelector('#bottom-terminal')?.getBoundingClientRect().toJSON(),
    }));
    assert.ok(rects.terminal.top >= rects.composer.bottom - 2, `Terminal (${rects.terminal.top}) must be strictly below composer (${rects.composer.bottom})`);
    await page.locator('#btn-terminal').click();

    // 6. Topbar ··· Codex menu: Pin moves chat into 置顶; Fork creates a real forked thread
    await page.locator('#btn-more').click();
    await page.locator('#more-menu').getByRole('menuitem', { name: /置顶会话/ }).click();
    await page.locator('[data-drop-zone="pinned"] .thread-row', { hasText: 'Parrot Demo Chat' }).waitFor();

    // 7. Pointer Events drag: dragging running Busy Task Chat to Project B is blocked with neutral-gray #composer-notice
    const busyBox = await busyRow.boundingBox();
    const projectBHeader = page.locator(`[data-folder-header="${projectBId}"]`);
    const bBox = await projectBHeader.boundingBox();
    await page.mouse.move(busyBox.x + busyBox.width / 2, busyBox.y + busyBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(bBox.x + bBox.width / 2, bBox.y + bBox.height / 2, { steps: 8 });
    await page.mouse.up();
    await page.locator('#composer-notice.notice-neutral').waitFor({ state: 'visible' });
    assert.match(await page.locator('#composer-notice').textContent(), /正在运行任务/);

    // 8. Pointer Events drag: dragging idle Parrot Demo Chat to Project B seamlessly moves it!
    const pinnedDemoRow = page.locator('[data-drop-zone="pinned"] .thread-row', { hasText: 'Parrot Demo Chat' });
    const dBox = await pinnedDemoRow.boundingBox();
    await page.mouse.move(dBox.x + dBox.width / 2, dBox.y + dBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(bBox.x + bBox.width / 2, bBox.y + bBox.height / 2, { steps: 8 });
    await page.mouse.up();
    await waitFor(() => host.state().threads.find(item => item.id === thread1)?.projectId === projectBId);
    await page.locator('#messages .dir-switch-pill').waitFor();

    // 9. Background completion Evolution Dot #3: complete Busy Task Chat in background while viewing Parrot Demo Chat -> dot appears -> click clears it
    const bgTurnId = host.state().runningThreads.find(t => t.threadId === thread2)?.turnId;
    await host.rpc.request('turn/interrupt', { threadId: thread2, turnId: bgTurnId });
    await waitFor(() => host.state().runningThreads.length === 0);
    await busyRow.locator('.sidebar-thread-right .sidebar-done-dot').waitFor();
    const reopened = page.waitForResponse(response => response.url().endsWith('/api/invoke')
      && response.request().postDataJSON()?.method === 'openLocalThread');
    await busyRow.locator('.thread-button').click();
    await reopened;
    await busyRow.locator('.thread-button[aria-current="true"]').waitFor();
    await busyRow.locator('.sidebar-done-dot').waitFor({ state: 'detached' });

    // 10. Dead directory dimmed in bottom #chip-project menu with one-click remove
    await page.locator('#chip-project').click();
    const deadRow = page.locator('#project-menu .project-menu-invalid-row', { hasText: 'workspace-gone' });
    await deadRow.waitFor({ state: 'visible' });
    await deadRow.getByText('目录不存在').waitFor();
    await deadRow.locator('.project-menu-remove-btn').click();
    await waitFor(() => !host.state().projects.some(p => p.name === 'workspace-gone'));
    await deadRow.waitFor({ state: 'detached' });
  } finally {
    await browser?.close();
    await server.close();
  }
});
