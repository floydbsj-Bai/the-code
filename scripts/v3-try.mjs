#!/usr/bin/env node
/**
 * One-command V3 Wave 1 interactive/CLI verification runner (isolated port 47892 + isolated data root).
 * Never touches active 2.20 runtime or port 47891.
 *
 * Example:
 *   node scripts/v3-try.mjs --data-root <isolated-dir> [--import-from <legacy-data-dir>] [--query <keyword>] [--port 47892]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnDaemonDetached, isProcessAlive } from '../src/v3/daemon-lock.mjs';
import { DaemonClient } from '../src/v3/daemon-client.mjs';
import { DEFAULT_V3_DAEMON_PORT } from '../src/v3/protocol.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAEMON_ENTRY = path.join(ROOT, 'src', 'v3', 'daemon-entry.mjs');

async function waitUntilExited(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 40));
  }
  return !isProcessAlive(pid);
}

function parseArgs(argv) {
  const opts = { dataRoot: null, importFrom: null, query: null, port: DEFAULT_V3_DAEMON_PORT, keepRunning: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data-root') opts.dataRoot = argv[++i];
    else if (a.startsWith('--data-root=')) opts.dataRoot = a.slice('--data-root='.length);
    else if (a === '--import-from') opts.importFrom = argv[++i];
    else if (a.startsWith('--import-from=')) opts.importFrom = a.slice('--import-from='.length);
    else if (a === '--query') opts.query = argv[++i];
    else if (a.startsWith('--query=')) opts.query = a.slice('--query='.length);
    else if (a === '--port') opts.port = Number.parseInt(argv[++i], 10);
    else if (a.startsWith('--port=')) opts.port = Number.parseInt(a.slice('--port='.length), 10);
    else if (a === '--keep-running') opts.keepRunning = true;
  }
  if (!opts.dataRoot || !path.isAbsolute(opts.dataRoot)) {
    throw new Error('用法：node scripts/v3-try.mjs --data-root <隔离目录绝对路径> [--import-from <旧data只读目录>] [--query <中文/英文搜索词>] [--port 47892] [--keep-running]');
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const spawned = await spawnDaemonDetached({
    daemonEntryPath: DAEMON_ENTRY,
    dataRoot: opts.dataRoot,
    port: opts.port,
  });
  const client = await DaemonClient.fromDataRoot(opts.dataRoot);
  let summary;
  try {
    const info = await client.rpc('daemon.info');
    summary = {
      daemon: {
        pid: info.pid,
        port: info.port,
        memoryRssMB: info.memoryRssMB,
        dataRoot: info.dataRoot,
        spawnedByCaller: spawned.spawnedByCaller,
      },
    };

    if (opts.importFrom) {
      const t0 = performance.now();
      const report = await client.rpc('history.importLegacy', { sourceDataRoot: path.resolve(opts.importFrom) });
      summary.importReport = {
        elapsedMs: Math.round(performance.now() - t0),
        importedSessions: report.importedSessions,
        partialSessions: report.partialSessions,
        skippedSessions: report.skippedSessions,
        failedFiles: report.failedFiles,
        totalMessages: report.totalMessages,
        providersImported: report.providersImported,
        workspacesImported: report.workspacesImported,
      };
    }

    if (opts.query) {
      const t0 = performance.now();
      const res = await client.rpc('session.search', { query: opts.query, limit: 10 });
      summary.search = {
        query: res.query,
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
        total: res.total,
        returned: res.returned,
        topHits: res.matches.slice(0, 5).map(m => ({ title: m.title, snippet: m.snippet })),
      };
    }

    const sessions = await client.rpc('session.list', { limit: 10 });
    summary.recentSessions = sessions.sessions.slice(0, 5).map(s => ({ id: s.id, title: s.title, messages: s.messageCount, status: s.status }));
  } finally {
    // ONLY shut down a daemon that THIS script itself spawned (never interrupt an already-running daemon!)
    if (spawned.spawnedByCaller && !opts.keepRunning) {
      await client.rpc('daemon.shutdown').catch(() => {});
      const exited = await waitUntilExited(spawned.pid, 5000);
      if (summary) summary.shutdown = exited ? 'clean' : 'timeout';
    } else if (summary) {
      summary.shutdown = spawned.spawnedByCaller ? 'kept-running' : 'preexisting-untouched';
    }
  }
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
}

main().catch(err => {
  process.stderr.write(`${err?.message || err}\n`);
  process.exit(1);
});
