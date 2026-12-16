import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { waitFor } from './helpers.mjs';
import { change, fixture, git } from './worktree-fixture.mjs';

// Load the shipped Preact bundle against an in-memory DOM, the real AgentHost
// and a disposable Git repository. No desktop profiles, browser or HTTP server.
async function mount(t, host) {
  const { window, document } = parseHTML('<!doctype html><html><body><div id="app"></div></body></html>');
  const allowed = new Set([
    'state', 'draftList', 'followupList', 'conversationCatalog', 'conversationCacheStats', 'pluginCatalog', 'saveChatPosition',
    'workspaceGitStatus', 'workspaceList', 'projectSnapshotList', 'setWriteConcurrency',
    'worktreePreviewMerge', 'worktreePrepareMerge', 'worktreeMerge',
  ]);
  const unexpected = [];
  let nextRead;
  const bridge = {
    async invoke(method, params) {
      if (!allowed.has(method)) {
        unexpected.push(method);
        throw new Error('Unexpected offline invocation ' + method);
      }
      const pending = method === 'worktreePreviewMerge' && nextRead;
      if (pending) nextRead = null;
      const result = await host.invoke(method, params);
      if (pending) {
        pending.started.resolve();
        await pending.release.promise;
      }
      return result;
    },
    subscribe(fn) {
      host.on('state', fn);
      return () => host.off('state', fn);
    },
  };
  const timers = new Set();
  const repeat = globalThis.setInterval;
  const later = globalThis.setTimeout;
  const globals = {
    window, document, self: window, Node: window.Node, HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
    Event: window.Event, CustomEvent: window.CustomEvent, MutationObserver: window.MutationObserver,
    requestAnimationFrame: fn => setTimeout(fn, 2), cancelAnimationFrame: clearTimeout,
    getComputedStyle: () => ({ getPropertyValue: () => '', lineHeight: '20px' }),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    independentAgent: bridge, innerWidth: 1250, innerHeight: 800,
    fetch: async () => { unexpected.push('fetch'); throw new Error('Offline test'); },
    setTimeout(fn, ms, ...args) {
      const timer = later(fn, ms, ...args);
      timers.add(timer);
      return timer;
    },
    setInterval(fn, ms, ...args) {
      const timer = repeat(fn, ms, ...args);
      timers.add(timer);
      return timer;
    },
  };
  const saved = new Map();
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  window.HTMLElement.prototype.getClientRects = () => [];
  window.HTMLElement.prototype.scrollIntoView = () => {};
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    assert.deepEqual(unexpected, []);
  });
  const query = selector => document.querySelector(selector);
  const button = label => [...document.querySelectorAll('button')]
    .find(el => el.getAttribute('aria-label') === label || el.textContent.trim() === label);
  async function click(label) {
    await waitFor(() => button(label) && !button(label).disabled, 30000);
    button(label).click();
    await delay(20);
  }
  async function choose(label) {
    const option = [...document.querySelectorAll('.wt-option')].find(el => el.querySelector('strong')?.textContent === label);
    const input = option?.querySelector('input');
    assert.ok(input && !input.disabled, label);
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
    await delay(20);
  }
  async function limit(value) {
    const input = query('.writer-stepper input');
    input.value = value;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await delay(20);
    input.dispatchEvent(new window.Event('blur'));
    await delay(20);
  }
  await import('../ui/app.mjs');
  await waitFor(() => button('右侧产物与改动面板') && query('#window-build:not([hidden])')?.textContent);
  return {
    query, button, click, choose, limit,
    holdRead() {
      nextRead = { started: Promise.withResolvers(), release: Promise.withResolvers() };
      return nextRead;
    },
  };
}

test('built UI keeps write limits local, discards late reviews and only merges a confirmed fresh trial', async t => {
  const { host, main } = await fixture(t);
  await change(main, '搜索.txt', 'Ctrl+F', true);
  await change(main, '设置.txt', 'Ctrl+J', true);
  const before = git(main, 'rev-parse', 'HEAD');
  const task = async (name, file) => {
    const p = await host.invoke('worktreeCreate');
    await host.invoke('projectUpdate', { projectId: p.id, name });
    await change(p.path, file, 'Ctrl+K', true);
    return p;
  };
  const a = await task('会话搜索', '搜索.txt');
  const b = await task('打开设置', '设置.txt');
  await host.invoke('connect');
  const { query, button, click, choose, limit, holdRead } = await mount(t, host);
  const setting = () => host.state().writeConcurrency.setting;
  await click('设置');
  await waitFor(() => button('减少写入任务数'));
  assert.equal(setting(), 1);
  assert.ok(button('减少写入任务数').disabled);
  await click('自动');
  await waitFor(() => setting() === 'auto' && query('.writer-count'));
  assert.match(query('.writer-count').textContent, new RegExp(String(host.state().writeConcurrency.limit)));
  await click('自定');
  await waitFor(() => Number.isInteger(setting()) && query('.writer-stepper'));
  const original = setting();
  await limit('65');
  assert.equal(setting(), original);
  assert.match(query('.writer-error').textContent, /1 到 64/);
  await limit('64');
  await waitFor(() => setting() === 64 && button('增加写入任务数').disabled);
  await click('减少写入任务数');
  await waitFor(() => setting() === 63);
  await limit('1');
  await waitFor(() => setting() === 1);

  await click('返回会话');
  await click('右侧产物与改动面板');
  await click('改动审阅');
  const selectBoth = async () => {
    await click('审阅合并');
    await choose('会话搜索');
    await choose('打开设置');
    await click('检查改动');
  };
  const delayed = holdRead();
  await selectBoth();
  await delayed.started.promise;
  await click('文件资源管理器');
  await click('改动审阅');
  delayed.release.resolve();
  await delay(40);
  assert.ok(button('审阅合并'));
  assert.equal(query('.wt-panel'), null);

  await selectBoth();
  await waitFor(() => query('[aria-label="快捷键分配"]'), 30000);
  assert.ok(!button('合并到主项目'));
  assert.ok(!query('.wt-code pre'));
  assert.match(query('.wt-panel').textContent, /都用了 Ctrl\+K/);
  await choose('打开设置');
  await click('查看代码改动');
  await waitFor(() => query('.wt-code pre'));
  assert.match(query('.wt-code pre').textContent, /\+\+\+ b\/搜索.txt/);
  await click('按此方案创建副本');
  await waitFor(() => button('我已验证通过'), 30000);
  assert.equal(query('.wt-code pre'), null);
  assert.ok(!query('.wt-passed'));
  const copy = (await host.invoke('worktreeList')).find(p => p.worktree.trial);
  assert.ok(copy);
  const keys = dir => ['搜索.txt', '设置.txt'].map(file => git(dir, 'show', 'HEAD:' + file));
  assert.deepEqual(keys(copy.path), ['Ctrl+F', 'Ctrl+K']);
  assert.deepEqual(keys(a.path), ['Ctrl+K', 'Ctrl+J']);
  assert.deepEqual(keys(b.path), ['Ctrl+F', 'Ctrl+K']);
  assert.equal(git(main, 'rev-parse', 'HEAD'), before);
  await click('测试没通过');
  assert.ok(!button('合并到主项目'));
  await click('重新检查');
  await click('我已验证通过');
  await waitFor(() => query('.wt-passed'), 30000);
  await change(copy.path, '额外改动.txt', '新版本', true);
  await click('合并到主项目');
  await waitFor(() => query('.wt-error'), 30000);
  assert.match(query('.wt-error').textContent, /已改变|重新预览/);
  assert.equal(git(main, 'rev-parse', 'HEAD'), before);
  await click('检查改动');
  await waitFor(() => button('我已验证通过'), 30000);
  assert.ok(!query('.wt-passed'));
  assert.ok(!query('.wt-info').textContent.includes('按键不同'));
  assert.deepEqual(keys(copy.path), ['Ctrl+F', 'Ctrl+K']);
  await click('我已验证通过');
  await click('合并到主项目');
  await waitFor(() => query('.wt-panel h3')?.textContent === '已合并到主项目', 30000);
  assert.deepEqual(keys(main), ['Ctrl+F', 'Ctrl+K']);
  assert.equal(git(main, 'show', 'HEAD:额外改动.txt'), '新版本');
  assert.deepEqual(keys(a.path), ['Ctrl+K', 'Ctrl+J']);
  assert.deepEqual(keys(b.path), ['Ctrl+F', 'Ctrl+K']);
  assert.equal(git(main, 'status', '--porcelain'), '');
});
