/**
 * Unified V3 Local & Multi-End Protocol Definition.
 *
 * Designed once for Desktop Electron, M2 lightweight UI, local MCP bridge, and M3 mobile/cloud:
 * - Method invocation: `POST /v3/rpc` `{ method, params, origin? }`
 * - Monotonic incremental event stream: `GET /v3/events?afterSeq=<n>&sessionId=<id>` (SSE + 15s heartbeat)
 * - Replay catch-up: `events.since` `{ afterSeq, sessionId?, limit? }`
 * - Security boundary enforcement (approved by Bai on 2026-12-15):
 *   Remote / cloud origins may ONLY view, ask follow-ups, and approve `project_write` inside workspace.
 *   `full` permission mode and `outside_workspace` / `full_access` approvals are HARD-LOCKED to `local`.
 */

export const DEFAULT_V3_DAEMON_PORT = 47892;
export const V3_PROTOCOL_VERSION = 1;
export const VALID_ORIGINS = Object.freeze(new Set(['local', 'remote', 'cloud']));
export const VALID_PERMISSIONS = Object.freeze(new Set(['read-only', 'project', 'full']));

export const V3_RPC_METHODS = Object.freeze(new Set([
  'daemon.info',
  'daemon.shutdown',
  'provider.upsert',
  'provider.list',
  'provider.delete',
  'provider.models',
  'acp.config.list',
  'acp.config.upsert',
  'acp.config.delete',
  'workspace.upsert',
  'workspace.list',
  'workspace.delete',
  'session.create',
  'session.list',
  'session.get',
  'session.update',
  'session.delete',
  'session.messages',
  'session.search',
  'session.send',
  'session.stop',
  'session.steer',
  'session.compact',
  'session.fork',
  'session.moveWorkspace',
  'queue.list',
  'queue.hold',
  'queue.resume',
  'queue.cancel',
  'approval.list',
  'approval.resolve',
  'question.resolve',
  'events.since',
  'engine.list',
  'engine.capabilities',
  'engine.diagnostics',
  'history.importLegacy',
]));

export const REMOTE_ALLOWED_METHODS = Object.freeze(new Set([
  'daemon.info',
  'provider.list',
  'workspace.list',
  'session.create',
  'session.list',
  'session.get',
  'session.messages',
  'session.search',
  'session.send',
  'session.stop',
  'session.steer',
  'queue.list',
  'queue.hold',
  'queue.resume',
  'approval.list',
  'approval.resolve',
  'events.since',
]));

/**
 * Strictly normalize and validate request origin (`local` | `remote` | `cloud`).
 * Rejects non-string or unrecognized values instead of silently defaulting to `'local'`.
 * @param {any} raw
 * @returns {'local' | 'remote' | 'cloud'}
 */
export function normalizeOrigin(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw Object.assign(new Error('缺少有效的调用来源标识。'), { code: 'INVALID_ORIGIN' });
  }
  const val = raw.trim().toLowerCase();
  if (!VALID_ORIGINS.has(val)) {
    throw Object.assign(new Error(`无效的调用来源标识：${raw}`), { code: 'INVALID_ORIGIN' });
  }
  return /** @type {'local' | 'remote' | 'cloud'} */ (val);
}

/**
 * Enforce the strict remote/cloud RPC method whitelist at the protocol boundary.
 * @param {{ origin: 'local' | 'remote' | 'cloud', method: string }} params
 */
export function assertOriginMethodAllowed({ origin, method }) {
  if (origin === 'local') return;
  if (!REMOTE_ALLOWED_METHODS.has(method)) {
    throw Object.assign(
      new Error(`安全红线拦截：方法 ${method} 仅限电脑本机调用，严禁手机或云端远程执行。`),
      { code: 'REMOTE_PERMISSION_FORBIDDEN' },
    );
  }
}

/**
 * Enforce the M3 remote control security ceiling right at the M1b protocol layer:
 * Remote/cloud callers can NEVER enable `'full'` execution mode.
 * @param {{ origin: 'local' | 'remote' | 'cloud', permissionMode?: string | null }} params
 */
export function assertOriginPermissionAllowed({ origin, permissionMode }) {
  if (permissionMode == null) return;
  if (!VALID_PERMISSIONS.has(permissionMode)) {
    throw new Error(`无效的执行权限档位：${permissionMode}`);
  }
  if (permissionMode === 'full' && origin !== 'local') {
    throw Object.assign(
      new Error('安全红线拦截：完全访问权限仅限电脑屏幕前本机开启，严禁手机或云端远程放行。'),
      { code: 'REMOTE_PERMISSION_FORBIDDEN' },
    );
  }
}

/**
 * Format an event record into a Server-Sent Events (SSE) frame with monotonic `id: <seq>`.
 * @param {{ seq: number, sessionId?: string | null, turnId?: string | null, kind: string, payload: object, createdAt: number }} event
 * @returns {string}
 */
export function formatSseEvent(event) {
  return `id: ${event.seq}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Format an SSE heartbeat comment frame so long-running inferences never hit idle HTTP timeouts.
 * @returns {string}
 */
export function formatSseHeartbeat() {
  return `: heartbeat ${Date.now()}\n\n`;
}
