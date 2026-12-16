// Protocol fixture only. It does not call a model or execute tools.
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
const approvals = new Map();
const file = path.join(process.env.CODEX_HOME, 'fixture-threads.json');
const threads = new Map(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []);
let runs = [...threads.values()].reduce((count, thread) => count + thread.turns.length, 0);
const loaded = new Set();
const persist = () => fs.writeFileSync(file, JSON.stringify([...threads]));
const output = value => process.stdout.write(JSON.stringify(value) + '\n');
const notice = (method, params) => output({ method, params });
const fixtureModel = (model, efforts, inputModalities = ['text']) => ({
  id: model, model, displayName: `Fixture ${model}`, description: 'Deterministic protocol metadata only; no relay capability verification.',
  upgrade: null, upgradeInfo: null, availabilityNux: null, modelSpecialty: null, hidden: false,
  supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort, description: `Fixture ${reasoningEffort}` })),
  defaultReasoningEffort: efforts.includes('medium') ? 'medium' : efforts[0], inputModalities,
  supportsPersonality: false, multiAgentVersion: null, additionalSpeedTiers: [], serviceTiers: [],
  defaultServiceTier: null, availableAccessPrograms: null, isDefault: model === 'fixture-model',
});
const fixtureModels = [
  fixtureModel('fixture-model', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'], ['text', 'image']),
  fixtureModel('fixture-limited', ['low', 'medium']),
];
// These records are literal protocol data. None of the displayed commands,
// patches, URLs, or HTML are executed, fetched, or written to the workspace.
const demoChanges = [
  {
    path: 'src/欢迎 页面.md', kind: { type: 'add' },
    diff: 'diff --git a/src/欢迎 页面.md b/src/欢迎 页面.md\nnew file mode 100644\n--- /dev/null\n+++ b/src/欢迎 页面.md\n@@ -0,0 +1,3 @@\n+# 欢迎\n+\n+这是一份协议夹具。\n',
  },
  {
    path: '配置/模型 设置.json', kind: { type: 'update', move_path: null },
    diff: 'diff --git a/配置/模型 设置.json b/配置/模型 设置.json\n--- a/配置/模型 设置.json\n+++ b/配置/模型 设置.json\n@@ -1,3 +1,3 @@\n {\n-  "theme": "paper"\n+  "theme": "familiar"\n }\n',
  },
  {
    path: '文档/旧 名称.md', kind: { type: 'update', move_path: '文档/新 名称.md' },
    diff: 'diff --git a/文档/旧 名称.md b/文档/新 名称.md\nsimilarity index 75%\nrename from 文档/旧 名称.md\nrename to 文档/新 名称.md\n--- a/文档/旧 名称.md\n+++ b/文档/新 名称.md\n@@ -1,2 +1,2 @@\n # 说明\n-旧的正文\n+新的正文\n',
  },
];
const demoMarkdown = [
  '# 执行结果预览', '',
  '**这是协议夹具，不是实际执行结果。**', '',
  '- 新增中文文件', '- 修改含空格的路径', '- 重命名文档', '',
  '| 检查 | 结果 |', '| --- | --- |', '| 主要命令 | 通过 |', '| 失败示例 | 退出码 1 |', '',
  '```javascript', 'const greeting = "你好，世界";', 'console.log(greeting);', '```', '',
  '[安全链接](https://example.com/docs?q=中文&view=summary)', '',
  '![外部图片只显示占位](https://images.example.invalid/never-load.png)', '',
  '<script>globalThis.fixtureInjected = true</script>',
  '<img src="https://images.example.invalid/never-load-raw.png" onerror="alert(1)">',
].join('\n');
function itemNotice(method, threadId, turn, item) {
  notice(method, { threadId, turnId: turn.id, item });
}
function addItem(threadId, turn, item) {
  turn.items.push(item); persist(); itemNotice('item/started', threadId, turn, item); return item;
}
function planNotice(threadId, turn, running = false) {
  turn.fixturePlan = {
    explanation: '协议夹具：演示计划、命令、补丁和结果状态，不会执行工具。',
    plan: [
      { step: '读取项目与整理需求', status: 'completed' },
      { step: '执行检查并审阅修改', status: running ? 'inProgress' : 'completed' },
      { step: '核对结果与恢复状态', status: running ? 'pending' : 'completed' },
    ],
  };
  persist(); notice('turn/plan/updated', { threadId, turnId: turn.id, ...turn.fixturePlan });
}
function executionDemo(threadId, turn, cwd, running) {
  planNotice(threadId, turn, true);
  const command = addItem(threadId, turn, {
    type: 'commandExecution', id: `command-${runs}`, command: 'node --test "test/中文 用例.test.mjs"',
    cwd, status: 'inProgress', processId: 'fixture-process-only', exitCode: null, durationMs: null, aggregatedOutput: '',
  });
  const emitOutput = delta => {
    if (turn.status !== 'inProgress') return;
    command.aggregatedOutput += delta; persist();
    notice('item/commandExecution/outputDelta', { threadId, turnId: turn.id, itemId: command.id, delta });
  };
  emitOutput('TAP version 13\n# 协议夹具：没有真实命令执行\n');
  if (running) { emitOutput('等待停止；重开会话时应保留此输出。\n'); return; }
  setTimeout(() => emitOutput('ok 1 - 中文路径与界面状态\n'), 20);
  setTimeout(() => {
    if (turn.status !== 'inProgress') return;
    Object.assign(command, { status: 'completed', exitCode: 0, durationMs: 1250 });
    persist(); itemNotice('item/completed', threadId, turn, command);
    const failure = addItem(threadId, turn, {
      type: 'commandExecution', id: `command-failed-${runs}`, command: 'node "scripts/失败 示例.mjs"', cwd,
      status: 'inProgress', processId: null, exitCode: null, durationMs: null, aggregatedOutput: '',
    });
    failure.aggregatedOutput = 'Error: 这是预期的失败示例，未执行任何脚本。\n';
    notice('item/commandExecution/outputDelta', { threadId, turnId: turn.id, itemId: failure.id, delta: failure.aggregatedOutput });
    Object.assign(failure, { status: 'completed', exitCode: 1, durationMs: 82 });
    persist(); itemNotice('item/completed', threadId, turn, failure);
  }, 45);
  setTimeout(() => {
    if (turn.status !== 'inProgress') return;
    const change = addItem(threadId, turn, { type: 'fileChange', id: `files-${runs}`, status: 'inProgress', changes: demoChanges });
    change.status = 'completed'; persist(); itemNotice('item/completed', threadId, turn, change);
    turn.fixtureDiff = demoChanges.map(change => change.diff).join('\n'); persist();
    notice('turn/diff/updated', { threadId, turnId: turn.id, diff: turn.fixtureDiff });
  }, 70);
  setTimeout(() => {
    if (turn.status !== 'inProgress') return;
    planNotice(threadId, turn);
    const answer = addItem(threadId, turn, { type: 'agentMessage', id: `agent-${runs}`, text: '', phase: 'final_answer' });
    const boundary = demoMarkdown.indexOf('```javascript') + 20;
    for (const delta of [demoMarkdown.slice(0, boundary), demoMarkdown.slice(boundary)]) {
      answer.text += delta;
      notice('item/agentMessage/delta', { threadId, turnId: turn.id, itemId: answer.id, delta });
    }
    persist(); itemNotice('item/completed', threadId, turn, answer);
    turn.status = 'completed'; persist(); notice('turn/completed', { threadId, turn });
  }, 95);
}
function finish(threadId, turn, text) {
  const item = { type: 'agentMessage', id: `agent-${runs}`, text: '', phase: 'final_answer' };
  notice('item/started', { threadId, turnId: turn.id, item });
  const line = Buffer.from(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId, turnId: turn.id, itemId: item.id, delta: `夹具中文答复 ${runs}` } }) + '\n');
  const cut = line.indexOf(Buffer.from('中文')) + 1;
  process.stdout.write(line.subarray(0, cut)); process.stdout.write(line.subarray(cut));
  item.text = text ?? `夹具中文答复 ${runs}`;
  notice('item/completed', { threadId, turnId: turn.id, item });
  turn.status = 'completed'; turn.items.push(item);
  persist();
  notice('turn/completed', { threadId, turn });
}
createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  const m = JSON.parse(line);
  if (approvals.has(m.id) && !m.method) {
    const { threadId, turn, fileItem } = approvals.get(m.id); approvals.delete(m.id);
    if (fileItem) { fileItem.status = m.result?.decision === 'accept' ? 'completed' : 'declined'; persist(); itemNotice('item/completed', threadId, turn, fileItem); }
    finish(threadId, turn, m.result?.decision === 'accept' ? '夹具：本次审批已允许' : '夹具：本次审批已拒绝'); return;
  }
  const result = value => output({ id: m.id, result: value });
  const p = m.params ?? {};
  switch (m.method) {
    case 'initialize': result({ userAgent: 'explicit-test-fixture' }); break;
    case 'initialized': break;
    case 'skills/list': result({ data: [{ cwd: p.cwds?.[0], skills: [], errors: [] }] }); break;
    case 'mcpServerStatus/list': result({ data: [], nextCursor: null }); break;
    case 'model/list': result({ data: fixtureModels, nextCursor: null }); break;
    case 'thread/start': {
      const thread = { id: `fixture-thread-${threads.size + 1}`, modelProvider: p.modelProvider, model: p.model, turns: [], cwd: p.cwd, developerInstructions: p.developerInstructions };
      loaded.add(thread.id); threads.set(thread.id, thread); persist(); result({ thread }); break;
    }
    case 'thread/resume': case 'thread/read': {
      if (!threads.has(p.threadId)) output({ id: m.id, error: { code: -1, message: 'fixture thread missing' } });
      else {
        const thread = threads.get(p.threadId);
        // Like upstream, rejoining a loaded thread ignores developerInstructions.
        if (m.method === 'thread/resume' && !loaded.has(thread.id)) { thread.developerInstructions = p.developerInstructions; loaded.add(thread.id); persist(); }
        result({ thread });
      } break;
    }
    case 'turn/start': {
      runs++;
      const text = p.input.find(item => item.type === 'text')?.text ?? '';
      if (text === 'exit-during-turn') { process.exit(7); break; }
      const thread = threads.get(p.threadId);
      const user = { type: 'userMessage', id: `user-${runs}`, clientId: p.clientUserMessageId, content: p.input };
      const turn = { id: `turn-${runs}`, status: 'inProgress', items: [user] };
      if (text === 'accepted-before-response-loss') {
        turn.status = 'completed';
        turn.items.push({ type: 'agentMessage', id: `agent-${runs}`, text: '夹具：任务已接受，响应丢失，不应再发一次。' });
        thread.turns.push(turn); persist(); process.exit(7); break;
      }
      thread.turns.push(turn); result({ turn });
      notice('turn/started', { threadId: thread.id, turn });
      notice('item/completed', { threadId: thread.id, turnId: turn.id, item: user });
      if (text === 'usage-demo') {
        notice('thread/tokenUsage/updated', { threadId: thread.id, turnId: turn.id, tokenUsage: { total: { totalTokens: 12450, inputTokens: 10200, cachedInputTokens: 3200, cacheWriteInputTokens: 0, outputTokens: 2250, reasoningOutputTokens: 800 }, last: { totalTokens: 1500, inputTokens: 1200, cachedInputTokens: 200, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 100 }, modelContextWindow: 32000 } });
        setTimeout(() => finish(thread.id, turn, '协议夹具：用量由固定数据提供，不代表任何服务的真实费用。'), 25);
      } else if (text === 'auth-error' || text === 'quota-error' || text === 'stream-error' || text === 'background-rate-limit') {
        const error = text === 'auth-error' ? { message: 'HTTP 401: fixture credential rejected', codexErrorInfo: 'unauthorized' }
          : text === 'quota-error' ? { message: 'insufficient_quota: fixture limit', codexErrorInfo: 'usageLimitExceeded' }
          : text === 'background-rate-limit' ? { message: 'HTTP 429: fixture rate limit', codexErrorInfo: 'usageLimitExceeded' }
          : { message: 'fixture stream disconnected', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } };
        setTimeout(() => { turn.status = 'failed'; turn.error = error; persist(); notice('error', { threadId: thread.id, turnId: turn.id, error, willRetry: false }); notice('turn/completed', { threadId: thread.id, turn }); }, text === 'background-rate-limit' ? 1500 : 25);
      } else if (text === 'batch213-gateway') {
        const attempts = thread.turns.filter(entry => entry.items.some(item =>
          item.type === 'userMessage' && item.content.some(part => part.text === text))).length;
        const compacted = thread.turns.some(entry => entry.items.some(item => item.type === 'contextCompaction'));
        const error = attempts === 1 ? { message: '504 Gateway Timeout (cf-ray: fixture)' } : { message: 'HTTP 502 Bad Gateway' };
        setTimeout(() => {
          if (attempts > 2 && compacted) finish(thread.id, turn, '夹具：重试成功且上下文已压缩');
          else {
            turn.status = 'failed'; turn.error = error; persist();
            notice('turn/completed', { threadId: thread.id, turn });
          }
        }, 50);
      } else if (text === 'batch213-many-files') {
        const changes = Array.from({ length: 12 }, (_, index) => ({
          path: path.join(thread.cwd, `batch213-file-${index}.txt`),
          kind: { type: 'update' },
          diff: '@@ -1 +1 @@\n-before\n+after',
        }));
        addItem(thread.id, turn, { type: 'fileChange', id: `batch213-files-${runs}`, status: 'completed', changes });
        setTimeout(() => finish(thread.id, turn), 25);
      } else if (text === 'approval') {
        approvals.set(9000, { threadId: thread.id, turn });
        output({ id: 9000, method: 'item/commandExecution/requestApproval', params: { threadId: thread.id, turnId: turn.id, command: 'fixture-no-execution', cwd: p.cwd, reason: '明确标注的协议测试，无真实工具执行' } });
      } else if (text === 'file-approval') {
        const fileItem = addItem(thread.id, turn, { type: 'fileChange', id: `file-approval-${runs}`, status: 'inProgress', changes: demoChanges });
        approvals.set(9002, { threadId: thread.id, turn, fileItem });
        output({ id: 9002, method: 'item/fileChange/requestApproval', params: { threadId: thread.id, turnId: turn.id, itemId: fileItem.id, reason: '协议夹具：仅演示文件审批，不修改文件。', grantRoot: thread.cwd } });
      } else if (text === 'unsupported-request') {
        approvals.set(9001, { threadId: thread.id, turn });
        output({ id: 9001, method: 'account/login/start', params: { threadId: thread.id } });
      } else if (text === 'execution-demo' || text === 'execution-running') {
        executionDemo(thread.id, turn, thread.cwd ?? p.cwd, text === 'execution-running');
      } else if (text === 'wait-for-stop') {
        // Remain running until the test sends turn/interrupt.
      } else setTimeout(() => finish(thread.id, turn, text === 'inspect-context' ? thread.developerInstructions : undefined), 25);
      break;
    }
    case 'turn/interrupt': {
      const thread = threads.get(p.threadId); const turn = thread.turns.find(t => t.id === p.turnId);
      result({}); turn.status = 'interrupted';
      for (const item of turn.items) {
        if (item.status === 'inProgress') { item.status = 'interrupted'; itemNotice('item/completed', p.threadId, turn, item); }
      }
      persist(); notice('turn/completed', { threadId: p.threadId, turn }); break;
    }
    case 'turn/steer': {
      const thread = threads.get(p.threadId);
      const turn = thread?.turns.findLast(turn => turn.status === 'inProgress');
      if (!turn || turn.id !== p.expectedTurnId || turn.items.some(item => item.type === 'contextCompaction')) {
        output({ id: m.id, error: { code: -32600, message: 'fixture active turn does not match expectedTurnId' } }); break;
      }
      const item = { type: 'userMessage', id: `steer-${turn.id}-${turn.items.length}`, clientId: p.clientUserMessageId, content: p.input };
      turn.items.push(item); persist();
      result({ turnId: turn.id });
      itemNotice('item/completed', thread.id, turn, item);
      break;
    }
    case 'thread/compact/start': {
      const thread = threads.get(p.threadId);
      if (!thread || thread.turns.some(turn => turn.status === 'inProgress')) {
        output({ id: m.id, error: { code: -32600, message: 'fixture compaction requires an idle owned thread' } }); break;
      }
      runs++;
      const item = { type: 'contextCompaction', id: `compact-item-${runs}` };
      const turn = { id: `compact-turn-${runs}`, status: 'inProgress', items: [item] };
      thread.turns.push(turn); persist();
      notice('turn/started', { threadId: thread.id, turn });
      itemNotice('item/started', thread.id, turn, item);
      result({});
      setTimeout(() => {
        if (turn.status !== 'inProgress') return;
        itemNotice('item/completed', thread.id, turn, item);
        turn.status = 'completed'; persist(); notice('turn/completed', { threadId: thread.id, turn });
      }, 25);
      break;
    }
    default: output({ id: m.id, error: { code: -32601, message: 'unsupported in fixture' } });
  }
});
