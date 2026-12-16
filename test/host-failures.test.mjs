import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { AgentHost } from '../src/agent-host.mjs';
import { testHost, waitFor } from './helpers.mjs';

async function ready(t) {
  const context = await testHost(t);
  await context.host.invoke('configure', context.settings);
  await context.host.invoke('connect'); await context.host.invoke('newThread');
  return context;
}

for (const reason of ['engine-exit', 'disconnect', 'restart']) {
  test(`accepted work remains review-required after ${reason}, without a second tool or inference submission`, async t => {
    let current, host;
    t.after(async () => { if (current && current !== host) await current.close(); });
    const context = await ready(t);
    ({ host } = context); const { root, settings } = context;
    current = host;
    const threadId = host.activeThread, requestId = randomUUID();
    await host.invoke('send', { threadId, requestId, text: 'wait-for-stop' });
    assert.equal(host.store.selected.submissions[requestId].status, 'accepted');
    if (reason === 'engine-exit') {
      host.rpc.child.kill(); await waitFor(() => host.phase === 'disconnected');
      await host.submissionSaves;
    } else await host.invoke('disconnect');
    if (reason === 'restart') {
      await host.close();
      current = await new AgentHost({ runtimeRoot: root, transportFactory: host.transportFactory, engineVerifier: async () => {} }).init();
      await current.invoke('configure', settings);
    }
    await current.invoke('connect'); await current.invoke('resumeThread', { threadId });
    assert.equal(current.state().pendingSubmissions.length, 1);
    await assert.rejects(current.invoke('send', { threadId, requestId: randomUUID(), text: 'wait-for-stop' }), /同一条消息/);
    const duplicate = await current.invoke('send', { threadId, requestId, text: 'wait-for-stop' });
    assert.equal(duplicate.duplicate, true);
    await current.invoke('reviewSubmission', { threadId, requestId });
    assert.equal(current.state().pendingSubmissions.length, 0);
  });
}

test('an already completed submission does not become uncertain when its idle engine exits', async t => {
  const { host } = await ready(t);
  const threadId = host.activeThread, requestId = randomUUID();
  await host.invoke('send', { threadId, requestId, text: 'complete normally' });
  await waitFor(() => !host.activeTurn);
  host.rpc.child.kill(); await waitFor(() => host.phase === 'disconnected');
  await host.submissionSaves;
  assert.equal(host.state().pendingSubmissions.length, 0);
});

test('missing, changed and foreign profile files fail before starting a transport and preserve the source', async t => {
  const { host, settings } = await testHost(t);
  let spawns = 0;
  const originalFactory = host.transportFactory;
  host.transportFactory = options => { spawns++; return originalFactory(options); };
  await assert.rejects(host.invoke('connect'), /保存中转连接/);
  await host.invoke('configure', { ...settings, apiKey: '' });
  await assert.rejects(host.invoke('connect'), /填写密钥/);
  await host.invoke('configure', settings);
  const profile = host.store.profileRoot(host.store.selected.id), configFile = path.join(profile, 'config.toml');
  const config = await fs.readFile(configFile);
  for (const mode of ['missing-config', 'corrupt-config', 'auth.json', '.credentials.json', '.env']) {
    if (mode === 'missing-config') await fs.unlink(configFile);
    else if (mode === 'corrupt-config') await fs.writeFile(configFile, 'model_provider = "openai"\ninvalid = [');
    else await fs.writeFile(path.join(profile, mode), 'synthetic_forbidden_file');
    await assert.rejects(host.invoke('connect'));
    assert.equal(host.phase, 'disconnected'); assert.equal(spawns, 0);
    if (mode === 'missing-config' || mode === 'corrupt-config') await fs.writeFile(configFile, config);
    else { assert.equal(await fs.readFile(path.join(profile, mode), 'utf8'), 'synthetic_forbidden_file'); await fs.unlink(path.join(profile, mode)); }
  }
});

test('a submission RPC timeout retires its transport and blocks a fresh request until explicit history review', async t => {
  const { host } = await ready(t);
  const rpc = host.rpc, transport = rpc.transport;
  const write = transport.send.bind(transport);
  transport.timeoutMs = 80;
  transport.send = message => { if (message.method !== 'turn/start') return write(message); };
  const threadId = host.activeThread, requestId = randomUUID();
  await assert.rejects(host.invoke('send', { threadId, requestId, text: 'withheld request only' }), /超时.*turn\/start/);
  assert.equal(host.phase, 'disconnected'); assert.equal(rpc.closed, true);
  assert.equal(host.store.selected.submissions[requestId].status, 'uncertain');
  await host.invoke('connect'); await host.invoke('resumeThread', { threadId });
  await assert.rejects(host.invoke('send', { threadId, requestId: randomUUID(), text: 'continue after timeout' }), /待核对/);
  await host.invoke('acknowledgeIntentReview', { threadId });
  const next = await host.invoke('send', { threadId, requestId: randomUUID(), text: 'continue after timeout' });
  assert.equal(next.status, 'accepted');
});

test('cold startup marks unfinished work in every saved profile, including a previously reviewed checkpoint', async t => {
  let reopened;
  t.after(async () => reopened?.close());
  const { host, settings, root } = await testHost(t);
  const factory = host.transportFactory;
  await host.invoke('configure', settings);
  await host.invoke('configure', { ...settings, model: 'second-synthetic-model' });
  await host.close();
  const file = path.join(root, 'profiles.json'), index = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const record of Object.values(index.profiles)) record.submissions = { 'synthetic-crash-intent': {
    threadId: 'test-crash-thread', digest: '0'.repeat(64), status: 'accepted', turnId: 'test-crash-turn',
    reviewedAt: '2026-10-22T00:00:00Z', foundInHistory: true,
  } };
  await fs.writeFile(file, JSON.stringify(index));
  reopened = await new AgentHost({ runtimeRoot: root, transportFactory: factory, engineVerifier: async () => {} }).init();
  const disk = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const record of Object.values(disk.profiles)) {
    const submission = record.submissions['synthetic-crash-intent'];
    assert.equal(submission.status, 'uncertain'); assert.equal(submission.reviewRequired, true);
    assert.equal(submission.reviewedAt, undefined); assert.equal(submission.foundInHistory, undefined);
  }
});

test('the shipped 30s initialize timeout closes its owned silent process without connecting to any service', { timeout: 40000 }, async t => {
  const { host, settings } = await testHost(t);
  let child;
  host.transportFactory = ({ env, cwd }) => child = spawn(process.execPath, ['-e', 'process.stdin.resume();'],
    { env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  await host.invoke('configure', settings);
  const started = Date.now();
  await assert.rejects(host.invoke('connect'), /超时.*initialize/);
  assert.ok(Date.now() - started >= 29000);
  assert.equal(host.phase, 'disconnected'); assert.equal(host.rpc, null);
  await waitFor(() => child.exitCode !== null || child.signalCode !== null);
  assert.equal(host.activeTurn, null); assert.equal(host.state().approvals.length, 0);
});
