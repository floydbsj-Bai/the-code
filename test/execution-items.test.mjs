import test from 'node:test';
import assert from 'node:assert/strict';
import { EXECUTION_LIMITS, executionItemKey, projectExecutionItem, reduceExecutionNotification, finishExecutionTurn, hydrateExecutionItems } from '../src/execution-items.mjs';

const command = (overrides = {}) => ({ id: 'cmd', type: 'commandExecution', command: 'node 检查.mjs', cwd: 'C:\\项目', processId: null, source: 'agent', commandActions: [], status: 'inProgress', aggregatedOutput: null, exitCode: null, durationMs: null, ...overrides });
const patch = (diff = '@@ -1 +1 @@\n-old\n+new') => [{ path: 'C:\\项目\\文件.txt', kind: { type: 'update', move_path: 'C:\\项目\\新文件.txt' }, diff }];
const event = (items, method, params) => reduceExecutionNotification(items, method, { threadId: 'thread', turnId: 'turn', ...params });

test('early command deltas retain the command type and metadata through start, completion and delayed events', () => {
  let items = event([], 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: '中文输出\n' });
  assert.equal(items[0].type, 'commandExecution');
  assert.equal(items[0].role, 'activity');
  items = event(items, 'item/started', { item: command({ processId: 'pty-7' }) });
  assert.equal(items[0].output, '中文输出\n');
  assert.equal(items[0].cwd, 'C:\\项目');
  assert.equal(items[0].command, 'node 检查.mjs');
  items = event(items, 'item/completed', { item: command({ aggregatedOutput: null, status: 'completed', exitCode: 0, durationMs: 123 }) });
  assert.equal(items[0].output, '中文输出\n');
  assert.equal(items[0].processId, 'pty-7');
  assert.equal(items[0].durationMs, 123);
  assert.equal(items[0].exitCode, 0);
  const completed = structuredClone(items);
  items = event(items, 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'late' });
  items = event(items, 'item/started', { item: command() });
  assert.deepEqual(structuredClone(items), completed);
  assert.equal(items.length, 1);
});

test('completed output is an authoritative snapshot, including an explicitly empty output', () => {
  let items = event([], 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'partial' });
  items = event(items, 'item/completed', { item: command({ aggregatedOutput: 'final output', status: 'failed', exitCode: 1 }) });
  assert.equal(items[0].output, 'final output');
  assert.equal(items[0].status, 'failed');
  items = event([], 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'partial' });
  items = event(items, 'item/completed', { item: command({ aggregatedOutput: '', status: 'completed' }) });
  assert.equal(items[0].output, '');
});

test('an interrupted turn ends unfinished command and patch cards in live and cold history without inventing success', () => {
  let items = event([], 'item/started', { item: command({ aggregatedOutput: 'LONG_READY\n' }) });
  items = event(items, 'item/started', { item: { id: 'pending-patch', type: 'fileChange', status: 'inProgress', changes: patch() } });
  items = event(items, 'item/completed', { item: command({ id: 'done', status: 'completed', exitCode: 0 }) });
  const stopped = finishExecutionTurn(items, { id: 'turn', status: 'interrupted', items: [] });
  assert.equal(stopped.find(i => i.id === 'cmd').status, 'interrupted');
  assert.equal(stopped.find(i => i.id === 'cmd').output, 'LONG_READY\n');
  assert.equal(stopped.find(i => i.id === 'cmd').exitCode, null);
  assert.equal(stopped.find(i => i.id === 'pending-patch').status, 'interrupted');
  assert.equal(stopped.find(i => i.id === 'done').status, 'completed');
  assert.deepEqual(structuredClone(event(stopped, 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'late' })), structuredClone(stopped));
  const cold = hydrateExecutionItems({ id: 'thread', turns: [{ id: 'turn', status: 'interrupted', items: [command({ aggregatedOutput: 'LONG_READY\n' }), { id: 'pending-patch', type: 'fileChange', status: 'inProgress', changes: patch() }] }] });
  assert.equal(cold[0].status, 'interrupted');
  assert.equal(cold[1].status, 'interrupted');
  assert.equal(cold[0].exitCode, null);
});

test('a late start merges overlapping stream snapshots without duplicating output or reopening completion', () => {
  let items = event([], 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'world\n' });
  items = event(items, 'item/started', { item: command({ aggregatedOutput: 'hello world\n' }) });
  assert.equal(items[0].output, 'hello world\n');
  items = event([], 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'world\nnext' });
  items = event(items, 'item/started', { item: command({ aggregatedOutput: 'hello wor' }) });
  assert.equal(items[0].output, 'hello world\nnext');
  items = event(items, 'item/completed', { item: command({ status: 'completed', aggregatedOutput: 'final', exitCode: 0 }) });
  const stale = { id: 'thread', turns: [{ id: 'turn', status: 'inProgress', items: [command({ aggregatedOutput: 'hello' })] }] };
  assert.equal(hydrateExecutionItems(stale, items)[0].status, 'completed');
  const staleDone = { id: 'thread', turns: [{ id: 'turn', status: 'completed', items: [command({ status: 'completed', aggregatedOutput: 'older' })] }] };
  assert.equal(hydrateExecutionItems(staleDone, items, new Set([executionItemKey({ turnId: 'turn', id: 'cmd' })]))[0].output, 'final');
});

test('file patch updates preserve full schema kinds, rename paths and diffs before the start event', () => {
  let items = event([], 'item/fileChange/patchUpdated', { itemId: 'patch', changes: patch() });
  items = event(items, 'item/started', { item: { id: 'patch', type: 'fileChange', changes: [], status: 'inProgress' } });
  assert.deepEqual(items[0].changes, patch());
  const finalPatch = patch('@@ -1 +1 @@\n-old\n+最新内容');
  items = event(items, 'item/fileChange/patchUpdated', { itemId: 'patch', changes: finalPatch });
  items = event(items, 'item/completed', { item: { id: 'patch', type: 'fileChange', changes: finalPatch, status: 'completed' } });
  items = event(items, 'item/fileChange/patchUpdated', { itemId: 'patch', changes: patch('stale') });
  assert.deepEqual(items[0].changes, finalPatch);
  assert.equal(items[0].status, 'completed');
  assert.equal(items.length, 1);
});

test('plan completion can replace experimental streamed text and turn-level updates use stable snapshot items', () => {
  let items = event([], 'item/plan/delta', { itemId: 'plan', delta: 'tentative plan' });
  items = event(items, 'item/completed', { item: { id: 'plan', type: 'plan', text: '最终计划' } });
  assert.equal(items[0].text, '最终计划');
  items = event(items, 'turn/diff/updated', { diff: 'first diff' });
  items = event(items, 'turn/diff/updated', { diff: 'latest diff' });
  items = event(items, 'turn/plan/updated', { explanation: '先检查', plan: [{ step: '检查文件', status: 'inProgress' }] });
  items = event(items, 'turn/plan/updated', { explanation: null, plan: [{ step: '检查文件', status: 'completed' }] });
  assert.equal(items.length, 3);
  assert.equal(items.find(i => i.id === 'turn:turn:diff').output, 'latest diff');
  assert.deepEqual(items.find(i => i.id === 'turn:turn:plan').plan, [{ step: '检查文件', status: 'completed' }]);
  assert.equal(items.find(i => i.id === 'turn:turn:plan').explanation, null);
  items = finishExecutionTurn(items, { id: 'turn', status: 'completed', items: [] });
  assert.equal(items.find(i => i.type === 'turnPlan').status, 'completed');
  assert.equal(items.find(i => i.type === 'turnDiff').status, 'completed');
});

test('reasoning summaries use protocol indices and a completed snapshot replaces temporary summaries', () => {
  let items = event([], 'item/reasoning/summaryTextDelta', { itemId: 'r', delta: '第二段', summaryIndex: 1 });
  items = event(items, 'item/reasoning/summaryTextDelta', { itemId: 'r', delta: '第一段', summaryIndex: 0 });
  items = event(items, 'item/started', { item: { id: 'r', type: 'reasoning', summary: [], content: [] } });
  assert.equal(items[0].type, 'reasoning');
  assert.equal(items[0].text, '第一段\n第二段');
  items = event(items, 'item/completed', { item: { id: 'r', type: 'reasoning', summary: ['最终摘要'], content: ['not a summary'] } });
  assert.equal(items[0].text, '最终摘要');
  items = event(items, 'item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'late', summaryIndex: 0 });
  assert.equal(items[0].text, '最终摘要');
});

test('resume preserves streamed metadata and same-runtime turn summaries without fabricating cold history', () => {
  let previous = event([], 'item/started', { item: command({ processId: 'pty-9' }) });
  previous = event(previous, 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'already observed\nnewer' });
  previous = event(previous, 'turn/diff/updated', { diff: 'known diff' });
  previous = event(previous, 'turn/plan/updated', { plan: [{ step: '检查', status: 'inProgress' }], explanation: 'known explanation' });
  const thread = { id: 'thread', turns: [{ id: 'turn', status: 'inProgress', items: [command({ aggregatedOutput: 'already observed' })] }] };
  const resumed = hydrateExecutionItems(thread, previous, new Set([executionItemKey({ turnId: 'turn', id: 'cmd' })]));
  assert.equal(resumed[0].output, 'already observed\nnewer');
  assert.equal(resumed[0].processId, 'pty-9');
  assert.equal(resumed.find(i => i.type === 'turnDiff').output, 'known diff');
  assert.equal(hydrateExecutionItems(thread).length, 1);
  const completed = hydrateExecutionItems({ id: 'thread', turns: [{ id: 'turn', status: 'completed', items: [command({ aggregatedOutput: 'complete', status: 'completed', exitCode: 0, durationMs: 20 })] }] }, resumed);
  assert.equal(completed[0].output, 'complete');
  assert.equal(completed[0].durationMs, 20);
  assert.equal(completed.find(i => i.type === 'turnPlan').status, 'completed');
  assert.deepEqual(hydrateExecutionItems({ id: 'thread', turns: [] }, resumed), []);
});

test('restore full file changes and handle unknown or malformed protocol items as bounded safe summaries', () => {
  const restored = hydrateExecutionItems({ id: 'thread', turns: [{ id: 'turn', status: 'completed', items: [{ id: 'patch', type: 'fileChange', status: 'completed', changes: patch() }] }] });
  assert.deepEqual(restored[0].changes, patch());
  const unknown = projectExecutionItem({ id: 'unknown', type: 'futureTool', arguments: { password: 'must not appear' }, output: '<script>unsafe</script>', tool: '查询', status: 'completed' });
  assert.equal(unknown.text, 'futureTool · 查询');
  assert.ok(!JSON.stringify(unknown).includes('must not appear'));
  assert.ok(!JSON.stringify(unknown).includes('<script>'));
  assert.equal(projectExecutionItem(null), null);
  assert.equal(projectExecutionItem({ type: 'commandExecution' }), null);
  assert.equal(event([], 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: {} }).length, 0);
  assert.equal(event([], 'item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex: -1, delta: 'bad' }).length, 0);
});

test('all streaming, history, patch and plan paths obey explicit bounds and mark clipped content', () => {
  const huge = 'x'.repeat(EXECUTION_LIMITS.output + 5);
  let items = event([], 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: huge + '终' });
  assert.equal(items[0].output.length, EXECUTION_LIMITS.output);
  assert.ok(items[0].output.endsWith('终'));
  assert.equal(items[0].truncated.output, true);
  const files = Array.from({ length: EXECUTION_LIMITS.changes + 3 }, (_, index) => ({ path: String(index), kind: { type: 'add' }, diff: 'd'.repeat(3000) }));
  items = event(items, 'item/fileChange/patchUpdated', { itemId: 'patch', changes: files });
  assert.equal(items.at(-1).changes.length, EXECUTION_LIMITS.changes);
  assert.equal(items.at(-1).changes.reduce((total, file) => total + file.diff.length, 0), EXECUTION_LIMITS.diff);
  assert.deepEqual(items.at(-1).truncated, { diff: true, changes: true });
  items = event(items, 'turn/plan/updated', { plan: Array.from({ length: 101 }, () => ({ step: 'step', status: 'pending' })) });
  assert.equal(items.at(-1).plan.length, EXECUTION_LIMITS.plan);
  assert.equal(items.at(-1).truncated.plan, true);
  for (let i = 0; i < 505; i++) items = event(items, 'item/agentMessage/delta', { itemId: `message-${i}`, delta: 'x' });
  assert.equal(items.length, EXECUTION_LIMITS.items);
  assert.equal(items[0].id, 'message-5');
});
