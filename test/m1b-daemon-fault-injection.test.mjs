import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TheCodeDaemon } from '../src/v3/daemon.mjs';
import { DaemonClient } from '../src/v3/daemon-client.mjs';
import { spawnDaemonDetached, isProcessAlive, ChildProcessReaper } from '../src/v3/daemon-lock.mjs';
import { CodexAdapter, classifyApprovalRisk } from '../src/v3/codex-adapter.mjs';
import { validateProviderEndpoint, assertCodexWireApi } from '../src/v3/provider-policy.mjs';
import { acquireRuntimeLock } from '../src/profile-store.mjs';
import { OFFICIAL_ENTRY, enginePackageDirectory } from '../src/engine-support.mjs';
import { testDirectory } from './helpers.mjs';

async function waitUntil(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAEMON_ENTRY = path.join(ROOT, 'src', 'v3', 'daemon-entry.mjs');

/**
 * Controllable Fake Engine Adapter for deterministic fault-injection testing:
 * supports slow startup, slow startTurn, streaming chunks, approvals, late deltas, and interrupt tracking.
 */
class FakeEngineAdapter extends EventEmitter {
  kind = 'codex';
  constructor(opts, hooks = {}) {
    super();
    this.id = opts.id;
    this.configGeneration = opts.configGeneration;
    this.hooks = hooks;
    this.closed = true;
    this.stoppedCount = 0;
    this.startedTurns = [];
    this.steeredTurns = [];
    this.interruptedTurns = [];
    this.approvalDecisions = [];
    this.codexHome = opts.codexHome;
    this.threadSeq = 0;
    this.turnSeq = 0;
  }

  async start() {
    if (this.hooks.startDelayMs) await new Promise(r => setTimeout(r, this.hooks.startDelayMs));
    this.closed = false;
    this.hooks.onStart?.(this);
    return this;
  }

  async ensureSession({ externalThreadId }) {
    if (externalThreadId) return { externalThreadId };
    return { externalThreadId: `fake-th-${this.id}-${++this.threadSeq}` };
  }

  async startTurn(params) {
    const engineTurnId = `eturn-${this.id}-${++this.turnSeq}`;
    this.startedTurns.push({ ...params, engineTurnId });
    if (this.hooks.startTurnDelayMs) {
      await new Promise(r => setTimeout(r, this.hooks.startTurnDelayMs));
    }
    this.hooks.onStartTurn?.(this, { ...params, engineTurnId });
    return { engineTurnId };
  }

  async steerTurn(params) {
    this.steeredTurns.push(params);
    return { steered: true };
  }

  async interruptTurn({ externalThreadId, engineTurnId }) {
    this.interruptedTurns.push({ externalThreadId, engineTurnId });
    if (this.hooks.onInterrupt) {
      this.hooks.onInterrupt(this, { externalThreadId, engineTurnId });
    } else {
      setTimeout(() => {
        this.emit('turnCompleted', { threadId: externalThreadId, engineTurnId, status: 'interrupted' });
      }, 15);
    }
  }

  respondApproval(serverId, decision) {
    this.approvalDecisions.push({ serverId, decision });
    this.hooks.onApprovalDecision?.(this, { serverId, decision });
  }

  async stop() {
    if (this.closed) return;
    this.closed = true;
    this.stoppedCount++;
    this.hooks.onStop?.(this);
    this.emit('closed', 'stopped');
  }
}

async function createTestDaemon(t, { adapterFactory, maxEngines = 3, deltaFlushMs = 40 } = {}) {
  const root = await testDirectory(t);
  const workA = path.join(root, 'work-a');
  const workB = path.join(root, 'work-b');
  await fs.mkdir(workA, { recursive: true });
  await fs.mkdir(workB, { recursive: true });

  const daemon = await new TheCodeDaemon({
    dataRoot: path.join(root, 'daemon-data'),
    port: 0,
    maxEngines,
    deltaFlushMs,
    enableDailyBackup: false,
    adapterFactory,
  }).start();

  const client = new DaemonClient({
    baseUrl: `http://127.0.0.1:${daemon.actualPort}`,
    token: daemon.authToken,
    origin: 'local',
  });
  const remoteClient = new DaemonClient({
    baseUrl: `http://127.0.0.1:${daemon.actualPort}`,
    token: daemon.remoteToken,
    origin: 'remote',
  });

  const { provider } = await client.rpc('provider.upsert', {
    name: 'Test Provider',
    kind: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'responses',
    defaultModel: 'gpt-6.3-astra',
    apiKey: 'sk-test-fake-key-12345',
  });
  const { workspace: wsA } = await client.rpc('workspace.upsert', { name: 'ProjA', path: workA });
  const { workspace: wsB } = await client.rpc('workspace.upsert', { name: 'ProjB', path: workB });

  return { root, workA, workB, daemon, client, remoteClient, provider, wsA, wsB };
}

test('M1b fault-1: killing client window mid-stream loses 0 characters on reconnect via afterSeq and never re-dispatches duplicate write command', async t => {
  const chunks = Array.from({ length: 12 }, (_, i) => `[块${i}]`);
  const adapters = [];
  const f = await createTestDaemon(t, {
    adapterFactory: opts => {
      const a = new FakeEngineAdapter(opts, {
        onStartTurn(adapter, { externalThreadId, engineTurnId }) {
          adapter.emit('turnStarted', { threadId: externalThreadId, engineTurnId });
          chunks.forEach((chunk, idx) => {
            setTimeout(() => {
              adapter.emit('delta', {
                threadId: externalThreadId,
                engineTurnId,
                itemId: 'msg-stream',
                role: 'assistant',
                kind: 'agentMessage',
                field: 'text',
                delta: chunk,
              });
              if (idx === chunks.length - 1) {
                setTimeout(() => {
                  adapter.emit('turnCompleted', { threadId: externalThreadId, engineTurnId, status: 'completed' });
                }, 20);
              }
            }, 25 * (idx + 1));
          });
        },
      });
      adapters.push(a);
      return a;
    },
  });
  try {
    const { session } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '杀窗重连测试' });
    const received = [];
    let lastSeq = 0;

    // Window 1 subscribes to SSE
    const win1 = f.client.subscribeEvents({
      afterSeq: 0,
      sessionId: session.id,
      onEvent: ev => {
        received.push(ev);
        if (ev.seq > lastSeq) lastSeq = ev.seq;
      },
    });

    const reqId = randomUUID();
    const sent = await f.client.rpc('session.send', { sessionId: session.id, text: '写入关键配置', clientRequestId: reqId });
    assert.equal(sent.duplicate, false);

    // Wait until Window 1 receives 3 delta chunks, then VIOLENTLY KILL Window 1 mid-stream!
    await waitUntil(() => received.filter(e => e.kind === 'item.delta').length >= 3, 3000);
    const seqAtKill = lastSeq;
    win1.close();

    // Wait 120ms while stream continues in background with ZERO connected windows
    await new Promise(r => setTimeout(r, 120));

    // Window 2 opens and reconnects strictly from `seqAtKill`, and also retries the same clientRequestId!
    const dupRetry = await f.client.rpc('session.send', { sessionId: session.id, text: '写入关键配置', clientRequestId: reqId });
    assert.equal(dupRetry.duplicate, true, 'retrying same clientRequestId must NEVER re-dispatch write command');

    const reconnectedEvents = [];
    const win2 = f.client.subscribeEvents({
      afterSeq: seqAtKill,
      sessionId: session.id,
      onEvent: ev => reconnectedEvents.push(ev),
    });

    await waitUntil(() => reconnectedEvents.some(e => e.kind === 'turn.completed'), 4000);
    win2.close();

    // Combine Window 1 events (up to seqAtKill) + Window 2 replayed & live events (> seqAtKill)
    const allDeltaEvents = [
      ...received.filter(e => e.kind === 'item.delta' && e.seq <= seqAtKill),
      ...reconnectedEvents.filter(e => e.kind === 'item.delta'),
    ];
    const reconstructed = allDeltaEvents.map(e => e.payload.delta).join('');
    assert.equal(reconstructed, chunks.join(''), 'zero characters lost across window kill & reconnect');
    assert.equal(adapters[0].startedTurns.length, 1, 'write command dispatched strictly ONCE');

    // Verify SQLite persisted full message cleanly
    const { messages } = await f.client.rpc('session.messages', { sessionId: session.id });
    assert.ok(messages.some(m => m.text === chunks.join('')));
  } finally {
    await f.daemon.stop();
  }
});

test('M1b fault-2: stop 10ms after send halts <= 1s and NEVER resurrects on late engine notifications', async t => {
  const adapters = [];
  const f = await createTestDaemon(t, {
    adapterFactory: opts => {
      const a = new FakeEngineAdapter(opts, {
        startTurnDelayMs: 220, // Slow engine turn/start!
        onStartTurn(adapter, { externalThreadId, engineTurnId }) {
          // Simulate late engine notifications arriving after stop!
          setTimeout(() => {
            adapter.emit('turnStarted', { threadId: externalThreadId, engineTurnId });
            adapter.emit('delta', {
              threadId: externalThreadId,
              engineTurnId,
              itemId: 'late-ghost',
              role: 'assistant',
              kind: 'agentMessage',
              field: 'text',
              delta: '不应复活的幽灵吐字',
            });
          }, 80);
        },
      });
      adapters.push(a);
      return a;
    },
  });
  try {
    const { session } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '秒停防复活测试' });
    const t0 = Date.now();
    await f.client.rpc('session.send', { sessionId: session.id, text: '马上会被停止的任务' });
    await new Promise(r => setTimeout(r, 10));
    const stopRes = await f.client.rpc('session.stop', { sessionId: session.id });
    assert.equal(stopRes.stopped, true);

    await waitUntil(async () => {
      const { session: cur } = await f.client.rpc('session.get', { sessionId: session.id });
      return cur.status === 'idle' && cur.activeTurnId === null;
    }, 1000);
    const stopElapsedMs = Date.now() - t0;
    assert.ok(stopElapsedMs <= 1000, `stop must settle <= 1s, took ${stopElapsedMs}ms`);

    // Wait past delayed ghost events to verify zero resurrection
    await new Promise(r => setTimeout(r, 300));
    const { session: after, messages } = await f.client.rpc('session.get', { sessionId: session.id });
    assert.equal(after.status, 'idle');
    assert.equal(after.activeTurnId, null);
    assert.ok(!messages.some(m => String(m.text || '').includes('不应复活')), 'stopped turn must ignore late deltas');
  } finally {
    await f.daemon.stop();
  }
});

test('M1b fault-3: concurrent multi-session runs + durable SQLite background queue drains FIFO with 0 clients, and stop holds queue cleanly', async t => {
  const executedOrder = [];
  const f = await createTestDaemon(t, {
    adapterFactory: opts => new FakeEngineAdapter(opts, {
      onStartTurn(adapter, { externalThreadId, engineTurnId, text }) {
        executedOrder.push(text);
        adapter.emit('turnStarted', { threadId: externalThreadId, engineTurnId });
        setTimeout(() => {
          adapter.emit('delta', {
            threadId: externalThreadId,
            engineTurnId,
            itemId: `reply-${engineTurnId}`,
            role: 'assistant',
            kind: 'agentMessage',
            field: 'text',
            delta: `完成:${text}`,
          });
          adapter.emit('turnCompleted', { threadId: externalThreadId, engineTurnId, status: 'completed' });
        }, 60);
      },
    }),
  });
  try {
    const { session: sA } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '会话A' });
    const { session: sB } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '会话B' });

    // Start Session A and Session B simultaneously (proving global single-slot pendingSubmission is dead!)
    const [rA, rB] = await Promise.all([
      f.client.rpc('session.send', { sessionId: sA.id, text: 'A-1' }),
      f.client.rpc('session.send', { sessionId: sB.id, text: 'B-1' }),
    ]);
    assert.equal(rA.queued, false);
    assert.equal(rB.queued, false);

    // Enqueue 2 follow-up jobs into SQLite on Session A while A-1 is running
    const q1 = await f.client.rpc('session.send', { sessionId: sA.id, text: 'A-2' });
    const q2 = await f.client.rpc('session.send', { sessionId: sA.id, text: 'A-3' });
    assert.equal(q1.queued, true);
    assert.equal(q2.queued, true);

    // With ZERO SSE clients connected, daemon automatically drains A-1 -> A-2 -> A-3 in FIFO order!
    await waitUntil(async () => {
      const { jobs } = await f.client.rpc('queue.list', { sessionId: sA.id });
      const { session: curA } = await f.client.rpc('session.get', { sessionId: sA.id });
      const { session: curB } = await f.client.rpc('session.get', { sessionId: sB.id });
      return curA.status === 'idle' && curB.status === 'idle' && jobs.every(j => j.status === 'completed');
    }, 4000);

    const aOrder = executedOrder.filter(x => x.startsWith('A-'));
    assert.deepEqual(aOrder, ['A-1', 'A-2', 'A-3']);
    assert.ok(executedOrder.includes('B-1'));

    // Also verify stopping a running turn holds queued jobs cleanly (status='held', never crashes like legacy 'waiting' bug)
    await f.client.rpc('session.send', { sessionId: sA.id, text: 'A-stop-me' });
    const qHeld = await f.client.rpc('session.send', { sessionId: sA.id, text: 'A-should-hold' });
    assert.equal(qHeld.queued, true);
    await f.client.rpc('session.stop', { sessionId: sA.id });
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: sA.id })).session.status === 'idle', 2000);
    const { jobs: afterStopJobs } = await f.client.rpc('queue.list', { sessionId: sA.id });
    const heldJob = afterStopJobs.find(j => j.id === qHeld.jobId);
    assert.equal(heldJob.status, 'held');
  } finally {
    await f.daemon.stop();
  }
});

test('M1b fault-4: smooth background config rotation never blocks with disconnect prompt and auto-retires draining engine', async t => {
  const createdAdapters = [];
  let releaseTurnA = null;
  const f = await createTestDaemon(t, {
    maxEngines: 2,
    adapterFactory: opts => {
      const a = new FakeEngineAdapter(opts, {
        onStartTurn(adapter, { externalThreadId, engineTurnId, text }) {
          adapter.emit('turnStarted', { threadId: externalThreadId, engineTurnId });
          if (text === 'hold-A') {
            releaseTurnA = () => adapter.emit('turnCompleted', { threadId: externalThreadId, engineTurnId, status: 'completed' });
          } else {
            setTimeout(() => adapter.emit('turnCompleted', { threadId: externalThreadId, engineTurnId, status: 'completed' }), 30);
          }
        },
      });
      createdAdapters.push(a);
      return a;
    },
  });
  try {
    const { session: sA } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '长任务A' });
    const { session: sB } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '新任务B' });

    // Start turn A on Engine #1 (gen 1)
    await f.client.rpc('session.send', { sessionId: sA.id, text: 'hold-A' });
    await waitUntil(() => Boolean(releaseTurnA), 2000);
    assert.equal(createdAdapters.length, 1);
    assert.equal(createdAdapters[0].configGeneration, 1);

    // Update provider contextWindow while turn A is STILL RUNNING -> must NOT throw "请先断开引擎"!
    const rot = await f.client.rpc('provider.upsert', {
      id: f.provider.id,
      name: f.provider.name,
      baseUrl: f.provider.baseUrl,
      wireApi: 'responses',
      defaultModel: 'gpt-6.3-astra',
      config: { contextWindow: 256000 },
    });
    assert.equal(rot.rotated, true);
    assert.equal(rot.configGeneration, 2);

    // Immediately run turn B -> spawns fresh Engine #2 (gen 2) in parallel while Engine #1 stays draining!
    await f.client.rpc('session.send', { sessionId: sB.id, text: 'quick-B' });
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: sB.id })).session.status === 'idle', 2000);
    assert.equal(createdAdapters.length, 2);
    assert.equal(createdAdapters[1].configGeneration, 2);
    assert.equal(createdAdapters[0].stoppedCount, 0, 'draining engine must finish turn A before stopping');

    // Finish turn A -> draining Engine #1 auto-retires immediately!
    releaseTurnA();
    await waitUntil(() => createdAdapters[0].stoppedCount === 1, 2000);
    const { engines } = await f.client.rpc('engine.list');
    assert.equal(engines.length, 1);
    assert.equal(engines[0].configGeneration, 2);
  } finally {
    await f.daemon.stop();
  }
});

test('M1b fault-5: open provider policy (OpenAI + Ollama localhost) + remote security ceiling & single-winner atomic approval', async t => {
  // Verify open provider endpoint policy
  assert.equal(validateProviderEndpoint('https://api.openai.com/v1/').isOfficialOpenAI, true);
  assert.equal(validateProviderEndpoint('http://localhost:11434/v1').isLocal, true);
  assert.equal(validateProviderEndpoint('http://127.0.0.1:8080/v1').isLocal, true);
  assert.throws(() => validateProviderEndpoint('http://remote.example.com/v1'), /HTTPS/);
  assert.throws(() => assertCodexWireApi('chat'), /Responses/);

  const f = await createTestDaemon(t, {
    adapterFactory: opts => new FakeEngineAdapter(opts, {
      onStartTurn(adapter, { externalThreadId, engineTurnId, text }) {
        adapter.emit('turnStarted', { threadId: externalThreadId, engineTurnId });
        if (text === 'need-danger-approval') {
          adapter.emit('approvalRequest', {
            serverId: 99,
            method: 'item/commandExecution/requestApproval',
            threadId: externalThreadId,
            engineTurnId,
            riskLevel: 'outside_workspace',
            localOnly: true,
            params: { command: 'rm -rf /outside', cwd: 'C:\\Windows' },
          });
        } else if (text === 'need-project-approval') {
          adapter.emit('approvalRequest', {
            serverId: 100,
            method: 'item/fileChange/requestApproval',
            threadId: externalThreadId,
            engineTurnId,
            riskLevel: 'project_write',
            localOnly: false,
            params: { path: 'src/index.mjs' },
          });
        }
      },
      onApprovalDecision(adapter) {
        const last = adapter.startedTurns.at(-1);
        adapter.emit('turnCompleted', { threadId: last.externalThreadId, engineTurnId: last.engineTurnId, status: 'completed' });
      },
    }),
  });
  try {
    const { session } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '安全边界测试' });

    // Remote client CANNOT invoke local-only session.update OR escalate to 'full' permission!
    await assert.rejects(
      f.remoteClient.rpc('session.update', { sessionId: session.id, permissionMode: 'full' }),
      /仅限电脑本机调用/,
    );
    await assert.rejects(
      f.remoteClient.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, permissionMode: 'full' }),
      /仅限电脑屏幕前本机开启/,
    );
    await assert.rejects(
      f.remoteClient.rpc('session.send', { sessionId: session.id, text: 'hi', permissionMode: 'full' }),
      /仅限电脑屏幕前本机开启/,
    );

    // Outside-workspace high-risk approval: remote approval MUST BE BLOCKED, local approval succeeds!
    await f.client.rpc('session.send', { sessionId: session.id, text: 'need-danger-approval' });
    await waitUntil(async () => (await f.client.rpc('approval.list', { sessionId: session.id })).approvals.length === 1, 2000);
    const [{ id: dangerId, localOnly }] = (await f.client.rpc('approval.list', { sessionId: session.id })).approvals;
    assert.equal(localOnly, true);

    await assert.rejects(
      f.remoteClient.rpc('approval.resolve', { approvalId: dangerId, decision: 'approved' }),
      /严禁远程放行/,
    );
    const localWin = await f.client.rpc('approval.resolve', { approvalId: dangerId, decision: 'approved' });
    assert.equal(localWin.won, true);
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: session.id })).session.status === 'idle', 2000);

    // Project-write approval: remote CAN approve, AND simultaneous double-approval has strictly 1 winner!
    await f.client.rpc('session.send', { sessionId: session.id, text: 'need-project-approval' });
    await waitUntil(async () => (await f.client.rpc('approval.list', { sessionId: session.id })).approvals.length === 1, 2000);
    const [{ id: projApprId }] = (await f.client.rpc('approval.list', { sessionId: session.id })).approvals;

    const [res1, res2] = await Promise.all([
      f.remoteClient.rpc('approval.resolve', { approvalId: projApprId, decision: 'approved' }),
      f.client.rpc('approval.resolve', { approvalId: projApprId, decision: 'denied' }),
    ]);
    assert.equal([res1.won, res2.won].filter(Boolean).length, 1, 'atomic single-winner approval lock');
  } finally {
    await f.daemon.stop();
  }
});

test('M1b fault-6: real standalone detached daemon enforces single-instance lock, idle RAM <= 150MB, zero zombies, and zero PowerShell EncodedCommand', { timeout: 25000 }, async t => {
  // Verify ZERO PowerShell -EncodedCommand anywhere in src/v3/
  const v3Dir = path.join(ROOT, 'src', 'v3');
  for (const name of await fs.readdir(v3Dir)) {
    if (!name.endsWith('.mjs')) continue;
    const text = await fs.readFile(path.join(v3Dir, name), 'utf8');
    assert.doesNotMatch(text, /powershell\.exe|EncodedCommand|Add-Type|CreateJobObject/i, `src/v3/${name} must not use PowerShell/C# process guard`);
  }

  const root = await testDirectory(t);
  // First verify daemon-entry rejects a dataRoot placed inside installationRoot (P2-07)!
  const insideInstallCode = await new Promise(resolve => {
    const bad = spawn(process.execPath, [DAEMON_ENTRY, '--data-root', path.join(root, 'inside-install'), '--port', '0'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    bad.once('exit', code => resolve(code));
  });
  assert.notEqual(insideInstallCode, 0, 'daemon-entry must reject dataRoot inside installation root');

  const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'thecode-v3-daemon-'));
  t.after(() => fs.rm(outsideRoot, { recursive: true, force: true }).catch(() => {}));
  const dataRoot = path.join(outsideRoot, 'standalone-data');

  // Spawn real detached standalone daemon on port 0 (isolated, zero conflict with 47891)
  const spawned = await spawnDaemonDetached({
    daemonEntryPath: DAEMON_ENTRY,
    dataRoot,
    port: 0,
  });
  const daemonPid = spawned.pid;
  assert.ok(isProcessAlive(daemonPid), 'detached daemon must be alive');

  const client = await DaemonClient.fromDataRoot(dataRoot);
  try {
    const info = await client.rpc('daemon.info');
    assert.equal(info.pid, daemonPid);
    assert.ok(info.memoryRssMB <= 150, `standalone daemon idle RSS ${info.memoryRssMB}MB exceeded 150MB ceiling`);

    // Second daemon attempt on the same dataRoot MUST fail single-instance lock!
    const dupExitCode = await new Promise(resolve => {
      const dup = spawn(process.execPath, [DAEMON_ENTRY, '--data-root', dataRoot, '--port', '0'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      dup.once('exit', code => resolve(code));
    });
    assert.notEqual(dupExitCode, 0, 'duplicate daemon on same dataRoot must be rejected by single-instance lock');

    // Also test ChildProcessReaper kills a REAL 2-level child -> grandchild process tree with 0 zombies! (P1-34)
    const reaper = new ChildProcessReaper();
    const grandchildPidFile = path.join(root, 'grandchild.pid');
    const parentScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));
      setInterval(() => {}, 1000);
    `;
    const parentProc = spawn(process.execPath, ['-e', parentScript], {
      windowsHide: true,
      stdio: 'ignore',
      detached: process.platform !== 'win32',
    });
    reaper.track(parentProc, 'test-parent');
    await waitUntil(async () => fs.stat(grandchildPidFile).then(() => true, () => false), 3000);
    const grandchildPid = Number(await fs.readFile(grandchildPidFile, 'utf8'));
    assert.ok(isProcessAlive(parentProc.pid), 'parent must be alive');
    assert.ok(isProcessAlive(grandchildPid), 'grandchild must be alive');
    await reaper.reapAll({ graceMs: 100 });
    await waitUntil(() => !isProcessAlive(parentProc.pid) && !isProcessAlive(grandchildPid), 3000);
    assert.equal(isProcessAlive(parentProc.pid), false, 'reaped parent must be gone');
    assert.equal(isProcessAlive(grandchildPid), false, 'reaped grandchild must be gone (zero zombies)');

    // Explicit clean shutdown of detached daemon
    await client.rpc('daemon.shutdown');
    await waitUntil(() => !isProcessAlive(daemonPid), 5000);
    assert.equal(isProcessAlive(daemonPid), false, 'daemon must exit cleanly with zero leftover process');

    t.diagnostic(JSON.stringify({ daemonPid, port: info.port, idleRssMB: info.memoryRssMB }));
  } finally {
    if (isProcessAlive(daemonPid)) {
      try { process.kill(daemonPid, 'SIGKILL'); } catch {}
    }
  }
});

test('M1b fault-7: real codex-app-server v0.177.4 runs through TheCodeDaemon + EnginePool + CodexAdapter on local HTTP endpoint', { timeout: 30000 }, async t => {
  const binary = path.join(enginePackageDirectory(ROOT), OFFICIAL_ENTRY);
  const available = process.platform === 'win32' && await fs.stat(binary).then(s => s.isFile(), () => false);
  if (!available) { t.skip('codex-app-server binary unavailable'); return; }

  const mockServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.url?.includes('/responses')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      res.write(ev('response.created', { response: { id: 'r1', status: 'in_progress' } }));
      res.write(ev('response.output_item.added', { output_index: 0, item: { id: 'm1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } }));
      res.write(ev('response.content_part.added', { item_id: 'm1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } }));
      res.write(ev('response.output_text.delta', { item_id: 'm1', output_index: 0, content_index: 0, delta: '本地直连Responses通道验证通过！' }));
      res.write(ev('response.output_text.done', { item_id: 'm1', output_index: 0, content_index: 0, text: '本地直连Responses通道验证通过！' }));
      res.write(ev('response.output_item.done', { output_index: 0, item: { id: 'm1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '本地直连Responses通道验证通过！' }] } }));
      res.write(ev('response.completed', { response: { id: 'r1', status: 'completed' } }));
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => mockServer.listen(0, '127.0.0.1', r));
  const localUrl = `http://127.0.0.1:${mockServer.address().port}/v1`;

  const root = await testDirectory(t);
  const workDir = path.join(root, 'workspace');
  await fs.mkdir(workDir, { recursive: true });
  const daemon = await new TheCodeDaemon({
    dataRoot: path.join(root, 'daemon-data'),
    port: 0,
    engineBinary: binary,
    deltaFlushMs: 50,
    enableDailyBackup: false,
  }).start();

  try {
    const client = new DaemonClient({ baseUrl: `http://127.0.0.1:${daemon.actualPort}`, token: daemon.authToken });
    const { provider } = await client.rpc('provider.upsert', {
      name: 'Local Responses Mock',
      kind: 'ollama',
      baseUrl: localUrl,
      wireApi: 'responses',
      defaultModel: 'local-test-model',
    });
    const { workspace } = await client.rpc('workspace.upsert', { name: 'LocalWork', path: workDir });
    const { session } = await client.rpc('session.create', { workspaceId: workspace.id, providerId: provider.id, title: '真机引擎实测' });

    await client.rpc('session.send', { sessionId: session.id, text: '你好本地引擎' });
    await waitUntil(async () => (await client.rpc('session.get', { sessionId: session.id })).session.status === 'idle', 20000);

    const { messages } = await client.rpc('session.messages', { sessionId: session.id });
    assert.ok(messages.some(m => String(m.text || '').includes('本地直连Responses通道验证通过')), 'real codex-app-server 0.177.4 must complete local HTTP Responses turn');

    // Verify 2-char Chinese search immediately finds the reply in SQLite!
    const found = await client.rpc('session.search', { query: '直连' });
    assert.equal(found.matches.length >= 1, true);
  } finally {
    await daemon.stop();
    await new Promise(r => mockServer.close(r));
  }
});

test('M1b R1-regression-8: server-bound origin tokens, origin conflict/escalation rejection, URL token block, remote method/full-mode guards, and real classifyApprovalRisk', async t => {
  const adapters = [];
  const f = await createTestDaemon(t, {
    adapterFactory: opts => {
      const a = new FakeEngineAdapter(opts, {
        onStartTurn(adapter, { externalThreadId, engineTurnId }) {
          adapter.emit('turnStarted', { threadId: externalThreadId, engineTurnId });
        },
      });
      adapters.push(a);
      return a;
    },
  });
  try {
    const baseUrl = `http://127.0.0.1:${f.daemon.actualPort}`;
    // 1. URL query token must be rejected unconditionally (P1-01)
    const urlTokRes = await fetch(`${baseUrl}/v3/events?token=${f.daemon.authToken}`);
    assert.equal(urlTokRes.status, 401);

    // 2. Remote token spoofing origin='local' must be rejected 403 (P0-01)
    const spoofRes = await fetch(`${baseUrl}/v3/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${f.daemon.remoteToken}`, 'X-TheCode-Origin': 'local' },
      body: JSON.stringify({ method: 'daemon.info', params: {}, origin: 'local' }),
    });
    assert.equal(spoofRes.status, 403);

    // 3. Conflicting header vs body origin must be rejected 403 (P0-01)
    const conflictRes = await fetch(`${baseUrl}/v3/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${f.daemon.authToken}`, 'X-TheCode-Origin': 'local' },
      body: JSON.stringify({ method: 'daemon.info', params: {}, origin: 'remote' }),
    });
    assert.equal(conflictRes.status, 403);

    // 4. Remote cannot delete session, update provider, or steer/resume a 'full' session! (P0-02)
    const { session } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, permissionMode: 'full', title: '本机完全权限' });
    await assert.rejects(f.remoteClient.rpc('session.delete', { sessionId: session.id }), /仅限电脑本机调用/);

    await f.client.rpc('session.send', { sessionId: session.id, text: 'local-full-turn' });
    await waitUntil(() => adapters[0]?.startedTurns.length === 1, 2000);
    await assert.rejects(
      f.remoteClient.rpc('session.steer', { sessionId: session.id, text: 'remote-inject' }),
      /仅限电脑屏幕前本机开启/,
    );
    assert.equal(adapters[0].steeredTurns.length, 0, 'remote steer must NOT enter full-access engine');

    // Enqueue local full job, stop turn -> job becomes held -> remote CANNOT resume held full job!
    await f.client.rpc('session.send', { sessionId: session.id, text: 'local-full-queued' });
    await f.client.rpc('session.stop', { sessionId: session.id });
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: session.id })).session.status === 'idle', 2000);
    await assert.rejects(
      f.remoteClient.rpc('queue.resume', { sessionId: session.id }),
      /仅限电脑屏幕前本机开启/,
    );

    // 5. Real classifyApprovalRisk checks (P0-03): fail-closed on additionalPermissions, networkApprovalContext, missing changes, outside move_path!
    await fs.writeFile(path.join(f.workA, 'safe.txt'), 'ok');
    const rExtra = await classifyApprovalRisk({
      method: 'item/commandExecution/requestApproval',
      params: { cwd: f.workA, command: 'Get-Content safe.txt', additionalPermissions: { read: ['C:\\Windows'] } },
      workspacePath: f.workA,
    });
    assert.equal(rExtra.localOnly, true, 'additionalPermissions must lock to localOnly');

    const rNet = await classifyApprovalRisk({
      method: 'item/commandExecution/requestApproval',
      params: { cwd: f.workA, command: 'Get-Content safe.txt', networkApprovalContext: { host: 'evil.example' } },
      workspacePath: f.workA,
    });
    assert.equal(rNet.localOnly, true, 'networkApprovalContext must lock to localOnly');

    const rMissingChanges = await classifyApprovalRisk({
      method: 'item/fileChange/requestApproval',
      params: { grantRoot: f.workA },
      workspacePath: f.workA,
      trackedItem: null,
    });
    assert.equal(rMissingChanges.localOnly, true, 'fileChange without verified changes must lock to localOnly');

    const rEscapeMove = await classifyApprovalRisk({
      method: 'item/fileChange/requestApproval',
      params: { grantRoot: f.workA },
      workspacePath: f.workA,
      trackedItem: { changes: [{ path: 'safe.txt', kind: { type: 'update', move_path: path.join(f.workB, 'escaped.txt') } }] },
    });
    assert.equal(rEscapeMove.localOnly, true, 'move_path outside workspace must lock to localOnly');

    const rSafeFile = await classifyApprovalRisk({
      method: 'item/fileChange/requestApproval',
      params: { grantRoot: f.workA },
      workspacePath: f.workA,
      trackedItem: { changes: [{ path: 'safe.txt', kind: { type: 'update', move_path: null } }] },
    });
    assert.equal(rSafeFile.localOnly, false, 'verified in-workspace file change may be approved remotely');
  } finally {
    await f.daemon.stop();
  }
});

test('M1b R1-regression-9: stop past 650ms watchdog STILL interrupts late startTurn ack, leaks 0 engine slots, and blocks stale turnCompleted from closing Turn B', async t => {
  const adapters = [];
  let releaseTurnAStart = null;
  let capturedTurnAInfo = null;
  const f = await createTestDaemon(t, {
    maxEngines: 3,
    adapterFactory: opts => {
      const a = new FakeEngineAdapter(opts, {
        startDelayMs: opts.configGeneration === 1 && adapters.length === 0 ? 50 : 0,
        onStartTurn(adapter, info) {
          if (info.text === 'slow-turn-A') {
            capturedTurnAInfo = { adapter, ...info };
          } else {
            adapter.emit('turnStarted', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId });
          }
        },
      });
      const origStart = a.startTurn.bind(a);
      a.startTurn = async params => {
        if (params.text === 'slow-turn-A') {
          await new Promise(resolve => { releaseTurnAStart = resolve; });
        }
        return origStart(params);
      };
      adapters.push(a);
      return a;
    },
  });
  try {
    const { session } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '迟到回执与防串台' });
    await f.client.rpc('session.send', { sessionId: session.id, text: 'slow-turn-A' });
    await waitUntil(() => Boolean(releaseTurnAStart), 2000);

    // Stop while startTurn is blocked -> 650ms watchdog settles UI/DB to idle
    await f.client.rpc('session.stop', { sessionId: session.id });
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: session.id })).session.status === 'idle', 2000);

    // Immediately launch Turn B before Turn A's late ack returns!
    const turnB = await f.client.rpc('session.send', { sessionId: session.id, text: 'turn-B-fresh' });

    // Now release Turn A's late startTurn ack AND fire stale turnCompleted from Turn A!
    releaseTurnAStart();
    await waitUntil(() => Boolean(capturedTurnAInfo), 2000);
    await waitUntil(() => capturedTurnAInfo.adapter.interruptedTurns.length === 1, 2000);
    capturedTurnAInfo.adapter.emit('turnCompleted', {
      threadId: capturedTurnAInfo.externalThreadId,
      engineTurnId: capturedTurnAInfo.engineTurnId,
      status: 'completed',
    });

    await new Promise(r => setTimeout(r, 80));
    const afterB = await f.client.rpc('session.get', { sessionId: session.id });
    assert.equal(afterB.session.activeTurnId, turnB.turnId, 'stale Turn A completion MUST NOT finish Turn B!');
    assert.equal(afterB.session.status, 'running');
    assert.equal(capturedTurnAInfo.adapter.interruptedTurns.length, 1, 'late startTurn ack MUST still send interruptTurn!');
  } finally {
    await f.daemon.stop();
  }
});

test('M1b R1-regression-10: maxEngines=1 concurrent cold-start dedup, persistent codexHome across rotation, steer idempotency, crash-held job resume, and workspace change holds queue', async t => {
  const adapters = [];
  let finishAll = [];
  const f = await createTestDaemon(t, {
    maxEngines: 1,
    adapterFactory: opts => {
      const a = new FakeEngineAdapter(opts, {
        startDelayMs: 120,
        onStartTurn(adapter, info) {
          adapter.emit('turnStarted', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId });
          finishAll.push(() => adapter.emit('turnCompleted', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId, status: 'completed' }));
        },
      });
      adapters.push(a);
      return a;
    },
  });
  try {
    const { session: s1 } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, reasoningEffort: 'high', title: '并发冷启1' });
    const { session: s2 } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '并发冷启2' });

    // 1. Concurrent cold start with maxEngines=1 on SAME workspace+provider -> strictly 1 engine created! (P1-07)
    await Promise.all([
      f.client.rpc('session.send', { sessionId: s1.id, text: 'c1' }),
      f.client.rpc('session.send', { sessionId: s2.id, text: 'c2' }),
    ]);
    await waitUntil(() => finishAll.length === 2, 3000);
    assert.equal(adapters.length, 1, 'concurrent cold starts for same key MUST share 1 engine');
    const firstCodexHome = adapters[0].codexHome;

    // 2. Steer idempotency: duplicate clientRequestId dispatches strictly ONCE! (P1-12)
    const steerReqId = randomUUID();
    const st1 = await f.client.rpc('session.steer', { sessionId: s1.id, text: '补充一次', clientRequestId: steerReqId });
    const st2 = await f.client.rpc('session.steer', { sessionId: s1.id, text: '补充一次', clientRequestId: steerReqId });
    assert.equal(st1.duplicate, false);
    assert.equal(st2.duplicate, true);
    assert.equal(adapters[0].steeredTurns.length, 1);

    // 3. Enqueue job on s1, then change s1 workspace to wsB -> queued job MUST hold instead of running in wsB! (P1-11)
    const qWs = await f.client.rpc('session.send', { sessionId: s1.id, text: 'queued-for-wsA' });
    await f.client.rpc('session.update', { sessionId: s1.id, workspaceId: f.wsB.id, reasoningEffort: null });
    // Verify explicit reasoningEffort: null actually cleared 'high' -> null! (P1-16)
    const updatedS1 = (await f.client.rpc('session.get', { sessionId: s1.id })).session;
    assert.equal(updatedS1.reasoningEffort, null, 'explicit null must clear reasoningEffort');

    // Finish active turns -> queued job sees workspace mismatch and holds cleanly!
    while (finishAll.length) finishAll.shift()();
    await waitUntil(async () => (await f.client.rpc('queue.list', { sessionId: s1.id })).jobs.find(j => j.id === qWs.jobId)?.status === 'held', 2000);

    // 4. Persistent codexHome domain survives provider rotation (P1-08) AND URL change revokes old key! (P0-07)
    await f.client.rpc('provider.upsert', {
      id: f.provider.id,
      name: f.provider.name,
      baseUrl: 'https://new-relay.example/v1',
      wireApi: 'responses',
      defaultModel: 'gpt-6.3-astra',
    });
    assert.equal(f.daemon.resolveProviderApiKey(f.daemon.store.getProvider(f.provider.id)), '', 'changing baseUrl must NOT inherit old URL key!');

    // Re-set key on new URL and run on s2 -> spawns rotated engine using SAME persistent codexHome!
    await f.client.rpc('provider.upsert', {
      id: f.provider.id,
      name: f.provider.name,
      baseUrl: 'https://new-relay.example/v1',
      wireApi: 'responses',
      defaultModel: 'gpt-6.3-astra',
      apiKey: 'sk-new-url-key-99999',
    });
    await f.client.rpc('session.send', { sessionId: s2.id, text: 'after-rotate' });
    await waitUntil(() => adapters.length === 2 && finishAll.length === 1, 3000);
    assert.equal(adapters[1].codexHome, firstCodexHome, 'rotated engine must share persistent codexHome domain for thread/resume');
    finishAll.shift()();
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: s2.id })).session.status === 'idle', 2000);

    // 5. Simulate crash recovery of a dispatched job -> manual queue.resume MUST succeed (no UNIQUE conflict!) (P1-09)
    const crashReqId = randomUUID();
    const jobCrash = f.daemon.store.enqueueJob({
      id: crashReqId,
      sessionId: s2.id,
      workspaceId: f.wsA.id,
      providerId: f.provider.id,
      permissionMode: 'project',
      payload: { text: 'crash-resumed-job' },
    });
    f.daemon.store.upsertTurn({ id: 'turn-before-crash', sessionId: s2.id, clientRequestId: crashReqId, status: 'running' });
    f.daemon.store.updateJobStatus(jobCrash.id, 'dispatched');
    f.daemon.recoverInterruptedSessions();
    assert.equal(f.daemon.store.getJob(jobCrash.id).status, 'held');
    await f.client.rpc('queue.resume', { sessionId: s2.id });
    await waitUntil(() => finishAll.length === 1, 2000);
    finishAll.shift()();
    await waitUntil(() => f.daemon.store.getJob(jobCrash.id).status === 'completed', 2000);

    // 6. queue.cancel must reject already-completed job! (P1-14)
    await assert.rejects(f.client.rpc('queue.cancel', { jobId: jobCrash.id }), /非法状态流转/);

    // 7. Deleting provider and recreating with same ID + different URL MUST rotate engine (never reuse old slot!) (P1-17)
    const oldProviderId = f.provider.id;
    const countBeforeDel = adapters.length;
    await f.client.rpc('provider.delete', { id: oldProviderId });
    await f.client.rpc('provider.upsert', {
      id: oldProviderId,
      name: 'Recreated Provider',
      baseUrl: 'https://recreated-relay.example/v1',
      wireApi: 'responses',
      defaultModel: 'gpt-6.3-astra',
      apiKey: 'sk-recreated-key-12345',
    });
    await f.client.rpc('session.update', { sessionId: s2.id, providerId: oldProviderId });
    await f.client.rpc('session.send', { sessionId: s2.id, text: 'after-recreate' });
    await waitUntil(() => adapters.length === countBeforeDel + 1 && finishAll.length === 1, 3000);
    finishAll.shift()();
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: s2.id })).session.status === 'idle', 2000);

    // 8. Restart recovery invalidates pending approvals & live route guard rejects stale approval resolution! (P1-15)
    const staleAppr = f.daemon.store.createApproval({
      sessionId: s2.id,
      turnId: 'turn-dead',
      method: 'item/fileChange/requestApproval',
      riskLevel: 'project_write',
      localOnly: false,
      payload: {},
    });
    await assert.rejects(
      f.client.rpc('approval.resolve', { approvalId: staleAppr.id, decision: 'approved' }),
      /已失效|已自动取消/,
    );
  } finally {
    await f.daemon.stop();
  }
});

test('M1b R1-regression-11: cross-chunk split secret redaction in SSE/events, item/completed aggregatedOutput preservation, SSE >2000 replay pagination, and shared host.lock', async t => {
  const secret = ['sk', 'proj', 'SPLIT_ACROSS_TWO_CHUNKS_987654321'].join('-');
  const f = await createTestDaemon(t, {
    adapterFactory: opts => new FakeEngineAdapter(opts, {
      onStartTurn(adapter, { externalThreadId, engineTurnId }) {
        adapter.emit('turnStarted', { threadId: externalThreadId, engineTurnId });
        // Split secret across two chunks AND stream command output before item/completed!
        adapter.emit('delta', { threadId: externalThreadId, engineTurnId, itemId: 'm-sec', role: 'assistant', kind: 'agentMessage', field: 'text', delta: '前缀 password=RawPass99 ' + secret.slice(0, 14) });
        adapter.emit('delta', { threadId: externalThreadId, engineTurnId, itemId: 'm-sec', role: 'assistant', kind: 'agentMessage', field: 'text', delta: secret.slice(14) + ' 后缀' });
        adapter.emit('delta', { threadId: externalThreadId, engineTurnId, itemId: 'cmd-1', role: 'activity', kind: 'commandExecution', field: 'output', delta: 'streamed-line-1\n' });
        adapter.emit('item', {
          threadId: externalThreadId,
          engineTurnId,
          phase: 'completed',
          item: { id: 'cmd-1', type: 'commandExecution', command: 'echo hi', status: 'completed', aggregatedOutput: 'streamed-line-1\nfinal-line-2' },
        });
        adapter.emit('turnCompleted', { threadId: externalThreadId, engineTurnId, status: 'completed' });
      },
    }),
  });
  try {
    // Shared host.lock prevents Desktop ProfileStore from co-writing the same dataRoot (P1-06)
    await assert.rejects(acquireRuntimeLock(f.daemon.dataRoot), /独立客户端已经在运行/);

    // Provider config rejects nested array secret & non-integer contextWindow (P0-06, P1-05)
    await assert.rejects(
      f.client.rpc('provider.upsert', { name: 'Bad', baseUrl: 'https://api.openai.com/v1', config: { contextWindow: '999\nevil=1' } }),
      /整数/,
    );

    const { session } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '脱敏与分页回放' });
    await f.client.rpc('session.send', { sessionId: session.id, text: 'run' });
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: session.id })).session.status === 'idle', 2000);

    // Verify ZERO split secret or password leaked into SQLite events table! (P0-06)
    const { events } = await f.client.rpc('events.since', { afterSeq: 0, sessionId: session.id, limit: 500 });
    const joinedDeltas = events.filter(e => e.kind === 'item.delta').map(e => e.payload.delta).join('');
    assert.equal(joinedDeltas.includes(secret), false, 'split secret MUST NOT reconstruct from SSE/events deltas');
    assert.equal(joinedDeltas.includes('RawPass99'), false, 'password=... MUST be scrubbed in events');

    // Verify item/completed aggregatedOutput preserved command output! (P1-20)
    const { messages } = await f.client.rpc('session.messages', { sessionId: session.id });
    const cmdMsg = messages.find(m => m.id === 'cmd-1');
    assert.ok(cmdMsg?.output?.includes('final-line-2'), 'commandExecution aggregatedOutput must be preserved');

    // Verify SSE replay across > 2,000 events drops ZERO events! (P1-33)
    const baseSeq = f.daemon.store.getLatestEventSeq();
    f.daemon.store.withSavepoint(() => {
      for (let i = 1; i <= 2050; i++) {
        f.daemon.store.appendEvent({ sessionId: session.id, kind: 'synthetic.tick', payload: { n: i } });
      }
    });
    const replayed = [];
    const sub = f.client.subscribeEvents({
      afterSeq: baseSeq,
      sessionId: session.id,
      onEvent: ev => { if (ev.kind === 'synthetic.tick') replayed.push(ev.payload.n); },
    });
    await waitUntil(() => replayed.length >= 2050, 5000);
    sub.close();
    assert.equal(replayed.length, 2050, 'SSE must paginate and replay all 2050 missed events without drop');
    assert.equal(replayed[0], 1);
    assert.equal(replayed.at(-1), 2050);
  } finally {
    await f.daemon.stop();
  }
});

test('M1b R2-regression-12: distinct tokens, insert-only session.create, patchUpdated/movePath approval, shared-slot watchdog+turnStarted, untagged turnCompleted, cross-approval split secret & depth>16, provider codexHome isolation, pool capacity recovery, frozen target URL/path, steer retry, reasoningEffort=null rotate, >200KB output, and SSE backpressure', async t => {
  // 1. Duplicate auth/remote tokens rejected at construction (P0-01)
  const tmpDir = await testDirectory(t);
  assert.throws(() => new TheCodeDaemon({
    dataRoot: path.join(tmpDir, 'dup-tok'),
    authToken: 'same-token',
    remoteToken: 'same-token',
  }), /互不相同/);

  // 2. CodexAdapter patchUpdated + camelCase movePath + mismatch fail-closed (P0-03)
  const wsCheck = path.join(tmpDir, 'ws-approval');
  const outsideCheck = path.join(tmpDir, 'outside-approval');
  await fs.mkdir(wsCheck, { recursive: true });
  await fs.mkdir(outsideCheck, { recursive: true });
  await fs.writeFile(path.join(wsCheck, 'ok.txt'), 'ok');

  const rCamel = await classifyApprovalRisk({
    method: 'item/fileChange/requestApproval',
    params: { grantRoot: wsCheck },
    workspacePath: wsCheck,
    trackedItem: { changes: [{ path: 'ok.txt', kind: { type: 'update', movePath: path.join(outsideCheck, 'escaped.txt') } }] },
  });
  assert.equal(rCamel.localOnly, true, 'camelCase movePath escaping workspace must lock to localOnly');

  const rMismatch = await classifyApprovalRisk({
    method: 'item/fileChange/requestApproval',
    params: { grantRoot: wsCheck, changes: [{ path: 'ok.txt', kind: { type: 'update' } }] },
    workspacePath: wsCheck,
    trackedItem: { changes: [{ path: 'other.txt', kind: { type: 'update' } }] },
  });
  assert.equal(rMismatch.localOnly, true, 'disagreement between params.changes and trackedItem must fail-closed');

  const fakeCodex = new CodexAdapter({
    id: 'test-patch',
    binary: 'unused',
    codexHome: path.join(tmpDir, 'ch'),
    dataRoot: tmpDir,
    workspacePath: wsCheck,
    provider: { baseUrl: 'https://api.openai.com/v1', wireApi: 'responses' },
  });
  fakeCodex.closed = false;
  fakeCodex.rpc = { closed: false };
  const emittedApprovals = [];
  fakeCodex.on('approvalRequest', ev => emittedApprovals.push(ev));
  fakeCodex.handleNotification({
    method: 'item/started',
    params: { threadId: 't1', turnId: 'u1', item: { id: 'fc1', type: 'fileChange', changes: [{ path: 'ok.txt', kind: { type: 'update' } }] } },
  });
  // Mid-flight patchUpdated mutates the fileChange to escape workspace via movePath!
  fakeCodex.handleNotification({
    method: 'item/fileChange/patchUpdated',
    params: { threadId: 't1', turnId: 'u1', itemId: 'fc1', changes: [{ path: 'ok.txt', kind: { type: 'update', movePath: path.join(outsideCheck, 'sneaky.txt') } }] },
  });
  fakeCodex.handleServerRequest({
    id: 77,
    method: 'item/fileChange/requestApproval',
    params: { threadId: 't1', turnId: 'u1', itemId: 'fc1', grantRoot: wsCheck },
  });
  await waitUntil(() => emittedApprovals.length === 1, 2000);
  assert.equal(emittedApprovals[0].localOnly, true, 'patchUpdated escaping workspace MUST override initial item/started cache');

  // 3. Full daemon integration for all remaining R2 P0/P1 cases
  const adapters = [];
  const secretKnown = ['sk', 'proj', 'CROSS_APPROVAL_SECRET_888777666'].join('-');
  const secretUnknown = ['gh', 'p_UnknownFormatSplitToken999888777666555444333'].join('');
  let steerShouldFail = true;
  let sharedSlotSlowRelease = null;
  let sharedSlotSlowAdapter = null;
  let sharedSlotSlowThread = null;
  let activeFinisher = null;

  const f = await createTestDaemon(t, {
    maxEngines: 1,
    adapterFactory: opts => {
      const a = new FakeEngineAdapter(opts, {
        onStartTurn(adapter, info) {
          if (info.text === 'hold-forever') {
            adapter.emit('turnStarted', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId });
            activeFinisher = () => adapter.emit('turnCompleted', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId, status: 'completed' });
            return;
          }
          if (info.text === 'split-secret-cross-approval') {
            adapter.emit('turnStarted', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId });
            adapter.emit('delta', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId, itemId: 's1', role: 'assistant', kind: 'agentMessage', field: 'text', delta: '前 ' + secretKnown.slice(0, 12) });
            adapter.emit('delta', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId, itemId: 's2', role: 'assistant', kind: 'agentMessage', field: 'text', delta: '未知前 ' + secretUnknown.slice(0, 14) });
            // Interleaved approval on another item MUST NOT flush open stream redaction buffers!
            adapter.emit('approvalRequest', { serverId: 501, method: 'item/fileChange/requestApproval', threadId: info.externalThreadId, engineTurnId: info.engineTurnId, riskLevel: 'project_write', localOnly: false, params: {} });
            adapter.emit('delta', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId, itemId: 's1', role: 'assistant', kind: 'agentMessage', field: 'text', delta: secretKnown.slice(12) + ' 后' });
            adapter.emit('delta', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId, itemId: 's2', role: 'assistant', kind: 'agentMessage', field: 'text', delta: secretUnknown.slice(14) + ' 后' });
            // >200KB aggregatedOutput MUST NOT be clipped at 200,000 chars!
            const bigOut = 'A'.repeat(205000) + 'END_205K_MARKER';
            adapter.emit('item', {
              threadId: info.externalThreadId,
              engineTurnId: info.engineTurnId,
              phase: 'completed',
              item: { id: 'big-cmd', type: 'commandExecution', command: 'big', status: 'completed', aggregatedOutput: bigOut },
            });
            adapter.emit('turnCompleted', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId, status: 'completed' });
            return;
          }
          if (info.text === 'untagged-complete-test') {
            adapter.emit('turnStarted', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId });
            // Emit bogus turnCompleted missing engineTurnId AND another missing status -> BOTH must NOT mark completed!
            adapter.emit('turnCompleted', { threadId: info.externalThreadId, engineTurnId: null, status: 'completed' });
            adapter.emit('turnCompleted', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId, status: null });
            activeFinisher = () => adapter.emit('turnCompleted', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId, status: 'completed' });
            return;
          }
          adapter.emit('turnStarted', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId });
          setTimeout(() => adapter.emit('turnCompleted', { threadId: info.externalThreadId, engineTurnId: info.engineTurnId, status: 'completed' }), 20);
        },
        onInterrupt(adapter, { externalThreadId, engineTurnId }) {
          // Immediate normal interrupt ack (10ms) to prove normal stop does NOT wait for 650ms watchdog!
          setTimeout(() => adapter.emit('turnCompleted', { threadId: externalThreadId, engineTurnId, status: 'interrupted' }), 10);
        },
      });
      const origStartTurn = a.startTurn.bind(a);
      a.startTurn = async params => {
        if (params.text === 'watchdog-then-turnStarted-then-rpc-timeout') {
          sharedSlotSlowAdapter = a;
          sharedSlotSlowThread = params.externalThreadId;
          await new Promise((_, reject) => {
            sharedSlotSlowRelease = () => reject(new Error('RPC startTurn timed out'));
          });
        }
        return origStartTurn(params);
      };
      const origSteer = a.steerTurn.bind(a);
      a.steerTurn = async params => {
        if (steerShouldFail) {
          steerShouldFail = false;
          throw new Error('transient steer failure');
        }
        return origSteer(params);
      };
      adapters.push(a);
      return a;
    },
  });

  try {
    // (a) Remote session.create is INSERT-only -> cannot overwrite existing session (P0-02)
    const { session: sOrig } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '原会话不可覆写' });
    await assert.rejects(
      f.remoteClient.rpc('session.create', { id: sOrig.id, workspaceId: f.wsB.id, providerId: f.provider.id, title: '远程篡改' }),
      /已存在/,
    );
    assert.equal((await f.client.rpc('session.get', { sessionId: sOrig.id })).session.title, '原会话不可覆写');

    // (b) Remote session.stop blocked when session has queued 'full' job (P0-02)
    await f.client.rpc('session.send', { sessionId: sOrig.id, text: 'hold-forever' });
    await waitUntil(() => Boolean(activeFinisher), 2000);
    await f.client.rpc('session.send', { sessionId: sOrig.id, text: 'queued-full', permissionMode: 'full' });
    await assert.rejects(
      f.remoteClient.rpc('session.stop', { sessionId: sOrig.id }),
      /本机完全访问权限/,
    );

    // (c) Failed steer marks receipt 'failed' and allows retrying same clientRequestId (P1-12)
    const retrySteerId = randomUUID();
    await assert.rejects(f.client.rpc('session.steer', { sessionId: sOrig.id, text: '补充A', clientRequestId: retrySteerId }), /transient steer failure/);
    const retried = await f.client.rpc('session.steer', { sessionId: sOrig.id, text: '补充A', clientRequestId: retrySteerId });
    assert.equal(retried.steered, true);
    assert.equal(retried.duplicate, false);

    // (d) Normal session.stop settles cleanly via turnCompleted(interrupted) well under 650ms watchdog! (P1-14)
    const tStop0 = Date.now();
    await f.client.rpc('session.stop', { sessionId: sOrig.id });
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: sOrig.id })).session.status === 'idle', 400);
    assert.ok(Date.now() - tStop0 < 400, 'normal stop must settle immediately on engine ack without hitting 650ms watchdog');
    activeFinisher = null;

    // (e) Held job blocks new session.send from jumping ahead! (P1-10)
    const jumped = await f.client.rpc('session.send', { sessionId: sOrig.id, text: 'must-not-jump-held' });
    assert.equal(jumped.queued, true, 'new send MUST queue behind existing held jobs instead of jumping ahead');

    // (f) Cross-approval split secret + unknown-format split secret + >200KB aggregatedOutput + 18-level deep scrub (P0-06, P1-20)
    const { session: sSec } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '跨审批脱敏' });
    await f.client.rpc('session.send', { sessionId: sSec.id, text: 'split-secret-cross-approval' });
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: sSec.id })).session.status === 'idle', 2000);
    const secEvents = (await f.client.rpc('events.since', { afterSeq: 0, sessionId: sSec.id, limit: 500 })).events;
    const secStream = secEvents.filter(e => e.kind === 'item.delta').map(e => e.payload.delta).join('');
    assert.equal(secStream.includes(secretKnown), false, 'known secret split across approval must NOT reconstruct');
    assert.equal(secStream.includes(secretUnknown), false, 'unknown secret split across approval must NOT reconstruct');
    assert.equal(secStream.includes(secretUnknown.slice(20)), false, 'unknown secret tail suffix must NOT leak');
    const secMsgs = (await f.client.rpc('session.messages', { sessionId: sSec.id })).messages;
    const bigCmdMsg = secMsgs.find(m => m.id === 'big-cmd');
    assert.ok(bigCmdMsg?.output?.includes('END_205K_MARKER'), '>200KB aggregatedOutput must survive unclipped');
    assert.equal(bigCmdMsg.output.length, 205000 + 'END_205K_MARKER'.length);

    // 18-level nested secret in event payload MUST fold instead of leaking raw secret (P0-06)
    let deepPayload = secretKnown;
    for (let i = 0; i < 18; i++) deepPayload = [deepPayload];
    const deepEv = f.daemon.store.appendEvent({ sessionId: sSec.id, kind: 'deep.test', payload: { nested: deepPayload } });
    assert.equal(JSON.stringify(deepEv.payload).includes(secretKnown), false, 'depth>16 secret must be folded, never leaked');
    assert.ok(JSON.stringify(deepEv.payload).includes('嵌套过深已折叠'));

    // (g) Untagged turnCompleted (missing engineTurnId or status) MUST NOT complete turn (P0-05)
    const { session: sUntag } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '无轮次号防误结' });
    await f.client.rpc('session.send', { sessionId: sUntag.id, text: 'untagged-complete-test' });
    await waitUntil(() => Boolean(activeFinisher), 2000);
    await new Promise(r => setTimeout(r, 60));
    // First untagged completion was ignored; second status=null completion either failed or didn't mark completed
    const untagTurns = f.daemon.store.db.prepare('SELECT status FROM turns WHERE session_id = ?').all(sUntag.id);
    assert.ok(!untagTurns.some(r => r.status === 'completed'), 'missing engineTurnId or missing status MUST NEVER yield completed');
    activeFinisher?.();
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: sUntag.id })).session.status === 'idle', 2000);
    activeFinisher = null;

    // (h) Shared-slot watchdog + late turnStarted BEFORE RPC timeout STILL calls interruptTurn! (P0-04)
    const { session: sBusy } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '共享槽位活任务' });
    const { session: sWatch } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, title: '共享槽位看门狗' });
    await f.client.rpc('session.send', { sessionId: sBusy.id, text: 'hold-forever' });
    await waitUntil(() => Boolean(activeFinisher), 2000);
    await f.client.rpc('session.send', { sessionId: sWatch.id, text: 'watchdog-then-turnStarted-then-rpc-timeout' });
    await waitUntil(() => Boolean(sharedSlotSlowRelease), 2000);
    await f.client.rpc('session.stop', { sessionId: sWatch.id });
    // Wait past 650ms watchdog so activeTurns removes sWatch!
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: sWatch.id })).session.status === 'idle', 2000);
    // Now engine emits late turnStarted BEFORE RPC times out -> daemon MUST interrupt it!
    sharedSlotSlowAdapter.emit('turnStarted', { threadId: sharedSlotSlowThread, engineTurnId: 'late-eturn-watchdog-99' });
    await waitUntil(() => sharedSlotSlowAdapter.interruptedTurns.some(x => x.engineTurnId === 'late-eturn-watchdog-99'), 2000);
    sharedSlotSlowRelease();
    await new Promise(r => setTimeout(r, 60));

    // Finish sBusy so the watchdog-rotated draining slot retires cleanly
    activeFinisher();
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: sBusy.id })).session.status === 'idle', 2000);
    activeFinisher = null;

    // (i) Provider B on SAME workspace fails ENGINE_POOL_FULL while Provider A holds the active slot (maxEngines=1),
    //     does NOT poison pendingByKey, and gets a DISTINCT codexHome once Provider A finishes! (P0-07, P1-07)
    await f.client.rpc('session.send', { sessionId: sBusy.id, text: 'hold-forever' });
    await waitUntil(() => Boolean(activeFinisher), 2000);
    const activeProvAAdapter = adapters.at(-1);

    const { provider: provB } = await f.client.rpc('provider.upsert', {
      name: 'Provider B',
      kind: 'openai-responses',
      baseUrl: 'https://relay-b.example/v1',
      wireApi: 'responses',
      defaultModel: 'gpt-6.3-astra',
      apiKey: 'sk-prov-b-key-12345',
    });
    const { session: sProvB } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: provB.id, title: '第二服务商同目录' });
    const adapterCountBeforeFull = adapters.length;
    await f.client.rpc('session.send', { sessionId: sProvB.id, text: 'first-hit-pool-full' });
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: sProvB.id })).session.status === 'idle', 2000);
    assert.equal(adapters.length, adapterCountBeforeFull, 'Provider B must fail ENGINE_POOL_FULL while Provider A occupies maxEngines=1');
    const failedProvBTurns = f.daemon.store.db.prepare('SELECT status, error_text FROM turns WHERE session_id = ?').all(sProvB.id);
    assert.ok(failedProvBTurns.some(r => r.status === 'failed' && String(r.error_text || '').includes('内存安全上限')));

    // Finish Provider A's busy turn -> slot frees up -> retry Provider B MUST SUCCEED (pendingByKey NOT poisoned)!
    activeFinisher();
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: sBusy.id })).session.status === 'idle', 2000);
    activeFinisher = null;

    const adapterCountBeforeB = adapters.length;
    await f.client.rpc('session.send', { sessionId: sProvB.id, text: 'second-after-slot-free' });
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: sProvB.id })).session.status === 'idle', 2000);
    assert.equal(adapters.length, adapterCountBeforeB + 1, 'Provider B must recover cleanly after ENGINE_POOL_FULL');
    assert.notEqual(adapters.at(-1).codexHome, activeProvAAdapter.codexHome, 'two providers on SAME workspace MUST NOT share writable codexHome');

    // (j) Same-ID workspace path edit holds queued job! (P1-11)
    const { session: sFreeze } = await f.client.rpc('session.create', { workspaceId: f.wsA.id, providerId: f.provider.id, reasoningEffort: 'high', title: '冻结目录与清空推理档' });
    await f.client.rpc('session.send', { sessionId: sFreeze.id, text: 'hold-forever' });
    await waitUntil(() => Boolean(activeFinisher), 2000);
    const qFrozen = await f.client.rpc('session.send', { sessionId: sFreeze.id, text: 'frozen-for-workA' });
    // Mutate wsA's path IN PLACE using the SAME workspace ID!
    await f.client.rpc('workspace.upsert', { id: f.wsA.id, name: 'ProjA-Moved', path: f.workB });
    activeFinisher();
    await waitUntil(async () => (await f.client.rpc('queue.list', { sessionId: sFreeze.id })).jobs.find(j => j.id === qFrozen.jobId)?.status === 'held', 2000);
    activeFinisher = null;

    // (k) Direct session.send clearing sticky reasoningEffort 'high' -> null rotates engine! (P1-16)
    await f.client.rpc('queue.cancel', { jobId: qFrozen.jobId });
    const countBeforeNullEffort = adapters.length;
    await f.client.rpc('session.send', { sessionId: sFreeze.id, text: 'clear-effort', reasoningEffort: null });
    await waitUntil(async () => (await f.client.rpc('session.get', { sessionId: sFreeze.id })).session.status === 'idle', 2000);
    assert.equal(adapters.length, countBeforeNullEffort + 1, 'clearing reasoningEffort to null via direct send MUST rotate engine');

    // (l) SSE replay honors res.write() === false backpressure and pauses until 'drain' (P1-33)
    const fakeReq = new EventEmitter();
    fakeReq.method = 'GET';
    fakeReq.url = '/v3/events?afterSeq=0';
    fakeReq.headers = { authorization: `Bearer ${f.daemon.authToken}` };
    const fakeRes = new EventEmitter();
    let writes = 0;
    fakeRes.writableEnded = false;
    fakeRes.destroyed = false;
    fakeRes.writableLength = 0;
    fakeRes.writeHead = () => {};
    fakeRes.flushHeaders = () => {};
    fakeRes.write = () => {
      writes++;
      return false; // Always signal backpressure!
    };
    fakeRes.destroy = () => { fakeRes.destroyed = true; fakeRes.emit('close'); };

    const ssePromise = f.daemon.handleHttpRequest(fakeReq, fakeRes);
    await new Promise(r => setTimeout(r, 40));
    assert.equal(writes, 1, 'SSE replay MUST pause after first write()===false instead of flooding slow client');
    fakeRes.emit('drain');
    await new Promise(r => setTimeout(r, 40));
    assert.equal(writes, 2, 'SSE replay MUST advance exactly one event on drain');
    fakeRes.destroy();
    await ssePromise;
  } finally {
    await f.daemon.stop();
  }
});
