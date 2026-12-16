// This is an inert projection, not an engine rollout importer or a backup.
// Only allowlisted session files are read. Auth/config/DB/attachments are never opened.
import fs from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createZstdDecompress, constants as zstd } from 'node:zlib';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTick } from 'node:timers/promises';
import { HISTORY_APPLICATION_ID, HISTORY_LIMITS as LIMIT, HISTORY_PRODUCT, HISTORY_ID, containsPath,
  historyAbsolute, historyDirectory, historyFile, historyHash, historyText, fileIdentity } from './history-format.mjs';
import { deriveHistoryTitle } from './history-title.mjs';

async function sourceFiles(root, signal) {
  const files = []; let directories = 0;
  async function walk(relative, depth) {
    signal?.throwIfAborted();
    const directory = path.join(root, relative);
    try { await historyDirectory(directory); } catch (error) { if (error.code === 'ENOENT' && depth === 0) return; throw error; }
    if (++directories > LIMIT.directories) throw new Error('历史目录数量超过上限。');
    for (const entry of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('rollout-') && /\.jsonl(?:\.zst)?$/.test(entry.name)) {
        if (!/^rollout-[A-Za-z0-9_.-]+\.jsonl(?:\.zst)?$/.test(entry.name)) throw new Error('历史文件名无效。');
        const name = path.join(relative, entry.name);
        await historyFile(path.join(root, name), LIMIT.sourceFile);
        files.push(name);
        if (files.length > LIMIT.files) throw new Error('历史文件数量超过上限。');
      } else if (/^\d{2,4}$/.test(entry.name) && depth < 3) await walk(path.join(relative, entry.name), depth + 1);
    }
  }
  for (const folder of ['sessions', 'archived_sessions']) await walk(folder, 0);
  if (!files.length) throw new Error('来源中没有受支持的 sessions / archived_sessions 会话文件。');
  return files;
}

function message(record) {
  const value = record.payload;
  if (record.type === 'response_item' && value?.type === 'message' && ['user', 'assistant'].includes(value.role)) {
    if (!Array.isArray(value.content)) return null;
    const parts = [];
    for (const part of value.content) {
      if (['input_text', 'output_text', 'text'].includes(part?.type) && typeof part.text === 'string') parts.push(part.text);
      else if (['input_image', 'output_image', 'image', 'input_audio', 'output_audio'].includes(part?.type)) parts.push('[附件引用：未读取或导入附件]');
    }
    return { role: value.role, text: parts.join('\n'), kind: 'response' };
  }
  if (record.type === 'event_msg' && ['user_message', 'agent_message'].includes(value?.type) && typeof value.message === 'string') {
    return { role: value.type === 'user_message' ? 'user' : 'assistant', text: value.message, kind: 'event' };
  }
  return null;
}

export async function buildHistoryArchive({ sourceRoot, destination, id, label = '', secrets = [], signal, onProgress = () => {} }) {
  const root = historyAbsolute(sourceRoot), target = historyAbsolute(destination);
  if (!HISTORY_ID.test(id) || containsPath(root, target) || containsPath(target, root)) throw new Error('历史来源和档案目标不能重叠。');
  await historyDirectory(root); await historyDirectory(path.dirname(target));
  const files = await sourceFiles(root, signal);
  signal?.throwIfAborted();
  await fs.mkdir(target); const ownership = await fs.lstat(target);
  let db, complete = false;
  const progress = { phase: 'reading', files: 0, totalFiles: files.length, messages: 0, decodedBytes: 0 };
  try {
    const dbFile = path.join(target, 'history.sqlite');
    db = new DatabaseSync(dbFile);
    db.exec(`PRAGMA application_id=${HISTORY_APPLICATION_ID}; PRAGMA user_version=1; PRAGMA journal_mode=DELETE;
      PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-8192;
      CREATE TABLE threads(entry_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, title TEXT NOT NULL,
        cwd TEXT NOT NULL, provider TEXT NOT NULL, created_at TEXT NOT NULL, source_path TEXT NOT NULL,
        source_sha256 TEXT NOT NULL, source_bytes INTEGER NOT NULL, decoded_bytes INTEGER NOT NULL,
        lines INTEGER NOT NULL, messages INTEGER NOT NULL, warnings TEXT NOT NULL);
      CREATE TABLE messages(entry_id TEXT NOT NULL, ordinal INTEGER NOT NULL, role TEXT NOT NULL,
        text TEXT NOT NULL, timestamp TEXT NOT NULL, kind TEXT NOT NULL, clipped INTEGER NOT NULL, redacted INTEGER NOT NULL, digest TEXT NOT NULL,
        UNIQUE(entry_id, ordinal));
      CREATE INDEX message_thread ON messages(entry_id,ordinal);
      CREATE VIRTUAL TABLE message_search USING fts5(text, content='messages', content_rowid='rowid', tokenize='trigram');`);
    const insert = db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?)');
    let warningThreads = 0;
    for (const relative of files) {
      signal?.throwIfAborted();
      const source = path.join(root, relative), before = await historyFile(source, LIMIT.sourceFile);
      const handle = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const entryId = createHash('sha256').update(relative.replace(/\\/g, '/')).digest('hex');
      const sourceHash = createHash('sha256');
      let metadata = null, lineNumber = 0, decodedBytes = 0, pending = Buffer.alloc(0), dropping = false, sourceBytes = 0;
      const warnings = new Set();
      const line = bytes => {
        lineNumber++;
        if (!bytes.length || !bytes.toString('utf8').trim()) return;
        let record;
        try { record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
        catch { warnings.add('有损坏或未完成的 JSONL 记录未展示'); return; }
        if (record?.type === 'session_meta') {
          if (metadata) { warnings.add('同一文件包含多个会话头，仅使用首个会话头'); return; }
          const value = record.payload;
          if (!value || typeof value.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.id)) throw new Error('历史缺少有效的会话来源身份。');
          metadata = { threadId: value.id, cwd: historyText(value.cwd, secrets, 4096).text,
            provider: historyText(value.model_provider ?? 'unknown', secrets, 128).text,
            timestamp: historyText(value.timestamp, secrets, 64).text };
          if (value.bai_migration_source?.kind === 'restored_sqlite_text_projection') warnings.add('来自已恢复数据库的文字投影；不恢复工具、附件或运行状态，来源摘要保存在原始投影文件中');
          else if (value.history_mode && value.history_mode !== 'legacy') warnings.add('分页历史需要后续数据库对账，本档案仅展示当前文件可见内容');
          if (value.history_base || value.forked_from_id || value.parent_thread_id) warnings.add('存在继承或父会话引用，本档案未自动拼接外部会话');
          return;
        }
        const item = message(record);
        if (!item || !item.text) return;
        const projected = historyText(item.text, secrets);
        if (!projected.text) return;
        if (projected.truncated) warnings.add('部分长消息仅保存可检索的前64000字符');
        if (projected.redacted) warnings.add('可能的凭据已作启发式隐藏，请在接续前复核');
        if (++progress.messages > LIMIT.messages) throw new Error('可检索消息数量超过上限。');
        insert.run(entryId, lineNumber, item.role, projected.text, historyText(record.timestamp, secrets, 64).text,
          item.kind, Number(projected.truncated), Number(projected.redacted), createHash('sha256').update(item.text).digest('hex'));
      };
      db.exec('BEGIN');
      try {
        if (fileIdentity(await handle.stat()) !== fileIdentity(before)) throw new Error('历史来源在打开时发生变化。');
        const counter = new Transform({ transform(chunk, _encoding, callback) {
          sourceBytes += chunk.length; sourceHash.update(chunk);
          callback(sourceBytes > LIMIT.sourceFile ? new Error('压缩来源超过单文件上限。') : null, chunk);
        } });
        const sink = new Writable({ write(chunk, _encoding, callback) {
          try {
            signal?.throwIfAborted(); decodedBytes += chunk.length; progress.decodedBytes += chunk.length;
            if (decodedBytes > LIMIT.decodedFile || progress.decodedBytes > LIMIT.decodedTotal) throw new Error('解压后的历史超过读取上限，已停止并保留来源。');
            let start = 0;
            while (start < chunk.length) {
              const newline = chunk.indexOf(10, start), end = newline < 0 ? chunk.length : newline;
              if (!dropping) {
                if (pending.length + end - start > LIMIT.line) { pending = Buffer.alloc(0); dropping = true; warnings.add('超长单行记录未展示'); }
                else pending = Buffer.concat([pending, chunk.subarray(start, end)]);
              }
              if (newline < 0) break;
              if (!dropping) line(pending); else lineNumber++;
              pending = Buffer.alloc(0); dropping = false; start = end + 1;
            }
            // Yield so cancellation is observable even for highly compressed input.
            nextTick().then(() => callback(), callback);
          } catch (error) { callback(error); }
        } });
        const streams = [createReadStream(source, { fd: handle.fd, autoClose: false }), counter];
        if (relative.endsWith('.zst')) streams.push(createZstdDecompress({ params: { [zstd.ZSTD_d_windowLogMax]: 27 } }));
        streams.push(sink);
        await pipeline(streams, { signal });
        if (pending.length && !dropping) line(pending);
        if (!metadata) throw new Error('历史文件缺少有效 session_meta，无法建立可追溯档案。');
        if (sourceBytes !== before.size || fileIdentity(await handle.stat()) !== fileIdentity(before)
          || fileIdentity(await historyFile(source)) !== fileIdentity(before)) throw new Error('历史来源仍在变化，请在一致性保全后重新建立档案。');
        // Pair identical event/response occurrences one for one. A mixed rollout
        // may contain later event-only turns; dropping an entire role loses them.
        db.prepare(`WITH events AS MATERIALIZED (
            SELECT rowid,role,digest,row_number() OVER(PARTITION BY role,digest ORDER BY ordinal) AS n
            FROM messages WHERE entry_id=? AND kind='event'),
          responses AS MATERIALIZED (
            SELECT role,digest,count(*) AS n FROM messages WHERE entry_id=? AND kind='response' GROUP BY role,digest)
          DELETE FROM messages WHERE rowid IN(SELECT e.rowid FROM events e JOIN responses r
            ON e.role=r.role AND e.digest=r.digest WHERE e.n<=r.n)`).run(entryId, entryId);
        const count = db.prepare('SELECT count(*) AS n FROM messages WHERE entry_id=?').get(entryId).n;
        // 标题取第一条真正的用户请求，跳过 AGENTS.md、环境上下文等注入前言；找不到时保留原第一条。
        const userTexts = db.prepare("SELECT substr(text,1,20000) AS text FROM messages WHERE entry_id=? AND role='user' ORDER BY ordinal LIMIT 6").all(entryId).map(row => row.text);
        const title = deriveHistoryTitle(userTexts).title || userTexts[0];
        if (!count) warnings.add('当前文件没有可展示的用户或助手文字；工具、系统规则和其他记录未作为聊天导入');
        if (warnings.size) warningThreads++;
        db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(entryId, metadata.threadId,
          title?.replace(/\s+/g, ' ').slice(0, 120) || '旧会话 ' + metadata.threadId,
          metadata.cwd, metadata.provider, metadata.timestamp, relative.replace(/\\/g, '/'), sourceHash.digest('hex'),
          sourceBytes, decodedBytes, lineNumber, count, JSON.stringify([...warnings]));
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      finally { await handle.close(); }
      progress.files++; await onProgress({ ...progress });
    }
    for (const duplicate of db.prepare('SELECT thread_id FROM threads GROUP BY thread_id HAVING count(*)>1').all()) {
      for (const row of db.prepare('SELECT entry_id,warnings FROM threads WHERE thread_id=?').all(duplicate.thread_id)) {
        const warnings = JSON.parse(row.warnings);
        warnings.push('同一线程 ID 对应多个来源文件，分别保留，未自动合并或覆盖');
        db.prepare('UPDATE threads SET warnings=? WHERE entry_id=?').run(JSON.stringify(warnings), row.entry_id);
      }
    }
    warningThreads = db.prepare('SELECT count(*) AS n FROM threads WHERE warnings<>?').get('[]').n;
    signal?.throwIfAborted();
    onProgress({ ...progress, phase: 'indexing' });
    db.exec("INSERT INTO message_search(message_search) VALUES('rebuild'); PRAGMA optimize;");
    const messages = db.prepare('SELECT count(*) AS n FROM messages').get().n;
    db.close(); db = null;
    await fs.chmod(dbFile, 0o600);
    signal?.throwIfAborted();
    const digest = await historyHash(dbFile, { signal });
    const manifest = { schema: 1, product: HISTORY_PRODUCT, id, createdAt: new Date().toISOString(),
      label: historyText(label.trim() || path.basename(root), secrets, 100).text,
      sourceRoot: historyText(root, secrets, 4096).text, threads: files.length, messages, warningThreads,
      decodedBytes: progress.decodedBytes, databaseSha256: digest.sha256, databaseBytes: digest.size,
      rawSourcesCopied: false, completeBackup: false,
      omissions: ['系统与开发者规则', '工具调用与输出', '图片音视频及附件文件', '认证与配置', 'SQLite分页历史及外部继承内容'],
      sanitization: 'heuristic_not_a_secret_removal_guarantee' };
    await fs.writeFile(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    complete = true;
    return manifest;
  } finally {
    db?.close();
    if (!complete) {
      // This path was exclusively created above. Refuse cleanup if its identity changed.
      const current = await historyDirectory(target);
      if (current.dev === ownership.dev && current.ino === ownership.ino) await fs.rm(target, { recursive: true, force: true });
    }
  }
}
