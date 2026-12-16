import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { AgentHost, HOST_METHODS } from '../src/agent-host.mjs';
import { writeJson } from '../src/profile-store.mjs';
import {
  activeItemsSignal,
  activeThreadSignal,
  activeTurnSignal,
  applySnapshot,
  applyStreamDelta,
  expandMessageWindow,
  getMessageWindow,
  getSessionItems,
  getStreamingItemSignal,
  messagesVersionSignal,
  recoveryNoticeSignal,
  resetMessageWindow,
  resetSessionStore,
  sessionItemsMap,
  setRecoveryNotice,
  syncSessionFromHostState,
} from '../ui-src/store/session-store.js';
import { existsSync } from 'node:fs';
import {
  composerVersionSignal,
  resetComposerStore,
} from '../ui-src/store/composer-store.js';
import {
  fetchProjectResumeSummary,
  projectResumeSummarySignal,
  resetWorkspaceStore,
  workspaceVersionSignal,
} from '../ui-src/store/workspace-store.js';
import {
  resetSettingsStore,
  settingsVersionSignal,
} from '../ui-src/store/settings-store.js';
import { testDirectory, testHost, waitFor } from './helpers.mjs';

const execFileAsync = promisify(execFile);

async function runGit(cwd, args) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  return execFileAsync('git', ['-c', 'core.hooksPath=nonexistent-hooks', ...args], {
    cwd,
    env,
    windowsHide: true,
  });
}

test('M2-1: AgentHost.onDelta emits monotonic tiny delta packets without full-state copies per chunk', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings);
  await host.invoke('connect');
  const created = await host.invoke('newThread');
  const threadId = created.activeThread;
  const record = host.store.selected;

  const deltas = [];
  const states = [];
  const offDelta = host.onDelta(ev => deltas.push(ev), { uiDeltaConsumer: true });
  const onState = s => states.push(s);
  host.on('state', onState);
  t.after(() => {
    offDelta();
    host.off('state', onState);
  });

  // Structural turn start emits both a turn.status delta and a full state snapshot.
  host.notification(record, {
    method: 'turn/started',
    params: { threadId, turn: { id: 'turn-stream-1', status: 'inProgress' } },
  });
  host.notification(record, {
    method: 'item/started',
    params: {
      threadId,
      turnId: 'turn-stream-1',
      item: { id: 'msg-stream-1', type: 'agentMessage', text: '', status: 'inProgress' },
    },
  });

  const structuralStatesCount = states.length;
  assert.ok(structuralStatesCount >= 2, 'turn/started and item/started must emit structural state updates');
  assert.equal(deltas[0].kind, 'turn.status');
  assert.equal(deltas[0].delta, 'inProgress');
  assert.equal(deltas[1].kind, 'item.upsert');
  assert.equal(deltas[1].itemId, 'msg-stream-1');

  // Stream 30 text chunks + 10 command output chunks with a >60ms gap in between
  // (previously would have triggered repeated 40ms full-state deep copies).
  const expectedTextParts = [];
  for (let i = 0; i < 15; i++) {
    const chunk = `段落${i}-`;
    expectedTextParts.push(chunk);
    host.notification(record, {
      method: 'item/agentMessage/delta',
      params: { threadId, turnId: 'turn-stream-1', itemId: 'msg-stream-1', delta: chunk },
    });
  }
  await new Promise(resolve => setTimeout(resolve, 65));
  for (let i = 15; i < 30; i++) {
    const chunk = `段落${i}-`;
    expectedTextParts.push(chunk);
    host.notification(record, {
      method: 'item/agentMessage/delta',
      params: { threadId, turnId: 'turn-stream-1', itemId: 'msg-stream-1', delta: chunk },
    });
  }
  const expectedOutputParts = [];
  for (let i = 0; i < 10; i++) {
    const chunk = `line-${i}\n`;
    expectedOutputParts.push(chunk);
    host.notification(record, {
      method: 'item/commandExecution/outputDelta',
      params: { threadId, turnId: 'turn-stream-1', itemId: 'cmd-stream-1', delta: chunk },
    });
  }

  // Zero full-state broadcasts occurred during all 40 streaming delta chunks!
  assert.equal(states.length, structuralStatesCount, 'streaming chunks must NOT trigger full-state broadcasts when onDelta is active');

  const itemDeltas = deltas.filter(d => d.kind === 'item.delta');
  assert.equal(itemDeltas.length, 40);

  // Verify strictly monotonic sequence numbers and compact packet schema.
  for (let i = 1; i < deltas.length; i++) {
    assert.ok(deltas[i].seq > deltas[i - 1].seq, `seq must be strictly monotonic: ${deltas[i - 1].seq} -> ${deltas[i].seq}`);
  }
  for (const pkt of itemDeltas) {
    assert.equal(pkt.profileId, record.id);
    assert.equal(pkt.threadId, threadId);
    assert.equal(pkt.turnId, 'turn-stream-1');
    assert.ok(pkt.field === 'text' || pkt.field === 'output');
    assert.equal(typeof pkt.delta, 'string');
    assert.equal(Object.hasOwn(pkt, 'items'), false, 'delta packet must never embed full items list');
    assert.equal(Object.hasOwn(pkt, 'profiles'), false, 'delta packet must never embed full host state');
  }

  // Backward compatibility: host.state() immediately reflects concatenated streaming content.
  const midSnapshot = host.state();
  assert.equal(midSnapshot.items.find(item => item.id === 'msg-stream-1')?.text, expectedTextParts.join(''));
  assert.equal(midSnapshot.items.find(item => item.id === 'cmd-stream-1')?.output, expectedOutputParts.join(''));

  // Structural turn completion emits turn.status delta and 1 full state snapshot.
  host.notification(record, {
    method: 'turn/completed',
    params: { threadId, turn: { id: 'turn-stream-1', status: 'completed', items: [] } },
  });
  assert.equal(states.length, structuralStatesCount + 1);
  assert.equal(deltas.at(-1).kind, 'turn.status');
  assert.equal(deltas.at(-1).delta, 'completed');

  // Unsubscribe stops further delta delivery.
  const countBeforeOff = deltas.length;
  offDelta();
  host.emitDelta({
    kind: 'item.delta',
    profileId: record.id,
    threadId,
    turnId: 'turn-stream-2',
    itemId: 'msg-after-off',
    field: 'text',
    delta: 'ignored',
  });
  assert.equal(deltas.length, countBeforeOff);
});

test('M2-2: projectResumeSummary reads STATE.md + git commit + dirty count cleanly and refuses symlink escapes', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  assert.equal(HOST_METHODS.has('projectResumeSummary'), true);

  // Subcase A: real Git repository with STATE.md and 2 dirty files + secret redaction check.
  const gitProjectDir = path.join(root, 'repo-alpha');
  await fs.mkdir(gitProjectDir, { recursive: true });
  await runGit(gitProjectDir, ['init', '-b', 'main']);
  await fs.writeFile(path.join(gitProjectDir, 'README.md'), '# Alpha\n', 'utf8');
  await fs.writeFile(
    path.join(gitProjectDir, 'STATE.md'),
    [
      '# Alpha 项目当前状态',
      '',
      '## 当前真相',
      `- 核心索引已迁移至 SQLite，测试密钥不应泄露：${settings.apiKey}`,
      '- 增量流式通道就绪',
      '',
      '## 下一步',
      '1. **完成前端面板接线并跑回归**',
      '',
      '## 不做',
      '- 不引入重型第三方常驻服务',
    ].join('\n'),
    'utf8',
  );
  await runGit(gitProjectDir, ['add', 'README.md', 'STATE.md']);
  await runGit(gitProjectDir, ['commit', '-m', 'feat: initial alpha checkpoint']);

  // Create 2 dirty files (1 modified tracked + 1 untracked).
  await fs.writeFile(path.join(gitProjectDir, 'README.md'), '# Alpha\nmodified\n', 'utf8');
  await fs.writeFile(path.join(gitProjectDir, 'untracked.txt'), 'draft\n', 'utf8');

  const createdGit = await host.invoke('projectCreate', { name: 'Alpha', path: gitProjectDir });
  const gitProjectId = createdGit.currentProject.id;

  const summary = await host.invoke('projectResumeSummary', { projectId: gitProjectId });
  assert.equal(summary.projectId, gitProjectId);
  assert.equal(summary.projectName, 'Alpha');
  assert.equal(summary.branch, 'main');
  assert.ok(summary.latestCommit && typeof summary.latestCommit.hash === 'string' && summary.latestCommit.hash.length >= 6);
  assert.equal(summary.latestCommit.subject, 'feat: initial alpha checkpoint');
  assert.ok(typeof summary.latestCommit.relativeTime === 'string' && summary.latestCommit.relativeTime.length > 0);
  assert.equal(summary.dirtyCount, 2);
  assert.ok(summary.stateSnippet.length > 0 && summary.stateSnippet.length <= 400);
  assert.match(summary.stateSnippet, /SQLite/);
  assert.doesNotMatch(summary.stateSnippet, /重型第三方常驻服务/, 'Non-goals section must be excluded from snippet');
  assert.ok(!summary.stateSnippet.includes(settings.apiKey), 'secrets must be redacted from STATE.md snippet');
  assert.match(summary.nextStep, /完成前端面板接线并跑回归/);
  assert.ok(Date.parse(summary.updatedAt) > 0);

  // Subcase B: non-Git directory without STATE.md never blocks or throws.
  const plainDir = path.join(root, 'plain-notes');
  await fs.mkdir(plainDir, { recursive: true });
  const createdPlain = await host.invoke('projectCreate', { name: 'Plain', path: plainDir });
  const plainSummary = await host.invoke('projectResumeSummary', { projectId: createdPlain.currentProject.id });
  assert.equal(plainSummary.projectName, 'Plain');
  assert.equal(plainSummary.branch, null);
  assert.equal(plainSummary.latestCommit, null);
  assert.equal(plainSummary.dirtyCount, 0);
  assert.equal(plainSummary.stateSnippet, '');
  assert.equal(plainSummary.nextStep, '');

  // Subcase C: symlink / junction escape at STATE.md is strictly refused without leaking external content.
  const outsideDir = path.join(root, 'outside-sensitive-dir');
  await fs.mkdir(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, 'outside-secret.md');
  await fs.writeFile(outsideFile, '## 下一步\n- OUTSIDE_ESCAPE_CANARY_DO_NOT_READ\n', 'utf8');

  const escapeDir = path.join(root, 'symlink-escape-project');
  await fs.mkdir(escapeDir, { recursive: true });
  const stateLink = path.join(escapeDir, 'STATE.md');
  let linkMode = 'file-symlink';
  try {
    await fs.symlink(outsideFile, stateLink, 'file');
  } catch (err) {
    if (process.platform === 'win32' && err.code === 'EPERM') {
      // Unprivileged Windows without Developer Mode still allows directory junctions.
      linkMode = 'junction';
      await fs.symlink(outsideDir, stateLink, 'junction');
    } else {
      throw err;
    }
  }
  const createdEscape = await host.invoke('projectCreate', { name: 'EscapeTest', path: escapeDir });
  const escapeSummary = await host.invoke('projectResumeSummary', { projectId: createdEscape.currentProject.id });
  assert.equal(escapeSummary.stateSnippet, '', `STATE.md ${linkMode} escape must be refused`);
  assert.equal(escapeSummary.nextStep, '', `nextStep must remain empty on ${linkMode} escape`);
  assert.ok(!escapeSummary.stateSnippet.includes('OUTSIDE_ESCAPE_CANARY_DO_NOT_READ'));
});

test('M2-3: friendly auto-reconcile replaces blocking intent-review wall and supports retryLastTurn & dismissRecoveryNotice', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  const created = await host.invoke('newThread');
  const threadId = created.activeThread;

  // Simulate an interrupted turn that left a snapshot + uncertain submission + dispatched intent ledger entry.
  const interruptedReqId = randomUUID();
  const snapshot = await host.projectSnapshots.create({
    projectId: host.state().currentProject.id,
    root: settings.workspacePath,
    task: { requestId: interruptedReqId, threadId, profileId: host.store.selected.id, label: '整理发布清单' },
  });
  host.store.selected.submissions ??= {};
  host.store.selected.submissions[interruptedReqId] = {
    threadId,
    digest: 'a'.repeat(64),
    promptPreview: '请帮我整理发布清单',
    status: 'accepted',
    turnId: 'crashed-turn-1',
    projectSnapshotId: snapshot.id,
  };
  await host.store.save();
  const factory = host.transportFactory;
  await host.close();

  // Inject an unresolved dispatched intent-ledger fence from the crashed process.
  await writeJson(path.join(root, 'intent-ledger.json'), [
    {
      threadId,
      turnId: interruptedReqId,
      actionId: 'turn-dispatch',
      kind: 'command',
      state: 'dispatched',
      at: Date.now(),
      summary: '一次可能包含命令或文件写入的任务',
    },
  ]);

  const restarted = await new AgentHost({ runtimeRoot: root, transportFactory: factory, engineVerifier: async () => {} }).init();
  try {
    await restarted.invoke('configure', { ...settings, executionMode: 'project' });
    await restarted.invoke('connect');
    await restarted.invoke('resumeThread', { threadId });

    const afterResume = restarted.state();
    assert.deepEqual(afterResume.intentReview, [], 'stale non-active intent locks must be auto-reconciled safely');
    assert.ok(afterResume.recoveryNotice, 'friendly recoveryNotice must be exposed on state');
    assert.equal(afterResume.recoveryNotice.canRetry, true);
    assert.equal(afterResume.recoveryNotice.canRollback, true);
    assert.equal(afterResume.recoveryNotice.snapshotId, snapshot.id);
    assert.equal(afterResume.recoveryNotice.lastPrompt, '请帮我整理发布清单');
    assert.match(afterResume.recoveryNotice.message, /未检测到未完成的后台写入/);
    assert.ok(afterResume.threads.find(item => item.id === threadId)?.recoveryNotice);

    // One-click dismiss clears recoveryNotice cleanly.
    const dismissed = await restarted.invoke('dismissRecoveryNotice', { threadId });
    assert.equal(dismissed.recoveryNotice, null);

    // Trigger a fresh interrupted turn via exit-during-turn and verify send is NOT blocked by "此会话有待核对的操作".
    const failedReqId = randomUUID();
    await assert.rejects(
      restarted.invoke('send', { threadId, requestId: failedReqId, text: 'exit-during-turn' }),
      /出现错误/,
    );
    await restarted.invoke('connect');
    await restarted.invoke('resumeThread', { threadId });
    const noticeAfterCrash = restarted.state().recoveryNotice;
    assert.ok(noticeAfterCrash, 'crash recovery must populate recoveryNotice');
    assert.equal(noticeAfterCrash.canRetry, true);
    assert.equal(noticeAfterCrash.lastPrompt, 'exit-during-turn');

    // Sending a new message proceeds directly without hitting the old blocking wall!
    const freshSend = await restarted.invoke('send', {
      threadId,
      requestId: randomUUID(),
      text: '继续执行新任务',
    });
    assert.ok(['accepted', 'completed'].includes(freshSend.status));
    await waitFor(() => !restarted.state().activeTurn);
    assert.equal(restarted.state().recoveryNotice, null, 'successful send clears stale recoveryNotice');

    // Verify one-click retryLastTurn works cleanly with recoveryNotice prompt.
    restarted.recoveryNotices.set(threadId, {
      code: 'interrupted_turn_reconciled',
      title: '上次请求在断网或重启时中断',
      message: '上次请求在断网或重启时中断，未检测到未完成的后台写入；可直接重试。',
      threadId,
      canRetry: true,
      canRollback: false,
      snapshotId: null,
      lastPrompt: '一键重试上一条任务',
    });
    const retried = await restarted.invoke('retryLastTurn', { threadId });
    assert.ok(['accepted', 'completed'].includes(retried.status));
    await waitFor(() => !restarted.state().activeTurn);
    assert.equal(restarted.state().recoveryNotice, null);
    assert.ok(restarted.state().items.some(item => item.role === 'user' && item.text === '一键重试上一条任务'));
  } finally {
    await restarted.close();
  }
});

test('M2-4: session-store applyStreamDelta updates ONLY messagesVersionSignal losslessly without touching other domain stores', async () => {
  resetSessionStore();
  resetComposerStore();
  resetWorkspaceStore();
  resetSettingsStore();

  const mockHostState = {
    sequence: 10,
    profileId: 'p-0123456789abcdef01234567',
    activeThread: 'thread-iso-1',
    activeTurn: 'turn-iso-1',
    threads: [{ id: 'thread-iso-1', title: '流式隔离测试' }],
    items: [],
    recoveryNotice: null,
  };
  syncSessionFromHostState(mockHostState, { reconnect: true });

  const initialMessagesVer = messagesVersionSignal.value;
  const initialComposerVer = composerVersionSignal.value;
  const initialWorkspaceVer = workspaceVersionSignal.value;
  const initialSettingsVer = settingsVersionSignal.value;

  const itemSignal = getStreamingItemSignal('thread-iso-1', 'msg-iso-1', 'turn-iso-1');
  let itemSignalUpdates = 0;
  const disposeSub = itemSignal.subscribe(() => { itemSignalUpdates++; });

  let renderCallbackCalls = 0;
  const chunks = [];
  for (let i = 1; i <= 25; i++) {
    const piece = `片${i}:中文🚀|`;
    chunks.push(piece);
    const applied = applyStreamDelta(
      {
        seq: i,
        sequence: 10,
        kind: 'item.delta',
        profileId: mockHostState.profileId,
        threadId: 'thread-iso-1',
        turnId: 'turn-iso-1',
        itemId: 'msg-iso-1',
        field: 'text',
        delta: piece,
        itemType: 'agentMessage',
        role: 'assistant',
      },
      {
        getHostState: () => mockHostState,
        onMessagesUpdated: () => { renderCallbackCalls++; },
      },
    );
    assert.equal(applied, true);
  }

  // Out-of-order / duplicate sequence must be dropped losslessly.
  const dupApplied = applyStreamDelta(
    {
      seq: 10,
      sequence: 10,
      kind: 'item.delta',
      profileId: mockHostState.profileId,
      threadId: 'thread-iso-1',
      turnId: 'turn-iso-1',
      itemId: 'msg-iso-1',
      field: 'text',
      delta: 'DUPLICATE_MUST_DROP',
    },
    { getHostState: () => mockHostState },
  );
  assert.equal(dupApplied, false);

  // Command output delta appends to `output` field.
  assert.equal(
    applyStreamDelta(
      {
        seq: 26,
        sequence: 10,
        kind: 'item.delta',
        profileId: mockHostState.profileId,
        threadId: 'thread-iso-1',
        turnId: 'turn-iso-1',
        itemId: 'cmd-iso-1',
        field: 'output',
        delta: 'stdout ok\n',
        itemType: 'commandExecution',
        role: 'activity',
      },
      { getHostState: () => mockHostState },
    ),
    true,
  );

  disposeSub();

  // ONLY messagesVersionSignal changed — composer / workspace / settings stores stayed completely untouched!
  assert.equal(messagesVersionSignal.value, initialMessagesVer + 26);
  assert.equal(composerVersionSignal.value, initialComposerVer, 'composerVersionSignal must NOT change on stream delta');
  assert.equal(workspaceVersionSignal.value, initialWorkspaceVer, 'workspaceVersionSignal must NOT change on stream delta');
  assert.equal(settingsVersionSignal.value, initialSettingsVer, 'settingsVersionSignal must NOT change on stream delta');
  assert.equal(renderCallbackCalls, 25);
  assert.ok(itemSignalUpdates >= 25);
  assert.equal(itemSignal.value.text, chunks.join(''));
  assert.equal(activeItemsSignal.value.find(it => it.id === 'msg-iso-1')?.text, chunks.join(''));
  assert.equal(activeItemsSignal.value.find(it => it.id === 'cmd-iso-1')?.output, 'stdout ok\n');
  assert.equal(mockHostState.items.find(it => it.id === 'msg-iso-1')?.text, chunks.join(''));

  // Turn status delta updates activeTurnSignal cleanly.
  assert.equal(
    applyStreamDelta({
      seq: 27,
      sequence: 10,
      kind: 'turn.status',
      profileId: mockHostState.profileId,
      threadId: 'thread-iso-1',
      turnId: 'turn-iso-1',
      itemId: null,
      field: 'status',
      delta: 'completed',
    }),
    true,
  );
  assert.equal(activeTurnSignal.value, null);
  assert.equal(activeThreadSignal.value, 'thread-iso-1');

  // Pagination / window helpers work cleanly on long message histories.
  const longItems = Array.from({ length: 150 }, (_, idx) => ({ id: `m-${idx}`, type: 'agentMessage', role: 'assistant', text: `msg ${idx}` }));
  resetMessageWindow(40);
  const slice1 = getMessageWindow(longItems);
  assert.equal(slice1.items.length, 40);
  assert.equal(slice1.hasMore, true);
  assert.equal(slice1.remaining, 110);
  assert.equal(slice1.items[0].id, 'm-110');
  expandMessageWindow(50);
  const slice2 = getMessageWindow(longItems);
  assert.equal(slice2.items.length, 90);
  assert.equal(slice2.remaining, 60);

  // Recovery notice helper updates recoveryNoticeSignal independently.
  setRecoveryNotice({
    code: 'interrupted_turn_reconciled',
    title: '恢复提示',
    message: '可直接重试',
    canRetry: true,
    canRollback: false,
    snapshotId: null,
    lastPrompt: 'hello',
  });
  assert.equal(recoveryNoticeSignal.value.canRetry, true);

  // Workspace store fetchProjectResumeSummary updates workspaceVersionSignal & projectResumeSummarySignal cleanly.
  const fakeSummary = {
    projectId: 'proj-1',
    projectName: 'Demo',
    branch: 'main',
    latestCommit: { hash: 'abc1234', subject: 'init', relativeTime: '2 minutes ago' },
    dirtyCount: 1,
    stateSnippet: 'ready',
    nextStep: 'ship',
    updatedAt: new Date().toISOString(),
  };
  const wsVerBefore = workspaceVersionSignal.value;
  const msgVerBefore = messagesVersionSignal.value;
  const fetched = await fetchProjectResumeSummary(
    { getProjectResumeSummary: async id => ({ ...fakeSummary, projectId: id }) },
    'proj-1',
  );
  assert.equal(fetched.projectId, 'proj-1');
  assert.equal(projectResumeSummarySignal.value.summary.branch, 'main');
  assert.equal(workspaceVersionSignal.value, wsVerBefore + 1);
  assert.equal(messagesVersionSignal.value, msgVerBefore);
});

test('M2-5: desktop/preload.cjs exposes subscribeDelta and getProjectResumeSummary cleanly', async () => {
  const preloadSrc = await fs.readFile(new URL('../desktop/preload.cjs', import.meta.url), 'utf8');
  assert.match(preloadSrc, /subscribeDelta:\s*callback\s*=>\s*listen\('agent:delta',\s*callback\)/);
  assert.match(preloadSrc, /getProjectResumeSummary:\s*projectId\s*=>\s*ipcRenderer\.invoke\('agent:invoke',\s*'projectResumeSummary',\s*\{\s*projectId\s*\}\)/);

  // Load preload.cjs in a lightweight mocked electron Module hook to verify runtime wiring.
  const require = createRequire(import.meta.url);
  const Module = require('node:module');
  const exposed = {};
  const invokes = [];
  const listeners = new Map();
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } },
        ipcRenderer: {
          invoke: (...args) => { invokes.push(args); return Promise.resolve({ ok: true }); },
          on: (ch, fn) => { listeners.set(ch, fn); },
          removeListener: (ch, fn) => { if (listeners.get(ch) === fn) listeners.delete(ch); },
        },
      };
    }
    return origLoad.apply(this, arguments);
  };
  const preloadPath = require.resolve('../desktop/preload.cjs');
  delete require.cache[preloadPath];
  try {
    require(preloadPath);
  } finally {
    Module._load = origLoad;
    delete require.cache[preloadPath];
  }

  assert.ok(exposed.independentAgent);
  assert.equal(typeof exposed.independentAgent.subscribeDelta, 'function');
  assert.equal(typeof exposed.independentAgent.getProjectResumeSummary, 'function');

  const received = [];
  const unsub = exposed.independentAgent.subscribeDelta(ev => received.push(ev));
  listeners.get('agent:delta')?.({}, { seq: 1, kind: 'item.delta', delta: 'hi' });
  assert.deepEqual(received, [{ seq: 1, kind: 'item.delta', delta: 'hi' }]);
  unsub();
  assert.equal(listeners.has('agent:delta'), false);

  await exposed.independentAgent.getProjectResumeSummary('proj-xyz');
  assert.deepEqual(invokes.at(-1), ['agent:invoke', 'projectResumeSummary', { projectId: 'proj-xyz' }]);
});

test('M2-6 (P0-1/P0-2/P1-1/P1-2): unconfirmed writes preserved until confirmed, atomic retryLastTurn, attachment/truncation draftFallback', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  const created = await host.invoke('newThread');
  const threadId = created.activeThread;

  // Seed a long truncated prompt with attachment metadata + an unconfirmed write action.
  const subId = randomUUID();
  const longText = '超长提示词前缀-'.repeat(400);
  host.store.selected.submissions ??= {};
  host.store.selected.submissions[subId] = {
    threadId,
    digest: 'b'.repeat(64),
    promptPreview: longText.slice(0, 2000),
    promptTruncated: true,
    hasAttachments: true,
    status: 'accepted',
    turnId: 'turn-unconfirmed-write',
  };
  await host.store.save();
  const factory = host.transportFactory;
  await host.close();

  await writeJson(path.join(root, 'intent-ledger.json'), [
    {
      threadId,
      turnId: 'turn-unconfirmed-write',
      actionId: 'write-file-1',
      kind: 'fileChange',
      state: 'dispatched',
      at: Date.now(),
      summary: '一次文件变更',
    },
  ]);

  const restarted = await new AgentHost({ runtimeRoot: root, transportFactory: factory, engineVerifier: async () => {} }).init();
  try {
    await restarted.invoke('configure', { ...settings, executionMode: 'project' });
    // Before resumeThread (historyTurns === null), init/connect must NOT silently wipe the unconfirmed write lock!
    assert.equal(restarted.intentLedger.review(threadId).length, 1);
    await restarted.invoke('connect');
    await restarted.invoke('resumeThread', { threadId });

    // P0-1 & P1-1: unconfirmed write lock preserved + high-alert recoveryNotice + no downgrade on 2nd reconcile.
    assert.equal(restarted.state().intentReview.length, 1);
    const notice = restarted.state().recoveryNotice;
    assert.equal(notice.code, 'interrupted_write_reconciled');
    assert.equal(notice.canDirectRetry, false);
    assert.equal(notice.draftFallback, true);
    assert.equal(notice.hasAttachments, true);
    assert.equal(notice.promptTruncated, true);
    assert.equal(notice.lastPromptFull, null);
    assert.ok(notice.lastPromptPreview.length <= 2000);

    await restarted.invoke('resumeThread', { threadId });
    assert.equal(restarted.state().recoveryNotice?.code, 'interrupted_write_reconciled');
    assert.equal(restarted.state().intentReview.length, 1);

    // P1-2: direct retryLastTurn without explicit text refuses to silently drop attachments / send truncated text.
    await assert.rejects(
      restarted.invoke('retryLastTurn', { threadId }),
      /附件或内容过长/,
    );
    // Submissions and recoveryNotice remain 100% untouched after rejected retry!
    assert.equal(restarted.store.selected.submissions[subId].reviewRequired, true);
    assert.equal(restarted.state().recoveryNotice?.code, 'interrupted_write_reconciled');

    // P0-2: if send() fails during retryLastTurn, neither submission reviewRequired nor recoveryNotice is mutated.
    const origRequest = restarted.rpc.request.bind(restarted.rpc);
    restarted.rpc.request = (method, params) => {
      if (method === 'turn/start') return Promise.reject(new Error('synthetic start failure'));
      return origRequest(method, params);
    };
    await assert.rejects(
      restarted.invoke('retryLastTurn', { threadId, text: 'explicit retry fails' }),
      /synthetic start failure/,
    );
    assert.equal(restarted.store.selected.submissions[subId].reviewRequired, true);
    assert.equal(restarted.state().recoveryNotice?.code, 'interrupted_write_reconciled');
    assert.ok(
      restarted.intentLedger.review(threadId).some(e => e.actionId === 'write-file-1'),
      'original unconfirmed write lock must remain preserved after failed retry',
    );

    // P0-2: retryLastTurn rejects when a turn is already running on the target thread.
    await restarted.invoke('connect');
    restarted.setRunningTurn(threadId, 'active-turn-busy');
    await assert.rejects(
      restarted.invoke('retryLastTurn', { threadId, text: 'cannot retry while busy' }),
      /仍在运行/,
    );
    restarted.setRunningTurn(threadId, null);
  } finally {
    await restarted.close();
  }
});

test('M2-7 (M3 P0-1/P0-2/P1-1): approvals preserve network/additionalPermissions, steer beforeDispatch gate, passive delta listener keeps fallback', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings);
  await host.invoke('connect');
  const created = await host.invoke('newThread');
  const threadId = created.activeThread;
  const record = host.store.selected;

  // M3 P0-1: serverRequest stores networkApprovalContext & additionalPermissions on host.approvals.
  host.setRunningTurn(threadId, 'turn-sec-1');
  host.serverRequest(record, {
    id: 9091,
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId,
      turnId: 'turn-sec-1',
      itemId: 'cmd-net-1',
      command: 'curl https://example.invalid',
      networkApprovalContext: { host: 'example.invalid', protocol: 'https' },
      additionalPermissions: { writableRoots: ['/outside'] },
    },
  });
  const storedApproval = [...host.approvals.values()].find(a => a.itemId === 'cmd-net-1');
  assert.ok(storedApproval);
  assert.deepEqual(storedApproval.networkApprovalContext, { host: 'example.invalid', protocol: 'https' });
  assert.deepEqual(storedApproval.additionalPermissions, { writableRoots: ['/outside'] });

  // M3 P0-2: steer() invokes beforeDispatch before rpc.steerTurn and aborts when false or thrown.
  let steerTurnCalls = 0;
  const origSteer = host.rpc.steerTurn.bind(host.rpc);
  host.rpc.steerTurn = async params => {
    steerTurnCalls++;
    return origSteer(params);
  };
  const rejectedByFalse = await host.turnCoordinator.steer({
    profileId: record.id,
    threadId,
    expectedTurnId: 'turn-sec-1',
    requestId: randomUUID(),
    text: 'blocked by token revoke',
    beforeDispatch: async () => false,
  });
  assert.equal(rejectedByFalse.status, 'rejected');
  assert.equal(steerTurnCalls, 0, 'rpc.steerTurn must NOT be called when beforeDispatch returns false');

  const rejectedByThrow = await host.turnCoordinator.steer({
    profileId: record.id,
    threadId,
    expectedTurnId: 'turn-sec-1',
    requestId: randomUUID(),
    text: 'blocked by throw',
    beforeDispatch: async () => { throw new Error('token revoked'); },
  });
  assert.equal(rejectedByThrow.status, 'rejected');
  assert.match(rejectedByThrow.error, /token revoked/);
  assert.equal(steerTurnCalls, 0, 'rpc.steerTurn must NOT be called when beforeDispatch throws');
  host.setRunningTurn(threadId, null);

  // M3 P1-1 & M2 P1-5: emitDelta never lets payload spoof seq/sequence/deltaSequence,
  // host.state() carries deltaSequence, and passive `on('delta')` does not disable fallback timer.
  const passiveListener = () => {};
  host.on('delta', passiveListener);
  t.after(() => host.off('delta', passiveListener));
  const spoofed = host.emitDelta({
    kind: 'item.delta',
    profileId: record.id,
    threadId,
    turnId: 'turn-sec-2',
    itemId: 'msg-sec-2',
    field: 'text',
    delta: 'ok',
    seq: 999999,
    sequence: 999999,
    deltaSequence: 999999,
  });
  assert.notEqual(spoofed.seq, 999999);
  assert.equal(spoofed.seq, host.deltaSequence);
  assert.equal(host.state().deltaSequence, host.deltaSequence);

  // Passive `on('delta')` AND default `onDelta(fn)` (`uiDeltaConsumer = false`) leave
  // `_uiDeltaConsumers.size === 0` so publishDelta keeps scheduling the fallback timer.
  const offDefaultDelta = host.onDelta(() => {});
  host.publishDelta();
  assert.ok(host._deltaPublishTimer !== null, 'default onDelta(fn) must NOT disable fallback publish timer');
  host.clearDeltaPublish();
  offDefaultDelta();

  // Active UI delta consumer (`onDelta(..., { uiDeltaConsumer: true })`) suppresses fallback timer.
  const offUi = host.onDelta(() => {}, { uiDeltaConsumer: true });
  host.publishDelta();
  assert.equal(host._deltaPublishTimer, null, 'UI delta consumer must suppress full-state fallback timer');
  offUi();
});

test('M2-8 (P1-5): session-store snapshot guard, profile isolation, reasoning summaryIndex, strict turnId matching, LRU cap', () => {
  resetSessionStore();

  // Init profile A, thread 1 at sequence=5, deltaSequence=10
  applySnapshot({
    sequence: 5,
    deltaSequence: 10,
    profileId: 'prof-A',
    activeThread: 'thread-1',
    activeTurn: 'turn-1',
    threads: [{ id: 'thread-1' }],
    items: [{ id: 'msg-1', turnId: 'turn-1', type: 'agentMessage', role: 'assistant', text: 'A', status: 'inProgress' }],
  }, { reconnect: true });

  // Apply delta seq 11
  assert.equal(applyStreamDelta({
    seq: 11,
    sequence: 5,
    kind: 'item.delta',
    profileId: 'prof-A',
    threadId: 'thread-1',
    turnId: 'turn-1',
    itemId: 'msg-1',
    field: 'text',
    delta: 'B',
  }), true);
  assert.equal(activeItemsSignal.value[0].text, 'AB');

  // Stale snapshot (even when host sequence increased: sequence=99 > 5, older deltaSequence=10 < 11)
  // must NOT roll back streamed text!
  const staleSnap = {
    sequence: 99,
    deltaSequence: 10,
    profileId: 'prof-A',
    activeThread: 'thread-1',
    activeTurn: 'turn-1',
    threads: [{ id: 'thread-1' }],
    items: [{ id: 'msg-1', turnId: 'turn-1', type: 'agentMessage', role: 'assistant', text: 'A', status: 'inProgress' }],
  };
  applySnapshot(staleSnap);
  assert.equal(activeItemsSignal.value[0].text, 'AB', 'stale snapshot must never roll back merged delta text even if host sequence grew');
  assert.equal(staleSnap.items[0].text, 'AB');

  // Cross-profile delta must be dropped WITHOUT advancing lastDeltaSequence!
  assert.equal(applyStreamDelta({
    seq: 50,
    sequence: 99,
    kind: 'item.delta',
    profileId: 'prof-B',
    threadId: 'thread-1',
    turnId: 'turn-1',
    itemId: 'msg-1',
    field: 'text',
    delta: 'FOREIGN',
  }), false);
  // Seq 12 for prof-A still succeeds because seq 50 was rejected before advancing watermark!
  assert.equal(applyStreamDelta({
    seq: 12,
    sequence: 99,
    kind: 'item.delta',
    profileId: 'prof-A',
    threadId: 'thread-1',
    turnId: 'turn-1',
    itemId: 'msg-1',
    field: 'text',
    delta: 'C',
  }), true);
  assert.equal(activeItemsSignal.value[0].text, 'ABC');

  // item/reasoning/textDelta filtered; item/reasoning/summaryTextDelta assembles by summaryIndex.
  assert.equal(applyStreamDelta({
    seq: 13,
    sequence: 99,
    kind: 'item.delta',
    method: 'item/reasoning/textDelta',
    profileId: 'prof-A',
    threadId: 'thread-1',
    turnId: 'turn-1',
    itemId: 'r-1',
    field: 'text',
    delta: 'RAW_HIDDEN_THOUGHT',
  }), false);
  assert.equal(applyStreamDelta({
    seq: 14,
    sequence: 99,
    kind: 'item.delta',
    method: 'item/reasoning/summaryTextDelta',
    profileId: 'prof-A',
    threadId: 'thread-1',
    turnId: 'turn-1',
    itemId: 'r-1',
    field: 'text',
    itemType: 'reasoning',
    role: 'activity',
    summaryIndex: 1,
    delta: '第二段',
  }), true);
  assert.equal(applyStreamDelta({
    seq: 15,
    sequence: 99,
    kind: 'item.delta',
    method: 'item/reasoning/summaryTextDelta',
    profileId: 'prof-A',
    threadId: 'thread-1',
    turnId: 'turn-1',
    itemId: 'r-1',
    field: 'text',
    itemType: 'reasoning',
    role: 'activity',
    summaryIndex: 0,
    delta: '第一段',
  }), true);
  assert.equal(activeItemsSignal.value.find(i => i.id === 'r-1')?.text, '第一段\n第二段');

  // item.upsert writes back event-level turnId when missing on item.
  assert.equal(applyStreamDelta({
    seq: 16,
    sequence: 99,
    kind: 'item.upsert',
    profileId: 'prof-A',
    threadId: 'thread-1',
    turnId: 'turn-2',
    itemId: 'msg-1',
    item: { id: 'msg-1', type: 'agentMessage', role: 'assistant', text: 'T2', status: 'inProgress' },
  }), true);
  const t2Item = activeItemsSignal.value.find(i => i.id === 'msg-1' && i.turnId === 'turn-2');
  assert.ok(t2Item && t2Item.text === 'T2');

  // Ambiguous delta without turnId when two turns share itemId='msg-1' must NOT corrupt either turn.
  assert.equal(applyStreamDelta({
    seq: 17,
    sequence: 99,
    kind: 'item.delta',
    profileId: 'prof-A',
    threadId: 'thread-1',
    itemId: 'msg-1',
    field: 'text',
    delta: 'AMBIGUOUS',
  }), false);
  assert.equal(activeItemsSignal.value.find(i => i.turnId === 'turn-1')?.text, 'ABC');
  assert.equal(activeItemsSignal.value.find(i => i.turnId === 'turn-2')?.text, 'T2');

  // Stale turn.status for a different turnId must NOT clear activeTurnSignal ('turn-1').
  assert.equal(applyStreamDelta({
    seq: 18,
    sequence: 99,
    kind: 'turn.status',
    profileId: 'prof-A',
    threadId: 'thread-1',
    turnId: 'old-turn-0',
    field: 'status',
    delta: 'completed',
  }), true);
  assert.equal(activeTurnSignal.value, 'turn-1');

  // Authoritative snapshot replacing terminated reasoning item prunes cached reasoningSummaryParts
  // so a subsequent fresh reasoning item never inherits stale summary paragraphs.
  applySnapshot({
    sequence: 100,
    deltaSequence: 18,
    profileId: 'prof-A',
    activeThread: 'thread-1',
    activeTurn: null,
    threads: [{ id: 'thread-1' }],
    items: [{ id: 'r-1', turnId: 'turn-1', type: 'reasoning', role: 'activity', text: '第一段\n第二段', status: 'completed' }],
  });
  applySnapshot({
    sequence: 101,
    deltaSequence: 18,
    profileId: 'prof-A',
    activeThread: 'thread-1',
    activeTurn: 'turn-1',
    threads: [{ id: 'thread-1' }],
    items: [],
  });
  assert.equal(applyStreamDelta({
    seq: 19,
    sequence: 101,
    kind: 'item.delta',
    method: 'item/reasoning/summaryTextDelta',
    profileId: 'prof-A',
    threadId: 'thread-1',
    turnId: 'turn-1',
    itemId: 'r-1',
    field: 'text',
    itemType: 'reasoning',
    role: 'activity',
    summaryIndex: 0,
    delta: '全新摘要',
  }), true);
  assert.equal(activeItemsSignal.value.find(i => i.id === 'r-1')?.text, '全新摘要', 'terminated reasoning parts must be pruned by authoritative snapshot');

  // LRU cache cap (64 sessions) + profile switch wipes cache cleanly.
  for (let i = 0; i < 70; i++) {
    applySnapshot({
      sequence: 102 + i,
      deltaSequence: 20 + i,
      profileId: 'prof-A',
      activeThread: `lru-thread-${i}`,
      activeTurn: null,
      threads: [],
      items: [{ id: `m-${i}`, type: 'agentMessage', role: 'assistant', text: `t${i}` }],
    });
  }
  assert.ok(sessionItemsMap.size <= 64, `LRU cap must hold <= 64, got ${sessionItemsMap.size}`);
  assert.equal(getSessionItems('lru-thread-69', 'prof-A').length, 1);

  applySnapshot({
    sequence: 200,
    deltaSequence: 200,
    profileId: 'prof-B',
    activeThread: 'thread-b1',
    activeTurn: null,
    threads: [],
    items: [],
  });
  assert.equal(getSessionItems('lru-thread-69', 'prof-A').length, 0, 'profile switch must clear old profile cache');
});

test('M2-9 (P1-3/P2-1): v3-trial-shortcut marker & host.lock destroy guard + projectResumeSummary UTF-8 boundary & token scrubbing', async t => {
  const root = await testDirectory(t);
  const trialScriptUrl = new URL('../scripts/v3-trial-shortcut.mjs', import.meta.url);
  if (existsSync(trialScriptUrl)) {
    const {
      TRIAL_MARKER_FILE,
      destroyTrialEnvironment,
      verifyTrialDataRootForDestroy,
      writeTrialMarker,
    } = await import(trialScriptUrl.href);

    // P1-3 & R2 P1-3: writeTrialMarker refuses non-empty formal/unmarked directory,
    // and destroy refuses directory lacking .v3-trial-marker.json.
    const unmarkedDir = path.join(root, 'prod-like-data');
    await fs.mkdir(unmarkedDir, { recursive: true });
    await fs.writeFile(path.join(unmarkedDir, 'profiles.json'), '{}', 'utf8');
    await assert.rejects(
      writeTrialMarker(unmarkedDir, { name: 'AccidentalProd' }),
      /禁止将正式数据目录用于 --create/,
    );
    await assert.rejects(
      verifyTrialDataRootForDestroy(unmarkedDir),
      /\.v3-trial-marker\.json/,
    );

    // R2 P1-3: writeTrialMarker also refuses arbitrary non-empty directory lacking valid marker.
    const nonEmptyOther = path.join(root, 'random-nonempty');
    await fs.mkdir(nonEmptyOther, { recursive: true });
    await fs.writeFile(path.join(nonEmptyOther, 'notes.txt'), 'keep me', 'utf8');
    await assert.rejects(
      writeTrialMarker(nonEmptyOther, { name: 'NonEmpty' }),
      /非空且缺少有效/,
    );

    // P1-3 & R2 P1-3: writeTrialMarker succeeds on new dir AND idempotently on existing marked dir
    // (even after trial creates profiles.json / thecode.sqlite inside), preserving original createdAt.
    const markedDir = path.join(root, 'trial-data');
    const markerPath = await writeTrialMarker(markedDir, { name: 'TrialTest' });
    assert.equal(path.basename(markerPath), TRIAL_MARKER_FILE);
    const firstMarker = JSON.parse(await fs.readFile(markerPath, 'utf8'));
    // Real first-boot regression: AgentHost / ProfileStore MUST open a newly trial-marked directory cleanly!
    const trialHost = await new AgentHost({ runtimeRoot: markedDir, engineVerifier: async () => {} }).init();
    try {
      assert.ok(trialHost.state());
    } finally {
      await trialHost.close();
    }
    await writeTrialMarker(markedDir, { name: 'TrialTest' });
    const secondMarker = JSON.parse(await fs.readFile(markerPath, 'utf8'));
    assert.equal(secondMarker.createdAt, firstMarker.createdAt);
    await fs.writeFile(path.join(markedDir, 'host.lock'), JSON.stringify({ pid: process.pid, token: 'live' }), 'utf8');
    await assert.rejects(
      destroyTrialEnvironment(markedDir),
      /试用实例仍在运行/,
    );

    // Once host.lock is cleared, destroy succeeds cleanly!
    await fs.rm(path.join(markedDir, 'host.lock'));
    const destroyed = await destroyTrialEnvironment(markedDir);
    assert.equal(destroyed.destroyed, true);
    await assert.rejects(fs.stat(markedDir), { code: 'ENOENT' });
  }

  // P2-1: projectResumeSummary scrubs credential shapes and avoids splitting multi-byte UTF-8 at 16 KiB boundary.
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings);
  const utf8ProjDir = path.join(root, 'utf8-boundary-proj');
  await fs.mkdir(utf8ProjDir, { recursive: true });
  // Pad > 16 KiB with 3-byte Chinese chars + synthetic token shape inside snippet.
  const syntheticToken = ['sk', 'proj', '1234567890abcdef1234567890'].join('-');
  const header = `# 项目\n\n## 当前真相\n- 已接入接口密钥 ${syntheticToken}\n\n## 下一步\n- 验证中文边界截断\n`;
  const filler = '中'.repeat(6000); // 18,000 bytes (> 16384 bytes)
  await fs.writeFile(path.join(utf8ProjDir, 'STATE.md'), `${header}\n${filler}\n`, 'utf8');
  const created = await host.invoke('projectCreate', { name: 'Utf8Proj', path: utf8ProjDir });
  const summary = await host.invoke('projectResumeSummary', { projectId: created.currentProject.id });
  assert.ok(!summary.stateSnippet.includes(syntheticToken), 'token shape must be scrubbed');
  assert.ok(summary.stateSnippet.includes('[已隐藏密钥]'));
  assert.ok(!summary.stateSnippet.includes('\uFFFD'), '16 KiB truncation must not produce UTF-8 replacement character');
  assert.match(summary.nextStep, /验证中文边界截断/);

  // Cache hit returns identical snapshot immediately within 3s TTL.
  const cached = await host.invoke('projectResumeSummary', { projectId: created.currentProject.id });
  assert.equal(cached.updatedAt, summary.updatedAt);
});

test('M2-10 (R2 P0-1/P0-2/P1-2): cold & background send block on unseen unconfirmed write; app-store moveThreadToProject & dismiss guards', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  const created = await host.invoke('newThread');
  const threadId = created.activeThread;
  const factory = host.transportFactory;
  await host.close();

  await writeJson(path.join(root, 'intent-ledger.json'), [
    {
      threadId,
      turnId: 'turn-cold-write',
      actionId: 'write-file-cold',
      kind: 'fileChange',
      state: 'dispatched',
      at: Date.now(),
      summary: '一次文件变更',
    },
  ]);

  const restarted = await new AgentHost({ runtimeRoot: root, transportFactory: factory, engineVerifier: async () => {} }).init();
  try {
    await restarted.invoke('configure', { ...settings, executionMode: 'project' });
    await restarted.invoke('connect');
    // Simulate a cold active thread whose recoveryNotice has NOT been surfaced to the user yet.
    restarted.activeThread = threadId;
    restarted.recoveryNotices.delete(threadId);

    let startTurnCalls = 0;
    const origReq = restarted.rpc.request.bind(restarted.rpc);
    restarted.rpc.request = (method, params) => {
      if (method === 'turn/start') startTurnCalls++;
      return origReq(method, params);
    };

    // Cold foreground send before user saw recoveryNotice MUST be rejected and surface the notice!
    await assert.rejects(
      restarted.invoke('send', { threadId, requestId: randomUUID(), text: 'cold foreground send' }),
      err => err?.code === 'UNCONFIRMED_WRITE_REVIEW_REQUIRED' && /尚未确认的写入/.test(err.message),
    );
    assert.equal(startTurnCalls, 0, 'cold foreground send must NOT dispatch rpc.startTurn');
    assert.equal(restarted.state().recoveryNotice?.code, 'interrupted_write_reconciled');
    assert.equal(restarted.intentLedger.review(threadId).length, 1);

    // Background send MUST ALWAYS be rejected while an unconfirmed non-fence write remains,
    // even after recoveryNotice is visible on the thread!
    await assert.rejects(
      restarted.turnCoordinator.send(
        { threadId, requestId: randomUUID(), text: 'background send' },
        { permission: 'project', beforeDispatch: async () => {} },
      ),
      err => err?.code === 'UNCONFIRMED_WRITE_REVIEW_REQUIRED' && /后台任务已暂停派发/.test(err.message),
    );
    assert.equal(startTurnCalls, 0, 'background send must NEVER bypass unconfirmed write review');

    // Now that the user has seen the recoveryNotice, an explicit foreground send succeeds
    // and clears the stale notice & write lock AFTER the new turn persists!
    const sent = await restarted.invoke('send', { threadId, requestId: randomUUID(), text: 'confirmed foreground send' });
    assert.ok(['accepted', 'completed'].includes(sent.status));
    assert.equal(startTurnCalls, 1);
    assert.equal(restarted.state().recoveryNotice, null);
    assert.deepEqual(restarted.state().intentReview, []);
    await waitFor(() => !restarted.state().activeTurn);
  } finally {
    await restarted.close();
  }

  // R2 P0-1 & R2 P1-2 static contract checks on app-store.js:
  const appStoreSrc = await fs.readFile(new URL('../ui-src/store/app-store.js', import.meta.url), 'utf8');
  const moveFnMatch = appStoreSrc.match(/export async function moveThreadToProject\([\s\S]*?\n\}/);
  assert.ok(moveFnMatch, 'moveThreadToProject must exist in app-store.js');
  assert.doesNotMatch(moveFnMatch[0], /\binitial\.currentProject\b/, 'R2 P0-1: moveThreadToProject must not reference undefined initial.currentProject');
  assert.match(moveFnMatch[0], /result\.currentProject\?\.id/, 'moveThreadToProject must use result.currentProject?.id');

  const dismissFnMatch = appStoreSrc.match(/export function dismissProjectResumeSummary\([\s\S]*?\n\}/);
  assert.ok(dismissFnMatch, 'dismissProjectResumeSummary must exist in app-store.js');
  assert.match(dismissFnMatch[0], /dismissed:\s*true/, 'R2 P1-2: dismissProjectResumeSummary must set dismissed: true');

  const loadFnMatch = appStoreSrc.match(/export async function loadProjectResumeSummary\([\s\S]*?\n\}/);
  assert.ok(loadFnMatch, 'loadProjectResumeSummary must exist in app-store.js');
  assert.match(loadFnMatch[0], /if\s*\(!force\s*&&\s*dismissedResumeProjectId\s*===\s*targetId\)\s*return\s+null/, 'R2 P1-2: loadProjectResumeSummary must skip dismissed project unless force=true');
  assert.match(loadFnMatch[0], /if\s*\(dismissedResumeProjectId\s*===\s*targetId\)\s*return\s+null/, 'R2 P1-2: late async response must not resurrect dismissed resume summary');
});
