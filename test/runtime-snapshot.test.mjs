import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AgentHost, ENGINE_PATH } from '../src/agent-host.mjs';
import { ProfileStore, acquireRuntimeLock } from '../src/profile-store.mjs';
import { KnowledgeStore } from '../src/knowledge-store.mjs';
import { SkillPackages } from '../src/skill-packages.mjs';
import { McpStore } from '../src/mcp-store.mjs';
import { PluginStore } from '../src/plugin-store.mjs';
import { DraftStore } from '../src/draft-store.mjs';
import { spawnSync } from 'node:child_process';
import { createRuntimeSnapshot, inspectRuntimeSnapshot, restoreRuntimeSnapshot } from '../src/runtime-snapshot.mjs';
import { buildHistoryArchive } from '../src/history-import.mjs';
import { inspectHistoryArchive } from '../src/history-reader.mjs';
import { historyHash } from '../src/history-format.mjs';
import { SqliteStore } from '../src/v3/sqlite-store.mjs';
import { testDirectory } from './helpers.mjs';

async function file(root, relative, content) {
  const target = path.join(root, ...relative.split('/')); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, content); return target;
}

async function fixture(t) {
  const base = await testDirectory(t), runtime = path.join(base, 'private-runtime'), workspace = path.join(base, '业务项目');
  await fs.mkdir(workspace); await file(workspace, '业务文件.txt', '项目文件单独备份');
  const store = await new ProfileStore(runtime).init();
  const record = await store.configure({ baseUrl: 'https://relay.example/v1', model: 'fixture-model', workspacePath: workspace });
  const root = store.profileRoot(record.id), threadId = randomUUID();
  const relative = `sessions/2026/10/22/rollout-2026-10-22T12-00-00-${threadId}.jsonl`;
  await file(root, relative, [
    { timestamp: '2026-10-22T12:00:00.000Z', type: 'session_meta', payload: { id: threadId, cwd: workspace, model_provider: 'bai_relay', source: 'cli', cli_version: '0.162.1' } },
    { timestamp: '2026-10-22T12:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: '中文历史保留' } },
  ].map(item => JSON.stringify(item) + '\n').join(''));
  await store.addThread(record, { id: threadId, modelProvider: 'bai_relay' });
  const knowledge = await new KnowledgeStore(runtime).init();
  await knowledge.saveRules({ revision: 0, globalRules: '使用中文', projectRules: '保留业务文件', personalization: '简洁' }, workspace);
  await knowledge.saveMemory({ revision: 1, scope: 'project', text: '显式保存的记忆' }, workspace);
  const source = path.join(base, 'skill-source');
  await file(source, 'SKILL.md', '---\nname: snapshot-example\ndescription: 中文快照测试\nlicense: MIT\n---\n读取本地资料。\n');
  const packages = await new SkillPackages(root).init(), preview = await packages.preview({ sourcePath: source });
  const imported = await packages.import({ sourcePath: source, digest: preview.digest, revision: 0 });
  await packages.setEnabled({ id: imported.packages[0].id, enabled: true, revision: imported.revision });
  await packages.prepareEngineSkills();
  const mcp = await new McpStore(root).init();
  await mcp.save({ revision: 0, server: { name: '显式声明', transport: 'http', url: 'https://mcp.example/tools', enabled: false, auth: 'bearer' } });
  await store.writeManagedConfig(record);
  await file(runtime, 'workspace-state.json', JSON.stringify({ schema: 1, root: workspace }));
  const drafts = await new DraftStore(runtime).init();
  await drafts.save({ kind: 'chat', profileId: record.id, threadId, text: '未发送中文草稿' });
  await file(runtime, 'desktop/browser/cache', 'excluded-cache');
  await file(runtime, 'terminal-profile/cache', 'excluded-terminal');
  const db = new DatabaseSync(path.join(root, 'state_5.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL); CREATE TABLE remote_control_enrollments (account_id TEXT); CREATE TABLE device_key_bindings (key_id TEXT);');
  db.prepare('INSERT INTO threads VALUES (?,?)').run(threadId, path.join(root, ...relative.split('/')));
  db.close();
  return { base, runtime, workspace, store, record, root, threadId, relative, knowledge, packages };
}

test('snapshots restore a default and a pinned relay independently, rejecting unexpected nested fields', async t => {
  const f = await fixture(t);
  const snapshot = path.join(f.base, 'relay-snapshot'), restored = path.join(f.base, 'relay-restored');
  const global = { relayId: 'r-' + 'a'.repeat(24), model: 'shared' };
  const pinned = { relayId: 'r-' + 'b'.repeat(24), model: 'shared' };
  const entry = f.store.thread(f.record, f.threadId);
  entry.contextRelayId = global.relayId;
  await f.store.saveModelChoice(f.record, null, global);
  await f.store.saveModelChoice(f.record, entry, pinned);
  await createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: snapshot });
  await restoreRuntimeSnapshot({ snapshotRoot: snapshot, destination: restored });
  const profiles = await new ProfileStore(restored).init();
  assert.deepEqual(profiles.index.defaultModelChoice, global);
  assert.deepEqual(profiles.selected.threads[0].modelChoice, pinned);
  assert.equal(profiles.selected.threads[0].contextRelayId, global.relayId);
  entry.modelChoice.unexpected = true;
  await f.store.save();
  await assert.rejects(createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: path.join(f.base, 'invalid') }), /中转站/);
});

async function historyArchiveFixture(t, paddingBytes = 0) {
  const base = await testDirectory(t), runtime = path.join(base, 'private-runtime');
  const store = await new ProfileStore(runtime).init(); await store.save();
  const source = path.join(base, 'synthetic-source'), id = 'ha-' + randomUUID().replaceAll('-', '');
  await file(source, 'sessions/2026/10/23/rollout-synthetic.jsonl', [
    { type: 'session_meta', payload: { id: 'synthetic-old-thread', cwd: 'C:/synthetic-project', model_provider: 'openai' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '大档案快照与恢复核验' }] } },
  ].map(item => JSON.stringify(item) + '\n').join(''));
  const archive = path.join(runtime, 'history-archives', id);
  await fs.mkdir(path.dirname(archive), { recursive: true });
  const manifest = await buildHistoryArchive({ sourceRoot: source, destination: archive, id, label: '合成大档案' });
  const database = path.join(archive, 'history.sqlite');
  if (paddingBytes) {
    // Keep a genuine readable archive and add real SQLite pages, not a mocked stat.
    const db = new DatabaseSync(database);
    try {
      db.exec('CREATE TABLE snapshot_size_fixture (payload BLOB)');
      db.prepare('INSERT INTO snapshot_size_fixture VALUES (zeroblob(?))').run(paddingBytes);
    } finally { db.close(); }
    const fingerprint = await historyHash(database);
    manifest.databaseBytes = fingerprint.size; manifest.databaseSha256 = fingerprint.sha256;
    await fs.writeFile(path.join(archive, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  }
  return { base, runtime, id, archive, database, manifest, relative: `history-archives/${id}/history.sqlite` };
}

test('history archive SQLite above 64MiB snapshots, inspects and restores with identical hash and readable history', async t => {
  const f = await historyArchiveFixture(t, 65 * 1024 * 1024);
  const snapshot = path.join(f.base, 'large-archive-snapshot'), restored = path.join(f.base, 'large-archive-restored');
  const before = await historyHash(f.database);
  assert.ok(before.size > 64 * 1024 * 1024 && before.size <= 256 * 1024 * 1024);
  const created = await createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: snapshot });
  const entry = created.manifest.files.find(item => item.path === f.relative);
  assert.deepEqual({ size: entry.size, sha256: entry.sha256 }, { size: before.size, sha256: before.sha256 });
  const inspected = await inspectRuntimeSnapshot({ snapshotRoot: snapshot });
  assert.equal(inspected.manifest.files.find(item => item.path === f.relative).sha256, before.sha256);
  await restoreRuntimeSnapshot({ snapshotRoot: snapshot, destination: restored });
  const restoredArchive = path.join(restored, 'history-archives', f.id);
  const after = await historyHash(path.join(restoredArchive, 'history.sqlite'));
  assert.equal(after.size, before.size); assert.equal(after.sha256, before.sha256);
  const result = await inspectHistoryArchive({ root: restoredArchive, id: f.id }, 'search', { query: '大档案' });
  assert.equal(result.threads.length, 1);
  const db = new DatabaseSync(path.join(restoredArchive, 'history.sqlite'), { readOnly: true });
  try {
    assert.equal(Object.values(db.prepare('PRAGMA quick_check').get())[0], 'ok');
    assert.equal(db.prepare('SELECT length(payload) AS bytes FROM snapshot_size_fixture').get().bytes, 65 * 1024 * 1024);
  } finally { db.close(); }
  t.diagnostic(JSON.stringify({ archiveBytes: before.size, archiveSha256: before.sha256, restoredSha256: after.sha256,
    snapshotFiles: created.manifest.files.map(item => ({ path: item.path, size: item.size, sha256: item.sha256 })) }));
});

test('history archive exception keeps ordinary files at 64MiB and rejects SQLite above 256MiB in scan and manifest', async t => {
  const f = await historyArchiveFixture(t), snapshot = path.join(f.base, 'limit-snapshot');
  await createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: snapshot });
  const manifestFile = path.join(snapshot, 'manifest.json'), manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
  for (const [relative, size] of [
    ['profiles.json', 64 * 1024 * 1024 + 1],
    [`history-archives/${f.id}/manifest.json`, 64 * 1024 * 1024 + 1],
    [f.relative, 256 * 1024 * 1024 + 1],
  ]) {
    const invalid = structuredClone(manifest); invalid.files.find(item => item.path === relative).size = size;
    await fs.writeFile(manifestFile, JSON.stringify(invalid));
    await assert.rejects(inspectRuntimeSnapshot({ snapshotRoot: snapshot }), /大小|哈希/);
  }
  await fs.writeFile(manifestFile, JSON.stringify(manifest));
  const ordinary = path.join(f.runtime, 'knowledge.json');
  await fs.writeFile(ordinary, ''); await fs.truncate(ordinary, 64 * 1024 * 1024 + 1);
  const blockedOrdinary = path.join(f.base, 'blocked-ordinary');
  await assert.rejects(createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: blockedOrdinary }), /有限大小/);
  await assert.rejects(fs.stat(blockedOrdinary), { code: 'ENOENT' });
  await fs.rm(ordinary);
  await fs.truncate(f.database, 256 * 1024 * 1024 + 1);
  const blockedArchive = path.join(f.base, 'blocked-archive');
  await assert.rejects(createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: blockedArchive }), /有限大小/);
  await assert.rejects(fs.stat(blockedArchive), { code: 'ENOENT' });
});

test('offline snapshot restores history, rules, explicit memories, skill snapshots and MCP declarations without credentials or project files', async t => {
  const f = await fixture(t), snapshot = path.join(f.base, 'snapshot'), restored = path.join(f.base, 'restored');
  // Host holds only fake credentials in memory; a disconnected host object is not a running desktop owner.
  const host = await new AgentHost({ runtimeRoot: f.runtime, engineVerifier: async () => {} }).init();
  await host.invoke('configure', { ...f.record.settings, apiKey: 'FAKE_SNAPSHOT_RELAY_KEY_84729' });
  const serverId = host.state().mcp.servers[0].id;
  await host.invoke('mcpSetToken', { id: serverId, token: 'FAKE_SNAPSHOT_MCP_TOKEN_28347' });
  await file(f.runtime, 'relay-credentials.json', JSON.stringify({ schema: 1, encrypted: 'synthetic-encrypted-data' }));
  const result = await createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: snapshot });
  await host.close();
  assert.ok(result.manifest.files.some(file => file.path.endsWith(f.relative)));
  assert.ok(result.manifest.files.some(file => file.path.endsWith('/content/SKILL.md')));
  assert.ok(result.manifest.files.some(file => file.path === 'drafts.json'));
  assert.ok(result.manifest.excluded.some(file => file.path === 'workspace'));
  assert.ok(result.manifest.excluded.some(file => file.path.endsWith('/skills')));
  assert.ok(result.manifest.excluded.some(file => file.path === 'desktop'));
  assert.ok(result.manifest.excluded.some(file => file.path === 'relay-credentials.json'));
  assert.ok(!result.manifest.files.some(file => file.path === 'relay-credentials.json'));
  for (const item of result.manifest.files) {
    const bytes = await fs.readFile(path.join(snapshot, 'data', ...item.path.split('/')));
    assert.ok(!bytes.includes(Buffer.from('FAKE_SNAPSHOT_RELAY_KEY_84729')));
    assert.ok(!bytes.includes(Buffer.from('FAKE_SNAPSHOT_MCP_TOKEN_28347')));
  }
  const restoredResult = await restoreRuntimeSnapshot({ snapshotRoot: snapshot, destination: restored });
  await assert.rejects(fs.stat(path.join(restored, 'relay-credentials.json')), { code: 'ENOENT' });
  assert.equal(restoredResult.relocations.length, 1);
  const profiles = await new ProfileStore(restored).init();
  await profiles.assertProfile(profiles.selected);
  assert.equal(profiles.selected.threads[0].id, f.threadId);
  assert.equal(profiles.selected.settings.workspacePath, f.workspace);
  const history = await fs.readFile(path.join(profiles.profileRoot(f.record.id), ...f.relative.split('/')), 'utf8');
  assert.match(history, /中文历史保留/);
  const restoredKnowledge = await new KnowledgeStore(restored).init();
  assert.deepEqual(restoredKnowledge.view(f.workspace), f.knowledge.view(f.workspace));
  const restoredPackages = await new SkillPackages(profiles.profileRoot(f.record.id)).init();
  assert.equal(restoredPackages.view().packages[0].digest, f.packages.view().packages[0].digest);
  assert.equal(restoredPackages.view().packages[0].enabled, true);
  assert.equal((await new DraftStore(restored).init()).list()[0].text, '未发送中文草稿');
  const db = new DatabaseSync(path.join(profiles.profileRoot(f.record.id), 'state_5.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT rollout_path FROM threads').get().rollout_path, path.join(profiles.profileRoot(f.record.id), ...f.relative.split('/'))); } finally { db.close(); }
  assert.deepEqual(await fs.readdir(path.join(restored, 'workspace')), []);
  await assert.rejects(fs.stat(path.join(restored, 'desktop')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(restored, 'host.lock')), { code: 'ENOENT' });
  const originalDb = new DatabaseSync(path.join(f.root, 'state_5.sqlite'), { readOnly: true });
  try { assert.equal(originalDb.prepare('SELECT rollout_path FROM threads').get().rollout_path, path.join(f.root, ...f.relative.split('/'))); } finally { originalDb.close(); }
  await inspectRuntimeSnapshot({ snapshotRoot: snapshot });
});

test('active host lock and existing or overlapping destinations are rejected without overwriting data', async t => {
  const f = await fixture(t), target = path.join(f.base, 'blocked');
  const unlock = await acquireRuntimeLock(f.runtime);
  await assert.rejects(createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: target }), /已经在运行/);
  await assert.rejects(fs.stat(target), { code: 'ENOENT' }); await unlock();
  await fs.mkdir(target); await file(target, 'untouched', 'keep');
  await assert.rejects(createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: target }), /不存在/);
  await assert.rejects(createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: path.join(f.runtime, 'nested') }), /包含|重叠/);
  assert.equal(await fs.readFile(path.join(target, 'untouched'), 'utf8'), 'keep');
});

test('Windows sandbox identities, materialized binaries and maintenance locks are rebuilt rather than restored', async t => {
  const f = await fixture(t), snapshot = path.join(f.base, 'windows-snapshot'), restored = path.join(f.base, 'windows-restored');
  const entries = ['.sandbox/sandbox.log', '.sandbox-bin/bai-agent.exe', 'cap_sid', '.sqlite-maintenance.lock'];
  for (const name of entries) await file(f.root, name, 'machine-bound-data-must-not-migrate');
  const result = await createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: snapshot });
  for (const name of ['.sandbox', '.sandbox-bin', 'cap_sid', '.sqlite-maintenance.lock']) {
    assert.ok(result.manifest.excluded.some(item => item.path === `profiles/${f.record.id}/${name}`));
    assert.ok(!result.manifest.files.some(item => item.path === `profiles/${f.record.id}/${name}` || item.path.startsWith(`profiles/${f.record.id}/${name}/`)));
  }
  await restoreRuntimeSnapshot({ snapshotRoot: snapshot, destination: restored });
  for (const name of entries) await assert.rejects(fs.stat(path.join(restored, 'profiles', f.record.id, name)), { code: 'ENOENT' });
  for (const name of entries) assert.equal(await fs.readFile(path.join(f.root, name), 'utf8'), 'machine-bound-data-must-not-migrate');
});

test('canonical Windows rollout paths relocate within their profile while external namespace paths remain rejected', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t), snapshot = path.join(f.base, 'namespaced-snapshot'), restored = path.join(f.base, 'namespaced-restored');
  const source = path.join(f.root, ...f.relative.split('/'));
  let db = new DatabaseSync(path.join(f.root, 'state_5.sqlite'));
  db.prepare('UPDATE threads SET rollout_path=?').run(path.toNamespacedPath(source)); db.close();
  await createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: snapshot });
  const result = await restoreRuntimeSnapshot({ snapshotRoot: snapshot, destination: restored });
  assert.equal(result.relocations[0].to, path.join(restored, 'profiles', f.record.id, ...f.relative.split('/')));
  db = new DatabaseSync(path.join(f.root, 'state_5.sqlite'));
  db.prepare('UPDATE threads SET rollout_path=?').run(path.toNamespacedPath(path.join(f.base, 'external', 'sessions', 'rollout-other.jsonl'))); db.close();
  const outsideSnapshot = path.join(f.base, 'outside-snapshot');
  await createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: outsideSnapshot });
  await assert.rejects(restoreRuntimeSnapshot({ snapshotRoot: outsideSnapshot, destination: path.join(f.base, 'outside-restored') }), /配置之外/);
});

test('unknown structures, credential files and missing indexed history refuse incomplete snapshots', async t => {
  const f = await fixture(t);
  for (const relative of ['unknown-history.data', `profiles/${f.record.id}/auth.json`, `profiles/${f.record.id}/.env`, `profiles/${f.record.id}/.credentials.json`]) {
    const target = await file(f.runtime, relative, 'FAKE_NOT_READ');
    await assert.rejects(createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: path.join(f.base, 'rejected') }), /拒绝|认证/);
    await fs.rm(target);
  }
  await fs.rm(path.join(f.root, ...f.relative.split('/')));
  await assert.rejects(createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: path.join(f.base, 'missing-history') }), /缺少完整历史/);
});

test('source links, hardlinks, snapshot tampering and manifest traversal are rejected', async t => {
  const f = await fixture(t), snapshot = path.join(f.base, 'snapshot');
  const hardlink = path.join(f.runtime, 'knowledge-link.json');
  await fs.link(path.join(f.runtime, 'knowledge.json'), hardlink);
  await assert.rejects(createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: snapshot }), /链接/);
  await fs.rm(hardlink);
  const link = path.join(f.runtime, 'linked');
  await fs.symlink(f.workspace, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: snapshot }), /链接/);
  await fs.rm(link);
  await createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: snapshot });
  const knowledge = path.join(snapshot, 'data', 'knowledge.json'), original = await fs.readFile(knowledge);
  const externalHardlink = path.join(f.base, 'snapshot-hardlink');
  await fs.link(knowledge, externalHardlink);
  await assert.rejects(inspectRuntimeSnapshot({ snapshotRoot: snapshot }), /链接/);
  await fs.rm(externalHardlink);
  await fs.appendFile(knowledge, ' ');
  await assert.rejects(restoreRuntimeSnapshot({ snapshotRoot: snapshot, destination: path.join(f.base, 'tampered') }), /哈希/);
  await fs.writeFile(knowledge, original);
  const manifestFile = path.join(snapshot, 'manifest.json'), manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
  manifest.files[0].path = '../outside'; await fs.writeFile(manifestFile, JSON.stringify(manifest));
  await assert.rejects(inspectRuntimeSnapshot({ snapshotRoot: snapshot }), /穿越/);
});

test('real dedicated engine creates and resumes its empty thread after restoring into another runtime without inference', { timeout: 30_000 }, async t => {
  if (!ENGINE_PATH || !existsSync(ENGINE_PATH)) {
    t.skip('requires locally built codex-app-server binary (skipped in lite/OSS export checkout)');
    return;
  }
  let host;
  // Node runs after-hooks in registration order: close the owned engine before
  // testDirectory attempts to remove the working directory on Windows.
  t.after(async () => host?.close());
  const base = await testDirectory(t), runtime = path.join(base, 'real-private-runtime'), workspace = path.join(base, 'real-project');
  await fs.mkdir(workspace);
  host = await new AgentHost({ runtimeRoot: runtime }).init();
  const settings = { baseUrl: 'https://relay.example/v1', model: 'snapshot-no-inference', workspacePath: workspace, apiKey: 'fake-real-engine-snapshot-key' };
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread');
  const threadId = host.state().activeThread; await host.close(); host = null;
  const snapshot = path.join(base, 'real-snapshot'), restored = path.join(base, 'real-restored');
  const created = await createRuntimeSnapshot({ runtimeRoot: runtime, destination: snapshot });
  assert.ok(created.manifest.files.some(file => file.path.endsWith('/state_5.sqlite-wal') && file.size > 0), 'real engine WAL is preserved');
  await restoreRuntimeSnapshot({ snapshotRoot: snapshot, destination: restored });
  host = await new AgentHost({ runtimeRoot: restored }).init();
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('resumeThread', { threadId });
  assert.equal(host.state().activeThread, threadId); assert.equal(host.state().items.length, 0);
  assert.equal(host.state().activeTurn, null);
});

test('runtime snapshot round trips initialized plugin center and public automatic-memory settings', async t => {
  const base = await testDirectory(t);
  const runtime = path.join(base, 'runtime'), workspacePath = path.join(base, 'project');
  const snapshot = path.join(base, 'snapshot'), restored = path.join(base, 'restored');
  await fs.mkdir(workspacePath);
  const host = await new AgentHost({ runtimeRoot: runtime }).init();
  let profile;
  try {
    await host.invoke('configure', { baseUrl: 'https://relay.example/v1', model: 'snapshot-test', workspacePath });
    await host.invoke('autoMemorySetEnabled', { enabled: false });
    profile = host.state().profileId;
    await new PluginStore(path.join(runtime, 'profiles', profile)).init();
  } finally { await host.close(); }
  const result = await createRuntimeSnapshot({ runtimeRoot: runtime, destination: snapshot });
  assert.ok(result.manifest.files.some(entry => entry.path === 'auto-memory.json'));
  await restoreRuntimeSnapshot({ snapshotRoot: snapshot, destination: restored });
  const reopened = await new AgentHost({ runtimeRoot: restored }).init();
  try {
    assert.equal(reopened.state().profileId, profile);
    assert.deepEqual((await new PluginStore(path.join(restored, 'profiles', profile)).load()).view(), { revision: 0, records: [] });
    assert.equal(reopened.autoMemory.view().enabled, false);
  } finally { await reopened.close(); }
});

test('schema1 migration preserves archived bytes and resumes native history from the active restored profile without inference', { timeout: 45_000 }, async t => {
  if (!ENGINE_PATH || !existsSync(ENGINE_PATH)) {
    t.skip('requires locally built codex-app-server binary (skipped in lite/OSS export checkout)');
    return;
  }
  let host;
  t.after(async () => host?.close());
  const base = await testDirectory(t), runtime = path.join(base, 'legacy-runtime'), workspacePath = path.join(base, 'project');
  await fs.mkdir(workspacePath);
  const settings = { baseUrl: 'https://relay.example/v1', model: 'migration-no-inference', workspacePath, apiKey: 'fake-migration-key' };
  host = await new AgentHost({ runtimeRoot: runtime }).init();
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread');
  const threadId = host.state().activeThread, currentId = host.state().profileId;
  await host.close(); host = null;
  const index = JSON.parse(await fs.readFile(path.join(runtime, 'profiles.json'), 'utf8'));
  const record = index.profiles[currentId];
  const oldId = 'p-' + createHash('sha256').update(JSON.stringify([record.settings.baseUrl, record.settings.model, workspacePath])).digest('hex').slice(0, 24);
  const original = path.join(runtime, 'profiles', currentId), oldRoot = path.join(runtime, 'profiles', oldId);
  await fs.rename(original, oldRoot);
  const marker = JSON.parse(await fs.readFile(path.join(oldRoot, 'bai-profile.json'), 'utf8'));
  await file(oldRoot, 'bai-profile.json', JSON.stringify({ ...marker, id: oldId }));
  const database = new DatabaseSync(path.join(oldRoot, 'state_5.sqlite'));
  for (const row of database.prepare('SELECT rollout_path FROM threads').all()) {
    database.prepare('UPDATE threads SET rollout_path=? WHERE rollout_path=?').run(path.join(oldRoot, path.relative(original, row.rollout_path)), row.rollout_path);
  }
  database.exec('PRAGMA wal_checkpoint(TRUNCATE)'); database.close();
  delete record.projectId;
  for (const thread of record.threads) delete thread.projectId;
  await file(runtime, 'profiles.json', JSON.stringify({ schema: 1, profiles: { [oldId]: { ...record, id: oldId } }, selected: oldId }));
  const beforeDatabase = await fs.readFile(path.join(oldRoot, 'state_5.sqlite'));
  host = await new AgentHost({ runtimeRoot: runtime }).init();
  assert.equal(host.state().threads.length, 1);
  await host.close(); host = null;
  const archive = path.join(runtime, 'profiles', oldId + '.legacy');
  assert.deepEqual(await fs.readFile(path.join(archive, 'state_5.sqlite')), beforeDatabase);
  const snapshot = path.join(base, 'migration-snapshot'), restored = path.join(base, 'migration-restored');
  const created = await createRuntimeSnapshot({ runtimeRoot: runtime, destination: snapshot });
  assert.deepEqual(created.manifest.archivedProfiles, ['profiles/' + oldId + '.legacy']);
  await inspectRuntimeSnapshot({ snapshotRoot: snapshot });
  await restoreRuntimeSnapshot({ snapshotRoot: snapshot, destination: restored });
  assert.deepEqual(await fs.readFile(path.join(restored, 'profiles', oldId + '.legacy', 'state_5.sqlite')), beforeDatabase);
  host = await new AgentHost({ runtimeRoot: restored }).init();
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('resumeThread', { threadId });
  assert.equal(host.state().activeThread, threadId);
  assert.equal(host.state().activeTurn, null);
  assert.equal(host.state().items.length, 0);
  const active = path.join(restored, 'profiles', host.state().profileId);
  const db = new DatabaseSync(path.join(active, 'state_5.sqlite'), { readOnly: true });
  try {
    const rollout = db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(threadId).rollout_path;
    assert.ok(path.relative(path.toNamespacedPath(active), path.toNamespacedPath(rollout)).startsWith('sessions' + path.sep));
    assert.ok(!rollout.includes('.legacy'));
  } finally { db.close(); }
});

test('migration archives require a matching ownership marker and reject credentials', async t => {
  const f = await fixture(t), archive = f.root + '.legacy';
  await fs.mkdir(archive);
  const marker = await fs.readFile(path.join(f.root, 'bai-profile.json'));
  await file(archive, 'bai-profile.json', marker);
  const owned = await createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: path.join(f.base, 'owned-archive') });
  assert.ok(owned.manifest.files.some(entry => entry.path.endsWith('.legacy/bai-profile.json')));
  await file(archive, 'auth.json', '{"secret":"synthetic-only"}');
  await assert.rejects(createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: path.join(f.base, 'credential-archive') }), /凭据/);
  await fs.unlink(path.join(archive, 'auth.json'));
  await file(archive, 'bai-profile.json', JSON.stringify({ ...JSON.parse(marker), id: 'p-' + '0'.repeat(24) }));
  await assert.rejects(createRuntimeSnapshot({ runtimeRoot: f.runtime, destination: path.join(f.base, 'foreign-archive') }), /归属标记/);
});

test('CLI create, inspect and restore use explicit paths and reject missing or duplicate options', async t => {
  const f = await fixture(t), snapshot = path.join(f.base, 'cli-snapshot'), restored = path.join(f.base, 'cli-restored');
  const script = path.resolve(import.meta.dirname, '..', 'scripts', 'runtime-snapshot.mjs');
  for (const args of [
    ['create', '--runtime', f.runtime, '--destination', snapshot],
    ['inspect', '--snapshot', snapshot],
    ['restore', '--snapshot', snapshot, '--destination', restored],
  ]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
    assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).result, 'passed');
  }
  for (const args of [['create'], ['inspect', '--snapshot', snapshot, '--snapshot', snapshot], ['restore', '--snapshot', snapshot, '--destination', restored]]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
    assert.equal(result.status, 1); assert.equal(JSON.parse(result.stderr).result, 'failed');
  }
});

test('pure V3 SQLite data root without profiles.json snapshots, inspects, restores, and rejects foreign sqlite files', async t => {
  const base = await testDirectory(t);
  const v3Root = path.join(base, 'pure-v3-runtime');
  const workspaceDir = path.join(base, 'v3-workspace');
  const snapshot = path.join(base, 'v3-snapshot');
  const restored = path.join(base, 'v3-restored');
  await fs.mkdir(workspaceDir, { recursive: true });

  const store = await new SqliteStore(v3Root, { enableDailyBackup: true }).init();
  const ws = store.upsertWorkspace({ name: 'V3PureProj', path: workspaceDir });
  const sess = store.upsertSession({ workspaceId: ws.id, title: '纯单库快照验证' });
  const bigText = '纯V3快照大块内容-'.repeat(5000) + 'BLOB_TAIL_OK';
  const msg = store.upsertMessage(sess.id, { id: 'm-blob', role: 'assistant', kind: 'agentMessage', text: bigText });
  assert.ok(msg.blobSha256, 'expected blob offload');
  store.setKv('acp_configs', { agy: { preset: 'agy', command: 'agy', args: ['acp'] } });
  store.close();

  // Add V3-only artifacts: codex-domains rollout + excluded daemon.json / extension-credentials.json
  await file(v3Root, `codex-domains/${'b'.repeat(20)}/sessions/2026/12/16/rollout-v3.jsonl`, '{"type":"session_meta"}\n');
  await file(v3Root, 'daemon.json', JSON.stringify({ pid: 999999, token: 'FAKE_DAEMON_TOKEN_EXCLUDED' }));
  await file(v3Root, 'extension-credentials.json', JSON.stringify({ schema: 1, encrypted: 'FAKE_EXT_CRED_EXCLUDED' }));
  await assert.rejects(fs.stat(path.join(v3Root, 'profiles.json')), { code: 'ENOENT' });

  const created = await createRuntimeSnapshot({ runtimeRoot: v3Root, destination: snapshot });
  assert.ok(created.manifest.files.some(item => item.path === 'thecode.sqlite'));
  assert.ok(!created.manifest.files.some(item => item.path === 'profiles.json'));
  assert.ok(created.manifest.excluded.some(item => item.path === 'daemon.json'));
  assert.ok(created.manifest.excluded.some(item => item.path === 'extension-credentials.json'));
  assert.ok(created.manifest.excluded.some(item => item.path === 'backups'));
  assert.deepEqual(created.manifest.projectPaths, [workspaceDir]);

  await inspectRuntimeSnapshot({ snapshotRoot: snapshot });
  await restoreRuntimeSnapshot({ snapshotRoot: snapshot, destination: restored });
  await assert.rejects(fs.stat(path.join(restored, 'profiles.json')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(restored, 'daemon.json')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(restored, 'extension-credentials.json')), { code: 'ENOENT' });

  const reopened = await new SqliteStore(restored, { enableDailyBackup: false }).init();
  t.after(() => reopened.close());
  assert.equal(reopened.listWorkspaces().length, 1);
  assert.equal(reopened.listWorkspaces()[0].path, workspaceDir);
  assert.equal(reopened.getSessionMessages(sess.id, { hydrateBlobs: true })[0].text, bigText);
  assert.deepEqual(reopened.getKv('acp_configs').agy.args, ['acp']);

  // Foreign non-TheCode sqlite file without profiles.json MUST be rejected cleanly without leaving host.lock!
  const foreignRoot = path.join(base, 'foreign-sqlite');
  await fs.mkdir(foreignRoot, { recursive: true });
  const foreignDb = new DatabaseSync(path.join(foreignRoot, 'thecode.sqlite'));
  try {
    foreignDb.exec("CREATE TABLE random_data (x TEXT); INSERT INTO random_data VALUES ('nope');");
  } finally {
    foreignDb.close();
  }
  await assert.rejects(
    createRuntimeSnapshot({ runtimeRoot: foreignRoot, destination: path.join(base, 'foreign-snap') }),
    /归属标识无效/,
  );
  await assert.rejects(fs.stat(path.join(foreignRoot, 'host.lock')), { code: 'ENOENT' });
});
