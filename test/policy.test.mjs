import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { engineEnvironment, validateEndpoint, validateRelayEndpointLegacy, validateSettings, redact, ENGINE_ID, BROWSER_TOOL_GUARD, executionPolicy, validateKey, validateWireApi } from '../src/policy.mjs';
import * as providerPolicy from '../src/v3/provider-policy.mjs';
import { ProfileStore, acquireRuntimeLock } from '../src/profile-store.mjs';
import { testDirectory } from './helpers.mjs';

test('open provider endpoint policy allows official OpenAI/Anthropic/Gemini & loopback while rejecting insecure or credential-bearing URLs', () => {
  // Open V3 endpoints: official providers, HTTPS relays, and local loopback HTTP
  assert.equal(validateEndpoint('https://api.openai.com/v1/'), 'https://api.openai.com/v1');
  assert.equal(validateEndpoint('https://api.anthropic.com/v1/'), 'https://api.anthropic.com/v1');
  assert.equal(validateEndpoint('https://generativelanguage.googleapis.com/v1beta/'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(validateEndpoint('http://localhost:11434/v1/'), 'http://localhost:11434/v1');
  assert.equal(validateEndpoint('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1');
  assert.equal(validateEndpoint('http://[::1]:11434/v1'), 'http://[::1]:11434/v1');
  assert.equal(validateEndpoint('https://relay.example/v1/'), 'https://relay.example/v1');
  assert.equal(validateEndpoint('https://openai.com.relay.example/v1'), 'https://openai.com.relay.example/v1');

  // Security guards MUST still reject remote HTTP, embedded credentials, query/hash injection, and invalid schemes
  for (const url of [
    'http://relay.example/v1',
    'http://api.openai.com/v1',
    'https://key@relay.example/v1',
    'https://user:pass@api.openai.com/v1',
    'http://user:pass@localhost:11434/v1',
    'https://relay.example/v1?api_key=fake',
    'http://localhost:11434/v1?token=abc',
    'https://relay.example/v1#fragment',
    'ftp://relay.example/v1',
  ]) {
    assert.throws(() => validateEndpoint(url), `should reject ${url}`);
    assert.throws(() => providerPolicy.validateProviderEndpoint(url), `provider-policy should reject ${url}`);
  }

  // Canonical exports live in provider-policy.mjs and policy.mjs acts as thin shim
  assert.equal(ENGINE_ID, providerPolicy.ENGINE_ID);
  assert.equal(BROWSER_TOOL_GUARD, providerPolicy.BROWSER_TOOL_GUARD);
  assert.equal(executionPolicy, providerPolicy.executionPolicy);
  assert.equal(validateKey, providerPolicy.validateKey);
  assert.equal(redact, providerPolicy.redact);
  assert.equal(validateWireApi, providerPolicy.validateWireApi);
  assert.equal(validateWireApi('responses'), 'responses');
  assert.equal(validateWireApi('anthropic'), 'anthropic');
  assert.throws(() => validateWireApi('unsupported-proto'));

  // Explicit legacy validator remains available strictly for historical diagnostics
  assert.throws(() => validateRelayEndpointLegacy('https://api.openai.com/v1'));
  assert.throws(() => validateRelayEndpointLegacy('http://127.0.0.1:11434/v1'));
});

test('construct a clean child environment even when parent has foreign keys and proxies', () => {
  const profile = path.resolve('separate-profile');
  const parent = { PATH: 'C:\\unknown\\bin', SystemRoot: 'C:\\Windows', OPENAI_API_KEY: 'official-fake', CODEX_API_KEY: 'old-fake', CODEX_HOME: 'old-home', HTTPS_PROXY: 'http://bad.example', NODE_OPTIONS: '--require unknown', AWS_ACCESS_KEY_ID: 'aws-fake', ANTHROPIC_API_KEY: 'other-fake' };
  const env = engineEnvironment(parent, profile, { baseUrl: 'https://relay.example/v1' }, 'relay-fake');
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'HTTPS_PROXY', 'NODE_OPTIONS', 'AWS_ACCESS_KEY_ID', 'ANTHROPIC_API_KEY']) assert.equal(env[key], undefined);
  assert.equal(env.CODEX_HOME, profile); assert.equal(env.BAI_RELAY_API_KEY, 'relay-fake');
  assert.ok(!env.PATH.includes('unknown')); assert.equal(parent.CODEX_HOME, 'old-home');
});

test('cannot inject config, choose an existing auth directory or reuse a tampered profile', async t => {
  const root = await testDirectory(t); const store = await new ProfileStore(root).init();
  const settings = { baseUrl: 'https://relay.example/v1', model: 'fixture-model', workspacePath: path.join(root, 'workspace') };
  assert.throws(() => validateSettings({ ...settings, modelProvider: 'openai' }));
  assert.throws(() => validateSettings({ ...settings, workspacePath: path.join(root, '.codex') }));
  const first = await store.configure(settings);
  assert.equal((await store.assertProfile(first)), store.profileRoot(first.id));
  await fs.appendFile(path.join(store.profileRoot(first.id), 'config.toml'), '\n# external change');
  await assert.rejects(store.assertProfile(first), /外部修改/);
  await store.configure(settings);
  await fs.writeFile(path.join(store.profileRoot(first.id), 'auth.json'), '{"fixture":true}');
  await assert.rejects(store.assertProfile(first), /认证/);
  await assert.rejects(store.configure(settings), /认证/);
});

test('profiles and thread ownership change with route/model, keys never written to disk', async t => {
  const root = await testDirectory(t); const store = await new ProfileStore(root).init();
  const settings = { baseUrl: 'https://relay.example/v1', model: 'fixture-model', workspacePath: path.join(root, 'workspace') };
  const first = await store.configure(settings); await store.addThread(first, { id: 'thread-A', modelProvider: 'bai_relay' });
  const second = await store.configure({ ...settings, model: 'different-model' });
  assert.notEqual(first.id, second.id); assert.throws(() => store.thread(second, 'thread-A'), /不属于/);
  assert.equal((await store.configure(settings)).threads[0].id, 'thread-A');
  const config = await fs.readFile(path.join(store.profileRoot(first.id), 'config.toml'), 'utf8');
  assert.ok(config.includes('cli_auth_credentials_store = "ephemeral"'));
  assert.ok(!config.includes('fake-test-key'));
});

test('only one host can own the independent runtime', async t => {
  const root = await testDirectory(t); const unlock = await acquireRuntimeLock(root);
  await assert.rejects(acquireRuntimeLock(root), /已经在运行/);
  await unlock(); const release = await acquireRuntimeLock(root); await release();
});

test('reject a linked runtime ancestor before creating or writing through it', async t => {
  const root = await testDirectory(t);
  const target = path.join(root, 'target'); const link = path.join(root, 'linked');
  await fs.mkdir(target);
  await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(new ProfileStore(path.join(link, 'nested')).init(), /链接|联接/);
  assert.deepEqual(await fs.readdir(target), []);
});

test('redact keys in nested events and errors', () => {
  assert.deepEqual(redact({ text: 'error fake-key', nested: [{ authorization: 'token' }] }, ['fake-key']), { text: 'error [已隐藏密钥]', nested: [{ authorization: '[已隐藏密钥]' }] });
});
