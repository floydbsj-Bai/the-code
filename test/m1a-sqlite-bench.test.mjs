import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { SqliteStore } from '../src/v3/sqlite-store.mjs';
import { tokenizeCjkUni, tokenizeCjkBi } from '../src/v3/cjk-search.mjs';
import { testDirectory } from './helpers.mjs';

test('M1a scale benchmark: 5,000 sessions / 500,000 messages -> open <= 300ms, 1~2 char Chinese search <= 200ms', { timeout: 60000 }, async t => {
  const root = await testDirectory(t);
  const store = await new SqliteStore(root, { enableDailyBackup: false }).init();
  t.after(() => store.close());

  const SESSIONS = 5000;
  const MSGS_PER_SESSION = 100;
  const corpus = [
    '检查这个项目的 SQLite 索引与本地数据库全文检索是否稳定，确保断电不会损坏账本。',
    'We optimized the SQLite WAL checkpoint and CJK bigram FTS5 index for instant lookups.',
    '排查独立后台主程序的单实例命名管道锁和关闭窗口后不断任务的状态流转。',
    '核对项目恢复点使用原生树快照后的耗时变化，确保不再全盘扫描磁盘。',
    '验证手机与电脑同屏时审批编号单赢家锁定以及高危权限仅限本机确认红线。',
  ];

  const tSeed = Date.now();
  const db = store.db;
  const insSess = db.prepare(`
    INSERT INTO sessions(id, engine_kind, title, permission_mode, owner_host, status, message_count, last_seq, source_meta_json, created_at, updated_at)
    VALUES (?, 'codex', ?, 'project', 'local', 'idle', ?, ?, '{}', ?, ?)
  `);
  const insMsg = db.prepare(`
    INSERT INTO messages(id, session_id, seq, role, kind, text, blob_bytes, meta_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, '{}', ?, ?)
  `);
  const insFts = db.prepare('INSERT INTO messages_fts(rowid, uni, bi) VALUES (?, ?, ?)');

  db.exec('BEGIN');
  let total = 0;
  for (let s = 0; s < SESSIONS; s++) {
    const sid = `bench-s-${String(s).padStart(5, '0')}`;
    const baseTs = 1700000000000 + s * 1000;
    insSess.run(sid, `压测会话 #${s}`, MSGS_PER_SESSION, MSGS_PER_SESSION, baseTs, baseTs + 99);
    for (let m = 0; m < MSGS_PER_SESSION; m++) {
      total++;
      let txt = corpus[(s + m) % corpus.length];
      if (s === 77 && m === 33) txt = '锚点唯一验收暗号：网关与沙箱严格隔离。';
      if (s === 4988 && m === 88) txt = '独立后台主程序压测尾段命中测试：极速秒搜验证。';
      const res = insMsg.run(
        `${sid}-m-${m}`,
        sid,
        m + 1,
        m % 2 === 0 ? 'user' : 'assistant',
        m % 2 === 0 ? 'userMessage' : 'agentMessage',
        txt,
        baseTs + m,
        baseTs + m,
      );
      insFts.run(Number(res.lastInsertRowid), tokenizeCjkUni(txt), tokenizeCjkBi(txt));
    }
  }
  db.exec('COMMIT');
  const seedMs = Date.now() - tSeed;

  assert.equal(total, 500_000);
  const stats = store.stats();
  assert.equal(stats.sessions, 5000);
  assert.equal(stats.messages, 500_000);

  // 1. Open session latency <= 300ms
  const tOpen = performance.now();
  const opened = store.getSessionMessages('bench-s-04988');
  const openMs = Number((performance.now() - tOpen).toFixed(2));
  assert.equal(opened.length, 100);
  assert.ok(openMs <= 300, `open session took ${openMs}ms > 300ms`);

  // 2. 1-char, 2-char, high-frequency, and mixed searches <= 200ms
  const timings = {};
  for (const [q, minHits] of [['锚', 1], ['网关', 1], ['沙箱', 1], ['的', 50], ['项目', 50], ['SQLite 索引', 1], ['独立后台主程序', 1]]) {
    const t0 = performance.now();
    const res = store.searchMessages({ query: q, limit: 50 });
    const ms = Number((performance.now() - t0).toFixed(2));
    timings[q] = { hits: res.matches.length, ms };
    assert.ok(res.matches.length >= minHits, `query "${q}" expected >= ${minHits} hits, got ${res.matches.length}`);
    assert.ok(ms <= 200, `query "${q}" took ${ms}ms > 200ms`);
  }

  // 3. WAL checkpoint shrink & clean close before directory teardown
  store.checkpoint('TRUNCATE');
  store.close();
  const walSize = await fs.stat(`${store.dbPath}-wal`).then(s => s.size, () => 0);
  assert.equal(walSize, 0);

  t.diagnostic(JSON.stringify({ seedMs, openMs, timings, dbMB: Number((stats.dbBytes / 1024 / 1024).toFixed(1)) }));
});
