import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { waitFor } from './helpers.mjs';

// Boot the built UI against the isolated host. The bridge permits fixture reads,
// saving a temporary draft and question replies only. No browser or live profile.
export async function mountQuestionRenderer(t, host) {
  const { window, document } = parseHTML('<!doctype html><html lang="zh-CN"><body><div id="app"></div></body></html>');
  const allowed = new Set(['state', 'draftList', 'draftSave', 'draftDelete', 'followupList', 'conversationCatalog',
    'conversationCacheStats', 'pluginCatalog', 'saveChatPosition', 'workspaceGitStatus', 'workspaceList',
    'projectSnapshotList', 'answerQuestions']);
  const unexpected = [], replies = [], timers = new Set();
  const later = globalThis.setTimeout, repeat = globalThis.setInterval;
  const bridge = {
    invoke: async (method, params) => {
      if (!allowed.has(method)) { unexpected.push(method); throw Error('Unexpected method ' + method); }
      if (method === 'answerQuestions') replies.push(params);
      return host.invoke(method, params);
    },
    subscribe(fn, options) {
      host.on('state', fn);
      if (options?.onDelta) host.on('delta', options.onDelta);
      return () => { host.off('state', fn); if (options?.onDelta) host.off('delta', options.onDelta); };
    },
  };
  const globals = {
    window, document, self: window, Node: window.Node, HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
    Event: window.Event, CustomEvent: window.CustomEvent, MutationObserver: window.MutationObserver,
    requestAnimationFrame: fn => setTimeout(fn, 1), cancelAnimationFrame: clearTimeout,
    getComputedStyle: () => ({ getPropertyValue: () => '', lineHeight: '20px' }),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    independentAgent: bridge, innerWidth: 1152, innerHeight: 760,
    fetch: async () => { unexpected.push('fetch'); throw Error('Offline fixture'); },
    setTimeout(fn, ms, ...args) { const timer = later(fn, ms, ...args); timers.add(timer); return timer; },
    setInterval(fn, ms, ...args) { const timer = repeat(fn, ms, ...args); timers.add(timer); return timer; },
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
  const all = selector => [...document.querySelectorAll(selector)];
  function click(selector, i = 0) {
    const element = all(selector)[i];
    assert.ok(element && !element.closest('[hidden]') && !element.disabled, selector + ' must be interactive');
    element.click();
  }
  function type(selector, text) {
    const input = query(selector);
    assert.ok(input && !input.disabled && !input.closest('[hidden]'));
    input.value = text;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  }
  await import('../ui/app.mjs');
  await waitFor(() => query('#window-build:not([hidden])')?.textContent && query('.question-lane'), 5000);
  return { query, all, click, type, replies };
}
