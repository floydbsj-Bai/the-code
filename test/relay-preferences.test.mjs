import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv, randomUUID } from 'node:crypto';
import { AgentHost } from '../src/agent-host.mjs';
import { ProfileStore } from '../src/profile-store.mjs';
import { renderConfig } from '../src/policy.mjs';
import { RelayCredentials, RELAY_CREDENTIAL_FILE } from '../src/relay-credentials.mjs';
import { testHost, testDirectory, waitFor } from './helpers.mjs';

function testCodec() {
  const key = randomBytes(32);
  return {
    available: () => true,
    encrypt(value) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      const bytes = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
    },
    decrypt(bytes) {
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

test('remembered relay credentials survive restart and model/project changes, stay scoped to exact endpoint, and forget persists', async t => {
  const codec = testCodec(), { host, root, settings } = await testHost(t, { credentialCodec: codec });
  await host.invoke('configure', { ...settings, executionMode: 'project', rememberKey: true });
  const first = host.state().profileId;
  const bytes = await fs.readFile(path.join(root, RELAY_CREDENTIAL_FILE), 'utf8');
  assert.ok(!bytes.includes(settings.apiKey));
  assert.equal(host.state().keyStorage.remembered, true);
  assert.ok(!JSON.stringify(host.state()).includes(settings.apiKey));
  await host.invoke('configure', { ...settings, model: 'another-model', apiKey: '' });
  assert.equal(host.state().hasKey, true);
  await host.invoke('configure', { ...settings, baseUrl: 'https://relay.example/other', apiKey: '' });
  assert.equal(host.state().hasKey, false);
  await host.invoke('selectProfile', { profileId: first });
  assert.equal(host.state().hasKey, true);
  await host.close();
  const reopened = await new AgentHost({ runtimeRoot: root, credentialCodec: codec }).init();
  t.after(() => reopened.close());
  assert.equal(reopened.state().hasKey, true);
  assert.equal(reopened.state().settings.executionMode, 'project');
  await reopened.invoke('forgetKey');
  assert.equal(reopened.state().hasKey, false);
  assert.equal(reopened.state().keyStorage.remembered, false);
  const loaded = await new RelayCredentials(root, codec).init();
  assert.equal(loaded.get(settings.baseUrl), '');
});

test('session-only opt out removes persisted key, unavailable or damaged secure storage still permits session use', async t => {
  const codec = testCodec(), { host, root, settings } = await testHost(t, { credentialCodec: codec });
  await host.invoke('configure', { ...settings, rememberKey: true });
  await host.invoke('configure', { ...settings, apiKey: '', rememberKey: false });
  assert.equal(host.state().hasKey, true);
  assert.equal(host.state().keyStorage.remembered, false);
  await host.close();
  const file = path.join(root, RELAY_CREDENTIAL_FILE);
  await fs.writeFile(file, 'corrupt encrypted file');
  const reopened = await new AgentHost({ runtimeRoot: root, credentialCodec: codec }).init();
  t.after(() => reopened.close());
  assert.ok(reopened.state().keyStorage.issue);
  await reopened.invoke('configure', { ...settings, rememberKey: false });
  assert.equal(reopened.state().hasKey, true);
  assert.equal(await fs.readFile(file, 'utf8'), 'corrupt encrypted file');
  const data = await testHost(t);
  await data.host.invoke('configure', { ...data.settings, rememberKey: false });
  assert.equal(data.host.state().hasKey, true);
  await assert.rejects(fs.stat(path.join(data.root, RELAY_CREDENTIAL_FILE)), { code: 'ENOENT' });
});

test('execution preference preserves thread identity and applies to new/resumed threads and every turn', async t => {
  const { host, settings, root } = await testHost(t);
  let threadId, profile;
  for (const [mode, approval, sandbox, type] of [
    ['read-only', 'on-request', 'read-only', 'readOnly'],
    ['project', 'on-request', 'workspace-write', 'workspaceWrite'],
    ['full', 'never', 'danger-full-access', 'dangerFullAccess'],
  ]) {
    await host.invoke('configure', { ...settings, executionMode: mode });
    profile ??= host.state().profileId;
    assert.equal(host.state().profileId, profile);
    await host.invoke('connect');
    const calls = [], request = host.rpc.request.bind(host.rpc);
    host.rpc.request = (method, params) => { calls.push({ method, params }); return request(method, params); };
    if (!threadId) { await host.invoke('newThread'); threadId = host.state().activeThread; }
    else await host.invoke('resumeThread', { threadId });
    const threadCall = calls.find(c => c.method.startsWith('thread/'));
    assert.equal(threadCall.params.approvalPolicy, approval);
    assert.equal(threadCall.params.sandbox, sandbox);
    await host.invoke('send', { threadId, text: 'preference fixture', requestId: randomUUID() });
    await waitFor(() => !host.state().activeTurn);
    const turn = calls.find(c => c.method === 'turn/start').params;
    assert.equal(turn.approvalPolicy, approval);
    assert.equal(turn.sandboxPolicy.type, type);
    const config = await fs.readFile(path.join(host.state().profileRoot, 'config.toml'), 'utf8');
    assert.ok(config.includes(`sandbox_mode = "${sandbox}"`));
    await host.invoke('disconnect');
  }
  await host.close();
  const store = await new ProfileStore(root).init();
  await store.assertProfile(store.selected);
  assert.equal(store.selected.threads[0].id, threadId);
  assert.equal(store.selected.settings.executionMode, 'full');
});

test('legacy default migrates to project only after exact config validation; explicit read-only stays', async t => {
  const root = await testDirectory(t), store = await new ProfileStore(root).init();
  const settings = { baseUrl: 'https://relay.example/v1', model: 'legacy', workspacePath: path.join(root, 'workspace') };
  const record = await store.configure(settings);
  const legacy = renderConfig({ ...settings, executionMode: 'read-only' });
  assert.ok(legacy.endsWith('experimental_use_profile = false\n'));
  assert.equal(record.settings.executionMode, undefined);
  const file = path.join(store.profileRoot(record.id), 'config.toml');
  await fs.writeFile(file, legacy);
  const reloaded = await new ProfileStore(root).init();
  await reloaded.assertProfile(reloaded.selected);
  assert.match(await fs.readFile(file, 'utf8'), /sandbox_mode = "workspace-write"/);
  await reloaded.configure({ ...settings, executionMode: 'read-only' });
  await reloaded.assertProfile(reloaded.selected);
  assert.equal(await fs.readFile(file, 'utf8'), legacy);
});

test('forget queued during a credential save wins and never leaves the pending key remembered', async t => {
  const root = await testDirectory(t), codec = testCodec();
  const vault = await new RelayCredentials(root, codec).init();
  await Promise.all([vault.set('https://relay.example/v1', 'FAKE_QUEUED_KEY'), vault.forget('https://relay.example/v1')]);
  assert.equal(vault.has('https://relay.example/v1'), false);
  const reloaded = await new RelayCredentials(root, codec).init();
  assert.equal(reloaded.has('https://relay.example/v1'), false);
});
