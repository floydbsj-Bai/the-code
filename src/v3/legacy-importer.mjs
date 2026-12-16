/**
 * Strictly read-only, idempotent importer from legacy 2.x data directories
 * into the V3 single-file SQLite primary database (`SqliteStore`).
 *
 * Guarantees:
 * - ZERO bytes written to `sourceDataRoot` (opens only allowlisted files with O_RDONLY | O_NOFOLLOW).
 * - NEVER opens credential/token files (`relay-credentials.json`, `auth.json`, `Local State`, etc.).
 * - Prioritizes full Codex `rollout-*.jsonl(.zst)` transcripts over truncated `bai-local-read.json` caches.
 * - Produces an auditable reconciliation report (`imported` / `partial` / `skipped` / `failed`).
 */
import fs from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createZstdDecompress, constants as zstd } from 'node:zlib';
import { Writable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { deriveHistoryTitle } from '../history-title.mjs';
import { assertNoLinks } from '../profile-store.mjs';
import { validateSettings, profileId as computeProfileId } from '../policy.mjs';
import { scrubStoredText, sanitizeProviderConfig } from './sqlite-store.mjs';
import { validateProviderEndpoint } from './provider-policy.mjs';

const MAX_SOURCE_FILE_BYTES = 128 * 1024 * 1024;
const MAX_DECODED_FILE_BYTES = 256 * 1024 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const ROLLOUT_NAME_RE = /^rollout-[A-Za-z0-9_.-]+\.jsonl(?:\.zst)?$/;

function containsPath(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

async function assertContainedRealDir(realRoot, absDir) {
  let st;
  try { st = await fs.lstat(absDir); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`拒绝穿过符号链接或非目录路径：${path.basename(absDir)}`);
  }
  const realDir = await fs.realpath(absDir);
  if (!containsPath(realRoot, realDir)) {
    throw new Error(`目录真实路径越出旧数据来源目录：${path.basename(absDir)}`);
  }
  return st;
}

async function readOnlyJsonFile(filePath, realSourceRoot, maxBytes = 16 * 1024 * 1024) {
  let before;
  try { before = await fs.lstat(filePath); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maxBytes) {
    throw new Error(`拒绝读取异常来源文件：${path.basename(filePath)}`);
  }
  const realFile = await fs.realpath(filePath);
  if (!containsPath(realSourceRoot, realFile)) {
    throw new Error(`来源文件真实路径越出隔离目录：${path.basename(filePath)}`);
  }
  const handle = await fs.open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.nlink !== 1 || opened.size > maxBytes) {
      throw new Error(`来源文件在打开时发生变化：${path.basename(filePath)}`);
    }
    const raw = await handle.readFile('utf8');
    const after = await handle.stat();
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.nlink !== 1) {
      throw new Error(`来源文件在读取期间发生变化：${path.basename(filePath)}`);
    }
    return JSON.parse(raw);
  } finally {
    await handle.close();
  }
}

async function findRolloutFiles(profileDir, realSourceRoot) {
  const results = [];
  async function walk(relDir, depth) {
    const absDir = path.join(profileDir, relDir);
    let entries;
    try {
      const st = await assertContainedRealDir(realSourceRoot, absDir);
      if (!st) return;
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = path.join(relDir, entry.name);
      if (entry.isFile() && ROLLOUT_NAME_RE.test(entry.name)) {
        results.push({ rel: rel.replace(/\\/g, '/'), abs: path.join(profileDir, rel) });
      } else if (entry.isDirectory() && depth < 4 && /^\d{2,4}$/.test(entry.name)) {
        await walk(rel, depth + 1);
      }
    }
  }
  for (const folder of ['sessions', 'archived_sessions']) {
    await walk(folder, 0);
  }
  return results;
}

function extractRolloutMessage(record) {
  const payload = record?.payload;
  if (record?.type === 'response_item' && payload?.type === 'message' && ['user', 'assistant'].includes(payload.role)) {
    if (!Array.isArray(payload.content)) return null;
    const parts = [];
    for (const part of payload.content) {
      if (['input_text', 'output_text', 'text'].includes(part?.type) && typeof part.text === 'string') {
        parts.push(part.text);
      } else if (['input_image', 'output_image', 'image', 'input_audio', 'output_audio'].includes(part?.type)) {
        parts.push('[附件引用]');
      }
    }
    const text = parts.join('\n').trim();
    if (!text) return null;
    return { role: payload.role, text, kind: 'response', timestamp: record.timestamp ?? null };
  }
  if (record?.type === 'event_msg' && ['user_message', 'agent_message'].includes(payload?.type) && typeof payload.message === 'string') {
    const text = payload.message.trim();
    if (!text) return null;
    return {
      role: payload.type === 'user_message' ? 'user' : 'assistant',
      text,
      kind: 'event',
      timestamp: record.timestamp ?? null,
    };
  }
  return null;
}

function dedupeRolloutMessages(rawMessages) {
  // Pair identical event/response entries 1-to-1 so mixed rollouts keep event-only turns without duplicates.
  const responseCounts = new Map();
  for (const m of rawMessages) {
    if (m.kind !== 'response') continue;
    const key = `${m.role}:${m.digest}`;
    responseCounts.set(key, (responseCounts.get(key) ?? 0) + 1);
  }
  const seenEvents = new Map();
  const kept = [];
  for (const m of rawMessages) {
    if (m.kind === 'event') {
      const key = `${m.role}:${m.digest}`;
      const seen = (seenEvents.get(key) ?? 0) + 1;
      seenEvents.set(key, seen);
      if (seen <= (responseCounts.get(key) ?? 0)) continue;
    }
    kept.push(m);
  }
  return kept;
}

async function parseRolloutFileReadOnly(filePath, realSourceRoot, secrets = []) {
  const before = await fs.lstat(filePath);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > MAX_SOURCE_FILE_BYTES) {
    throw new Error('rollout 文件大小、硬链接或类型超限。');
  }
  const realFile = await fs.realpath(filePath);
  if (!containsPath(realSourceRoot, realFile)) {
    throw new Error('rollout 真实路径越出旧数据来源目录。');
  }
  const handle = await fs.open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const opened = await handle.stat();
  if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.nlink !== 1 || opened.size > MAX_SOURCE_FILE_BYTES) {
    await handle.close();
    throw new Error('rollout 文件在打开时发生变化。');
  }
  const hash = createHash('sha256');
  const warnings = new Set();
  let metadata = null;
  let decodedBytes = 0;
  let lineNo = 0;
  let pending = Buffer.alloc(0);
  let dropping = false;
  const rawMessages = [];

  const handleLine = bytes => {
    lineNo++;
    if (!bytes.length) return;
    const str = bytes.toString('utf8').trim();
    if (!str) return;
    let rec;
    try { rec = JSON.parse(str); }
    catch { warnings.add('含损坏或未写完的 JSONL 行，已跳过损坏行'); return; }
    if (rec?.type === 'session_meta') {
      if (!metadata && rec.payload && typeof rec.payload.id === 'string') {
        metadata = {
          threadId: rec.payload.id,
          cwd: typeof rec.payload.cwd === 'string' ? rec.payload.cwd : '',
          provider: typeof rec.payload.model_provider === 'string' ? rec.payload.model_provider : 'unknown',
          timestamp: typeof rec.payload.timestamp === 'string' ? rec.payload.timestamp : null,
        };
      }
      return;
    }
    const item = extractRolloutMessage(rec);
    if (!item) return;
    const digest = createHash('sha256').update(item.text).digest('hex');
    const ts = item.timestamp && Number.isFinite(Date.parse(item.timestamp)) ? Date.parse(item.timestamp) : null;
    rawMessages.push({
      ordinal: lineNo,
      role: item.role,
      kind: item.kind,
      type: item.role === 'user' ? 'userMessage' : 'agentMessage',
      text: scrubStoredText(item.text, secrets),
      digest,
      createdAt: ts,
    });
  };

  try {
    const hasher = new Transform({
      transform(chunk, _enc, cb) {
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    const sink = new Writable({
      write(chunk, _enc, cb) {
        try {
          decodedBytes += chunk.length;
          if (decodedBytes > MAX_DECODED_FILE_BYTES) {
            cb(new Error('解压后的 rollout 体积超过上限。'));
            return;
          }
          let start = 0;
          while (start < chunk.length) {
            const nl = chunk.indexOf(10, start);
            const end = nl < 0 ? chunk.length : nl;
            if (!dropping) {
              if (pending.length + (end - start) > MAX_LINE_BYTES) {
                pending = Buffer.alloc(0);
                dropping = true;
                warnings.add('存在超长单行记录已跳过');
              } else {
                pending = Buffer.concat([pending, chunk.subarray(start, end)]);
              }
            }
            if (nl < 0) break;
            if (!dropping) handleLine(pending);
            else lineNo++;
            pending = Buffer.alloc(0);
            dropping = false;
            start = end + 1;
          }
          cb();
        } catch (err) {
          cb(err);
        }
      },
    });
    const streams = [createReadStream(filePath, { fd: handle.fd, autoClose: false }), hasher];
    if (filePath.endsWith('.zst')) {
      streams.push(createZstdDecompress({ params: { [zstd.ZSTD_d_windowLogMax]: 27 } }));
    }
    streams.push(sink);
    await pipeline(streams);
    if (pending.length && !dropping) handleLine(pending);
    const after = await handle.stat();
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.nlink !== 1) {
      throw new Error('rollout 文件在读取期间发生变化。');
    }
  } finally {
    await handle.close();
  }

  const messages = dedupeRolloutMessages(rawMessages);
  if (!metadata) {
    const stem = path.basename(filePath).replace(/\.jsonl(?:\.zst)?$/, '');
    const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(stem);
    metadata = {
      threadId: uuidMatch ? uuidMatch[1] : stem,
      cwd: '',
      provider: 'unknown',
      timestamp: null,
    };
    warnings.add('缺少 session_meta 会话头，已按文件名推导会话 ID');
  }
  return {
    sha256: hash.digest('hex'),
    metadata,
    messages,
    warnings: [...warnings],
    mtimeMs: Math.round(opened.mtimeMs),
  };
}

function candidateCompletenessRank(parsed) {
  if (parsed.messages.length === 0) return 1;
  return parsed.warnings.length === 0 ? 3 : 2;
}

/**
 * Import legacy 2.x data directory into a V3 SqliteStore with zero writes to the source.
 * When `allowInPlaceReadOnly === true` and `sourceDataRoot` resolves to `store.dataRoot`,
 * permits strictly read-only scanning of legacy `profiles.json` and `profiles/*` inside the
 * same directory without modifying or deleting any legacy files.
 * @param {{
 *   sourceDataRoot: string,
 *   store: import('./sqlite-store.mjs').SqliteStore,
 *   secrets?: string[],
 *   allowInPlaceReadOnly?: boolean,
 * }} options
 */
export async function importLegacyDataReadOnly({ sourceDataRoot, store, secrets = [], allowInPlaceReadOnly = false }) {
  if (typeof sourceDataRoot !== 'string' || !path.isAbsolute(sourceDataRoot)) {
    throw new Error('旧数据来源目录必须是绝对路径。');
  }
  const sourceRoot = path.resolve(sourceDataRoot);
  await assertNoLinks(sourceRoot);
  const rootStat = await fs.lstat(sourceRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('旧数据来源目录无效或为符号链接。');
  }
  const realSourceRoot = await fs.realpath(sourceRoot);
  const realTargetRoot = await fs.realpath(store.dataRoot);
  const sameRoot = process.platform === 'win32'
    ? realSourceRoot.toLowerCase() === realTargetRoot.toLowerCase()
    : realSourceRoot === realTargetRoot;
  if (sameRoot) {
    if (!allowInPlaceReadOnly) {
      throw new Error('旧数据来源目录与 V3 数据库目录不能重叠，以确保严格只读隔离。');
    }
  } else if (containsPath(realSourceRoot, realTargetRoot) || containsPath(realTargetRoot, realSourceRoot)) {
    throw new Error('旧数据来源目录与 V3 数据库目录不能重叠，以确保严格只读隔离。');
  }

  const report = {
    sourceRoot,
    providersImported: 0,
    workspacesImported: 0,
    importedSessions: 0,
    partialSessions: 0,
    skippedSessions: 0,
    failedFiles: 0,
    totalMessages: 0,
    warnings: [],
    details: [],
  };

  // 1. Read profiles.json (strictly read-only; never touches credentials)
  const index = await readOnlyJsonFile(path.join(sourceRoot, 'profiles.json'), realSourceRoot);
  const workspaceByPath = new Map();
  const providerByBaseUrl = new Map();
  const threadMetaByProfile = new Map();

  if (index && typeof index === 'object') {
    for (const [projId, proj] of Object.entries(index.projects ?? {})) {
      const mountPath = proj?.mounts?.local;
      if (typeof mountPath !== 'string' || !mountPath) continue;
      store.upsertWorkspace({
        id: projId,
        name: proj.name || path.basename(mountPath),
        path: mountPath,
        icon: proj.icon ?? null,
        color: proj.color ?? null,
        pinned: proj.pinned === true,
        worktree: proj.worktree ?? null,
        createdAt: proj.createdAt ? Date.parse(proj.createdAt) || Date.now() : Date.now(),
      });
      workspaceByPath.set(path.normalize(mountPath).toLowerCase(), projId);
      report.workspacesImported++;
    }

    for (const [profileId, rec] of Object.entries(index.profiles ?? {})) {
      const rawBaseUrl = rec?.settings?.baseUrl;
      if (typeof rawBaseUrl === 'string' && rawBaseUrl) {
        try {
          const endpoint = validateProviderEndpoint(rawBaseUrl);
          const key = endpoint.baseUrl.toLowerCase();
          if (!providerByBaseUrl.has(key)) {
            const provId = 'prov-' + createHash('sha256').update(key).digest('hex').slice(0, 16);
            let safeConfig = {};
            try {
              safeConfig = sanitizeProviderConfig({
                ...(rec.settings.contextWindow !== undefined ? { contextWindow: rec.settings.contextWindow } : {}),
                ...(rec.settings.autoCompactTokenLimit !== undefined ? { autoCompactTokenLimit: rec.settings.autoCompactTokenLimit } : {}),
              });
            } catch (cfgErr) {
              report.warnings.push(`provider:${profileId}: 扩展参数无效已忽略（${cfgErr.message}）`);
            }
            store.upsertProvider({
              id: provId,
              name: endpoint.host,
              kind: 'codex-relay',
              baseUrl: endpoint.baseUrl,
              wireApi: 'responses',
              defaultModel: rec.settings.model ?? null,
              credentialRef: `provider:${provId}@${endpoint.baseUrl}`,
              config: safeConfig,
            });
            providerByBaseUrl.set(key, provId);
            report.providersImported++;
          }
        } catch (urlErr) {
          report.warnings.push(`provider:${profileId}: 服务商地址未通过校验已跳过（${urlErr.message}）`);
        }
      }
      const map = new Map();
      for (const th of rec?.threads ?? []) {
        if (typeof th?.id === 'string') map.set(th.id, th);
      }
      threadMetaByProfile.set(profileId, { record: rec, threads: map });
    }
  }

  // 2. Scan profiles/* directories strictly read-only (refusing symlink/junction traversal!)
  const profilesDir = path.join(sourceRoot, 'profiles');
  let profileDirs = [];
  const profilesStat = await assertContainedRealDir(realSourceRoot, profilesDir);
  if (profilesStat) {
    const entries = await fs.readdir(profilesDir, { withFileTypes: true });
    profileDirs = entries
      .filter(e => e.isDirectory() && !e.isSymbolicLink() && !e.name.endsWith('.legacy'))
      .map(e => e.name)
      .sort();
  }

  const importedThreadKeys = new Set();

  for (const profileId of profileDirs) {
    const profilePath = path.join(profilesDir, profileId);
    const profDirOk = await assertContainedRealDir(realSourceRoot, profilePath).catch(err => {
      report.failedFiles++;
      report.warnings.push(`profile:${profileId}: ${err.message}`);
      return null;
    });
    if (!profDirOk) continue;

    const profInfo = threadMetaByProfile.get(profileId);
    const rec = profInfo?.record ?? null;
    let providerId = null;
    if (typeof rec?.settings?.baseUrl === 'string' && rec.settings.baseUrl) {
      try {
        const ep = validateProviderEndpoint(rec.settings.baseUrl);
        providerId = providerByBaseUrl.get(ep.baseUrl.toLowerCase()) ?? null;
      } catch { providerId = null; }
    }

    // 2a. Parse and rank rollout candidates per thread so partial/empty rollouts NEVER overwrite complete ones!
    const rollouts = await findRolloutFiles(profilePath, realSourceRoot);
    const bestByThread = new Map();
    for (const rollout of rollouts) {
      const sourceKey = `rollout:${profileId}/${rollout.rel}`;
      try {
        const parsed = await parseRolloutFileReadOnly(rollout.abs, realSourceRoot, secrets);
        const threadId = parsed.metadata.threadId;
        const rank = candidateCompletenessRank(parsed);
        const updatedAt = parsed.messages.at(-1)?.createdAt || parsed.mtimeMs;
        const prev = bestByThread.get(threadId);
        if (
          !prev
          || rank > prev.rank
          || (rank === prev.rank && parsed.messages.length > prev.parsed.messages.length)
          || (rank === prev.rank && parsed.messages.length === prev.parsed.messages.length && updatedAt > prev.updatedAt)
        ) {
          bestByThread.set(threadId, { rollout, sourceKey, parsed, rank, updatedAt });
        }
      } catch (err) {
        report.failedFiles++;
        report.warnings.push(`${sourceKey}: 读取失败（${err.message}）`);
        report.details.push({ sourceKey, status: 'failed', error: err.message });
      }
    }

    for (const [threadId, candidate] of bestByThread.entries()) {
      const { rollout, sourceKey, parsed, rank, updatedAt } = candidate;
      const sessionId = `legacy-${profileId}-${threadId}`;
      if (parsed.messages.length > 0) {
        importedThreadKeys.add(`${profileId}/${threadId}`);
      }

      const existingSession = store.getSession(sessionId);
      const existingReceipt = store.getImportReceipt(sourceKey);
      if (
        existingReceipt
        && existingReceipt.sourceSha256 === parsed.sha256
        && existingSession
        && existingSession.messageCount >= existingReceipt.messageCount
      ) {
        report.skippedSessions++;
        report.details.push({ sourceKey, sessionId, status: 'skipped', messages: existingReceipt.messageCount });
        continue;
      }

      // Never allow a lower-completeness OR shorter same-rank rollout to shrink existing history!
      const existingRank = Number(existingSession?.sourceMeta?.completenessRank ?? 0);
      if (existingSession && (existingRank > rank || (existingRank === rank && existingSession.messageCount > parsed.messages.length))) {
        report.skippedSessions++;
        report.warnings.push(`${sourceKey}: 已有更高完整度或更完整条数记录，已跳过低完整度/更短文件覆盖`);
        report.details.push({ sourceKey, sessionId, status: 'skipped', messages: existingSession.messageCount });
        continue;
      }

      const threadMeta = profInfo?.threads.get(threadId) ?? null;
      const cwdNorm = parsed.metadata.cwd ? path.normalize(parsed.metadata.cwd).toLowerCase() : '';
      const workspaceId = threadMeta?.projectId ?? (cwdNorm ? workspaceByPath.get(cwdNorm) ?? null : null) ?? rec?.projectId ?? null;
      const userTexts = parsed.messages.filter(m => m.role === 'user').slice(0, 6).map(m => m.text);
      const derived = deriveHistoryTitle(userTexts).title;
      const title = threadMeta?.title || derived || userTexts[0]?.replace(/\s+/g, ' ').slice(0, 80) || `历史会话 ${threadId.slice(0, 8)}`;
      const createdAt = (threadMeta?.createdAt && Number.isFinite(Date.parse(threadMeta.createdAt)))
        ? Date.parse(threadMeta.createdAt)
        : (parsed.metadata.timestamp && Number.isFinite(Date.parse(parsed.metadata.timestamp)))
          ? Date.parse(parsed.metadata.timestamp)
          : parsed.mtimeMs;
      const isPartial = parsed.warnings.length > 0 || parsed.messages.length === 0;
      const status = isPartial ? 'partial' : 'imported';

      store.upsertSession({
        id: sessionId,
        workspaceId,
        providerId,
        engineKind: 'codex',
        externalThreadId: threadId,
        legacyProfileId: profileId,
        title,
        titleLocked: threadMeta?.titleLockedByUser === true,
        model: threadMeta?.model || threadMeta?.modelChoice?.model || rec?.settings?.model || null,
        reasoningEffort: threadMeta?.reasoning?.effort ?? null,
        permissionMode: threadMeta?.permission || rec?.settings?.executionMode || 'project',
        pinned: threadMeta?.pinned === true,
        archived: threadMeta?.archived === true || rollout.rel.startsWith('archived_sessions/'),
        sourceMeta: {
          importedFrom: 'codex-rollout',
          sourceRelPath: rollout.rel,
          cwd: parsed.metadata.cwd,
          warnings: parsed.warnings,
          completenessRank: rank,
        },
        createdAt,
        updatedAt,
      }, secrets);

      store.replaceSessionMessages(
        sessionId,
        parsed.messages.map((m, idx) => ({
          id: `rollout-${idx + 1}`,
          role: m.role,
          type: m.type,
          text: m.text,
          createdAt: m.createdAt ?? createdAt,
          updatedAt: m.createdAt ?? createdAt,
        })),
        secrets,
        { updatedAt },
      );

      store.upsertImportReceipt({
        sourceKey,
        sourceSha256: parsed.sha256,
        sessionId,
        status,
        messageCount: parsed.messages.length,
        warnings: parsed.warnings,
      });

      if (isPartial) report.partialSessions++;
      else report.importedSessions++;
      report.totalMessages += parsed.messages.length;
      if (parsed.warnings.length) report.warnings.push(`${sourceKey}: ${parsed.warnings.join('；')}`);
      report.details.push({ sourceKey, sessionId, status, messages: parsed.messages.length, warnings: parsed.warnings });
    }

    // 2b. Fallback ONLY for threads absent from usable rollouts: read legacy bai-local-read.json read-only
    try {
      const localCache = await readOnlyJsonFile(path.join(profilePath, 'bai-local-read.json'), realSourceRoot, 16 * 1024 * 1024);
      if (localCache && Array.isArray(localCache.entries)) {
        for (const entry of localCache.entries) {
          if (typeof entry?.threadId !== 'string' || !Array.isArray(entry.items)) continue;
          const key = `${profileId}/${entry.threadId}`;
          if (importedThreadKeys.has(key)) continue; // Usable rollout already imported!

          const sourceKey = `cache:${key}`;
          const sha = createHash('sha256').update(JSON.stringify(entry)).digest('hex');
          const sessionId = `legacy-${profileId}-${entry.threadId}`;
          const existingSession = store.getSession(sessionId);
          const existingReceipt = store.getImportReceipt(sourceKey);
          if (
            existingReceipt
            && existingReceipt.sourceSha256 === sha
            && existingSession
            && existingSession.messageCount >= existingReceipt.messageCount
          ) {
            report.skippedSessions++;
            report.details.push({ sourceKey, sessionId, status: 'skipped', messages: existingReceipt.messageCount });
            continue;
          }
          if (existingSession && Number(existingSession.sourceMeta?.completenessRank ?? 0) >= 2) {
            report.skippedSessions++;
            continue;
          }

          const threadMeta = profInfo?.threads.get(entry.threadId) ?? null;
          const workspaceId = threadMeta?.projectId ?? rec?.projectId ?? null;
          const observedMs = entry.observedAt && Number.isFinite(Date.parse(entry.observedAt)) ? Date.parse(entry.observedAt) : Date.now();
          const createdAt = threadMeta?.createdAt && Number.isFinite(Date.parse(threadMeta.createdAt)) ? Date.parse(threadMeta.createdAt) : observedMs;
          const warnings = ['无完整 rollout 源文件，已从旧版阅读缓存补导（早期可能存在截断）'];

          store.upsertSession({
            id: sessionId,
            workspaceId,
            providerId,
            engineKind: 'codex',
            externalThreadId: entry.threadId,
            legacyProfileId: profileId,
            title: threadMeta?.title || `早期会话 ${entry.threadId.slice(0, 8)}`,
            titleLocked: threadMeta?.titleLockedByUser === true,
            model: threadMeta?.model || rec?.settings?.model || null,
            permissionMode: threadMeta?.permission || rec?.settings?.executionMode || 'project',
            pinned: threadMeta?.pinned === true,
            archived: threadMeta?.archived === true,
            sourceMeta: { importedFrom: 'legacy-local-read-cache', truncated: Boolean(entry.truncated), warnings, completenessRank: 1 },
            createdAt,
            updatedAt: observedMs,
          }, secrets);

          store.replaceSessionMessages(sessionId, entry.items, secrets, { updatedAt: observedMs });
          store.upsertImportReceipt({
            sourceKey,
            sourceSha256: sha,
            sessionId,
            status: 'partial',
            messageCount: entry.items.length,
            warnings,
          });
          report.partialSessions++;
          report.totalMessages += entry.items.length;
          report.warnings.push(`${sourceKey}: ${warnings[0]}`);
          report.details.push({ sourceKey, sessionId, status: 'partial', messages: entry.items.length, warnings });
        }
      }
    } catch (err) {
      report.warnings.push(`cache:${profileId}: ${err.message}`);
    }
  }

  return report;
}

/**
 * Strictly read-only extraction of non-secret catalog metadata from a legacy `profiles.json`
 * (`selected`, `selectedProject`, `conversationDefaults`, `defaultModelChoice`, `chatPosition`)
 * for first-boot migration into V3 SQLite `app_kv`. Never modifies disk or reads credentials.
 * @param {string} sourceDataRoot
 * @returns {Promise<{
 *   found: boolean,
 *   selected: string | null,
 *   selectedProject: string | null,
 *   conversationDefaults: object | null,
 *   defaultModelChoice: object | null,
 *   chatPosition: object | string | null,
 * }>}
 */
export async function readLegacyCatalogMetadata(sourceDataRoot) {
  if (typeof sourceDataRoot !== 'string' || !path.isAbsolute(sourceDataRoot)) {
    throw new Error('旧数据来源目录必须是绝对路径。');
  }
  const empty = {
    found: false,
    selected: null,
    selectedProject: null,
    conversationDefaults: null,
    defaultModelChoice: null,
    chatPosition: null,
  };
  const sourceRoot = path.resolve(sourceDataRoot);
  await assertNoLinks(sourceRoot);
  const rootStat = await fs.lstat(sourceRoot).catch(err => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return empty;
  }
  const realSourceRoot = await fs.realpath(sourceRoot);
  const index = await readOnlyJsonFile(path.join(sourceRoot, 'profiles.json'), realSourceRoot);
  if (!index || typeof index !== 'object' || Array.isArray(index)) {
    return empty;
  }
  const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const selected = typeof index.selected === 'string' && index.selected.trim() ? index.selected.trim() : null;
  const selectedProject = typeof index.selectedProject === 'string' && index.selectedProject.trim() ? index.selectedProject.trim() : null;
  const conversationDefaults = isPlain(index.conversationDefaults) ? structuredClone(index.conversationDefaults) : null;
  const defaultModelChoice = isPlain(index.defaultModelChoice) ? structuredClone(index.defaultModelChoice) : null;
  const chatPosition = (isPlain(index.chatPosition) || typeof index.chatPosition === 'string')
    ? structuredClone(index.chatPosition)
    : null;
  return {
    found: true,
    selected,
    selectedProject,
    conversationDefaults,
    defaultModelChoice,
    chatPosition,
  };
}

const SAFE_PROJECT_ID_RE = /^proj-[a-f0-9-]{36}$/i;
const SAFE_THREAD_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_PROJECT_ICON_RE = /^[a-z][a-z0-9-]{0,31}$/;
const SAFE_PROJECT_COLOR_RE = /^#[0-9a-f]{6}$/i;

/**
 * Project ONLY non-secret project & conversation catalog entries from a legacy
 * `sourceDataRoot/profiles.json` (strictly read-only, ZERO credential files read)
 * into a fresh, empty `ProfileStore` so an isolated trial window immediately displays
 * its imported projects and historical conversations in the sidebar (reading message
 * bodies straight from `primaryDb` SQLite with zero engine launch or API key).
 *
 * No-ops if `store` already has any profiles or projects.
 * @param {{
 *   sourceDataRoot: string,
 *   store: import('../profile-store.mjs').ProfileStore,
 *   primaryDb?: import('./sqlite-store.mjs').SqliteStore | null,
 *   secrets?: string[],
 * }} options
 * @returns {Promise<{ projected: boolean, projects: number, profiles: number, threads: number }>}
 */
export async function projectSeededCatalogToProfileStore({
  sourceDataRoot,
  store,
  primaryDb = null,
  secrets = [],
}) {
  if (!sourceDataRoot || !store) return { projected: false, projects: 0, profiles: 0, threads: 0 };
  if (Object.keys(store.index.profiles).length > 0 || Object.keys(store.index.projects).length > 0) {
    return { projected: false, projects: 0, profiles: 0, threads: 0 };
  }

  const resolvedSource = path.resolve(sourceDataRoot);
  await assertNoLinks(resolvedSource);
  const realSourceRoot = await fs.realpath(resolvedSource);
  const profilesIndex = await readOnlyJsonFile(path.join(realSourceRoot, 'profiles.json'), realSourceRoot);
  if (!profilesIndex || typeof profilesIndex !== 'object') {
    return { projected: false, projects: 0, profiles: 0, threads: 0 };
  }

  // 1. Project verified non-secret projects (preserving original proj-* UUIDs so SQLite workspaceId matches 1:1).
  const validProjectIds = new Set();
  const projectPathById = new Map();
  let projectedProjects = 0;
  if (profilesIndex.projects && typeof profilesIndex.projects === 'object') {
    for (const [pid, raw] of Object.entries(profilesIndex.projects)) {
      if (!SAFE_PROJECT_ID_RE.test(pid) || !raw || typeof raw !== 'object') continue;
      const rawPath = raw.mounts?.local ?? raw.path;
      if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
      let actualPath;
      try {
        actualPath = await store.resolveProjectPath(rawPath);
      } catch {
        continue;
      }
      const name = typeof raw.name === 'string' && raw.name.trim()
        ? scrubStoredText(raw.name.trim(), secrets).slice(0, 80)
        : path.basename(actualPath);
      const createdAt = typeof raw.createdAt === 'string' && Number.isFinite(Date.parse(raw.createdAt))
        ? raw.createdAt
        : new Date().toISOString();
      const proj = {
        id: pid,
        name,
        mounts: { local: actualPath },
        createdAt,
        workspaceConfirmed: true,
      };
      if (typeof raw.icon === 'string' && SAFE_PROJECT_ICON_RE.test(raw.icon)) proj.icon = raw.icon;
      if (typeof raw.color === 'string' && SAFE_PROJECT_COLOR_RE.test(raw.color)) proj.color = raw.color;
      if (raw.pinned === true) proj.pinned = true;
      store.index.projects[pid] = proj;
      validProjectIds.add(pid);
      projectPathById.set(pid, actualPath);
      projectedProjects++;
    }
  }

  // Build lookup of imported SQLite sessions so sidebar threads include every rollout-imported thread too.
  const sqliteByProfile = new Map();
  if (primaryDb && !primaryDb.closed) {
    for (const sess of primaryDb.listSessions({ limit: 5000 })) {
      if (!sess.legacyProfileId || !sess.externalThreadId || !SAFE_THREAD_ID_RE.test(sess.externalThreadId)) continue;
      if (!sqliteByProfile.has(sess.legacyProfileId)) sqliteByProfile.set(sess.legacyProfileId, []);
      sqliteByProfile.get(sess.legacyProfileId).push(sess);
    }
  }

  // 2. Project non-secret profiles (strictly allowlisted settings fields, NEVER credentials/keys/submissions).
  let projectedProfiles = 0;
  let projectedThreads = 0;
  const fallbackProjectId = [...validProjectIds][0] ?? null;
  const fallbackWorkspace = fallbackProjectId ? projectPathById.get(fallbackProjectId) : path.join(store.root, 'workspace');

  if (profilesIndex.profiles && typeof profilesIndex.profiles === 'object') {
    for (const [origId, rawRec] of Object.entries(profilesIndex.profiles)) {
      if (!rawRec || typeof rawRec !== 'object' || !rawRec.settings) continue;
      const srcSettings = rawRec.settings;
      const rawWs = typeof srcSettings.workspacePath === 'string' ? srcSettings.workspacePath : fallbackWorkspace;
      let resolvedWs = fallbackWorkspace;
      try {
        resolvedWs = await store.resolveProjectPath(rawWs);
      } catch {
        resolvedWs = fallbackWorkspace;
      }
      let settings;
      try {
        // Explicit non-secret allowlist ONLY — never touches apiKey/tokens/credentials.
        settings = validateSettings({
          baseUrl: srcSettings.baseUrl,
          model: srcSettings.model,
          workspacePath: resolvedWs,
          ...(srcSettings.executionMode !== undefined ? { executionMode: srcSettings.executionMode } : {}),
          ...(srcSettings.reasoningEffort != null ? { reasoningEffort: srcSettings.reasoningEffort } : {}),
          ...(srcSettings.contextWindow != null ? { contextWindow: srcSettings.contextWindow } : {}),
          ...(srcSettings.autoCompactTokenLimit != null ? { autoCompactTokenLimit: srcSettings.autoCompactTokenLimit } : {}),
        });
      } catch {
        continue;
      }
      const id = computeProfileId(settings);
      if (id !== origId && Object.hasOwn(store.index.profiles, id)) continue;

      let recordProjectId = typeof rawRec.projectId === 'string' && validProjectIds.has(rawRec.projectId)
        ? rawRec.projectId
        : fallbackProjectId;
      if (!recordProjectId) {
        const createdProj = await store.createProject({ name: path.basename(resolvedWs) || '工作区', path: resolvedWs }).catch(() => null);
        if (createdProj) {
          recordProjectId = createdProj.id;
          validProjectIds.add(createdProj.id);
          projectPathById.set(createdProj.id, resolvedWs);
          projectedProjects++;
        }
      }
      if (!recordProjectId) continue;

      await store.prepareProfile({ id, settings });

      const threadMap = new Map();
      if (Array.isArray(rawRec.threads)) {
        for (const t of rawRec.threads) {
          if (!t || typeof t.id !== 'string' || !SAFE_THREAD_ID_RE.test(t.id)) continue;
          const tProjectId = t.projectId === null
            ? null
            : (typeof t.projectId === 'string' && validProjectIds.has(t.projectId) ? t.projectId : recordProjectId);
          threadMap.set(t.id, {
            id: t.id,
            title: scrubStoredText(typeof t.title === 'string' && t.title.trim() ? t.title.trim() : '历史会话', secrets).slice(0, 512),
            createdAt: typeof t.createdAt === 'string' && Number.isFinite(Date.parse(t.createdAt))
              ? t.createdAt
              : new Date().toISOString(),
            projectId: tProjectId,
            ...(t.pinned === true ? { pinned: true } : {}),
            ...(t.archived === true ? { archived: true } : {}),
            ...(t.titleLockedByUser === true ? { titleLockedByUser: true } : {}),
          });
        }
      }
      for (const sess of sqliteByProfile.get(id) ?? []) {
        if (threadMap.has(sess.externalThreadId)) continue;
        const sProjectId = sess.workspaceId && validProjectIds.has(sess.workspaceId) ? sess.workspaceId : recordProjectId;
        threadMap.set(sess.externalThreadId, {
          id: sess.externalThreadId,
          title: scrubStoredText(sess.title || '历史会话', secrets).slice(0, 512),
          createdAt: new Date(sess.createdAt || Date.now()).toISOString(),
          projectId: sProjectId,
          ...(sess.pinned ? { pinned: true } : {}),
          ...(sess.archived ? { archived: true } : {}),
          ...(sess.titleLocked ? { titleLockedByUser: true } : {}),
        });
      }

      const threads = [...threadMap.values()];
      store.index.profiles[id] = {
        id,
        settings,
        threads,
        createdAt: typeof rawRec.createdAt === 'string' && Number.isFinite(Date.parse(rawRec.createdAt))
          ? rawRec.createdAt
          : new Date().toISOString(),
        projectId: recordProjectId,
      };
      projectedProfiles++;
      projectedThreads += threads.length;
    }
  }

  if (projectedProfiles > 0) {
    const preferred = typeof profilesIndex.selected === 'string' && Object.hasOwn(store.index.profiles, profilesIndex.selected)
      ? profilesIndex.selected
      : Object.keys(store.index.profiles)[0];
    store.index.selected = preferred;
    store.index.selectedProject = store.index.profiles[preferred]?.projectId ?? fallbackProjectId ?? null;
  } else if (fallbackProjectId) {
    store.index.selectedProject = fallbackProjectId;
  }

  if (projectedProjects > 0 || projectedProfiles > 0) {
    await store.save();
  }
  return {
    projected: projectedProjects > 0 || projectedProfiles > 0,
    projects: projectedProjects,
    profiles: projectedProfiles,
    threads: projectedThreads,
  };
}
