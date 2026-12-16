import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AgentHost } from '../src/agent-host.mjs';
import { testHost } from './helpers.mjs';
import { createDraftPersistence } from '../ui/draft-persistence.mjs';

test('host reopens scoped chat/file drafts without restoring credentials or overwriting external edits', async t => {
  let reopened;
  t.after(async () => reopened?.close());
  const { host, root, settings } = await testHost(t);
  await host.invoke('configure', settings);
  const chat = { kind: 'chat', profileId: host.state().profileId, threadId: 'new' };
  await host.invoke('draftSave', { ...chat, text: '未发送中文\n继续编辑' });
  await assert.rejects(host.invoke('draftSave', { ...chat, threadId: 'foreign', text: 'x' }), /归属|属于/);
  await assert.rejects(host.invoke('draftSave', { ...chat, text: settings.apiKey }), /密钥/);
  await fs.writeFile(path.join(settings.workspacePath, '说明.md'), '原文\r\n');
  await fs.writeFile(path.join(settings.workspacePath, '.env'), 'protected');
  const workspace = await host.invoke('workspaceOpen', { workspacePath: settings.workspacePath });
  const original = await host.invoke('workspaceRead', { workspaceId: workspace.id, path: '说明.md' });
  const file = { kind: 'file', workspaceId: workspace.id, root: workspace.root, path: '说明.md', revision: original.revision, text: '本地修改\n' };
  await host.invoke('draftSave', file);
  await assert.rejects(host.invoke('draftSave', { ...file, workspaceId: 'stale' }), /项目已改变/);
  await assert.rejects(host.invoke('draftSave', { ...file, path: '.env' }), /保护/);
  assert.equal(await fs.readFile(path.join(settings.workspacePath, '说明.md'), 'utf8'), '原文\r\n');
  await host.close();
  await fs.writeFile(path.join(settings.workspacePath, '说明.md'), '外部新版本');
  reopened = await new AgentHost({ runtimeRoot: root, engineVerifier: async () => {} }).init();
  const recovered = await reopened.invoke('draftList');
  assert.equal(recovered.find(entry => entry.kind === 'chat').text, '未发送中文\n继续编辑');
  assert.equal(recovered.find(entry => entry.kind === 'file').revision, original.revision);
  assert.equal(reopened.state().hasKey, false);
  await assert.rejects(reopened.invoke('workspaceWrite', { workspaceId: reopened.state().workspace.id, path: file.path, text: file.text, revision: file.revision }), /冲突|变化|版本|修改/);
  assert.equal(await fs.readFile(path.join(settings.workspacePath, '说明.md'), 'utf8'), '外部新版本');
  await reopened.invoke('draftDelete', chat);
  assert.equal((await reopened.invoke('draftList')).filter(entry => entry.kind === 'chat').length, 0);
});

test('damaged recovery file leaves application usable and refuses draft replacement', async t => {
  let reopened;
  t.after(async () => reopened?.close());
  const { host, root } = await testHost(t);
  await host.close();
  await fs.writeFile(path.join(root, 'drafts.json'), '{damaged');
  reopened = await new AgentHost({ runtimeRoot: root, engineVerifier: async () => {} }).init();
  assert.equal(reopened.state().product, '独立 Agent');
  await assert.rejects(reopened.invoke('draftList'));
  assert.equal(await fs.readFile(path.join(root, 'drafts.json'), 'utf8'), '{damaged');
});

test('draft writer retries failed writes with newest text and flush waits for interleaved edits', async () => {
  const calls = []; let release, first = true;
  const identity = { kind: 'chat', profileId: 'p-test', threadId: 'new' };
  const writer = createDraftPersistence({ delay: 10000, invoke: async (method, input) => {
    calls.push([method, input.text]);
    if (first) { first = false; await new Promise(resolve => { release = resolve; }); throw new Error('disk full'); }
  } });
  writer.set(identity, { ...identity, text: 'old' });
  const failed = writer.flush();
  writer.set(identity, { ...identity, text: 'new' }); release();
  await assert.rejects(failed, /disk full/);
  await writer.flush();
  assert.deepEqual(calls, [['draftSave', 'old'], ['draftSave', 'new']]);
  assert.equal(writer.hasPending(), false);
  writer.set(identity, null); await writer.flush();
  assert.equal(calls.at(-1)[0], 'draftDelete');
});

test('host keeps unconfigured new-thread drafts before any connection exists', async t => {
  const { host } = await testHost(t);
  const draft = { kind: 'chat', profileId: 'unconfigured', threadId: 'new' };
  await host.invoke('draftSave', { ...draft, text: '先写下来，连接以后再配' });
  await assert.rejects(host.invoke('draftSave', { ...draft, threadId: 'thread_1', text: 'x' }), /新会话/);
  await assert.rejects(host.invoke('draftSave', { kind: 'chat', profileId: 'p-000000000000000000000000', threadId: 'new', text: 'x' }), /属于/);
  const listed = await host.invoke('draftList');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].profileId, 'unconfigured');
  assert.equal(await host.invoke('draftDelete', draft), true);
  assert.deepEqual(await host.invoke('draftList'), []);
});

test('host scopes form drafts, rejects secrets inside them and never applies them implicitly', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings);
  const profileId = host.state().profileId;
  const settingsDraft = { kind: 'form', formId: 'settings', scopeId: profileId };
  await host.invoke('draftSave', { ...settingsDraft, text: JSON.stringify({ baseUrl: 'https://relay.example/v1', model: 'draft-model', workspacePath: settings.workspacePath, executionMode: 'project', rememberKey: true, reasoningEffort: '', contextWindow: '', autoCompactTokenLimit: '' }) });
  // A restored draft fills fields only; the saved connection is untouched.
  assert.equal(host.state().settings.model, settings.model);
  await host.invoke('draftSave', { kind: 'form', formId: 'rules', scopeId: 'shared', text: '{"personalization":"用中文"}' });
  await host.invoke('draftSave', { kind: 'form', formId: 'mcp', scopeId: `${profileId}:new`, text: '{"name":"浏览器"}' });
  // Scope discipline per form kind.
  await assert.rejects(host.invoke('draftSave', { ...settingsDraft, scopeId: 'shared', text: '{}' }), /属于|范围/);
  await assert.rejects(host.invoke('draftSave', { kind: 'form', formId: 'rules', scopeId: profileId, text: '{}' }), /范围/);
  await assert.rejects(host.invoke('draftSave', { kind: 'form', formId: 'mcp', scopeId: 'p-000000000000000000000000:new', text: '{}' }), /属于/);
  await assert.rejects(host.invoke('draftSave', { kind: 'form', formId: 'unknown', scopeId: 'shared', text: '{}' }), /无效|类型/);
  // The current connection's key can never enter a form draft, whatever field it hides in.
  await assert.rejects(host.invoke('draftSave', { ...settingsDraft, text: JSON.stringify({ note: settings.apiKey }) }), /密钥/);
  const listed = await host.invoke('draftList');
  assert.deepEqual(listed.filter(entry => entry.kind === 'form').map(entry => entry.formId).sort(), ['mcp', 'rules', 'settings']);
  assert.equal(await host.invoke('draftDelete', settingsDraft), true);
  assert.equal((await host.invoke('draftList')).filter(entry => entry.kind === 'form').length, 2);
});
