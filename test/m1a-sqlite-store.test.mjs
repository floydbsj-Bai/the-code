import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { zstdCompressSync } from 'node:zlib';
import { SqliteStore, BLOB_THRESHOLD_BYTES } from '../src/v3/sqlite-store.mjs';
import { importLegacyDataReadOnly, projectSeededCatalogToProfileStore } from '../src/v3/legacy-importer.mjs';
import { AgentHost } from '../src/agent-host.mjs';
import { profileId as computeProfileId } from '../src/policy.mjs';
import { createRuntimeSnapshot, restoreRuntimeSnapshot } from '../src/runtime-snapshot.mjs';
import { testDirectory, testHost } from './helpers.mjs';

async function treeDigest(dir) {
  const entries = [];
  async function walk(rel = '') {
    const abs = path.join(dir, rel);
    const items = (await fs.readdir(abs, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const childRel = rel ? `${rel}/${item.name}` : item.name;
      const childAbs = path.join(dir, childRel);
      if (item.isDirectory()) {
        entries.push({ path: childRel, kind: 'dir' });
        await walk(childRel);
      } else if (item.isFile()) {
        const bytes = await fs.readFile(childAbs);
        entries.push({ path: childRel, kind: 'file', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
      }
    }
  }
  await walk();
  return entries;
}

test('M1a: SqliteStore enforces zero-secret storage, WAL checkpoint shrink, daily backups, 300ms delta batching, and >64KB blob offloading', async t => {
  const root = await testDirectory(t);
  const secret = ['sk', 'proj', 'SYNTHETIC_SECRET_NEVER_WRITE_TO_DB_9999'].join('-');
  const store = await new SqliteStore(root, {
    deltaFlushMs: 80,
    knownSecrets: () => [secret],
    enableDailyBackup: true,
  }).init();
  t.after(() => store.close());

  // 1. Reject raw secret fields in provider records
  assert.throws(() => store.upsertProvider({
    name: 'Bad Provider',
    baseUrl: 'https://relay.example/v1',
    apiKey: secret,
  }), /严禁写入明文密钥/);

  const provider = store.upsertProvider({
    name: 'OpenAI Relay',
    kind: 'openai-responses',
    baseUrl: 'https://relay.example/v1',
    defaultModel: 'gpt-6.3-astra',
    credentialRef: 'endpoint:https://relay.example/v1',
  });
  const workspace = store.upsertWorkspace({ name: 'DemoProj', path: path.join(root, 'proj') });
  const session = store.upsertSession({
    workspaceId: workspace.id,
    providerId: provider.id,
    title: '单库底座验证',
    model: 'gpt-6.3-astra',
  });

  // 2. 300ms streaming delta batching + secret scrubbing
  for (let i = 0; i < 20; i++) {
    store.appendItemDelta(session.id, 'stream-1', `块${i} `, { turnId: 'turn-1', role: 'assistant', kind: 'agentMessage' });
  }
  store.appendItemDelta(session.id, 'stream-1', `包含密钥 ${secret} 与网关沙箱`, { turnId: 'turn-1', role: 'assistant', kind: 'agentMessage' });
  assert.equal(store.pendingDeltas.size, 1, 'deltas coalesce into one pending slot');
  await new Promise(r => setTimeout(r, 150));
  assert.equal(store.pendingDeltas.size, 0, 'batch timer flushed deltas');

  // 3. >64KB large output external blob offloading (lossless hydration)
  const hugeText = '大输出内容段-'.repeat(12000) + 'TAIL_MARKER_OK';
  assert.ok(Buffer.byteLength(hugeText, 'utf8') > BLOB_THRESHOLD_BYTES);
  const hugeCmdOut = 'X'.repeat(80000) + 'CMD_END';
  const storedLarge = store.upsertMessage(session.id, {
    id: 'large-1',
    turnId: 'turn-1',
    role: 'activity',
    kind: 'commandExecution',
    text: hugeText,
    output: hugeCmdOut,
  });
  assert.ok(storedLarge.blobSha256, 'text > 64KB must offload to external blob');
  assert.ok(storedLarge.blobBytes > BLOB_THRESHOLD_BYTES);

  const hydrated = store.getSessionMessages(session.id, { hydrateBlobs: true });
  const largeMsg = hydrated.find(m => m.id === 'large-1');
  assert.equal(largeMsg.text, hugeText, 'hydrated text must match byte-for-byte without clipping');
  assert.equal(largeMsg.output, hugeCmdOut, 'hydrated output must match byte-for-byte without clipping');

  // 4. Verify 1-char & 2-char Chinese search works cleanly
  assert.equal(store.searchMessages({ query: '网' }).matches.length >= 1, true);
  assert.equal(store.searchMessages({ query: '网关' }).matches.length >= 1, true);
  assert.equal(store.searchMessages({ query: '沙箱' }).matches.length >= 1, true);

  // 5. Daily backup created and pruned properly
  const backups = await fs.readdir(store.backupsDir);
  assert.ok(backups.some(f => /^daily-\d{4}-\d{2}-\d{2}\.sqlite$/.test(f)), 'daily rolling backup must exist');

  // 6. Close shrinks WAL to 0 and raw DB file contains ZERO plaintext secrets
  store.close();
  const walBytes = await fs.stat(`${store.dbPath}-wal`).then(s => s.size, () => 0);
  assert.equal(walBytes, 0, 'WAL must truncate to 0 on clean close');
  const rawDbBytes = await fs.readFile(store.dbPath);
  assert.equal(rawDbBytes.includes(Buffer.from(secret)), false, 'raw sqlite file must contain ZERO plaintext secrets');
});

test('M1a: AgentHost + LocalConversations via SqliteStore breaks 64-session / 200-item / 16KB caps and supports 1-char Chinese search', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings);
  const record = host.store.selected;

  // Seed 72 sessions (exceeding old 64-session cap)
  for (let i = 0; i < 72; i++) {
    const tid = `sess-unbounded-${String(i).padStart(3, '0')}`;
    await host.store.addThread(record, { id: tid, modelProvider: 'bai_relay' });
    const items = i === 0
      // Exceed old 200-item & 16KB per-message caps on the oldest thread!
      ? Array.from({ length: 230 }, (_, idx) => ({
        id: `m-${idx}`,
        role: idx % 2 === 0 ? 'user' : 'assistant',
        type: idx % 2 === 0 ? 'userMessage' : 'agentMessage',
        text: idx === 0
          ? `早期超长对话开头锚记：${'甲'.repeat(18000)} 结尾锚点Z9`
          : `第 ${idx} 条完整保留消息`,
      }))
      : [{ id: 'm-0', role: 'user', type: 'userMessage', text: `第 ${i} 个会话的普通内容` }];
    host.localConversations.syncToPrimaryDb(record, tid, items, new Date(1700000000000 + i * 1000).toISOString(), []);
  }

  // Oldest thread (0, beyond 64 limit!) must be readable in full with all 230 items and >16KB unclipped text
  const oldest = await host.invoke('conversationRead', { profileId: record.id, threadId: 'sess-unbounded-000' });
  assert.equal(oldest.availability, 'available');
  assert.equal(oldest.truncated, false);
  assert.equal(oldest.items.length, 230);
  assert.ok(oldest.items[0].text.includes('结尾锚点Z9'), 'text beyond 16KB must not be truncated');

  // 1-char Chinese search ('锚') and 2-char Chinese search ('锚点') find oldest thread beyond 64 limit!
  const hit1 = await host.invoke('conversationSearch', { query: '锚' });
  assert.ok(hit1.matches.some(m => m.threadId === 'sess-unbounded-000'), '1-char Chinese search must hit thread #0');
  const hit2 = await host.invoke('conversationSearch', { query: '锚点' });
  assert.ok(hit2.matches.some(m => m.threadId === 'sess-unbounded-000'), '2-char Chinese search must hit thread #0');
});

test('M1a: strictly read-only legacy importer prioritizes complete rollouts, handles .zst and corrupt tail, never touches source or credentials, and is idempotent', async t => {
  const base = await testDirectory(t);
  const sourceDir = path.join(base, 'legacy-source');
  const targetDir = path.join(base, 'v3-target');
  const profId = 'p-' + 'a'.repeat(24);
  const projId = 'proj-' + randomUUID();
  const sessDir = path.join(sourceDir, 'profiles', profId, 'sessions', '2026', '12', '10');
  await fs.mkdir(sessDir, { recursive: true });

  // Decoy credential file that MUST NEVER be opened or leaked
  const decoySecret = ['sk', 'proj', 'DECOY_CREDENTIAL_NEVER_READ_9876543210'].join('-');
  await fs.writeFile(path.join(sourceDir, 'relay-credentials.json'), JSON.stringify({ schema: 1, encrypted: decoySecret }));

  await fs.writeFile(path.join(sourceDir, 'profiles.json'), JSON.stringify({
    schema: 2,
    selected: profId,
    selectedProject: projId,
    projects: {
      [projId]: { id: projId, name: 'MyRepo', createdAt: '2026-12-01T00:00:00.000Z', mounts: { local: path.join(base, 'repo') } },
    },
    profiles: {
      [profId]: {
        id: profId,
        projectId: projId,
        createdAt: '2026-12-01T00:00:00.000Z',
        settings: { baseUrl: 'https://relay.example/v1', model: 'gpt-6.3-astra', workspacePath: path.join(base, 'repo') },
        threads: [
          { id: 'thread-full', title: '完整原始对话', projectId: projId, createdAt: '2026-12-10T01:00:00.000Z' },
          { id: 'thread-zst', title: '压缩归档对话', projectId: projId, createdAt: '2026-12-10T02:00:00.000Z' },
          { id: 'thread-corrupt', title: '尾行残缺对话', projectId: projId, createdAt: '2026-12-10T03:00:00.000Z' },
          { id: 'thread-cache-only', title: '早期仅缓存对话', projectId: projId, createdAt: '2026-12-10T04:00:00.000Z' },
        ],
      },
    },
  }, null, 2));

  // 1. Full rollout (should win over truncated cache for thread-full!)
  const fullRollout = [
    { timestamp: '2026-12-10T01:00:00.000Z', type: 'session_meta', payload: { id: 'thread-full', cwd: path.join(base, 'repo'), model_provider: 'bai_relay' } },
    { timestamp: '2026-12-10T01:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '帮我查一下网关配置和沙箱限制' }] } },
    { timestamp: '2026-12-10T01:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: '帮我查一下网关配置和沙箱限制' } }, // duplicate event -> must dedupe
    { timestamp: '2026-12-10T01:00:05.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完整原文回复：未被缓存截断的细节。' }] } },
  ].map(o => JSON.stringify(o)).join('\n') + '\n';
  await fs.writeFile(path.join(sessDir, 'rollout-2026-12-10-thread-full.jsonl'), fullRollout);

  // 2. Compressed .zst rollout
  const zstRollout = [
    { timestamp: '2026-12-10T02:00:00.000Z', type: 'session_meta', payload: { id: 'thread-zst', cwd: path.join(base, 'repo'), model_provider: 'bai_relay' } },
    { timestamp: '2026-12-10T02:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: '压缩包里的独有关键词：巡航测试' } },
  ].map(o => JSON.stringify(o)).join('\n') + '\n';
  await fs.writeFile(path.join(sessDir, 'rollout-2026-12-10-thread-zst.jsonl.zst'), zstdCompressSync(Buffer.from(zstRollout, 'utf8')));

  // 3. Rollout with truncated/corrupt last JSONL line -> imported as partial with warning
  const corruptRollout = [
    JSON.stringify({ timestamp: '2026-12-10T03:00:00.000Z', type: 'session_meta', payload: { id: 'thread-corrupt', cwd: path.join(base, 'repo'), model_provider: 'bai_relay' } }),
    JSON.stringify({ timestamp: '2026-12-10T03:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: '残缺文件的有效第一条' } }),
    '{"type":"event_msg","payload":{"truncated_line',
  ].join('\n');
  await fs.writeFile(path.join(sessDir, 'rollout-2026-12-10-thread-corrupt.jsonl'), corruptRollout);

  // 4. Legacy cache containing truncated thread-full (must be IGNORED in favor of rollout) + thread-cache-only (fallback partial)
  await fs.writeFile(path.join(sourceDir, 'profiles', profId, 'bai-local-read.json'), JSON.stringify({
    schema: 1,
    product: 'bai-independent-local-read',
    profileId: profId,
    entries: [
      { threadId: 'thread-full', observedAt: '2026-12-10T01:00:10.000Z', truncated: true, items: [{ id: 'c1', role: 'assistant', type: 'agentMessage', text: '被截断的旧缓存副本' }] },
      { threadId: 'thread-cache-only', observedAt: '2026-12-10T04:00:10.000Z', truncated: true, items: [{ id: 'c2', role: 'user', type: 'userMessage', text: '早期仅存缓存的记录' }] },
    ],
  }));

  const digestBefore = await treeDigest(sourceDir);
  const store = await new SqliteStore(targetDir, { enableDailyBackup: false }).init();
  t.after(() => store.close());

  const first = await importLegacyDataReadOnly({ sourceDataRoot: sourceDir, store });
  assert.equal(first.importedSessions, 2, 'thread-full + thread-zst cleanly imported');
  assert.equal(first.partialSessions, 2, 'thread-corrupt + thread-cache-only marked partial');
  assert.equal(first.skippedSessions, 0);
  assert.equal(first.failedFiles, 0);

  // Verify thread-full came from complete rollout (2 deduped messages), NOT truncated cache!
  const fullMsgs = store.getSessionMessages(`legacy-${profId}-thread-full`);
  assert.equal(fullMsgs.length, 2, 'duplicate event_msg must be deduped 1-to-1 against response_item');
  assert.ok(fullMsgs[1].text.includes('未被缓存截断的细节'));
  assert.ok(!fullMsgs.some(m => m.text.includes('被截断的旧缓存副本')));

  // Verify zst rollout and cache fallback are searchable
  assert.equal(store.searchMessages({ query: '巡航' }).matches.length, 1);
  assert.equal(store.searchMessages({ query: '仅存缓存' }).matches.length, 1);

  // Verify re-running import is 100% idempotent
  const second = await importLegacyDataReadOnly({ sourceDataRoot: sourceDir, store });
  assert.equal(second.importedSessions, 0);
  assert.equal(second.partialSessions, 0);
  assert.equal(second.skippedSessions, 4);

  // Verify ZERO bytes written/changed in sourceDir and ZERO decoy credential leaked
  const digestAfter = await treeDigest(sourceDir);
  assert.deepEqual(digestAfter, digestBefore, 'source directory must remain 100% untouched byte-for-byte');
  store.close();
  const rawDb = await fs.readFile(store.dbPath);
  assert.equal(rawDb.includes(Buffer.from(decoySecret)), false, 'decoy credential must never enter SQLite');
});

test('M1a R1-regressions: >500-item live sync preserves early history, >64KB tail search works, session-scoped punctuation search, flushDeltas rollback retains batch, and imported history opens cleanly', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings);
  const record = host.store.selected;
  const tid = 'sess-over-500';
  await host.store.addThread(record, { id: tid, modelProvider: 'bai_relay' });

  // 1. Seed 505 full historical messages, then sync a 500-item live UI slice -> earliest message #0 MUST survive! (P0-10)
  const full505 = Array.from({ length: 505 }, (_, i) => ({
    id: `hist-${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    type: i % 2 === 0 ? 'userMessage' : 'agentMessage',
    text: i === 0 ? '最早历史独家暗号甲子零零一' : `历史消息编号 ${i}`,
  }));
  host.localConversations.syncToPrimaryDb(record, tid, full505, new Date().toISOString(), []);
  host.localConversations.syncToPrimaryDb(record, tid, full505.slice(5), new Date().toISOString(), []);
  const read505 = await host.invoke('conversationRead', { profileId: record.id, threadId: tid });
  assert.equal(read505.items.length, 505, 'live 500-item UI sync must NEVER wipe earlier messages');
  const hitEarly = await host.invoke('conversationSearch', { query: '甲子零零一' });
  assert.ok(hitEarly.matches.some(m => m.threadId === tid), 'earliest message must remain searchable');

  // 2. >64KB text & command output tail keywords are searchable & snippet highlights tail (P1-18, P2-06)
  const sessA = host.primaryDb.upsertSession({ id: 'sess-tail-a', title: '长输出会话A' });
  const sessB = host.primaryDb.upsertSession({ id: 'sess-tail-b', title: '标点隔离会话B' });
  host.primaryDb.upsertMessage(sessA.id, {
    id: 'msg-tail',
    role: 'activity',
    kind: 'commandExecution',
    text: '头'.repeat(30000) + ' 尾部中文关键锚点乙二',
    output: 'O'.repeat(70000) + ' 命令尾标丙三',
  });
  host.primaryDb.upsertMessage(sessB.id, {
    id: 'msg-punct',
    role: 'user',
    kind: 'userMessage',
    text: '纯标点测试 ++ %% "quoted" ___',
  });

  const tailHit1 = host.primaryDb.searchMessages({ query: '乙二' });
  assert.equal(tailHit1.matches.length, 1, 'Chinese keyword beyond 64KB text must be searchable');
  assert.ok(tailHit1.matches[0].snippet.includes('乙二'));

  const tailHit2 = host.primaryDb.searchMessages({ query: '丙三' });
  assert.equal(tailHit2.matches.length, 1, 'Chinese keyword beyond 64KB command output must be searchable');
  assert.ok(tailHit2.matches[0].snippet.includes('丙三'));

  // 3. Session-scoped punctuation & underscore queries MUST stay strictly inside sessionId! (P1-19)
  assert.equal(host.primaryDb.searchMessages({ query: '++', sessionId: sessA.id }).matches.length, 0);
  assert.equal(host.primaryDb.searchMessages({ query: '%%', sessionId: sessA.id }).matches.length, 0);
  assert.equal(host.primaryDb.searchMessages({ query: '___', sessionId: sessA.id }).matches.length, 0);
  assert.equal(host.primaryDb.searchMessages({ query: '++', sessionId: sessB.id }).matches.length, 1);
  assert.equal(host.primaryDb.searchMessages({ query: '___', sessionId: sessB.id }).matches.length, 1);

  // 4. Failed flushDeltas() rollback MUST retain valid pending deltas in memory! (P1-21)
  host.primaryDb.appendItemDelta(sessA.id, 'valid-delta-keep', '重要内容不能丢');
  host.primaryDb.appendItemDelta('nonexistent-fk-session', 'bad-delta', '触发外键失败');
  assert.throws(() => host.primaryDb.flushDeltas());
  assert.ok(host.primaryDb.pendingDeltas.has(`${sessA.id}::valid-delta-keep`), 'valid delta must remain buffered after rollback');
  host.primaryDb.pendingDeltas.delete('nonexistent-fk-session::bad-delta');
  assert.equal(host.primaryDb.flushDeltas(), 1);
  assert.ok(host.primaryDb.getSessionMessages(sessA.id).some(m => m.text === '重要内容不能丢'));

  // 5. Imported session whose legacyProfileId exists in profiles.json without that threadId opens cleanly,
  //    while wrong profileId is rejected! (P1-23)
  const importedTid = 'imported-only-thread-99';
  host.primaryDb.upsertSession({
    id: `legacy-${record.id}-${importedTid}`,
    legacyProfileId: record.id,
    externalThreadId: importedTid,
    title: '仅存主库的导入会话',
  });
  host.primaryDb.upsertMessage(`legacy-${record.id}-${importedTid}`, {
    id: 'imp-1',
    role: 'user',
    kind: 'userMessage',
    text: '导入原文可打开',
  });
  const openedImported = await host.invoke('conversationRead', { profileId: record.id, threadId: importedTid });
  assert.equal(openedImported.availability, 'available');
  assert.equal(openedImported.items[0].text, '导入原文可打开');
  await assert.rejects(
    host.invoke('conversationRead', { profileId: 'p-' + '0'.repeat(24), threadId: importedTid }),
    /此连接不属于本应用/,
  );

  // 6. deleteSession cleans events and orphan blobs cleanly (P2-05)
  const blobSha = host.primaryDb.getSessionMessages(sessA.id, { hydrateBlobs: false }).find(m => m.id === 'msg-tail').blobSha256;
  assert.ok(blobSha);
  host.primaryDb.appendEvent({ sessionId: sessA.id, kind: 'test.ev', payload: { text: 'bye' } });
  host.primaryDb.deleteSession(sessA.id);
  assert.equal(host.primaryDb.listEventsAfter(0, { sessionId: sessA.id }).length, 0);
  assert.equal(host.primaryDb.readBlobSync(blobSha), null, 'orphan blob should be reclaimed after session delete');
});

test('M1a R1-regressions-2: legacy importer blocks symlinked profiles dir, prevents partial rollout from overwriting complete rollout, and runtime snapshot preserves uncommitted WAL transactions', async t => {
  const base = await testDirectory(t);

  // 1. Legacy importer blocks symlinked profiles dir (P1-02)
  const badSource = path.join(base, 'bad-source');
  const outsideDir = path.join(base, 'outside-dir');
  await fs.mkdir(badSource, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.symlink(outsideDir, path.join(badSource, 'profiles'), process.platform === 'win32' ? 'junction' : 'dir');
  const store1 = await new SqliteStore(path.join(base, 'db1'), { enableDailyBackup: false }).init();
  t.after(() => store1.close());
  await assert.rejects(
    importLegacyDataReadOnly({ sourceDataRoot: badSource, store: store1 }),
    /符号链接|越出/,
  );

  // 2. Complete rollout wins over partial/corrupt duplicate rollout for same threadId, and preserves historical updatedAt (P1-24, P2-09)
  const dupSource = path.join(base, 'dup-source');
  const profId = 'p-' + 'b'.repeat(24);
  const sessDir = path.join(dupSource, 'profiles', profId, 'sessions', '2026', '12', '10');
  await fs.mkdir(sessDir, { recursive: true });
  const histTs = '2026-12-01T08:00:00.000Z';
  const completeRollout = [
    JSON.stringify({ timestamp: histTs, type: 'session_meta', payload: { id: 'th-dup', cwd: base, model_provider: 'bai_relay' } }),
    JSON.stringify({ timestamp: histTs, type: 'event_msg', payload: { type: 'user_message', message: '完整内容不能被覆盖' } }),
  ].join('\n') + '\n';
  const corruptLaterName = [
    JSON.stringify({ timestamp: '2026-12-10T09:00:00.000Z', type: 'session_meta', payload: { id: 'th-dup', cwd: base, model_provider: 'bai_relay' } }),
    '{"broken_tail',
  ].join('\n');
  await fs.writeFile(path.join(sessDir, 'rollout-1-complete.jsonl'), completeRollout);
  await fs.writeFile(path.join(sessDir, 'rollout-2-corrupt.jsonl'), corruptLaterName);
  const rep = await importLegacyDataReadOnly({ sourceDataRoot: dupSource, store: store1 });
  assert.equal(rep.importedSessions, 1);
  const dupSess = store1.getSession(`legacy-${profId}-th-dup`);
  assert.equal(dupSess.updatedAt, Date.parse(histTs), 'historical updatedAt must be preserved on import');
  assert.equal(store1.getSessionMessages(dupSess.id)[0].text, '完整内容不能被覆盖');

  // 3. Offline runtime snapshot captures REAL uncheckpointed WAL transactions (stat(-wal).size > 0) AND codex-domains! (P1-25)
  const runtimeDir = path.join(base, 'rt-wal');
  const snapDir = path.join(base, 'snap-out');
  const restoredDir = path.join(base, 'rt-restored');
  await fs.mkdir(runtimeDir, { recursive: true });
  await fs.writeFile(path.join(runtimeDir, 'profiles.json'), JSON.stringify({
    schema: 2, profiles: {}, projects: {}, selected: null, selectedProject: null,
  }, null, 2));
  // Create a real V3 codex-domains session dir + disposable config.toml
  const domainDir = path.join(runtimeDir, 'codex-domains', 'a'.repeat(20));
  await fs.mkdir(path.join(domainDir, 'sessions', '2026', '12', '15'), { recursive: true });
  await fs.writeFile(path.join(domainDir, 'sessions', '2026', '12', '15', 'rollout-1.jsonl'), '{"type":"session_meta"}\n');
  await fs.writeFile(path.join(domainDir, 'config.toml'), 'model = "transient"\n');

  // Spawn a child that commits inside WAL with wal_autocheckpoint=0 and crashes via SIGKILL so -wal is genuinely uncheckpointed on disk!
  const crashEsm = `
    import { pathToFileURL } from 'node:url';
    const { SqliteStore } = await import(pathToFileURL(${JSON.stringify(path.resolve('src/v3/sqlite-store.mjs'))}).href);
    const s = await new SqliteStore(${JSON.stringify(runtimeDir)}, { enableDailyBackup: false }).init();
    s.db.exec('PRAGMA wal_autocheckpoint = 0;');
    s.upsertSession({ id: 'sess-in-wal', title: '仅在WAL里的提交记录' });
    s.upsertMessage('sess-in-wal', { id: 'wal-m1', role: 'user', kind: 'userMessage', text: 'WAL关键事务保活验证' });
    process.kill(process.pid, 'SIGKILL');
  `;
  spawnSync(process.execPath, ['--input-type=module', '-e', crashEsm], { windowsHide: true });
  const walSizeBeforeSnap = await fs.stat(path.join(runtimeDir, 'thecode.sqlite-wal')).then(s => s.size, () => 0);
  assert.ok(walSizeBeforeSnap > 0, `expected genuine uncheckpointed WAL > 0 bytes before snapshot, got ${walSizeBeforeSnap}`);

  await createRuntimeSnapshot({ runtimeRoot: runtimeDir, destination: snapDir });
  await restoreRuntimeSnapshot({ snapshotRoot: snapDir, destination: restoredDir });
  const reopened = await new SqliteStore(restoredDir, { enableDailyBackup: false }).init();
  t.after(() => reopened.close());
  assert.equal(reopened.searchMessages({ query: '保活' }).matches.length, 1, 'restored snapshot must rescue genuine uncheckpointed WAL transactions');
  const restoredRollout = await fs.readFile(path.join(restoredDir, 'codex-domains', 'a'.repeat(20), 'sessions', '2026', '12', '15', 'rollout-1.jsonl'), 'utf8');
  assert.ok(restoredRollout.includes('session_meta'), 'codex-domains sessions must round-trip in offline runtime snapshot');
  await assert.rejects(fs.stat(path.join(restoredDir, 'codex-domains', 'a'.repeat(20), 'config.toml')), { code: 'ENOENT' });
});

test('M1a R2-regressions: syncToPrimaryDb preserves workspace/provider/completenessRank, >64KB tail punctuation search, deleteSession protects daily backup blobs, cross-run importer refuses shrinking history, and conversationRead rejects id spoof', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings);
  const record = host.store.selected;
  const tid = 'sess-r2-preserve';
  await host.store.addThread(record, { id: tid, modelProvider: 'bai_relay' });

  // 1. Pre-existing workspace/provider/completenessRank survive syncToPrimaryDb (P0-10 P1 regression)
  const ws = host.primaryDb.upsertWorkspace({ name: 'KeepWs', path: settings.workspacePath });
  const prov = host.primaryDb.upsertProvider({ name: 'KeepProv', baseUrl: 'https://relay.example/v1' });
  host.primaryDb.upsertSession({
    id: `legacy-${record.id}-${tid}`,
    legacyProfileId: record.id,
    externalThreadId: tid,
    workspaceId: ws.id,
    providerId: prov.id,
    sourceMeta: { completenessRank: 3, importedFrom: 'rollout' },
  });
  host.localConversations.syncToPrimaryDb(record, tid, [{ id: 'm1', role: 'user', type: 'userMessage', text: '增量同步消息' }], new Date().toISOString(), []);
  const afterSync = host.primaryDb.getSession(`legacy-${record.id}-${tid}`);
  assert.equal(afterSync.workspaceId, ws.id, 'syncToPrimaryDb must NOT wipe workspaceId');
  assert.equal(afterSync.providerId, prov.id, 'syncToPrimaryDb must NOT wipe providerId');
  assert.equal(afterSync.sourceMeta.completenessRank, 3, 'syncToPrimaryDb must NOT wipe completenessRank');

  // 2. conversationRead rejects profileId === dbSessionId spoof on imported sessions (P1-23)
  await assert.rejects(
    host.invoke('conversationRead', { profileId: afterSync.id, threadId: afterSync.id }),
    /此连接不属于本应用/,
  );

  // 3. >64KB tail punctuation (`!!!` and `___`) search + totalIsLowerBound + multi-term snippet (P1-18, P2-06)
  const sessBig = host.primaryDb.upsertSession({ id: 'sess-r2-big', title: '普通标题' });
  host.primaryDb.upsertMessage(sessBig.id, {
    id: 'msg-big-punct',
    role: 'assistant',
    kind: 'agentMessage',
    text: '前面普通文字'.repeat(12000) + ' 尾巴关键字甲与乙 !!! ___',
  });
  const pBang = host.primaryDb.searchMessages({ query: '!!!', sessionId: sessBig.id });
  assert.equal(pBang.matches.length, 1, '>64KB tail !!! must be found');
  assert.equal(typeof pBang.totalIsLowerBound, 'boolean');
  const pUnder = host.primaryDb.searchMessages({ query: '___', sessionId: sessBig.id });
  assert.equal(pUnder.matches.length, 1, '>64KB tail ___ must be found');
  const multi = host.primaryDb.searchMessages({ query: '关键 尾巴', sessionId: sessBig.id });
  assert.equal(multi.matches.length, 1);
  assert.ok(multi.matches[0].snippet.includes('尾巴') && multi.matches[0].snippet.includes('关键'));

  // 4. deleteSession protects blobs still referenced by a retained daily backup! (P2-05)
  const backupRoot = await testDirectory(t);
  const bStore = await new SqliteStore(backupRoot, { enableDailyBackup: true }).init();
  t.after(() => bStore.close());
  const bSess = bStore.upsertSession({ id: 'sess-b1', title: '备份保活测试' });
  const bMsg = bStore.upsertMessage(bSess.id, { id: 'm-blob', role: 'assistant', kind: 'agentMessage', text: '大块'.repeat(25000) });
  assert.ok(bMsg.blobSha256);
  // Create a daily backup snapshot that references bMsg.blobSha256 (next day stamp so it writes fresh backup after insert)
  await bStore.ensureDailyBackup(new Date(Date.now() + 86400_000));
  bStore.deleteSession(bSess.id);
  assert.ok(bStore.readBlobSync(bMsg.blobSha256), 'blob still referenced by daily backup MUST NOT be deleted');

  // 5. Cross-run legacy importer refuses equal-rank shorter rollout shrinking existing history (P1-24)
  const impBase = await testDirectory(t);
  const srcA = path.join(impBase, 'src');
  const profId = 'p-' + 'c'.repeat(24);
  const sDir = path.join(srcA, 'profiles', profId, 'sessions', '2026', '12', '10');
  await fs.mkdir(sDir, { recursive: true });
  const rPath = path.join(sDir, 'rollout-1.jsonl');
  await fs.writeFile(rPath, [
    JSON.stringify({ timestamp: '2026-12-10T01:00:00.000Z', type: 'session_meta', payload: { id: 'th-shrink', cwd: srcA } }),
    JSON.stringify({ timestamp: '2026-12-10T01:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: '第一条' } }),
    JSON.stringify({ timestamp: '2026-12-10T01:00:02.000Z', type: 'event_msg', payload: { type: 'user_message', message: '第二条' } }),
  ].join('\n') + '\n');
  const impStore = await new SqliteStore(path.join(impBase, 'db-out'), { enableDailyBackup: false }).init();
  t.after(() => impStore.close());
  await importLegacyDataReadOnly({ sourceDataRoot: srcA, store: impStore });
  assert.equal(impStore.getSessionMessages(`legacy-${profId}-th-shrink`).length, 2);
  // Replace rollout with a SHORTER equal-rank complete rollout -> second import MUST keep 2 messages!
  await fs.writeFile(rPath, [
    JSON.stringify({ timestamp: '2026-12-10T01:00:00.000Z', type: 'session_meta', payload: { id: 'th-shrink', cwd: srcA } }),
    JSON.stringify({ timestamp: '2026-12-10T01:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: '被缩短后的仅一条' } }),
  ].join('\n') + '\n');
  await importLegacyDataReadOnly({ sourceDataRoot: srcA, store: impStore });
  assert.equal(impStore.getSessionMessages(`legacy-${profId}-th-shrink`).length, 2, 'shorter equal-rank rollout must NEVER shrink existing history');
});

test('M1a trial catalog projection: projects non-secret projects & threads read-only into fresh ProfileStore and opens messages from SQLite with zero credentials', async t => {
  const base = await testDirectory(t);
  const srcRoot = path.join(base, 'legacy-src');
  const projDir = path.join(base, 'my-real-proj');
  const trialRoot = path.join(base, 'trial-dst');
  await fs.mkdir(projDir, { recursive: true });

  const settings = { baseUrl: 'https://relay.example/v1', model: 'gpt-6.2-sol', workspacePath: projDir, executionMode: 'project' };
  const pid = computeProfileId(settings);
  const projectId = `proj-${randomUUID()}`;
  const threadId = 'thread-trial-readable-01';
  const sDir = path.join(srcRoot, 'profiles', pid, 'sessions', '2026', '12', '15');
  await fs.mkdir(sDir, { recursive: true });
  await fs.writeFile(path.join(srcRoot, 'relay-credentials.json'), JSON.stringify({ secret: 'SUPER_SECRET_NEVER_READ' }), 'utf8');
  await fs.writeFile(path.join(srcRoot, 'profiles.json'), JSON.stringify({
    schema: 2,
    selected: pid,
    selectedProject: projectId,
    projects: {
      [projectId]: {
        id: projectId,
        name: '示例业务项目',
        icon: 'code',
        color: '#2563eb',
        pinned: true,
        mounts: { local: projDir },
        createdAt: '2026-12-15T01:00:00.000Z',
        workspaceConfirmed: true,
      },
    },
    profiles: {
      [pid]: {
        id: pid,
        projectId,
        settings,
        createdAt: '2026-12-15T01:00:00.000Z',
        threads: [
          {
            id: threadId,
            title: '试用侧边栏可点开的历史会话',
            projectId,
            createdAt: '2026-12-15T01:05:00.000Z',
            pinned: true,
          },
        ],
      },
    },
  }), 'utf8');
  await fs.writeFile(path.join(sDir, 'rollout-1.jsonl'), [
    JSON.stringify({ timestamp: '2026-12-15T01:05:00.000Z', type: 'session_meta', payload: { id: threadId, cwd: projDir } }),
    JSON.stringify({ timestamp: '2026-12-15T01:05:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: '帮我查一下历史消息' } }),
    JSON.stringify({ timestamp: '2026-12-15T01:05:02.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '历史全文已从 SQLite 秒读回来。' }] } }),
  ].join('\n') + '\n', 'utf8');

  const beforeDigest = await treeDigest(srcRoot);

  const trialHost = await new AgentHost({ runtimeRoot: trialRoot, engineVerifier: async () => {} }).init();
  t.after(async () => { await trialHost.close(); });

  const imp = await importLegacyDataReadOnly({ sourceDataRoot: srcRoot, store: trialHost.primaryDb });
  assert.equal(imp.importedSessions, 1);

  const proj = await projectSeededCatalogToProfileStore({
    sourceDataRoot: srcRoot,
    store: trialHost.store,
    primaryDb: trialHost.primaryDb,
  });
  assert.equal(proj.projected, true);
  assert.equal(proj.projects, 1);
  assert.equal(proj.profiles, 1);
  assert.equal(proj.threads, 1);

  // Source directory must remain byte-for-byte untouched, and ZERO credentials copied!
  assert.deepEqual(await treeDigest(srcRoot), beforeDigest);
  await assert.rejects(fs.stat(path.join(trialRoot, 'relay-credentials.json')), { code: 'ENOENT' });

  // Clicking the sidebar thread opens full SQLite transcript with ZERO API key / engine!
  const opened = await trialHost.invoke('openLocalThread', { profileId: pid, threadId });
  assert.equal(opened.activeThread, threadId);
  assert.equal(opened.projects.some(p => p.id === projectId && p.name === '示例业务项目'), true);
  assert.equal(opened.items.length, 2);
  assert.match(opened.items[1].text, /SQLite 秒读回来/);

  // Idempotent: second call is a clean no-op once populated.
  const second = await projectSeededCatalogToProfileStore({
    sourceDataRoot: srcRoot,
    store: trialHost.store,
    primaryDb: trialHost.primaryDb,
  });
  assert.equal(second.projected, false);
});
