import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import { transformWithOxc } from 'vite';
import { render, h } from 'preact';
import { parseHTML } from 'linkedom';
import { lintCssContent } from '../scripts/check-spacing-ladder.mjs';
import {
  composerQuotesSignal,
  composerFocusRequestSignal,
  addComposerQuote,
  removeComposerQuote,
  removeComposerQuotesByIds,
  restoreComposerQuotes,
  clearComposerQuotes,
  composePromptWithQuotes,
  quoteKindLabel,
} from '../ui-src/store/composer-quotes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEGACY_MODULES_DIR = path.join(ROOT, 'ui-src', 'lib', 'legacy-modules');

// Compile JSX modules on the fly for direct Node 24 ESM + LinkeDOM testing without running `vite build`.
const JSX_FILES = [
  'ui-src/components/Icons.jsx',
  'ui-src/components/ProjectIcon.jsx',
  'ui-src/components/CustomSelect.jsx',
  'ui-src/components/Composer.jsx',
  'ui-src/components/IconRail.jsx',
  'ui-src/components/Sidebar.jsx',
  'ui-src/components/WorktreeReview.jsx',
  'ui-src/components/ProjectSnapshotsDialog.jsx',
];

const compiledJsx = new Map();
for (const rel of JSX_FILES) {
  const abs = path.join(ROOT, rel);
  const source = await fs.readFile(abs, 'utf8');
  const res = await transformWithOxc(source, abs, {
    lang: 'jsx',
    jsx: { runtime: 'automatic', importSource: 'preact' },
  });
  compiledJsx.set(pathToFileURL(abs).href, res.code);
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const aliasMatch = /^@ui\/([a-z0-9-]+\.mjs)$/.exec(specifier);
    if (aliasMatch) {
      const target = path.join(LEGACY_MODULES_DIR, aliasMatch[1].replace(/\.mjs$/, '.js'));
      return { url: pathToFileURL(target).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (compiledJsx.has(url)) {
      return { format: 'module', shortCircuit: true, source: compiledJsx.get(url) };
    }
    return nextLoad(url, context);
  },
});

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

function setupTestDom(t) {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const storage = createMemoryStorage();
  window.localStorage = storage;
  window.HTMLElement.prototype.getClientRects = () => [];
  window.HTMLElement.prototype.scrollIntoView = () => {};
  window.HTMLElement.prototype.showModal = function showModal() { this.open = true; };
  window.HTMLElement.prototype.close = function close() {
    this.open = false;
    this.dispatchEvent(new window.Event('close'));
  };

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    localStorage: globalThis.localStorage,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
  };
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.Node = window.Node;
  globalThis.Element = window.Element;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Event = window.Event;
  globalThis.CustomEvent = window.CustomEvent;
  globalThis.localStorage = storage;
  globalThis.requestAnimationFrame = cb => { cb(Date.now()); return 1; };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.getComputedStyle = () => ({ maxHeight: '216px', getPropertyValue: () => '' });

  const root = window.document.getElementById('root');
  t.after(async () => {
    render(null, root);
    await new Promise(resolve => setTimeout(resolve, 60));
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  });
  return { window, document: window.document, root, storage };
}

function flushMicrotasks() {
  return new Promise(resolve => setTimeout(resolve, 60));
}

// =========================================================================
// 1. composer-quotes.js: add, dedupe, remove, clear, focus & prompt assembly
// =========================================================================
test('M4.5 quotes store: add/dedupe/remove/clear, focus bump and prompt assembly', () => {
  clearComposerQuotes();
  const focusBefore = composerFocusRequestSignal.value;

  assert.equal(quoteKindLabel('element'), '页面元素');
  assert.equal(quoteKindLabel('diff'), '改动行');
  assert.equal(quoteKindLabel('code'), '代码行');
  assert.equal(quoteKindLabel('file'), '改动文件');

  const q1 = addComposerQuote({
    kind: 'element',
    selector: '#nav-home',
    summary: 'button#nav-home',
    styles: 'width: 34px',
    url: 'http://localhost:3000/',
  });
  assert.equal(composerQuotesSignal.value.length, 1);
  assert.equal(composerFocusRequestSignal.value, focusBefore + 1);
  assert.equal(q1.label, '页面元素');

  // Deduplicating the same element updates in place rather than duplicating.
  addComposerQuote({
    kind: 'element',
    selector: '#nav-home',
    summary: 'button#nav-home (updated)',
    url: 'http://localhost:3000/',
  }, { focus: false });
  assert.equal(composerQuotesSignal.value.length, 1);
  assert.equal(composerQuotesSignal.value[0].summary, 'button#nav-home (updated)');
  assert.equal(composerFocusRequestSignal.value, focusBefore + 1);

  const q2 = addComposerQuote({
    kind: 'diff',
    file: 'ui-src/components/Composer.jsx',
    startLine: 10,
    endLine: 18,
    snippet: '+const x = 1;',
  });
  const q3 = addComposerQuote({
    kind: 'code',
    file: 'ui-src/components/Sidebar.jsx',
    startLine: 42,
    snippet: 'return "ok";',
  });
  const q4 = addComposerQuote({
    kind: 'file',
    file: 'ui-src/styles/worktree.css',
  });
  assert.equal(composerQuotesSignal.value.length, 4);

  // Prompt assembly with user instruction
  const assembled = composePromptWithQuotes(composerQuotesSignal.value, '请优化这几处交互');
  assert.match(assembled, /^\[界面与代码引用\]/);
  assert.match(assembled, /- 页面元素：button#nav-home \(updated\)/);
  assert.match(assembled, /- 改动行：ui-src\/components\/Composer\.jsx:10-18/);
  assert.match(assembled, /- 代码行：ui-src\/components\/Sidebar\.jsx:42/);
  assert.match(assembled, /- 改动文件：ui-src\/styles\/worktree\.css/);
  assert.match(assembled, /\n\n请优化这几处交互$/);

  // Prompt assembly with quote-only (empty user draft) still produces valid non-empty prompt
  const quoteOnly = composePromptWithQuotes([q2], '   ');
  assert.match(quoteOnly, /^\[界面与代码引用\]/);
  assert.match(quoteOnly, /Composer\.jsx:10-18/);

  // Single removal and clear all
  removeComposerQuote(q3.id);
  assert.equal(composerQuotesSignal.value.length, 3);
  assert.ok(!composerQuotesSignal.value.some(item => item.id === q3.id));
  assert.ok(composerQuotesSignal.value.some(item => item.id === q4.id));

  clearComposerQuotes();
  assert.equal(composerQuotesSignal.value.length, 0);
  assert.equal(composePromptWithQuotes([], '普通文本'), '普通文本');
});

// =========================================================================
// 2. Composer.jsx: quote chip strip, persistent model scope, & ctx caliber
// =========================================================================
test('M4.5 Composer: persisted model scope survives remounts & switches cleanly across threads', async t => {
  const { storage } = setupTestDom(t);
  const {
    makeModelScopeKey,
    readPersistedModelScope,
    writePersistedModelScope,
    readDraftPinnedChoice,
    writeDraftPinnedChoice,
    clearDraftPinnedChoice,
    resetPersistedModelScopeStore,
  } = await import('../ui-src/components/Composer.jsx');

  resetPersistedModelScopeStore({ storage });

  const keyThreadA = makeModelScopeKey({ profileId: 'p1', threadId: 't-a', composingNew: false });
  const keyThreadB = makeModelScopeKey({ profileId: 'p1', threadId: 't-b', composingNew: false });
  const keyDraft = makeModelScopeKey({ profileId: 'p1', composingNew: true, draftKey: 'p1/new' });

  // Clear dead ternary: unpinned defaults to 'default'; pinned defaults to 'thread'
  assert.equal(readPersistedModelScope(keyThreadA, { pinned: false, storage }), 'default');
  assert.equal(readPersistedModelScope(keyThreadA, { pinned: true, storage }), 'thread');

  writePersistedModelScope(keyThreadA, 'thread', { storage });
  writePersistedModelScope(keyThreadB, 'default', { storage });
  writeDraftPinnedChoice(keyDraft, { model: 'gpt-6.2-sol', choice: { relayId: 'r1', model: 'gpt-6.2-sol' } }, { storage });

  assert.equal(readPersistedModelScope(keyThreadA, { storage }), 'thread');
  assert.equal(readPersistedModelScope(keyThreadB, { storage }), 'default');
  assert.equal(readDraftPinnedChoice(keyDraft, { storage })?.model, 'gpt-6.2-sol');

  // Simulate full memory wipe + reload from localStorage fallback (both scopes and draft pinned choice)
  const savedScopeRaw = storage.getItem('thecode.modelScopeByThread.v1');
  const savedDraftPinRaw = storage.getItem('thecode.draftPinnedModel.v1');
  assert.ok(savedScopeRaw && savedScopeRaw.includes('t-a'));
  assert.ok(savedDraftPinRaw && savedDraftPinRaw.includes('gpt-6.2-sol'));
  resetPersistedModelScopeStore(); // wipes in-memory Maps
  storage.setItem('thecode.modelScopeByThread.v1', savedScopeRaw);
  storage.setItem('thecode.draftPinnedModel.v1', savedDraftPinRaw);
  assert.equal(readPersistedModelScope(keyThreadB, { storage }), 'default');
  assert.equal(readPersistedModelScope(keyThreadA, { storage }), 'thread');
  assert.equal(readDraftPinnedChoice(keyDraft, { storage })?.model, 'gpt-6.2-sol');

  // Malformed localStorage entries are rejected by validation
  resetPersistedModelScopeStore();
  storage.setItem('thecode.draftPinnedModel.v1', JSON.stringify({
    [keyDraft]: { model: '   ', choice: { relayId: '', model: 'bad' } },
  }));
  assert.equal(readDraftPinnedChoice(keyDraft, { storage }), null);

  clearDraftPinnedChoice(keyDraft, { storage });
  assert.equal(readDraftPinnedChoice(keyDraft, { storage }), null);
});

test('M4.5 Composer R1 regressions: mid-flight quote survival, failed restore, steering no-clobber & new-thread pin races', async t => {
  const { storage } = setupTestDom(t);
  const {
    makeModelScopeKey,
    readPersistedModelScope,
    readDraftPinnedChoice,
    writeDraftPinnedChoice,
    resetPersistedModelScopeStore,
    recordAcceptedQuoteSnapshot,
    reconcileAcceptedQuoteSnapshots,
    pinDraftModelToCreatedThread,
    queueSteeringPromptWithQuotes,
  } = await import('../ui-src/components/Composer.jsx');

  resetPersistedModelScopeStore({ storage });
  clearComposerQuotes();

  // 1) Precise ID-based quote consumption preserves quotes added mid-flight during send
  const q1 = addComposerQuote({ kind: 'code', file: 'src/a.js', startLine: 1 }, { focus: false });
  const q2 = addComposerQuote({ kind: 'diff', file: 'src/b.js', startLine: 5 }, { focus: false });
  const sentIds = [q1.id, q2.id];
  const qMidFlight = addComposerQuote({ kind: 'element', selector: '.new-btn', summary: 'button.new-btn' }, { focus: false });
  removeComposerQuotesByIds(sentIds);
  assert.deepEqual(composerQuotesSignal.value.map(q => q.id), [qMidFlight.id], 'mid-flight new quote must survive send completion');

  // 2) Accepted quote snapshot restores quote-only message on failed outcome (including cross-thread deferred restore)
  clearComposerQuotes();
  recordAcceptedQuoteSnapshot('p1/t-quote-only', { rawText: '', quotes: [q1], attachments: [] });
  reconcileAcceptedQuoteSnapshots({
    profileId: 'p1',
    activeThread: 't-other',
    terminalThreadOutcomes: [{ threadId: 't-quote-only', outcome: 'failed' }],
  });
  assert.equal(composerQuotesSignal.value.length, 0, 'must not leak quote into unrelated active thread');
  // Switching back to the failed thread restores the quote chip cleanly
  reconcileAcceptedQuoteSnapshots({
    profileId: 'p1',
    activeThread: 't-quote-only',
    terminalThreadOutcomes: [],
  });
  assert.equal(composerQuotesSignal.value.length, 1);
  assert.equal(composerQuotesSignal.value[0].file, 'src/a.js');

  // 3) queueSteeringPromptWithQuotes: never writes composed prompt into real input box; preserves mid-flight quotes & restores cleanly on error
  clearComposerQuotes();
  const sq1 = addComposerQuote({ kind: 'code', file: 'src/steer.js', startLine: 9 }, { focus: false });
  let liveInput = '帮我改一下';
  let liveAttachments = [];
  const inputWriteHistory = [];
  const followupsMap = new Map();
  const stateRef = {
    profileId: 'p1',
    activeThread: 't1',
    activeTurn: 'turn-1',
    runningThreads: [{ threadId: 't1', turnId: 'turn-1' }],
  };

  // 3a) Failure case: input untouched, quote intact, no duplicate prompt, followupsMap clean
  const toasts = [];
  const failedOk = await queueSteeringPromptWithQuotes({
    state: stateRef,
    rawText: liveInput,
    sentQuotes: [sq1],
    attachments: [],
    canQueueNow: true,
    followupsMap,
    invokeFollowupSave: async () => { throw new Error('disk busy'); },
    getLatestState: () => stateRef,
    getCurrentInputValue: () => liveInput,
    setInputValue: v => { inputWriteHistory.push(v); liveInput = v; },
    getCurrentAttachments: () => liveAttachments,
    setAttachments: next => { liveAttachments = next; },
    notifyToast: msg => toasts.push(msg),
  });
  assert.equal(failedOk, false);
  assert.equal(followupsMap.size, 0);
  assert.equal(liveInput, '帮我改一下');
  assert.deepEqual(inputWriteHistory, [], 'must never clobber real input with composed quote text');
  assert.deepEqual(composerQuotesSignal.value.map(q => q.id), [sq1.id], 'quote must survive failed steering save');
  assert.ok(toasts.some(msg => msg.includes('disk busy')));

  // 3b) Success case with mid-flight new quote: only sent quote consumed, mid-flight quote preserved, input cleared once
  let sqMid = null;
  let savedPayload = null;
  const ok = await queueSteeringPromptWithQuotes({
    state: stateRef,
    rawText: liveInput,
    sentQuotes: [sq1],
    attachments: [],
    canQueueNow: true,
    followupsMap,
    invokeFollowupSave: async payload => {
      savedPayload = payload;
      sqMid = addComposerQuote({ kind: 'file', file: 'src/added-mid-flight.js' }, { focus: false });
      return [];
    },
    getLatestState: () => stateRef,
    getCurrentInputValue: () => liveInput,
    setInputValue: v => { inputWriteHistory.push(v); liveInput = v; },
    getCurrentAttachments: () => liveAttachments,
    setAttachments: next => { liveAttachments = next; },
  });
  assert.equal(ok, true);
  assert.match(savedPayload.text, /\[界面与代码引用\][\s\S]*src\/steer\.js:9[\s\S]*帮我改一下/);
  assert.deepEqual(inputWriteHistory, [''], 'input only cleared after explicit save success, never overwritten with composed text');
  assert.deepEqual(composerQuotesSignal.value.map(q => q.id), [sqMid.id], 'only sent quote ID removed; mid-flight quote preserved');
  clearComposerQuotes();

  // 4) New-thread model pin race: failed setModelChoice preserves draft pin; thread switch during await marks stale
  const draftKey = makeModelScopeKey({ profileId: 'p1', composingNew: true, draftKey: 'p1/new' });
  const pinnedEntry = writeDraftPinnedChoice(draftKey, {
    model: 'gpt-6.2-sol',
    choice: { relayId: 'r1', model: 'gpt-6.2-sol' },
  }, { storage });

  // 4a) setModelChoice returns null (failed) -> draft pin is preserved for retry
  const pinFailed = await pinDraftModelToCreatedThread({
    profileId: 'p1',
    createdThreadId: 't-new-1',
    sourceScopeKey: draftKey,
    pinnedDraftChoice: pinnedEntry,
    afterCreate: { modelSelection: { choice: { relayId: 'r1', model: 'gpt-5.4' } } },
    invokeSetModelChoice: async () => null,
    getLatestState: () => ({ profileId: 'p1', activeThread: 't-new-1' }),
    isStillComposingNew: () => true,
    storage,
  });
  assert.equal(pinFailed.ok, false);
  assert.equal(readDraftPinnedChoice(draftKey, { storage })?.model, 'gpt-6.2-sol', 'failed setModelChoice must preserve draft pin');

  // 4b) User switches thread mid-await -> stale: true aborts subsequent draft updates
  let activeThreadNow = 't-new-2';
  const pinSwitched = await pinDraftModelToCreatedThread({
    profileId: 'p1',
    createdThreadId: 't-new-2',
    sourceScopeKey: draftKey,
    pinnedDraftChoice: pinnedEntry,
    afterCreate: { modelSelection: { choice: { relayId: 'r1', model: 'gpt-5.4' } } },
    invokeSetModelChoice: async () => {
      activeThreadNow = 't-other-thread';
      return { pinned: true };
    },
    getLatestState: () => ({ profileId: 'p1', activeThread: activeThreadNow }),
    isStillComposingNew: () => true,
    storage,
  });
  assert.equal(pinSwitched.ok, true);
  assert.equal(pinSwitched.stale, true, 'thread switch during await must report stale');
  assert.equal(
    readPersistedModelScope(makeModelScopeKey({ profileId: 'p1', threadId: 't-new-2' }), { storage }),
    'thread',
  );
  assert.equal(readDraftPinnedChoice(draftKey, { storage }), null);
});

test('M4.5 Composer R2 regressions: failed new-thread pin blocks send & preserves full draft; retry success consumes sent quote IDs', async t => {
  const { storage } = setupTestDom(t);
  const composerSource = await fs.readFile(path.join(ROOT, 'ui-src', 'components', 'Composer.jsx'), 'utf8');
  const {
    makeModelScopeKey,
    readDraftPinnedChoice,
    writeDraftPinnedChoice,
    resetPersistedModelScopeStore,
    pinDraftModelToCreatedThread,
    evaluateNewThreadPinGate,
    extractSentQuoteIds,
    consumeSentQuotesOnSuccess,
  } = await import('../ui-src/components/Composer.jsx');

  resetPersistedModelScopeStore({ storage });
  clearComposerQuotes();

  // 1) P1: Failed pin on newly created thread MUST block sending & preserve full draft (no wrong-default send)
  const draftKey = makeModelScopeKey({ profileId: 'p1', composingNew: true, draftKey: 'p1/new-r2' });
  const pinnedEntry = writeDraftPinnedChoice(draftKey, {
    model: 'gpt-6.2-sol',
    choice: { relayId: 'r1', model: 'gpt-6.2-sol' },
  }, { storage });

  const pinFailed = await pinDraftModelToCreatedThread({
    profileId: 'p1',
    createdThreadId: 't-new-r2',
    sourceScopeKey: draftKey,
    pinnedDraftChoice: pinnedEntry,
    afterCreate: { modelSelection: { choice: { relayId: 'r1', model: 'gpt-5.4' } } },
    invokeSetModelChoice: async () => null,
    getLatestState: () => ({ profileId: 'p1', activeThread: 't-new-r2' }),
    isStillComposingNew: () => true,
    storage,
  });
  assert.deepEqual(pinFailed, { ok: false, stale: false });

  const gateOnFail = evaluateNewThreadPinGate(pinFailed);
  assert.equal(gateOnFail.proceed, false, 'failed pin must block send & draft teardown');
  assert.match(gateOnFail.notifyMessage, /固定本会话模型失败.*重试/);
  assert.equal(
    readDraftPinnedChoice(draftKey, { storage })?.model,
    'gpt-6.2-sol',
    'draft pinned choice must remain intact for retry',
  );

  // Stale (thread switched mid-await) also blocks proceeding silently without spurious failure toast
  assert.deepEqual(evaluateNewThreadPinGate({ ok: false, stale: true }), { proceed: false, notifyMessage: '' });
  assert.deepEqual(evaluateNewThreadPinGate({ ok: true, stale: true }), { proceed: false, notifyMessage: '' });
  assert.deepEqual(evaluateNewThreadPinGate({ ok: true, stale: false }), { proceed: true, notifyMessage: '' });

  // Structural guard in sendComposingNew: pin gate executes BEFORE deleting workspace choice, migrating attachments, clearing drafts or submitting chat
  const sendNewStart = composerSource.indexOf('async function sendComposingNew');
  const sendNewEnd = composerSource.indexOf('const handleSubmit =', sendNewStart);
  const sendNewBody = composerSource.slice(sendNewStart, sendNewEnd);
  const pinGateIdx = sendNewBody.indexOf('evaluateNewThreadPinGate(pinResult)');
  const delWsIdx = sendNewBody.indexOf('newDraftWorkspaces.delete(conflictKey)');
  const migrateAttIdx = sendNewBody.indexOf('attachmentDrafts.set(chatDraftKey(postPinState)');
  const delDraftIdx = sendNewBody.indexOf('ui.drafts.delete(newDraftKey())');
  const submitIdx = sendNewBody.indexOf('await submitLocalChat(');
  assert.ok(pinGateIdx > 0, 'sendComposingNew must evaluate pin gate');
  assert.ok(pinGateIdx < delWsIdx, 'pin gate must block before deleting workspace draft');
  assert.ok(pinGateIdx < migrateAttIdx, 'pin gate must block before migrating/clearing attachments');
  assert.ok(pinGateIdx < delDraftIdx, 'pin gate must block before deleting text draft');
  assert.ok(pinGateIdx < submitIdx, 'pin gate must block before calling submitLocalChat');

  // 2) P2: Successful retry consumes exact sentQuoteIds so restored quotes are not left behind & re-sent
  const rq1 = addComposerQuote({ kind: 'code', file: 'src/retry-a.js', startLine: 3 }, { focus: false });
  const rq2 = addComposerQuote({ kind: 'diff', file: 'src/retry-b.js', startLine: 8 }, { focus: false });
  // Simulate user adding a brand-new quote while retry is in flight
  const rqNew = addComposerQuote({ kind: 'element', selector: '.fresh-el', summary: 'div.fresh-el' }, { focus: false });
  assert.equal(composerQuotesSignal.value.length, 3);

  const retryDraftWithIds = {
    rawText: '请再试一次',
    quotes: [rq1, rq2],
    quoteIds: [rq1.id, rq2.id],
  };
  assert.deepEqual(extractSentQuoteIds({ retryDraft: retryDraftWithIds, sentQuotes: [rq1, rq2] }), [rq1.id, rq2.id]);
  const consumed = consumeSentQuotesOnSuccess({ retryDraft: retryDraftWithIds, sentQuotes: [rq1, rq2] });
  assert.deepEqual(consumed, [rq1.id, rq2.id]);
  assert.deepEqual(
    composerQuotesSignal.value.map(q => q.id),
    [rqNew.id],
    'retry success must consume retried quote IDs while preserving newly added quotes',
  );

  // Fallback when retryDraft carries quotes without explicit quoteIds
  const rqFallback = addComposerQuote({ kind: 'file', file: 'src/retry-c.js' }, { focus: false });
  consumeSentQuotesOnSuccess({ retryDraft: { rawText: 'retry', quotes: [rqFallback] }, sentQuotes: [rqFallback] });
  assert.deepEqual(composerQuotesSignal.value.map(q => q.id), [rqNew.id]);
  clearComposerQuotes();

  // Structural guard in submitLocalChat: no `!retryDraft` skip on quote consumption
  assert.doesNotMatch(
    composerSource,
    /if\s*\(\s*!retryDraft\s*&&\s*sentQuoteIds\.length\s*\)/,
    'submitLocalChat must not skip quote consumption on retry success',
  );
  assert.match(
    composerSource,
    /consumeSentQuotesOnSuccess\(\{\s*retryDraft,\s*sentQuotes\s*\}\)/,
    'submitLocalChat must uniformly consume sent quote IDs on both initial and retry success',
  );
});

test('M4.5 Composer DOM: reference chip strip, model scope menu, remount resilience, single send morph & ctx caliber', async t => {
  const { document, root, storage } = setupTestDom(t);
  const appStore = await import('../ui-src/store/app-store.js');
  const { Composer, resetPersistedModelScopeStore } = await import('../ui-src/components/Composer.jsx');

  resetPersistedModelScopeStore({ storage });
  clearComposerQuotes();

  const baseState = {
    profileId: 'prof-1',
    phase: 'ready',
    activeThread: 'thread-1',
    activeTurn: null,
    settings: { model: 'gpt-5.4', executionMode: 'project', workspacePath: 'D:\\Demo' },
    threads: [{ id: 'thread-1', title: '测试会话', model: 'gpt-5.4' }],
    projects: [{ id: 'proj-1', name: 'Demo', path: 'D:\\Demo', pathValid: true }],
    currentProject: { id: 'proj-1', name: 'Demo', path: 'D:\\Demo' },
    modelSelection: {
      pinned: true,
      isOfficial: false,
      defaultIsOfficial: false,
      choice: { relayId: 'relay-1', model: 'gpt-5.4' },
      defaultChoice: { relayId: 'relay-1', model: 'gpt-5.3' },
    },
    usage: {
      last: { inputTokens: 60_000, outputTokens: 2_000 },
      total: { totalTokens: 80_000 },
      modelContextWindow: 200_000,
    },
  };

  appStore.hostStateSignal.value = baseState;
  appStore.pageSignal.value = 'conversation';
  appStore.composingNewSignal.value = false;
  appStore.channelOnlineSignal.value = true;
  appStore.composerInputSignal.value = '原有草稿';

  render(h(Composer, null), root);
  await flushMicrotasks();

  // Zero-height placeholder when no quotes exist
  assert.equal(document.getElementById('composer-quotes'), null);
  // Single circular send button invariant
  assert.equal(document.querySelectorAll('.composer .send-button').length, 1);

  // Adding quotes renders chips, focus does NOT overwrite existing draft
  const inputEl = document.getElementById('message-input');
  let focusCount = 0;
  inputEl.focus = () => { focusCount += 1; };

  addComposerQuote({ kind: 'element', selector: '.hero-btn', summary: 'button.hero-btn' });
  await flushMicrotasks();
  assert.ok(document.getElementById('composer-quotes'));
  assert.equal(document.querySelectorAll('.composer-quote-chip').length, 1);
  assert.equal(document.querySelector('.composer-quotes-clear'), null, 'clear button only shows when >= 2 chips');
  assert.equal(focusCount, 1, 'adding quote focuses textarea');
  assert.equal(appStore.composerInputSignal.value, '原有草稿', 'focus must not clobber existing draft');

  addComposerQuote({ kind: 'diff', file: 'src/a.js', startLine: 12, endLine: 15 });
  await flushMicrotasks();
  assert.equal(document.querySelectorAll('.composer-quote-chip').length, 2);
  assert.ok(document.querySelector('.composer-quotes-clear'), 'clear button appears for >= 2 chips');

  // Remove one chip via its × button
  document.querySelector('.composer-quote-remove').click();
  await flushMicrotasks();
  assert.equal(document.querySelectorAll('.composer-quote-chip').length, 1);

  // Add second again and clear all
  addComposerQuote({ kind: 'file', file: 'README.md' });
  await flushMicrotasks();
  document.querySelector('.composer-quotes-clear').click();
  await flushMicrotasks();
  assert.equal(document.getElementById('composer-quotes'), null);

  // Quote-only submission (empty text draft + quote chip) enables #send button
  appStore.composerInputSignal.value = '';
  await flushMicrotasks();
  assert.equal(document.getElementById('send').disabled, true, 'empty draft & empty quotes disables send');
  addComposerQuote({ kind: 'code', file: 'src/demo.js', startLine: 5 }, { focus: false });
  await flushMicrotasks();
  assert.equal(document.getElementById('send').disabled, false, 'quote chip alone enables send');
  clearComposerQuotes();
  await flushMicrotasks();

  // Model menu: segmented switcher stays open on toggle, shows 恢复默认 when pinned, survives remount
  document.getElementById('composer-model-button').click();
  await flushMicrotasks();
  const modelMenu = document.getElementById('model-menu');
  assert.equal(modelMenu.hidden, false);
  const defaultBtn = modelMenu.querySelector('[data-model-scope="default"]');
  const threadBtn = modelMenu.querySelector('[data-model-scope="thread"]');
  assert.ok(defaultBtn && threadBtn);
  assert.ok(modelMenu.querySelector('.model-scope-reset'), 'pinned thread shows 恢复默认');

  defaultBtn.click();
  await flushMicrotasks();
  assert.equal(modelMenu.hidden, false, 'switching scope keeps model menu open');
  assert.equal(defaultBtn.getAttribute('aria-pressed'), 'true');

  // Force unmount + remount (simulating question/approval card layout change) -> scope persists!
  render(null, root);
  render(h(Composer, null), root);
  await flushMicrotasks();
  document.getElementById('composer-model-button').click();
  await flushMicrotasks();
  assert.equal(
    document.querySelector('#model-menu [data-model-scope="default"]').getAttribute('aria-pressed'),
    'true',
    'persisted model scope must survive Composer remount',
  );

  // Switching to another thread reflects its persisted scope synchronously on the very first render frame (no lag)
  const { makeModelScopeKey: mkScopeKey, writePersistedModelScope: wrScope } = await import('../ui-src/components/Composer.jsx');
  wrScope(mkScopeKey({ profileId: 'prof-1', threadId: 'thread-2', composingNew: false }), 'thread', { storage });
  appStore.hostStateSignal.value = {
    ...baseState,
    activeThread: 'thread-2',
    threads: [...baseState.threads, { id: 'thread-2', title: '第二个会话', model: 'gpt-5.4' }],
  };
  // Flush only Preact's microtask commit (0ms, well before the 35ms useEffect timer!)
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(
    document.querySelector('#model-menu [data-model-scope="thread"]').getAttribute('aria-pressed'),
    'true',
    'thread switch must show target scope on the very first frame without useEffect lag',
  );
  appStore.hostStateSignal.value = baseState;
  await flushMicrotasks();

  // Draft new conversation also displays scope switcher + scope hint
  appStore.composingNewSignal.value = true;
  await flushMicrotasks();
  const draftHint = document.querySelector('#model-menu .model-scope-hint');
  assert.ok(draftHint, 'draft conversation shows model scope hint');
  assert.match(draftHint.textContent, /选定后作为(本会话|全局)默认/);

  // Context popover caliber anchor + frozen visibility rule (hidden when usage is null)
  appStore.composingNewSignal.value = false;
  await flushMicrotasks();
  const ctxTrigger = document.getElementById('composer-ctx-trigger');
  assert.ok(ctxTrigger);
  ctxTrigger.click();
  await flushMicrotasks();
  const ctxAnchor = document.getElementById('ctx-caliber-anchor');
  assert.ok(ctxAnchor);
  assert.equal(ctxAnchor.textContent.trim(), '口径：仅反映本段对话记忆占比，与左下角账户余额无关。');

  // Remove usage -> #composer-ctx-trigger must disappear (never permanently 0%)
  appStore.hostStateSignal.value = { ...baseState, usage: null };
  await flushMicrotasks();
  assert.equal(document.getElementById('composer-ctx-trigger'), null);
});

// =========================================================================
// 3. Sidebar.jsx: strict 5-state priority, quiet done, no .input clash & ShiftGuard
// =========================================================================
test('M4.5 Sidebar: strict 5-state priority & 500ms ShiftGuard', async t => {
  const { document, root } = setupTestDom(t);
  const appStore = await import('../ui-src/store/app-store.js');
  const { Sidebar, resolveThreadRowStatus, createRowShiftGuard } = await import('../ui-src/components/Sidebar.jsx');

  // Strict priority matrix: approval > ask > error > running > unread-done > quiet
  const base = {
    threadId: 't1',
    runningSet: new Set(['t1']),
    unreadSet: new Set(['t1']),
    row: { failed: true },
    state: {
      approvalThreads: ['t1'],
      questionThreads: ['t1'],
      terminalThreadOutcomes: [{ threadId: 't1', outcome: 'failed' }],
    },
  };
  assert.equal(resolveThreadRowStatus(base), 'approval');
  assert.equal(resolveThreadRowStatus({ ...base, state: { ...base.state, approvalThreads: [] } }), 'ask');
  assert.equal(resolveThreadRowStatus({ ...base, state: { ...base.state, approvalThreads: [], questionThreads: [] } }), 'error');
  assert.equal(resolveThreadRowStatus({
    threadId: 't1',
    runningSet: new Set(['t1']),
    unreadSet: new Set(['t1']),
    row: {},
    state: { approvalThreads: [], questionThreads: [], terminalThreadOutcomes: [] },
  }), 'running');
  assert.equal(resolveThreadRowStatus({
    threadId: 't1',
    runningSet: new Set(),
    unreadSet: new Set(['t1']),
    row: {},
    state: { approvalThreads: [], questionThreads: [], terminalThreadOutcomes: [] },
  }), 'unread-done');
  assert.equal(resolveThreadRowStatus({
    threadId: 't1',
    runningSet: new Set(),
    unreadSet: new Set(),
    row: {},
    state: { approvalThreads: [], questionThreads: [], terminalThreadOutcomes: [] },
  }), 'quiet');

  // ShiftGuard unit test: static list zero latency, shifted row blocked within 450ms,
  // newly expanded project rows & keyboard Enter/Space NEVER blocked
  const guard = createRowShiftGuard({ windowMs: 450, retentionMs: 500 });
  assert.equal(guard.recordOrder(['a', 'b', 'c'], 1000), false);
  assert.equal(guard.shouldBlockClick('b', { isActive: false, now: 1010 }), false, 'static list has zero delay');

  // Expanding a project inserts brand-new rows ('p1', 'p2') that were not previously visible
  assert.equal(guard.recordOrder(['a', 'p1', 'p2', 'b', 'c'], 1500), true);
  assert.equal(guard.shouldBlockClick('p1', { isActive: false, now: 1550 }), false, 'newly expanded project row must NOT be blocked');
  assert.equal(guard.shouldBlockClick('p2', { isActive: false, now: 1550 }), false, 'newly expanded project row must NOT be blocked');
  assert.equal(guard.shouldBlockClick('a', { isActive: false, now: 1550 }), false, 'unmoved row is not blocked');
  assert.equal(guard.shouldBlockClick('b', { isActive: false, now: 1550 }), true, 'previously visible row that shifted down IS guarded');
  assert.equal(guard.shouldBlockClick('b', { isActive: false, keyboard: true, now: 1550 }), false, 'keyboard Enter/Space bypasses ShiftGuard');

  // Background reorder swaps 'c' above 'b' at t=2000
  assert.equal(guard.recordOrder(['a', 'p1', 'p2', 'c', 'b'], 2000), true);
  assert.equal(guard.shouldBlockClick('a', { isActive: false, now: 2100 }), false, 'unmoved row is not blocked');
  assert.equal(guard.shouldBlockClick('c', { isActive: false, now: 2100 }), true, 'shifted row blocked within 450ms');
  assert.equal(guard.shouldBlockClick('b', { isActive: false, now: 2449 }), true, 'shifted row blocked up to 449ms');
  assert.equal(guard.shouldBlockClick('c', { isActive: true, now: 2100 }), false, 'active thread click never blocked');
  assert.equal(guard.shouldBlockClick('c', { isActive: false, keyboard: true, now: 2100 }), false, 'keyboard activation never blocked');
  assert.equal(guard.shouldBlockClick('c', { isActive: false, now: 2450 }), false, 'released at >= 450ms');

  // DOM render check for all 6 visual states (5 active indicators + quiet)
  appStore.pageSignal.value = 'conversation';
  appStore.composingNewSignal.value = false;
  appStore.unreadCompletedThreadsSignal.value = new Set(['t-unread']);
  appStore.hostStateSignal.value = {
    profileId: 'p1',
    activeThread: 't-quiet-active',
    projects: [{ id: 'proj1', name: 'Work', path: 'D:\\Work', pathValid: true }],
    currentProject: { id: 'proj1', name: 'Work', path: 'D:\\Work' },
    approvalThreads: ['t-app'],
    questionThreads: ['t-ask'],
    runningThreads: [{ threadId: 't-run', turnId: 'turn-1' }],
    terminalThreadOutcomes: [{ threadId: 't-err', outcome: 'failed' }],
    threads: [
      { id: 't-app', title: '待审批任务', projectId: 'proj1' },
      { id: 't-ask', title: '待回答任务', projectId: 'proj1' },
      { id: 't-err', title: '出错任务', projectId: 'proj1' },
      { id: 't-run', title: '运行中任务', projectId: 'proj1' },
      { id: 't-unread', title: '未读完成任务', projectId: 'proj1' },
      { id: 't-quiet', title: '已读完成任务', projectId: 'proj1' },
      { id: 't-quiet-active', title: '当前激活任务', projectId: 'proj1' },
    ],
  };

  render(h(Sidebar, null), root);
  await flushMicrotasks();

  assert.ok(document.querySelector('[data-thread-id="t-app"] .sidebar-st-dot.is-approval'));
  assert.ok(document.querySelector('[data-thread-id="t-ask"] .sidebar-st-dot.is-ask'));
  assert.equal(document.querySelector('[data-thread-id="t-ask"] .input'), null, 'must never use .input class');
  assert.equal(document.querySelector('[data-thread-id="t-ask"] .sidebar-question'), null, 'legacy ? text replaced by quiet blue dot');
  assert.ok(document.querySelector('[data-thread-id="t-err"] .sidebar-st-dot.is-error'));
  assert.ok(document.querySelector('[data-thread-id="t-run"] .sidebar-scan-bars'));
  assert.ok(document.querySelector('[data-thread-id="t-unread"] .sidebar-done-dot'));
  assert.equal(document.querySelector('[data-thread-id="t-quiet"] .slot-status').children.length, 0);
  assert.ok(document.querySelector('[data-thread-id="t-quiet"]').classList.contains('is-quiet'));
});

// =========================================================================
// 4. WorktreeReview.jsx: zero native <select>, plain-language 3-choice cards & reassurance
// =========================================================================
test('M4.5 WorktreeReview: zero native <select>, 3-choice conflict cards & file pill buttons', async t => {
  const { document, root } = setupTestDom(t);
  const wtSource = await fs.readFile(path.join(ROOT, 'ui-src', 'components', 'WorktreeReview.jsx'), 'utf8');
  assert.doesNotMatch(wtSource, /<select\b/i, 'WorktreeReview.jsx must not contain any native <select>');

  const {
    WorktreeReview,
    Conflicts,
    CodeDetails,
    buildConflictCards,
  } = await import('../ui-src/components/WorktreeReview.jsx');
  const sampleReview = {
    conflict: true,
    conflictProjectId: 'wt-1',
    selectedFile: 'src/app.js',
    conflictFiles: ['src/app.js', 'src/utils.js'],
    files: ['src/app.js', 'src/utils.js'],
    commitCount: 2,
    targetBranch: 'main',
    head: '11111111',
    tips: ['22222222'],
    tree: '33333333',
    conflictDiff: '@@ -1 +1 @@\n-old\n+new\n',
    tasks: [{ projectId: 'wt-1', files: ['src/app.js', 'src/utils.js'] }],
    choices: [
      { side: 'left', tree: 'aaaa' },
      { side: 'right', tree: 'bbbb' },
    ],
  };

  const cards = buildConflictCards(sampleReview, () => '新任务分支');
  assert.deepEqual(cards.map(c => c.title), ['保留我当前的改动', '用这次的新结果', '逐项对比合并']);
  assert.match(wtSource, /应用前会自动为当前项目留一份安全恢复点，原任务分支保持不动。/);

  // Real DOM interaction: selecting card #3 ("逐项对比合并") auto-expands diff view & renders file pill buttons (zero <select>)
  let mode = 'left';
  const loadedFiles = [];
  const renderConflictHarness = (selectedFile = 'src/app.js') => {
    const rev = { ...sampleReview, selectedFile };
    render(
      h('div', null,
        h(Conflicts, {
          review: rev,
          label: () => '新任务分支',
          mode,
          busy: false,
          onSelectCard: card => {
            mode = card.id;
            renderConflictHarness(selectedFile);
          },
        }),
        h(CodeDetails, {
          review: rev,
          label: () => '新任务分支',
          busy: false,
          forceOpen: mode === 'compare',
          Diff: ({ diffText }) => h('pre', { class: 'mock-diff' }, diffText),
          load: file => {
            loadedFiles.push(file);
            renderConflictHarness(file);
          },
        }),
      ),
      root,
    );
  };

  renderConflictHarness();
  await flushMicrotasks();

  const cardEls = document.querySelectorAll('.wt-conflict-card');
  assert.equal(cardEls.length, 3);
  assert.equal(document.getElementById('wt-code-content'), null, 'diff folded initially while left option selected');

  // Select #3 "逐项对比合并"
  const compareInput = document.querySelector('[data-conflict-card="compare"] input[type="radio"]');
  compareInput.dispatchEvent(new Event('change', { bubbles: true }));
  await flushMicrotasks();

  assert.ok(document.getElementById('wt-code-content'), 'selecting 逐项对比合并 auto-expands diff details');
  assert.equal(document.querySelectorAll('select').length, 0, 'zero native <select> in DOM');
  const pills = [...document.querySelectorAll('.wt-file-pill')];
  assert.equal(pills.length, 2);
  assert.equal(pills[0].getAttribute('aria-pressed'), 'true');
  assert.equal(pills[1].getAttribute('aria-pressed'), 'false');

  // Click second file pill to inspect src/utils.js
  pills[1].click();
  await flushMicrotasks();
  assert.deepEqual(loadedFiles, ['src/utils.js']);
  assert.equal(document.querySelectorAll('.wt-file-pill')[1].getAttribute('aria-pressed'), 'true');

  // Full ReviewPanel controlled open/collapse sync test:
  // select #3 -> opens + description says expanded -> user collapses -> description updates (no stale "已展开")
  // -> clicking card #3 itself OR clicking toggle link re-opens cleanly!
  const wtState = {
    profileId: 'p1',
    activeThread: 't1',
    projects: [
      { id: 'main', name: 'MainProj', path: 'D:\\Repo', pathValid: true },
      { id: 'wt-1', name: '任务分支', path: 'D:\\Repo-wt', pathValid: true, worktree: { main: 'D:\\Repo', targetBranch: 'refs/heads/main', branch: 'wt/1' } },
    ],
    threads: [],
  };
  render(
    h(WorktreeReview, {
      state: wtState,
      root: 'D:\\Repo',
      Diff: ({ diffText }) => h('pre', { class: 'mock-diff' }, diffText),
      invokePreviewMerge: async ({ file }) => ({ ...sampleReview, selectedFile: file ?? 'src/app.js' }),
    }, h('div', { id: 'child-diff' })),
    root,
  );
  await flushMicrotasks();
  assert.ok(document.querySelector('.worktree-toolbar'));

  // Enter review panel -> loads conflict preview
  const startBtn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '审阅合并');
  startBtn.click();
  await flushMicrotasks();

  // Select #3 ("逐项对比合并") -> opens diff & shows expanded copy
  const panelCompareInput = document.querySelector('[data-conflict-card="compare"] input[type="radio"]');
  panelCompareInput.dispatchEvent(new Event('change', { bubbles: true }));
  await flushMicrotasks();
  assert.ok(document.getElementById('wt-code-content'), 'diff opens on selecting compare');
  assert.match(document.querySelector('.wt-description').textContent, /已展开下方差异对照区/);

  // User manually collapses via toggle button -> description no longer falsely says "已展开"
  const toggleLink = document.querySelector('.wt-code > button.wt-link');
  assert.equal(toggleLink.getAttribute('aria-expanded'), 'true');
  toggleLink.click();
  await flushMicrotasks();
  assert.equal(document.getElementById('wt-code-content'), null, 'manual collapse closes diff');
  assert.doesNotMatch(document.querySelector('.wt-description').textContent, /已展开下方差异对照区/);
  assert.match(document.querySelector('.wt-description').textContent, /已收起/);

  // Clicking the #3 compare card itself re-opens the diff cleanly
  document.querySelector('[data-conflict-card="compare"]').click();
  await flushMicrotasks();
  assert.ok(document.getElementById('wt-code-content'), 'clicking compare card again re-opens diff');
  assert.match(document.querySelector('.wt-description').textContent, /已展开下方差异对照区/);

  // Collapse again then re-open via link button
  document.querySelector('.wt-code > button.wt-link').click();
  await flushMicrotasks();
  assert.equal(document.getElementById('wt-code-content'), null);
  document.querySelector('.wt-code > button.wt-link').click();
  await flushMicrotasks();
  assert.ok(document.getElementById('wt-code-content'), 'clicking toggle link re-opens diff');
});

// =========================================================================
// 5. ProjectSnapshotsDialog.jsx: vertical timeline, inline preview & no stale reconnect copy
// =========================================================================
test('M4.5 ProjectSnapshotsDialog: timeline, inline preview, reassurance & zero stale reconnect copy', async t => {
  const { document, root } = setupTestDom(t);
  const dialogSource = await fs.readFile(path.join(ROOT, 'ui-src', 'components', 'ProjectSnapshotsDialog.jsx'), 'utf8');
  assert.doesNotMatch(dialogSource, /重新连接引擎后可继续任务/, 'stale reconnect copy must be completely removed');

  const appStore = await import('../ui-src/store/app-store.js');
  const { ProjectSnapshotsDialog, describeSnapshotCheckpoint } = await import('../ui-src/components/ProjectSnapshotsDialog.jsx');

  const cp1 = {
    id: 'snap-1',
    createdAt: '2026-12-15T10:30:00.000Z',
    kind: 'before-task',
    task: { label: '重构导航栏样式' },
    files: 42,
  };
  const cp2 = {
    id: 'snap-2',
    createdAt: '2026-12-15T09:15:00.000Z',
    kind: 'before-restore',
    task: { label: '恢复前的当前状态' },
    files: 40,
  };
  const desc1 = describeSnapshotCheckpoint(cp1);
  assert.equal(desc1.title, '重构导航栏样式');
  assert.equal(desc1.badge, '自动安全点');
  assert.match(desc1.fileStats, /42 个文件/);
  const desc2 = describeSnapshotCheckpoint(cp2);
  assert.match(desc2.badge, /自动安全点/);

  appStore.snapshotsDialogSignal.value = {
    open: true,
    projectId: 'proj-1',
    context: '',
    status: '',
    pending: false,
    snapshots: [cp1, cp2],
    preview: {
      id: 'snap-1',
      projectId: 'proj-1',
      token: 'tok-1',
      overwrite: ['src/index.js'],
      recreate: ['src/old.js'],
      remove: ['src/extra.js'],
    },
  };

  render(h(ProjectSnapshotsDialog, null), root);
  await flushMicrotasks();

  const dialog = document.getElementById('project-snapshots-dialog');
  assert.ok(dialog);
  assert.ok(dialog.textContent.includes('当前工作区状态 · 最新'));
  assert.ok(dialog.textContent.includes('回滚只恢复文件，对话记录不丢失；恢复前自动另存当前状态为安全点'));
  assert.ok(!dialog.textContent.includes('重新连接引擎后可继续任务'));

  // Timeline structure: current anchor + 2 snapshot items
  assert.equal(document.querySelectorAll('.snapshot-timeline > .snapshot-tl-item').length, 3);
  assert.ok(document.querySelector('[data-snapshot-id="snap-1"]'));
  assert.ok(document.querySelector('[data-snapshot-id="snap-2"]'));

  // Inline preview expanded inside selected node
  const selectedCard = document.querySelector('[data-snapshot-id="snap-1"]').closest('.snapshot-tl-card');
  const inlinePreview = selectedCard.querySelector('#project-snapshots-preview');
  assert.ok(inlinePreview, 'preview must expand inline inside selected timeline node');
  assert.ok(inlinePreview.textContent.includes('覆盖 1'));
  assert.ok(inlinePreview.textContent.includes('补回 1'));
  assert.ok(inlinePreview.textContent.includes('移除 1'));
  assert.equal(inlinePreview.querySelectorAll('input[data-restore-path]').length, 3);
  assert.equal(inlinePreview.querySelector('#project-snapshots-restore-selected').textContent.trim(), '恢复所选文件');
});

test('M4.5 ProjectSnapshotsDialog R1 regression: stale preview response arriving late is strictly discarded', async t => {
  const { document, root } = setupTestDom(t);
  const appStore = await import('../ui-src/store/app-store.js');
  const { ProjectSnapshotsDialog } = await import('../ui-src/components/ProjectSnapshotsDialog.jsx');

  const cp1 = { id: 'snap-slow', createdAt: '2026-12-15T10:00:00.000Z', kind: 'before-task', task: { label: '旧节点' }, files: 10 };
  const cp2 = { id: 'snap-fast', createdAt: '2026-12-15T10:05:00.000Z', kind: 'before-task', task: { label: '新节点' }, files: 12 };

  const pendingResolvers = new Map();
  const invokePreview = ({ id }) => new Promise((resolve, reject) => {
    pendingResolvers.set(id, { resolve, reject });
  });

  appStore.snapshotsDialogSignal.value = {
    open: true,
    projectId: 'proj-race',
    context: '',
    status: '',
    pending: false,
    snapshots: [cp2, cp1],
    preview: null,
  };

  render(h(ProjectSnapshotsDialog, { invokePreview }), root);
  await flushMicrotasks();

  // Click slow snapshot first, then quickly click fast snapshot before slow resolves
  document.querySelector('[data-snapshot-id="snap-slow"]').click();
  await flushMicrotasks();
  document.querySelector('[data-snapshot-id="snap-fast"]').click();
  await flushMicrotasks();

  // Fast snapshot resolves first
  pendingResolvers.get('snap-fast').resolve({
    token: 'tok-fast',
    overwrite: ['fast-file.js'],
    recreate: [],
    remove: [],
  });
  await flushMicrotasks();
  assert.equal(appStore.snapshotsDialogSignal.value.preview?.id, 'snap-fast');
  assert.ok(document.querySelector('#project-snapshots-preview').textContent.includes('fast-file.js'));

  // Now stale slow snapshot resolves late -> MUST be discarded!
  pendingResolvers.get('snap-slow').resolve({
    token: 'tok-slow',
    overwrite: ['stale-file-must-not-appear.js'],
    recreate: [],
    remove: [],
  });
  await flushMicrotasks();
  assert.equal(appStore.snapshotsDialogSignal.value.preview?.id, 'snap-fast', 'stale response must never overwrite latest preview');
  assert.ok(document.querySelector('#project-snapshots-preview').textContent.includes('fast-file.js'));
  assert.ok(!document.querySelector('#project-snapshots-preview').textContent.includes('stale-file-must-not-appear.js'));

  // Closing dialog while a new preview is in-flight also discards the late response
  document.querySelector('[data-snapshot-id="snap-slow"]').click();
  await flushMicrotasks();
  appStore.snapshotsDialogSignal.value = { ...appStore.snapshotsDialogSignal.value, open: false, preview: null };
  await flushMicrotasks();
  pendingResolvers.get('snap-slow').resolve({
    token: 'tok-after-close',
    overwrite: ['ghost.js'],
    recreate: [],
    remove: [],
  });
  await flushMicrotasks();
  assert.equal(appStore.snapshotsDialogSignal.value.preview, null, 'response after close must be discarded');
});

// =========================================================================
// 6. IconRail.jsx: caliber separation & never fakes balance with context %
// =========================================================================
test('M4.5 IconRail: honest relay no-balance disclosure, never substitutes context % & caliber anchor', async t => {
  const { document, root } = setupTestDom(t);
  const appStore = await import('../ui-src/store/app-store.js');
  const { IconRail, resolveQuotaDisplay } = await import('../ui-src/components/IconRail.jsx');

  // Without provider balance & without daily budget, 63% conversation context must NOT masquerade as balance!
  const stateWithContextOnly = {
    settings: { model: 'gpt-5.4', baseUrl: 'https://relay.example.com/v1' },
    usage: {
      last: { inputTokens: 126_000 },
      total: { totalTokens: 140_000 },
      modelContextWindow: 200_000,
    },
  };
  const noBudget = resolveQuotaDisplay(stateWithContextOnly, { budgetTokens: null, modelDisplayName: 'GPT-5.4' });
  assert.equal(noBudget.percent, 0, 'must not show 63% context ratio as account balance');
  assert.notEqual(noBudget.mode, 'context');
  assert.equal(noBudget.basisLabel, '中转站未提供余额（按日预算参考）');

  // With explicit 500k daily token budget: 140k / 500k = 28%
  const withBudget = resolveQuotaDisplay(stateWithContextOnly, { budgetTokens: 500_000, modelDisplayName: 'GPT-5.4' });
  assert.equal(withBudget.mode, 'budget');
  assert.equal(withBudget.percent, 28);
  assert.match(withBudget.basisLabel, /中转站未提供余额（按日预算参考/);

  // DOM render with open quota popover + frozen 6-icon rail invariant
  appStore.pageSignal.value = 'conversation';
  appStore.hostStateSignal.value = stateWithContextOnly;
  appStore.quotaPopoverOpenSignal.value = true;

  render(h(IconRail, null), root);
  await flushMicrotasks();

  const capsules = document.querySelectorAll('.icon-rail-capsule');
  assert.equal(capsules.length, 2);
  assert.equal(capsules[0].querySelectorAll('button').length, 3, 'top rail frozen at 3 icons');
  assert.equal(capsules[1].querySelectorAll('button').length, 3, 'bottom rail frozen at 3 icons');

  assert.equal(document.getElementById('qp-basis').textContent.trim(), '中转站未提供余额（按日预算参考）');
  assert.equal(document.getElementById('qp-used-txt').textContent.trim(), '0%');
  assert.equal(
    document.getElementById('qp-caliber-anchor').textContent.trim(),
    '口径：仅统计账户/日预算额度，不代表单会话上下文容量。',
  );
});

// =========================================================================
// 7. CSS Style Lint Gate & @container narrow-pane responsiveness
// =========================================================================
test('M4.5 CSS gate: all 4 owned CSS files have 0 lint violations & @container narrow-pane rules hold', async () => {
  const ownedCssFiles = [
    'ui-src/styles/modules/composer.css',
    'ui-src/styles/modules/sidebar.css',
    'ui-src/styles/modules/v3-additions.css',
    'ui-src/styles/worktree.css',
  ];
  for (const rel of ownedCssFiles) {
    const css = await fs.readFile(path.join(ROOT, rel), 'utf8');
    const { violations } = lintCssContent(rel, css);
    assert.deepEqual(violations, [], `${rel} must have 0 lint violations: ${JSON.stringify(violations)}`);
  }

  const composerCss = await fs.readFile(path.join(ROOT, 'ui-src/styles/modules/composer.css'), 'utf8');
  assert.match(composerCss, /\.workspace-primary\s*\{[^}]*container-type:\s*inline-size/);
  assert.match(composerCss, /@container\s+workspace-primary\s*\(max-width:\s*600px\)[\s\S]*padding-bottom:\s*8px/);
  assert.match(composerCss, /@container\s+workspace-primary\s*\(max-width:\s*600px\)[\s\S]*#permission-label/);
  assert.match(composerCss, /@container\s+workspace-primary\s*\(max-width:\s*460px\)[\s\S]*padding-bottom:\s*8px/);
  assert.match(composerCss, /@container\s+workspace-primary\s*\(max-width:\s*460px\)[\s\S]*#chip-device-name\s*\{\s*display:\s*none;/);
  assert.match(composerCss, /@container\s+workspace-primary\s*\(max-width:\s*460px\)[\s\S]*text-overflow:\s*ellipsis/);
});
