import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { makeRelayCard, makeForkSummary, relayCardInstructions } from '../src/relay-compact.mjs';
import { resolveReasoningEffort, reasoningBands } from '../src/relay-models.mjs';
import { WAKE_SIGNAL_FILE, sendWakeSignal, watchWakeSignal } from '../desktop/startup-mode.mjs';
import { testDirectory, testHost, waitFor } from './helpers.mjs';

test('foundation 1: shared primary connection isolates late events after uncertain send/compact without disrupting parallel thread', async t => {
  const { host, settings } = await testHost(t, { slots: 2 });
  await host.invoke('configure', { ...settings, executionMode: 'read-only' });
  await host.invoke('connect');
  const first = await host.invoke('newThread');
  const threadA = first.activeThread;
  const second = await host.invoke('newThread');
  const threadB = second.activeThread;
  const record = host.store.selected;

  // Keep threadA actively running on the shared primary rpc.
  const originalRequest = host.rpc.request.bind(host.rpc);
  let startCount = 0;
  host.rpc.request = (method, params) => {
    if (method === 'turn/start') {
      startCount++;
      if (params.threadId === threadA) {
        return Promise.resolve({ turn: { id: 'turn-a-1', status: 'inProgress', items: [] } });
      }
      if (params.threadId === threadB) {
        return Promise.reject(new Error('transport timeout without receipt'));
      }
    }
    return originalRequest(method, params);
  };

  await host.invoke('resumeThread', { threadId: threadA });
  await host.invoke('send', { threadId: threadA, text: 'keep running', requestId: randomUUID() });
  assert.equal(host.runningTurns.get(threadA), 'turn-a-1');

  await host.invoke('resumeThread', { threadId: threadB });
  await assert.rejects(
    host.invoke('send', { threadId: threadB, text: 'uncertain send', requestId: randomUUID() }),
    /上次任务出现错误/,
  );
  assert.equal(host.runningTurns.has(threadB), false);
  assert.equal(host.runningTurns.get(threadA), 'turn-a-1');

  // Late events and an approval request for retired shared threadB must be dropped/declined.
  const sharedRpc = host.rpc;
  const declined = [];
  const originalRespond = sharedRpc.respondApproval.bind(sharedRpc);
  sharedRpc.respondApproval = (id, payload) => { declined.push({ id, payload }); return originalRespond(id, payload); };

  host.notification(record, { method: 'turn/started', params: { threadId: threadB, turn: { id: 'late-turn-b', status: 'inProgress' } } }, sharedRpc);
  host.notification(record, { method: 'item/agentMessage/delta', params: { threadId: threadB, turnId: 'late-turn-b', itemId: 'late-item', delta: 'SHOULD_NOT_APPLY' } }, sharedRpc);
  host.serverRequest(record, { id: 901, method: 'item/commandExecution/requestApproval', params: { threadId: threadB, turnId: 'late-turn-b', itemId: 'cmd-1', command: 'echo late' } }, sharedRpc);

  assert.equal(host.runningTurns.has(threadB), false);
  assert.equal(host.approvals.size, 0);
  assert.equal(declined.length, 1);
  assert.equal(declined[0].payload.decision, 'decline');
  assert.ok(!(host.items.get(threadB) ?? []).some(item => String(item.text ?? '').includes('SHOULD_NOT_APPLY')));

  // Even if the user switches away to A and resumes B while A is still running,
  // B must never call resumeThread on the dirty shared RPC (which could return inProgress and strand B).
  let dirtyResumes = 0;
  sharedRpc.request = (method, params) => {
    if (method === 'thread/resume' && params.threadId === threadB) {
      dirtyResumes++;
      return Promise.resolve({ thread: { id: threadB, modelProvider: 'bai_relay', turns: [{ id: 'late-turn-b', status: 'inProgress', items: [] }] } });
    }
    return originalRequest(method, params);
  };
  await host.invoke('resumeThread', { threadId: threadA });
  await host.invoke('resumeThread', { threadId: threadB });
  assert.equal(dirtyResumes, 0);
  assert.equal(host.runningTurns.has(threadB), false);
  assert.equal(host.runningTurns.get(threadA), 'turn-a-1');
  host.notification(record, { method: 'turn/completed', params: { threadId: threadB, turn: { id: 'late-turn-b', status: 'completed' } } }, sharedRpc);
  assert.equal(host.runningTurns.has(threadB), false);

  // While threadA is still running on the shared transport, retrying threadB is safely blocked.
  await assert.rejects(
    host.invoke('send', { threadId: threadB, text: 'too early', requestId: randomUUID() }),
    /等待当前其他任务结束/,
  );

  // Finish threadA cleanly; it must complete undisturbed.
  host.notification(record, { method: 'turn/completed', params: { threadId: threadA, turn: { id: 'turn-a-1', status: 'completed' } } }, sharedRpc);
  assert.equal(host.runningTurns.has(threadA), false);

  // Now resuming threadB automatically reconnects cleanly onto a fresh transport!
  await host.invoke('resumeThread', { threadId: threadB });
  assert.notEqual(host.rpc, sharedRpc);
  const recovered = await host.invoke('send', { threadId: threadB, text: 'fresh message after A finished', requestId: randomUUID() });
  assert.ok(['accepted', 'completed'].includes(recovered.status));
  // Also test uncertain compactThread on shared transport while threadA is running.
  const third = await host.invoke('newThread');
  const threadC = third.activeThread;
  const freshRpc = host.rpc;
  const origFreshReq = freshRpc.request.bind(freshRpc);
  freshRpc.request = (method, params) => {
    if (method === 'turn/start' && params.threadId === threadA) {
      return Promise.resolve({ turn: { id: 'turn-a-2', status: 'inProgress', items: [] } });
    }
    if (method === 'thread/compact/start' && params.threadId === threadC) {
      return Promise.reject(new Error('compact socket hung up without receipt'));
    }
    return origFreshReq(method, params);
  };
  await host.invoke('resumeThread', { threadId: threadA });
  await host.invoke('send', { threadId: threadA, text: 'keep running again', requestId: randomUUID() });
  await host.invoke('resumeThread', { threadId: threadC });
  const compactReceipt = await host.invoke('compactThread', { threadId: threadC, requestId: randomUUID() });
  assert.equal(compactReceipt.status, 'uncertain');
  assert.equal(host.runningTurns.has(threadC), false);
  assert.equal(host.runningTurns.get(threadA), 'turn-a-2');
  host.notification(record, { method: 'turn/started', params: { threadId: threadC, turn: { id: 'late-compact-c', status: 'inProgress' } } }, freshRpc);
  assert.equal(host.runningTurns.has(threadC), false);
  host.notification(record, { method: 'turn/completed', params: { threadId: threadA, turn: { id: 'turn-a-2', status: 'completed' } } }, freshRpc);
  assert.equal(host.runningTurns.has(threadA), false);
});

test('foundation 2: background status preserves tail failure beyond 16k and separates turn completion from verification', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  const record = host.store.selected;
  const project = host.store.listProjectsView()[0];
  host.store.index.projects[project.id].workspaceConfirmed = true;
  await host.store.save();

  const { activeThread: threadId } = await host.invoke('newThread');
  const reqId = randomUUID();
  record.submissions ??= {};
  record.submissions[reqId] = { threadId, status: 'completed', turnId: 'turn-bg-1' };

  const longText = `HEAD_SUMMARY_OK\n${'A'.repeat(20000)}\n最终测试失败：FAIL_TAIL_MARKER`;
  host.items.set(threadId, [
    { id: 'u1', type: 'userMessage', role: 'user', text: 'run suite' },
    { id: 'c1', type: 'commandExecution', status: 'completed', exitCode: 0, command: 'npm run lint' },
    { id: 'c2', type: 'commandExecution', status: 'failed', exitCode: 1, command: `npm test --token=${settings.apiKey}` },
    { id: 'a1', type: 'agentMessage', role: 'assistant', text: longText },
  ]);

  const status = await host.background.status(threadId, () => {});
  assert.equal(status.status, 'completed');
  assert.equal(status.replyTruncated, true);
  assert.equal(status.replyTotalLength, longText.length);
  assert.ok(status.reply.length <= 16000);
  assert.match(status.reply, /HEAD_SUMMARY_OK/);
  assert.match(status.reply, /中间已省略 \d+ 字符/);
  assert.match(status.reply, /FAIL_TAIL_MARKER/);
  assert.equal(status.verification.status, 'issues_found');
  assert.equal(status.verification.failedCommands, 1);
  assert.equal(status.verification.completedCommands, 1);
  assert.ok(!status.verification.failures[0].command.includes(settings.apiKey));

  // Same-turn steering userMessage after an untagged failed command followed by a turnId-tagged passed command
  // must STILL report issues_found rather than masking the untagged failure.
  record.submissions[reqId].turnId = 'turn-steer-1';
  host.items.set(threadId, [
    { id: 'u-s1', type: 'userMessage', role: 'user', clientId: reqId, text: 'run suite' },
    { id: 'c-s1', type: 'commandExecution', status: 'failed', exitCode: 1, command: 'npm test' },
    { id: 'u-s2', type: 'userMessage', role: 'user', turnId: 'turn-steer-1', text: '顺手把格式也查一下' },
    { id: 'c-s2', type: 'commandExecution', turnId: 'turn-steer-1', status: 'completed', exitCode: 0, command: 'npm run lint' },
    { id: 'a-s1', type: 'agentMessage', role: 'assistant', turnId: 'turn-steer-1', text: '格式检查通过' },
  ]);
  const steered = await host.background.status(threadId, () => {});
  assert.equal(steered.verification.status, 'issues_found');
  assert.equal(steered.verification.failedCommands, 1);

  // Even when first userMessage lacks clientId AND both the failed command and steer userMessage lack turnId,
  // a later turnId-tagged passed command must STILL report issues_found.
  record.submissions[reqId].turnId = 'turn-steer-2';
  host.items.set(threadId, [
    { id: 'u-prev', type: 'userMessage', role: 'user', text: 'older turn' },
    { id: 'a-prev', type: 'agentMessage', role: 'assistant', text: 'older done' },
    { id: 'u-x1', type: 'userMessage', role: 'user', text: 'run suite without clientId' },
    { id: 'c-x1', type: 'commandExecution', status: 'failed', exitCode: 1, command: 'npm test' },
    { id: 'u-x2', type: 'userMessage', role: 'user', text: '顺手再查一下格式' },
    { id: 'c-x2', type: 'commandExecution', turnId: 'turn-steer-2', status: 'completed', exitCode: 0, command: 'npm run lint' },
    { id: 'a-x1', type: 'agentMessage', role: 'assistant', turnId: 'turn-steer-2', text: '格式检查通过' },
  ]);
  const untaggedSteer = await host.background.status(threadId, () => {});
  assert.equal(untaggedSteer.verification.status, 'issues_found');
  assert.equal(untaggedSteer.verification.failedCommands, 1);

  // Next turn passes all commands -> verification flips cleanly to passed and short reply is not truncated.
  record.submissions[randomUUID()] = { threadId, status: 'completed', turnId: 'turn-bg-2' };
  host.items.set(threadId, [
    ...host.items.get(threadId),
    { id: 'u2', type: 'userMessage', role: 'user', turnId: 'turn-bg-2', text: 'fix and retest' },
    { id: 'c3', type: 'commandExecution', turnId: 'turn-bg-2', status: 'completed', exitCode: 0, command: 'npm test' },
    { id: 'a2', type: 'agentMessage', role: 'assistant', turnId: 'turn-bg-2', text: '全部通过' },
  ]);
  const passed = await host.background.status(threadId, () => {});
  assert.equal(passed.replyTruncated, false);
  assert.equal(passed.reply, '全部通过');
  assert.equal(passed.verification.status, 'passed');
  assert.equal(passed.verification.failedCommands, 0);
  assert.equal(passed.verification.completedCommands, 1);
});

test('foundation 3: relay card and fork summary share rules to preserve original goal, latest request, and active constraints beyond 120 events', () => {
  const items = [
    {
      type: 'userMessage',
      role: 'user',
      text: [
        '原始任务：重构结算对账引擎并补齐测试',
        '先讨论，暂时别改代码',
        '必须1：保持公开接口签名兼容',
        '必须2：禁止引入第三方运行时依赖',
        '必须3：严禁修改正式版数据目录',
        '必须4：所有金额计算使用整数分',
        '必须5：日志输出不得包含密钥',
        '必须6：失败时保留原文件回退点',
        '必须7：单元测试全部零网络离线运行',
        '必须8：输出结构化错误码',
      ].join('\n'),
    },
  ];
  // Push >130 tool events to exceed the old 120-item slice window.
  for (let i = 0; i < 135; i++) {
    items.push({ type: 'commandExecution', status: 'completed', command: `step-${i}`, output: 'ok' });
  }
  items.push(
    { type: 'userMessage', role: 'user', text: '现在可以改代码，优先修复对账汇总溢出问题。' },
    { type: 'agentMessage', role: 'assistant', text: '收到，准备开始修改。'.repeat(120) },
    { type: 'userMessage', role: 'user', text: '继续' },
  );

  const card = makeRelayCard(items, ['SUPER_SECRET_KEY']);
  assert.match(card.goal, /原始任务：重构结算对账引擎/);
  assert.doesNotMatch(card.goal, /^继续$/);
  assert.match(card.latestRequest, /优先修复对账汇总溢出问题/);
  for (let i = 1; i <= 8; i++) {
    assert.ok(card.constraints.some(line => line.includes(`必须${i}`)), `missing 必须${i}`);
  }
  assert.ok(!card.constraints.some(line => line.includes('暂时别改代码')), 'superseded freeze constraint should be removed');

  const injected = relayCardInstructions(card);
  assert.match(injected, /原始任务：重构结算对账引擎/);
  assert.match(injected, /最新要求/);

  // Negated phrases ("现在还不可以改代码", "现在不再允许改代码", "我没说现在可以改代码") must NOT delete freeze constraints
  // including "不允许改代码" where "允许改代码" appears after a negation character.
  for (const originalConstraint of ['先讨论，暂时别改代码', '先讨论，不允许改代码']) {
    for (const phrase of ['提醒一下，现在还不可以改代码，先看日志。', '现在不再允许改代码，先停手。', '我没说现在可以改代码，别乱动。']) {
      const negatedCard = makeRelayCard([
        { type: 'userMessage', role: 'user', text: `原始任务：排查配置\n${originalConstraint}` },
        { type: 'userMessage', role: 'user', text: phrase },
      ], []);
      assert.ok(negatedCard.constraints.some(line => line.includes(originalConstraint)), `failed on ${originalConstraint} + ${phrase}`);
    }
  }

  // Long latest user message (>600 chars) must keep its trailing requirement in both relay card and fork summary.
  const longLatest = `前置背景说明：${'背景'.repeat(350)}，最关键末尾要求：TAIL_REQUIREMENT_999`;
  const longLatestItems = [
    { type: 'userMessage', role: 'user', text: '原始任务：优化导入速度' },
    { type: 'userMessage', role: 'user', text: longLatest },
  ];
  assert.match(makeRelayCard(longLatestItems, []).latestRequest, /TAIL_REQUIREMENT_999/);
  assert.match(makeForkSummary(longLatestItems, [], 4000), /TAIL_REQUIREMENT_999/);

  // Long conversation fork must still retain original goal, active constraints, and the newest message within 4000 chars.
  const longForkItems = [...items];
  for (let i = 0; i < 12; i++) {
    longForkItems.push({ type: 'agentMessage', role: 'assistant', text: `第${i}轮详细分析 ` + '段'.repeat(550) });
  }
  longForkItems.push({ type: 'userMessage', role: 'user', text: '最新一条关键要求：必须保留导出 CSV 顺序与表头。token=SUPER_SECRET_KEY' });
  const fork = makeForkSummary(longForkItems, ['SUPER_SECRET_KEY'], 4000);
  assert.ok(fork.length <= 4000);
  assert.match(fork, /原始任务：重构结算对账引擎/);
  assert.match(fork, /必须8：输出结构化错误码/);
  assert.match(fork, /最新一条关键要求：必须保留导出 CSV 顺序与表头/);
  assert.ok(!fork.includes('SUPER_SECRET_KEY'));
});

test('foundation 4: unified reasoning effort rules allow undeclared relay efforts for background dispatch and block declared unsupported efforts', async t => {
  const undeclared = { id: 'gpt-6.3-astra', reasoningDeclared: false, supportedReasoningEfforts: [] };
  const declared = {
    id: 'gpt-6.3-astra',
    reasoningDeclared: true,
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }, { reasoningEffort: 'persistent' }],
  };
  assert.equal(resolveReasoningEffort(undeclared, 'xhigh', { allowUndeclared: true }).effort, 'xhigh');
  assert.equal(resolveReasoningEffort(declared, 'xhigh', { allowUndeclared: true }).allowed, false);
  assert.equal(resolveReasoningEffort(declared, 'persistent', { allowUndeclared: false }).effort, 'persistent');
  assert.equal(reasoningBands(['low', 'high', 'persistent']).at(-1).effort, 'persistent');

  // End-to-end background dispatch with an undeclared relay catalog must succeed and pass effort through.
  const { host, settings } = await testHost(t);
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  const record = host.store.selected;
  const project = host.store.listProjectsView()[0];
  host.store.index.projects[project.id].workspaceConfirmed = true;
  await host.store.save();

  // Seed relay catalog with model that does NOT declare supported_reasoning_efforts.
  host.relayLookups.set(host.modelService.currentRelayScope(record), {
    result: {
      status: 'ready',
      models: [{ id: settings.model, model: settings.model, displayName: settings.model, reasoningDeclared: false, supportedReasoningEfforts: [] }],
    },
  });

  const sentEfforts = [];
  const origReq = host.rpc.request.bind(host.rpc);
  host.rpc.request = (method, params) => {
    if (method === 'turn/start') sentEfforts.push(params.effort ?? null);
    return origReq(method, params);
  };

  const dispatched = await host.background.dispatch({
    projectPath: project.path,
    prompt: 'check undeclared effort',
    model: settings.model,
    reasoningEffort: 'xhigh',
    permission: 'read-only',
  });
  assert.ok(dispatched.threadId);
  assert.deepEqual(sentEfforts, ['xhigh']);

  // Foreground global effort must reject explicitly declared unsupported efforts rather than silently downgrading.
  host.relayLookups.set(host.modelService.currentRelayScope(record), {
    result: {
      status: 'ready',
      models: [{
        id: settings.model,
        model: settings.model,
        displayName: settings.model,
        reasoningDeclared: true,
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }],
      }],
    },
  });
  await host.invoke('conversationDefaults', { profileId: record.id, effort: 'xhigh' });
  const { activeThread: fgThread } = await host.invoke('newThread');
  await assert.rejects(
    host.invoke('send', { threadId: fgThread, text: 'should reject unsupported global effort', requestId: randomUUID() }),
    /不支持所选推理档位/,
  );
});

test('foundation 5: wake signal file triggers focus fallback, consumes post-start signal, and purges stale signal', async t => {
  const dir = await testDirectory(t);
  const startMs = Date.now();
  // Stale signal older than process start must be silently purged without firing.
  await fs.writeFile(path.join(dir, WAKE_SIGNAL_FILE), `${startMs - 5000}:111\n`, 'utf8');
  let wakes = 0;
  const watcher = watchWakeSignal(dir, () => { wakes++; }, { debounceMs: 30, minTimestampMs: startMs });
  t.after(() => watcher.close());
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(wakes, 0);
  await assert.rejects(fs.stat(path.join(dir, WAKE_SIGNAL_FILE)));

  // Live signal after watcher attaches fires and cleans up.
  assert.equal(sendWakeSignal(dir), true);
  await waitFor(() => wakes === 1, 2000);
  await assert.rejects(fs.stat(path.join(dir, WAKE_SIGNAL_FILE)));
  watcher.close();

  // Signal written after process start but BEFORE watchWakeSignal attaches must be consumed and trigger focus.
  let earlyWakes = 0;
  await fs.writeFile(path.join(dir, WAKE_SIGNAL_FILE), `${startMs + 10}:222\n`, 'utf8');
  const watcher2 = watchWakeSignal(dir, () => { earlyWakes++; }, { debounceMs: 30, minTimestampMs: startMs });
  t.after(() => watcher2.close());
  await waitFor(() => earlyWakes === 1, 2000);
  await assert.rejects(fs.stat(path.join(dir, WAKE_SIGNAL_FILE)));
});

test('foundation 6: simultaneous writable turns in the same directory allow only one starter', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  await host.turnCoordinator.setWriteConcurrency({ setting: 2 });
  const project = host.store.listProjectsView()[0];
  host.store.index.projects[project.id].workspaceConfirmed = true;
  await host.store.save();

  const first = await host.invoke('newThread');
  const threadA = first.activeThread;
  const second = await host.invoke('newThread');
  const threadB = second.activeThread;

  const startedThreads = [];
  const origReq = host.rpc.request.bind(host.rpc);
  host.rpc.request = (method, params) => {
    if (method === 'turn/start') {
      startedThreads.push(params.threadId);
      return Promise.resolve({ turn: { id: `turn-${startedThreads.length}`, status: 'inProgress', items: [] } });
    }
    return origReq(method, params);
  };

  // Race a foreground writable send on threadB against a simultaneous background writable dispatch in the exact same directory.
  const results = await Promise.allSettled([
    host.invoke('send', { threadId: threadB, text: 'write B foreground', requestId: randomUUID() }),
    host.background.dispatch({ projectPath: project.path, prompt: 'write same dir background', permission: 'project' }),
  ]);

  const fulfilled = results.filter(r => r.status === 'fulfilled');
  const rejected = results.filter(r => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, 'WORKSPACE_BUSY');
  assert.equal(startedThreads.length, 1);

  // Also verify switching foreground to threadA while threadB is writing in the same directory is blocked with WORKSPACE_BUSY.
  await host.invoke('resumeThread', { threadId: threadA });
  await assert.rejects(
    host.invoke('send', { threadId: threadA, text: 'write A foreground', requestId: randomUUID() }),
    err => err.code === 'WORKSPACE_BUSY',
  );
  assert.equal(startedThreads.length, 1);
});
