import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { AgentHost } from '../src/agent-host.mjs';
import { AppServerRpc } from '../src/rpc.mjs';
import { optionalJson, writeJson } from '../src/profile-store.mjs';
import { WorkspaceTerminal } from '../src/workspace-terminal.mjs';
import { Automations } from '../src/automations.mjs';
import { reduceExecutionNotification } from '../src/execution-items.mjs';
import { LOG_FILE_BYTES, TRUNCATED } from '../src/resource-guard.mjs';
import { createDiagnosticsLog } from '../desktop/diagnostics-log.mjs';
import { testDirectory, testHost, waitFor } from './helpers.mjs';

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
}

test('2.14 Windows 托管失败后可重试，强杀宿主只清理 Job 内子孙', { skip: process.platform !== 'win32', timeout: 35_000 }, async t => {
  let host, managed = [], externalPid, output = '', diagnostic = '';
  t.after(async () => {
    host?.kill('SIGKILL');
    for (const pid of [...managed, externalPid].filter(Boolean)) if (alive(pid)) process.kill(pid, 'SIGKILL');
    if (externalPid) await waitFor(() => !alive(externalPid));
  });
  const root = await testDirectory(t);
  const externalCwd = await fs.realpath(await fs.mkdir(path.join(root, 'external 中文 & test'), { recursive: true }));
  const externalArgs = ['', 'two words', 'backslash\\"quote', 'trailing\\', '& ; $HOME 中文'];
  const guard = new URL('../src/process-guard.mjs', import.meta.url).href;
  const grandchild = 'setInterval(() => {}, 1000)';
  const childCode = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore', windowsHide: true });
    console.log(JSON.stringify([process.pid, child.pid]));
    setInterval(() => {}, 1000);
  `;
  host = spawn(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import path from 'node:path';
    import { ensureProcessGuard, spawnManaged, spawnExternalDetached } from ${JSON.stringify(guard)};
    const systemRoot = process.env.SystemRoot;
    process.env.SystemRoot = path.join(process.cwd(), 'missing-system-root');
    const failure = ensureProcessGuard();
    assert.equal(ensureProcessGuard(), failure);
    await assert.rejects(failure, /Windows 进程树托管失败/);
    if (systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = systemRoot;
    const child = await spawnManaged(process.execPath, ['-e', ${JSON.stringify(childCode)}], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    child.stdout.on('data', chunk => process.stdout.write(chunk));
    const cwd = ${JSON.stringify(externalCwd)};
    await assert.rejects(spawnExternalDetached(process.execPath, [], { cwd: path.join(cwd, 'missing') }), { code: 'ENOENT' });
    await assert.rejects(spawnExternalDetached('node.exe', [], { cwd }), TypeError);
    const pid = await spawnExternalDetached(process.execPath, ['-e',
      \`const fs = require('node:fs');
       fs.writeFileSync('starting.json', JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(1) }));
       fs.renameSync('starting.json', 'started.json');
       setInterval(() => {}, 1000);\`,
      '--', ...${JSON.stringify(externalArgs)}], { cwd, windowsHide: true });
    console.log(JSON.stringify({ pid }));
  `], { cwd: root, env: { ...process.env, TEMP: root, TMP: root }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  host.stderr.setEncoding('utf8').on('data', chunk => { diagnostic += chunk; });
  host.stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk;
    let newline;
    while ((newline = output.indexOf('\n')) !== -1) {
      const line = JSON.parse(output.slice(0, newline));
      output = output.slice(newline + 1);
      if (Array.isArray(line)) managed = line;
      else externalPid = line.pid;
    }
  });
  await waitFor(() => (managed.length && externalPid) || host.exitCode !== null, 25_000);
  assert.equal(managed.length, 2, diagnostic);
  assert.ok(externalPid, diagnostic);
  assert.ok(managed.every(alive) && alive(externalPid));
  const fixturePath = path.join(externalCwd, 'started.json');
  await waitFor(() => existsSync(fixturePath), 2000);
  assert.deepEqual(JSON.parse(await fs.readFile(fixturePath, 'utf8')), { cwd: externalCwd, args: externalArgs });
  const exited = once(host, 'exit');
  assert.equal(host.kill('SIGKILL'), true);
  await waitFor(() => managed.every(pid => !alive(pid)), 2000);
  await exited;
  assert.ok(alive(externalPid));
});

test('2.14 低水位拒绝建点和写任务并保留唯一恢复点，截断索引从上一代加载', async t => {
  let available = 1024 ** 3;
  const { host, settings, root } = await testHost(t, {
    diskBudget: { statfs: async directory => {
      assert.equal(directory, path.dirname(settings.workspacePath));
      return { bavail: available, bsize: 1 };
    } },
  });
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  await host.invoke('newThread');
  const { activeThread: threadId, currentProject } = host.state();
  const point = await host.projectSnapshots.create({ projectId: currentProject.id, root: settings.workspacePath });
  const manifest = await fs.readFile(path.join(host.projectSnapshots.root, point.id, 'manifest.json'));
  available = 512 * 1024 ** 2 - 1;
  await assert.rejects(host.projectSnapshots.create({ projectId: currentProject.id, root: settings.workspacePath }), { code: 'DISK_LOW_WATER' });
  let dispatched = 0;
  const request = host.rpc.request.bind(host.rpc);
  host.rpc.request = (method, params) => { if (method === 'turn/start') dispatched++; return request(method, params); };
  await assert.rejects(host.invoke('send', { threadId, requestId: randomUUID(), text: '低水位写入' }), /数据盘可用空间不足/);
  assert.equal(dispatched, 0);
  assert.deepEqual((await host.projectSnapshots.list(currentProject.id)).map(entry => entry.id), [point.id]);
  assert.deepEqual(await fs.readFile(path.join(host.projectSnapshots.root, point.id, 'manifest.json')), manifest);
  await host.close();
  const index = path.join(root, 'profiles.json');
  const previous = await optionalJson(index, null);
  await writeJson(index, previous);
  await fs.writeFile(index, '{"schema":');
  const orphan = path.join(root, `.thecode-json-${randomUUID()}.tmp`);
  await fs.writeFile(orphan, 'incomplete');
  const restarted = await new AgentHost({ runtimeRoot: root }).init();
  try {
    assert.equal(restarted.store.index.selected, previous.selected);
    assert.deepEqual(restarted.store.index.projects, previous.projects);
    await assert.rejects(fs.stat(orphan), { code: 'ENOENT' });
  } finally { await restarted.close(); }
});

test('2.14 宿主重启恢复会话，遗留 dispatched 命令零自动重放，自动核对并给出非阻塞提示后可直接发送', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  await host.invoke('connect');
  await host.invoke('newThread');
  const { activeThread: threadId } = host.state();
  const factory = host.transportFactory;
  await host.close();
  const file = path.join(root, 'intent-ledger.json');
  await writeJson(file, [{ threadId, turnId: 'crashed-turn', actionId: 'command-1', kind: 'command', state: 'dispatched', at: Date.now(), summary: 'discard-this-raw-command' }]);
  const restarted = await new AgentHost({ runtimeRoot: root, transportFactory: factory, engineVerifier: async () => {} }).init();
  try {
    await restarted.invoke('configure', settings);
    await restarted.invoke('connect');
    let executions = 0;
    const request = restarted.rpc.request.bind(restarted.rpc);
    restarted.rpc.request = (method, params) => { if (method === 'turn/start') executions++; return request(method, params); };
    await restarted.invoke('resumeThread', { threadId });
    assert.equal(executions, 0, 'stale dispatched command must never auto-replay on resume');
    const notice = restarted.state().recoveryNotice;
    assert.ok(notice, 'non-blocking recoveryNotice must be surfaced for interrupted write');
    assert.equal(notice.code, 'interrupted_write_reconciled');
    assert.doesNotMatch(JSON.stringify(notice), /discard-this-raw-command/);
    // P0-1: unconfirmed write lock MUST remain in intentReview until explicitly confirmed or superseded by a persisted send!
    const [pendingWrite] = restarted.state().intentReview;
    assert.ok(pendingWrite, 'unconfirmed write lock must NOT be silently cleared on resume');
    assert.equal(pendingWrite.state, 'needs_review');
    assert.equal(pendingWrite.summary, '一次命令执行');
    // Second resume must not downgrade interrupted_write_reconciled to interrupted_turn_reconciled.
    await restarted.invoke('resumeThread', { threadId });
    assert.equal(restarted.state().recoveryNotice?.code, 'interrupted_write_reconciled');
    assert.equal(restarted.state().intentReview.length, 1);
    const params = { threadId, requestId: randomUUID(), text: 'fresh request' };
    await restarted.invoke('send', params);
    assert.equal(executions, 1);
    assert.equal(restarted.state().recoveryNotice, null);
    assert.deepEqual(restarted.state().intentReview, [], 'old unconfirmed lock cleared only after new send succeeds');
  } finally { await restarted.close(); }
});

test('2.14 日志轮转、真实 ConPTY 与 RPC/执行流有界，低内存自动化延后', { timeout: 30_000 }, async t => {
  const root = await testDirectory(t);
  const file = path.join(root, 'main.log'), log = createDiagnosticsLog(file);
  await fs.writeFile(file + '.tmp', 'stale');
  const filler = 'x'.repeat(3900);
  for (let index = 0; index < 4300; index++) assert.equal(log.info('stress', filler), true);
  const names = (await fs.readdir(root)).filter(name => name.startsWith('main.log')).sort();
  assert.deepEqual(names, ['main.log', 'main.log.1', 'main.log.2']);
  for (const name of names) assert.ok((await fs.stat(path.join(root, name))).size <= LOG_FILE_BYTES);

  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough(), kill() {} });
  const rpc = new AppServerRpc(child);
  const method = 'item/commandExecution/outputDelta';
  let items = [], frames = 0;
  const turnId = 'turn', itemId = 'item';
  rpc.on('notification', message => {
    frames++;
    assert.ok(message.params.delta.length <= 200_000);
    items = reduceExecutionNotification(items, message.method, message.params);
  });
  for (const part of ['HEAD' + 'm'.repeat(5_000_000), 'n'.repeat(5_000_000) + 'TAIL']) {
    child.stdout.write(JSON.stringify({ method, params: { turnId, itemId, delta: part } }) + '\n');
  }
  assert.equal(frames, 2);
  assert.ok(items[0].output.length <= 200_000);
  assert.match(items[0].output, /^HEAD/);
  assert.match(items[0].output, /TAIL$/);
  assert.ok(items[0].output.includes(TRUNCATED));
  const closed = once(rpc, 'closed');
  child.stdout.write('x'.repeat(9 * 1024 ** 2));
  assert.match((await closed)[0], /消息上限/);

  if (process.platform === 'win32') {
    const terminal = new WorkspaceTerminal({ root, profileRoot: root });
    try {
      const { id } = await terminal.start({ cols: 160, rows: 30 });
      await waitFor(() => terminal.snapshot().output.includes('PS '), 8000);
      terminal.write({ id, data: "[Console]::WriteLine(('x'*130000)); [Console]::WriteLine(('END_'+'214'))\r" });
      await waitFor(() => terminal.snapshot().output.includes('END_214'), 8000);
      assert.ok(terminal.snapshot().output.length <= 100_000 && terminal.snapshot().offset > 0);
    } finally { await terminal.close(); }
  }

  let now = 0, free = 100, launches = 0;
  const automations = new Automations(root, {
    clock: () => now, memoryBudget: { free: () => free },
    launch: async () => { launches++; return { completion: Promise.resolve({ status: 'completed', summary: 'ok' }) }; },
    clean: String, onChange() {}, authorizeProject: async () => ({ id: 'project' }),
  });
  await automations.init();
  try {
    await automations.transact(next => { next.rules.push({ id: 'rule', name: '定时任务', enabled: true, nextRun: 1, schedule: { kind: 'interval', hours: 1 } }); });
    now = 1;
    await automations.tick();
    assert.equal(launches, 0);
    assert.match(automations.data.inbox[0].summary, /内存.*延后/);
    free = 1024 ** 3;
    now = 60_001;
    await automations.tick();
    assert.equal(launches, 1);
  } finally { await automations.close(); }
});

test('2.14 后台 project 放行项目内读写，拒绝越界、高危及 read-only 写入', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  await host.invoke('newThread');
  const { activeThread: threadId } = host.state();
  const cwd = settings.workspacePath, record = host.store.selected, turnId = 'test-turn';
  await fs.writeFile(path.join(cwd, 'STATE.md'), 'fixture');
  await fs.writeFile(path.join(cwd, 'with spaces.txt'), 'fixture');
  await fs.writeFile(path.join(cwd, '.env'), 'fixture');
  await fs.mkdir(path.join(cwd, 'docs'));
  await fs.symlink(path.dirname(cwd), path.join(cwd, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  const background = { permission: 'project', projectPath: cwd, blocked: false };
  host.backgroundSessions.set(threadId, background);
  host.runningTurns.set(threadId, turnId);
  const rpc = host.rpc, decisions = [];
  rpc.respond = (_id, result) => decisions.push(result.decision);
  const approve = (method, params) => host.serverRequest(record, {
    method: `item/${method}/requestApproval`, id: 42, params: { threadId, turnId, itemId: 'test-item', cwd, ...params },
  });
  for (const command of [
    'Get-Content -LiteralPath STATE.md',
    'Get-Content -Raw STATE.md',
    'Get-Content -Path STATE.md -TotalCount 80',
    'Get-Content -Head 1 -Encoding UTF8 "with spaces.txt"',
    "Get-Content -LiteralPath 'with spaces.txt', STATE.md -First 2",
    'Get-Content STATE.md -Tail 2 -ReadCount 1',
    'Get-ChildItem',
    'Get-ChildItem -Name -File -Path docs',
    'Get-ChildItem -LiteralPath docs -Directory',
  ]) {
    await approve('commandExecution', { command });
    assert.equal(decisions.at(-1), 'accept', command);
    assert.equal(background.blocked, false, command);
  }
  host.notification(record, { method: 'item/started', params: { threadId, turnId,
    item: { id: 'test-item', type: 'fileChange', status: 'inProgress', changes: [{ path: 'new.txt', kind: { type: 'add' } }] },
  } });
  await approve('fileChange', { grantRoot: cwd });
  assert.equal(decisions.at(-1), 'accept');
  for (const command of [
    'Get-Content ../profiles.json', `Get-Content "${path.resolve(cwd, '..', 'profiles.json')}"`,
    'Get-Content -Path .env -Raw', 'Get-Content -Raw STATE.md; Write-Output unsafe',
    'Get-Content -Path STATE.md -TotalCount 0', 'Get-Content STATE.md -ReadCount -1',
    'Get-Content STATE.md -Encoding $(Write-Output UTF8)', 'Get-Content STATE.md -Stream other',
    'Get-ChildItem -Path ..', 'Get-ChildItem -LiteralPath outside', 'Get-ChildItem -Recurse',
    'Get-ChildItem -Name *,docs', 'Get-ChildItem -Path docs | Write-Output',
    'Get-ChildItem -Path docs # comment', 'git reset --hard',
  ]) {
    background.blocked = false;
    await approve('commandExecution', { command });
    assert.equal(decisions.at(-1), 'decline', command);
    assert.equal(background.blocked, true, command);
  }
  await approve('fileChange', { grantRoot: path.dirname(cwd) });
  assert.equal(decisions.at(-1), 'decline');
  background.permission = 'read-only';
  await approve('fileChange', { grantRoot: cwd });
  assert.equal(decisions.at(-1), 'decline');
});
