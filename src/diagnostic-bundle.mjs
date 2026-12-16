/**
 * Sanitized diagnostic bundle exporter for The Code open-source support.
 *
 * Security invariants:
 * - Collects ONLY version/build identity, OS/Node/Electron environment, SQLite table counts,
 *   component availability, provider protocol/domain summaries, and redacted tail logs.
 * - NEVER includes API keys, bearer tokens, private keys, conversation messages, memories,
 *   or unredacted user home paths.
 * - Runs a fail-closed leak verification pass over the serialized bundle before returning/writing.
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scrubStoredText } from './v3/sqlite-store.mjs';
import { assertNoLinks } from './profile-store.mjs';

const MAX_LOG_TAIL_LINES = 60;
const MAX_LOG_LINE_CHARS = 320;
const MAX_LOG_READ_BYTES = 128 * 1024;

// Fail-closed leak guard patterns (dynamically constructed to avoid self-matching hygiene rules)
const DIAGNOSTIC_FORBIDDEN_PATTERNS = [
  { id: 'pem-private-key', re: new RegExp(['-----BEGIN ', '(?:RSA |EC |DSA |OPENSSH |PGP )?', 'PRIVATE KEY-----'].join('')) },
  { id: 'openai-proj-key', re: new RegExp(['\\bsk-', 'proj-[A-Za-z0-9_-]{16,}'].join('')) },
  { id: 'anthropic-key', re: new RegExp(['\\bsk-', 'ant-[A-Za-z0-9_-]{16,}'].join('')) },
  { id: 'generic-sk-key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { id: 'github-pat', re: new RegExp(['\\b(?:gh', 'p_|github_', 'pat_)[A-Za-z0-9_]{16,}'].join('')) },
  { id: 'google-api-key', re: new RegExp(['\\bAI', 'za[0-9A-Za-z_-]{30,}'].join('')) },
  { id: 'aws-key', re: new RegExp(['\\bAK', 'IA[0-9A-Z]{16}\\b'].join('')) },
  { id: 'bearer-token', re: /Bearer\s+(?!\[已隐藏密钥\])[A-Za-z0-9._~+/=-]{12,}/i },
];

/**
 * Scrub user home paths, Windows/Unix usernames, and known secrets from any diagnostic string.
 * @param {string} raw
 * @param {string[]} [secrets]
 * @returns {string}
 */
export function sanitizeDiagnosticText(raw, secrets = []) {
  let out = scrubStoredText(String(raw ?? ''), secrets);
  const home = os.homedir();
  if (home && home.length >= 4) {
    const homeForward = home.replace(/\\/g, '/');
    const homeJsonEscaped = JSON.stringify(home).slice(1, -1);
    out = out
      .split(homeJsonEscaped).join('<USER_HOME>')
      .split(home).join('<USER_HOME>')
      .split(homeForward).join('<USER_HOME>');
  }
  const user = os.userInfo?.()?.username;
  if (user && user.length >= 2) {
    const escaped = user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`([\\\\/]Users[\\\\/])${escaped}(?=[\\\\/]|$)`, 'gi'), '$1<USER>');
    out = out.replace(new RegExp(`([\\\\/]home[\\\\/])${escaped}(?=[\\\\/]|$)`, 'gi'), '$1<USER>');
  }
  out = out.replace(/([A-Za-z]:\\Users\\)[^\\\s"']+/gi, '$1<USER>');
  out = out.replace(/(\/Users\/|\/home\/)[^/\s"']+/g, '$1<USER>');
  return out;
}

/**
 * Verify a serialized diagnostic payload contains zero secrets or unredacted user paths.
 * @param {string} serialized
 * @param {string[]} [secrets]
 * @returns {{ ok: boolean, violations: string[] }}
 */
export function verifyDiagnosticHygiene(serialized, secrets = []) {
  const text = String(serialized ?? '');
  const violations = [];
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6 && text.includes(secret)) {
      violations.push('known-secret-matched');
      break;
    }
  }
  for (const rule of DIAGNOSTIC_FORBIDDEN_PATTERNS) {
    if (rule.re.test(text)) violations.push(rule.id);
  }
  const home = os.homedir();
  if (home && home.length >= 6) {
    const homeForward = home.replace(/\\/g, '/');
    const homeJsonEscaped = JSON.stringify(home).slice(1, -1);
    if (text.includes(home) || text.includes(homeForward) || text.includes(homeJsonEscaped)) {
      violations.push('unredacted-home-path');
    }
  }
  return { ok: violations.length === 0, violations };
}

async function readLogTailSanitized(filePath, secrets = []) {
  try {
    if (!existsSync(filePath)) return [];
    const st = await fs.lstat(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size === 0) return [];
    const start = Math.max(0, st.size - MAX_LOG_READ_BYTES);
    const handle = await fs.open(filePath, 'r');
    let chunk;
    try {
      const buf = Buffer.alloc(st.size - start);
      await handle.read(buf, 0, buf.length, start);
      chunk = buf.toString('utf8');
    } finally {
      await handle.close();
    }
    return chunk
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-MAX_LOG_TAIL_LINES)
      .map(line => sanitizeDiagnosticText(line, secrets).slice(0, MAX_LOG_LINE_CHARS));
  } catch {
    return [];
  }
}

function summarizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const u = new URL(rawUrl.trim());
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '<invalid-url>';
  }
}

/**
 * Construct and hygiene-verify a sanitized diagnostic JSON bundle.
 * @param {{
 *   hostState?: Record<string, any> | null,
 *   buildIdentity?: Record<string, any> | null,
 *   sqliteStats?: Record<string, any> | null,
 *   componentsStatus?: Record<string, any> | null,
 *   runtimeRoot?: string | null,
 *   secrets?: string[],
 * }} options
 */
export async function buildSanitizedDiagnosticBundle({
  hostState = null,
  buildIdentity = null,
  sqliteStats = null,
  componentsStatus = null,
  runtimeRoot = null,
  secrets = [],
} = {}) {
  const safeSecrets = Array.isArray(secrets) ? secrets.filter(s => typeof s === 'string' && s.length >= 4) : [];
  const providers = Array.isArray(hostState?.providers) ? hostState.providers : [];
  const relayHealth = hostState?.relayHealth?.relays ?? {};

  const safeLogs = {};
  if (typeof runtimeRoot === 'string' && path.isAbsolute(runtimeRoot)) {
    for (const logName of ['main.log', 'auto-memory.log', 'daemon.log']) {
      const lines = await readLogTailSanitized(path.join(runtimeRoot, logName), safeSecrets);
      if (lines.length) safeLogs[logName] = lines;
    }
  }

  const bundle = {
    schema: 1,
    kind: 'the-code-diagnostic-bundle',
    generatedAt: new Date().toISOString(),
    sanitized: true,
    product: {
      name: 'The Code',
      version: buildIdentity?.version ?? hostState?.build?.version ?? 'unknown',
      channel: buildIdentity?.channel ?? hostState?.build?.channel ?? 'unknown',
      buildId: buildIdentity?.buildId ?? hostState?.build?.buildId ?? null,
      display: buildIdentity?.display ?? hostState?.build?.display ?? null,
      git: buildIdentity?.git
        ? {
            shortCommit: buildIdentity.git.shortCommit ?? null,
            branch: buildIdentity.git.branch ?? null,
            dirty: buildIdentity.git.dirty ?? null,
          }
        : null,
    },
    environment: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      nodeVersion: process.version,
      electronVersion: process.versions?.electron ?? null,
      totalMemoryMB: Math.round(os.totalmem() / (1024 * 1024)),
      freeMemoryMB: Math.round(os.freemem() / (1024 * 1024)),
      cpuCount: os.cpus()?.length ?? 0,
    },
    storage: sqliteStats
      ? {
          sessions: sqliteStats.sessions ?? 0,
          messages: sqliteStats.messages ?? 0,
          events: sqliteStats.events ?? 0,
          providers: sqliteStats.providers ?? 0,
          workspaces: sqliteStats.workspaces ?? 0,
          checkpoints: sqliteStats.checkpoints ?? 0,
          dbBytes: sqliteStats.dbBytes ?? 0,
          walBytes: sqliteStats.walBytes ?? 0,
        }
      : null,
    memoryBudget: hostState?.knowledge?.budget
      ? {
          mode: hostState.knowledge.budget.mode,
          hardCapChars: hostState.knowledge.budget.hardCapChars,
          totalChars: hostState.knowledge.budget.totalChars,
          legacyFullChars: hostState.knowledge.budget.legacyFullChars,
          savedPercent: hostState.knowledge.budget.savedPercent,
          enabledMemoriesCount: hostState.knowledge.budget.enabledMemoriesCount,
          externalPrefMounted: Boolean(hostState.knowledge.budget.externalPref?.path),
          externalPrefStatus: hostState.knowledge.budget.externalPref?.status ?? 'none',
        }
      : null,
    providers: providers.map(p => ({
      engineKind: p.engineKind ?? p.kind ?? 'unknown',
      wireApi: p.wireApi ?? null,
      active: Boolean(p.active),
      isLocal: Boolean(p.isLocal),
      isOfficial: Boolean(p.isOfficial),
      endpoint: summarizeBaseUrl(p.baseUrl),
      model: sanitizeDiagnosticText(p.model ?? p.defaultModel ?? '', safeSecrets),
    })),
    relayHealthSummary: Object.values(relayHealth).map(entry => ({
      endpoint: summarizeBaseUrl(entry.baseUrl),
      latencyStatus: entry.latency?.status ?? null,
      latencyMs: entry.latency?.latencyMs ?? null,
      balanceStatus: entry.balance?.status ?? null,
      consecutive5xx: entry.consecutive5xx ?? 0,
    })),
    components: componentsStatus
      ? Object.fromEntries(
          Object.entries(componentsStatus)
            .filter(([k]) => !/(?:dir|path|root|file)$/i.test(k))
            .map(([k, v]) => [
              k,
              v && typeof v === 'object'
                ? {
                    status: v.status ?? 'unknown',
                    installed: Boolean(v.installed),
                    version: v.version ?? v.expectedRevision ?? null,
                  }
                : (typeof v === 'string' ? sanitizeDiagnosticText(v, safeSecrets) : v),
            ]),
        )
      : null,
    logsTail: safeLogs,
  };

  const json = `${JSON.stringify(bundle, null, 2)}\n`;
  const check = verifyDiagnosticHygiene(json, safeSecrets);
  if (!check.ok) {
    throw new Error(`诊断包脱敏自检未通过（命中：${check.violations.join(', ')}），已拒绝导出。`);
  }
  return {
    bundle,
    json,
    bytes: Buffer.byteLength(json, 'utf8'),
    hygiene: check,
  };
}

/**
 * Safely write a verified diagnostic bundle JSON string to an explicit absolute path (rejects symlinks).
 * @param {string} targetPath
 * @param {string} json
 */
export async function writeDiagnosticBundleFile(targetPath, json) {
  if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath)) {
    throw new Error('诊断包保存路径必须为绝对路径。');
  }
  const resolved = path.resolve(targetPath);
  await assertNoLinks(path.dirname(resolved));
  if (existsSync(resolved)) {
    const st = await fs.lstat(resolved);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('拒绝覆盖符号链接或非普通文件目标。');
    }
  }
  await fs.writeFile(resolved, json, 'utf8');
  return { path: resolved, bytes: Buffer.byteLength(json, 'utf8') };
}
