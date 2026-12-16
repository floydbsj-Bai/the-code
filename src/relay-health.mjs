/**
 * Read-only relay health, connectivity latency probing, honest balance querying,
 * and consecutive 5xx gentle circuit-breaker tracking for The Code V3.
 *
 * Security & honesty invariants:
 * - Only uses already-authorized API keys; NEVER asks for admin panel passwords or management tokens.
 * - Strictly enforces `validateProviderEndpoint`, `redirect: 'error'`, bounded response reads (256 KiB),
 *   and zero credential leakage in logs or returned messages.
 * - Never fabricates USD balances or conflates context window usage with relay credit balance.
 * - Latency probes are explicitly labeled as read-only connectivity RTT (`/models` or `/api/tags`),
 *   never billed as token generation or misrepresented as TTFT.
 */
import { validateProviderEndpoint, validateKey } from './v3/provider-policy.mjs';

const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

export const LATENCY_THRESHOLDS_MS = Object.freeze({
  ok: 600,
  warn: 1800,
});

export const CIRCUIT_BREAKER_THRESHOLD = 2;

const KNOWN_NO_KEY_BALANCE_HOSTS = [
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
];

function makeSignal(signal, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const timeout = AbortSignal.timeout(Math.max(500, Math.min(30_000, timeoutMs)));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readJsonBounded(response, maxBytes = MAX_BODY_BYTES) {
  if (!response?.body) {
    const raw = await response.text();
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) throw new Error('Response body too large');
    return JSON.parse(raw);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > maxBytes) throw new Error('Response body too large');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function resolveProtocol({ wireApi = '', kind = '', host = '' }) {
  const w = String(wireApi ?? '').trim().toLowerCase();
  const k = String(kind ?? '').trim().toLowerCase();
  if (w === 'acp' || k === 'acp') return 'acp';
  if (w === 'anthropic' || k === 'anthropic' || (!w && host === 'api.anthropic.com')) return 'anthropic';
  if (w === 'gemini' || k === 'gemini' || (!w && host === 'generativelanguage.googleapis.com')) return 'gemini';
  return 'openai';
}

function finiteNonNeg(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}

function formatMoney(amount, currency = 'USD') {
  const n = finiteNonNeg(amount);
  if (n === null) return null;
  const formatted = n >= 100 ? n.toFixed(1) : n.toFixed(2);
  if (currency === 'CNY' || currency === 'RMB') return `¥${formatted}`;
  if (currency === 'EUR') return `€${formatted}`;
  return `$${formatted}`;
}

export function classifyLatencyTone(latencyMs, ok = true) {
  if (!ok || !Number.isFinite(latencyMs) || latencyMs < 0) return 'danger';
  if (latencyMs < LATENCY_THRESHOLDS_MS.ok) return 'ok';
  if (latencyMs <= LATENCY_THRESHOLDS_MS.warn) return 'warn';
  return 'danger';
}

/**
 * Probe read-only connectivity RTT against a provider endpoint without generating tokens.
 * @param {{
 *   baseUrl: string,
 *   apiKey?: string,
 *   wireApi?: string,
 *   kind?: string,
 *   signal?: AbortSignal,
 *   fetchImpl?: typeof fetch | null,
 *   timeoutMs?: number,
 * }} options
 */
export async function probeRelayLatency({
  baseUrl,
  apiKey = '',
  wireApi = '',
  kind = '',
  signal,
  fetchImpl = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const checkedAt = new Date().toISOString();
  const protocol = resolveProtocol({ wireApi, kind });
  if (protocol === 'acp') {
    return {
      ok: true,
      reachable: true,
      authenticated: true,
      usable: true,
      status: 'local',
      httpStatus: null,
      latencyMs: null,
      tone: 'ok',
      probeKind: 'local-acp',
      label: '本地进程',
      error: null,
      checkedAt,
    };
  }

  let endpoint;
  try {
    endpoint = validateProviderEndpoint(baseUrl);
  } catch (err) {
    return {
      ok: false,
      reachable: false,
      authenticated: false,
      usable: false,
      status: 'invalid',
      httpStatus: null,
      latencyMs: null,
      tone: 'danger',
      probeKind: 'connectivity',
      label: '地址无效',
      error: err?.message || '站点地址无效。',
      checkedAt,
    };
  }

  let key = '';
  if (typeof apiKey === 'string' && apiKey) {
    try {
      key = validateKey(apiKey);
    } catch {
      return {
        ok: false,
        reachable: false,
        authenticated: false,
        usable: false,
        status: 'auth_error',
        httpStatus: null,
        latencyMs: null,
        tone: 'danger',
        probeKind: 'connectivity',
        label: '密钥格式无效',
        error: '密钥格式无效。',
        checkedAt,
      };
    }
  }

  const doFetch = fetchImpl ?? globalThis.fetch;
  const resolvedProto = resolveProtocol({ wireApi, kind, host: endpoint.host });
  let probeUrl = `${endpoint.baseUrl}/models`;
  let headers = { accept: 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) };
  if (resolvedProto === 'anthropic') {
    probeUrl = /\/v1$/i.test(endpoint.baseUrl) ? `${endpoint.baseUrl}/models` : `${endpoint.baseUrl}/v1/models`;
    headers = {
      accept: 'application/json',
      'anthropic-version': '2023-06-01',
      ...(key ? { 'x-api-key': key } : {}),
    };
  } else if (resolvedProto === 'gemini') {
    probeUrl = `${endpoint.baseUrl}/models`;
    headers = {
      accept: 'application/json',
      ...(key ? { 'x-goog-api-key': key } : {}),
    };
  }

  const start = performance.now();
  let response;
  try {
    response = await doFetch(probeUrl, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: makeSignal(signal, timeoutMs),
      headers,
    });
  } catch {
    const latencyMs = Math.max(1, Math.round(performance.now() - start));
    return {
      ok: false,
      reachable: false,
      authenticated: false,
      usable: false,
      status: 'error',
      httpStatus: null,
      latencyMs,
      tone: 'danger',
      probeKind: 'connectivity',
      label: '连接超时或不可达',
      error: '连通探测失败，请核对地址、网络或证书。',
      checkedAt,
    };
  }

  let latencyMs = Math.max(1, Math.round(performance.now() - start));
  let httpStatus = response.status;
  void response.body?.cancel?.().catch(() => {});

  // Local Ollama fallback to `/api/tags` when `/v1/models` returns 404/405
  if (!response.ok && [404, 405, 501].includes(httpStatus) && (endpoint.isLocal || String(kind).toLowerCase() === 'ollama')) {
    const t2 = performance.now();
    try {
      const origin = new URL(endpoint.baseUrl).origin;
      const tagsRes = await doFetch(`${origin}/api/tags`, {
        method: 'GET',
        redirect: 'error',
        cache: 'no-store',
        signal: makeSignal(signal, timeoutMs),
        headers,
      });
      latencyMs = Math.max(1, Math.round(performance.now() - t2));
      httpStatus = tagsRes.status;
      void tagsRes.body?.cancel?.().catch(() => {});
      if (tagsRes.ok) {
        return {
          ok: true,
          reachable: true,
          authenticated: true,
          usable: true,
          status: 'ok',
          httpStatus,
          latencyMs,
          tone: classifyLatencyTone(latencyMs, true),
          probeKind: 'connectivity',
          label: `${latencyMs} ms`,
          error: null,
          checkedAt,
        };
      }
    } catch {
      // Keep original HTTP status below
    }
  }

  if (httpStatus >= 200 && httpStatus < 300) {
    return {
      ok: true,
      reachable: true,
      authenticated: true,
      usable: true,
      status: 'ok',
      httpStatus,
      latencyMs,
      tone: classifyLatencyTone(latencyMs, true),
      probeKind: 'connectivity',
      label: `${latencyMs} ms`,
      error: null,
      checkedAt,
    };
  }

  if (httpStatus === 401 || httpStatus === 403) {
    return {
      ok: false,
      reachable: true,
      authenticated: false,
      usable: false,
      status: 'auth_error',
      httpStatus,
      latencyMs,
      tone: 'danger',
      probeKind: 'connectivity',
      label: `鉴权拒绝 (${httpStatus})`,
      error: `站点返回 HTTP ${httpStatus}，请核对 API 密钥。`,
      checkedAt,
    };
  }

  if (httpStatus === 404 || httpStatus === 405 || httpStatus === 501) {
    // Endpoint is reachable over TLS/HTTP even though `/models` directory is disabled; usability is unknown.
    return {
      ok: true,
      reachable: true,
      authenticated: null,
      usable: null,
      status: 'reachable',
      httpStatus,
      latencyMs,
      tone: classifyLatencyTone(latencyMs, true),
      probeKind: 'connectivity',
      label: `${latencyMs} ms (可达)`,
      error: null,
      checkedAt,
    };
  }

  return {
    ok: false,
    reachable: true,
    authenticated: null,
    usable: false,
    status: 'error',
    httpStatus,
    latencyMs,
    tone: 'danger',
    probeKind: 'connectivity',
    label: `HTTP ${httpStatus}`,
    error: `站点返回 HTTP ${httpStatus}。`,
    checkedAt,
  };
}

function dateYmd(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Query read-only credit/balance using ONLY the already-authorized API key.
 * Never requests admin panel tokens; returns honest `unsupported` when a relay hides billing endpoints.
 * @param {{
 *   baseUrl: string,
 *   apiKey?: string,
 *   wireApi?: string,
 *   kind?: string,
 *   signal?: AbortSignal,
 *   fetchImpl?: typeof fetch | null,
 *   timeoutMs?: number,
 * }} options
 */
export async function queryRelayBalance({
  baseUrl,
  apiKey = '',
  wireApi = '',
  kind = '',
  signal,
  fetchImpl = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const checkedAt = new Date().toISOString();
  const protocol = resolveProtocol({ wireApi, kind });
  if (protocol === 'acp') {
    return {
      supported: false,
      status: 'local',
      label: '本地引擎',
      remaining: null,
      used: null,
      limit: null,
      currency: null,
      source: 'acp',
      checkedAt,
    };
  }

  let endpoint;
  try {
    endpoint = validateProviderEndpoint(baseUrl);
  } catch {
    return {
      supported: false,
      status: 'invalid',
      label: '地址无效',
      remaining: null,
      used: null,
      limit: null,
      currency: null,
      source: 'invalid',
      checkedAt,
    };
  }

  if (endpoint.isLocal || String(kind).toLowerCase() === 'ollama') {
    return {
      supported: false,
      status: 'local',
      label: '本机免费',
      remaining: null,
      used: null,
      limit: null,
      currency: null,
      source: 'local',
      checkedAt,
    };
  }

  if (KNOWN_NO_KEY_BALANCE_HOSTS.some(h => endpoint.host === h || endpoint.host.endsWith(`.${h}`))) {
    return {
      supported: false,
      status: 'unsupported',
      label: '未开放余额接口',
      remaining: null,
      used: null,
      limit: null,
      currency: null,
      source: 'known-no-key-api',
      checkedAt,
    };
  }

  let key = '';
  try {
    key = validateKey(apiKey);
  } catch {
    return {
      supported: false,
      status: 'no_key',
      label: '未配置密钥',
      remaining: null,
      used: null,
      limit: null,
      currency: null,
      source: 'no-key',
      checkedAt,
    };
  }

  const doFetch = fetchImpl ?? globalThis.fetch;
  const origin = new URL(endpoint.baseUrl).origin;
  const authHeaders = { accept: 'application/json', authorization: `Bearer ${key}` };

  const safeGetJson = async url => {
    try {
      const res = await doFetch(url, {
        method: 'GET',
        redirect: 'error',
        cache: 'no-store',
        signal: makeSignal(signal, timeoutMs),
        headers: authHeaders,
      });
      if (!res.ok) {
        void res.body?.cancel?.().catch(() => {});
        return { ok: false, status: res.status, data: null };
      }
      const data = await readJsonBounded(res);
      return { ok: true, status: res.status, data };
    } catch {
      return { ok: false, status: 0, data: null };
    }
  };

  const makeReady = ({ remaining, used = null, limit = null, currency = 'USD', source }) => {
    const formatted = formatMoney(remaining, currency);
    if (!formatted) return null;
    return {
      supported: true,
      status: 'ready',
      label: `余额 ${formatted}`,
      formatted,
      remaining: Number(remaining.toFixed(4)),
      used: finiteNonNeg(used) !== null ? Number(finiteNonNeg(used).toFixed(4)) : null,
      limit: finiteNonNeg(limit) !== null ? Number(finiteNonNeg(limit).toFixed(4)) : null,
      currency,
      source,
      checkedAt,
    };
  };

  let sawAuthError = false;
  let sawNetworkError = false;

  // Mutually exclusive vendor adapters: known providers never fall through to generic OpenAI/OneAPI billing endpoints.
  const isOpenRouter = endpoint.host === 'openrouter.ai' || endpoint.host.endsWith('.openrouter.ai');
  const isDeepSeek = endpoint.host === 'api.deepseek.com' || endpoint.host.endsWith('.deepseek.com');
  const isMoonshot = endpoint.host === 'moonshot.cn' || endpoint.host.endsWith('.moonshot.cn') || endpoint.host === 'moonshot.ai' || endpoint.host.endsWith('.moonshot.ai');
  const isSiliconFlow = endpoint.host === 'siliconflow.cn' || endpoint.host.endsWith('.siliconflow.cn') || endpoint.host === 'siliconflow.com' || endpoint.host.endsWith('.siliconflow.com');

  if (isOpenRouter) {
    const credits = await safeGetJson(`${origin}/api/v1/credits`);
    if (credits.ok && credits.data?.data) {
      const total = finiteNonNeg(credits.data.data.total_credits);
      const used = finiteNonNeg(credits.data.data.total_usage) ?? 0;
      if (total !== null) {
        const ready = makeReady({ remaining: Math.max(0, total - used), used, limit: total, currency: 'USD', source: 'openrouter-credits' });
        if (ready) return ready;
      }
    } else if (credits.status === 401 || credits.status === 403) sawAuthError = true;
    else if (credits.status === 0) sawNetworkError = true;

    const authKey = await safeGetJson(`${origin}/api/v1/auth/key`);
    if (authKey.ok && authKey.data?.data) {
      const rem = finiteNonNeg(authKey.data.data.limit_remaining);
      const lim = finiteNonNeg(authKey.data.data.limit);
      const used = finiteNonNeg(authKey.data.data.usage);
      if (rem !== null) {
        const ready = makeReady({ remaining: rem, used, limit: lim, currency: 'USD', source: 'openrouter-key' });
        if (ready) return ready;
      }
    } else if (authKey.status === 401 || authKey.status === 403) sawAuthError = true;
    else if (authKey.status === 0) sawNetworkError = true;
  } else if (isDeepSeek) {
    const ds = await safeGetJson(`${origin}/user/balance`);
    if (ds.ok && Array.isArray(ds.data?.balance_infos) && ds.data.balance_infos.length) {
      const info = ds.data.balance_infos[0];
      const rem = finiteNonNeg(info?.total_balance);
      const currency = typeof info?.currency === 'string' && info.currency ? info.currency.toUpperCase() : 'CNY';
      if (rem !== null) {
        const ready = makeReady({ remaining: rem, currency, source: 'deepseek-balance' });
        if (ready) return ready;
      }
    } else if (ds.status === 401 || ds.status === 403) sawAuthError = true;
    else if (ds.status === 0) sawNetworkError = true;
  } else if (isMoonshot) {
    const ms = await safeGetJson(`${origin}/v1/users/me/balance`);
    if (ms.ok && ms.data?.data) {
      const rem = finiteNonNeg(ms.data.data.available_balance);
      if (rem !== null) {
        const ready = makeReady({ remaining: rem, currency: 'CNY', source: 'moonshot-balance' });
        if (ready) return ready;
      }
    } else if (ms.status === 401 || ms.status === 403) sawAuthError = true;
    else if (ms.status === 0) sawNetworkError = true;
  } else if (isSiliconFlow) {
    const sf = await safeGetJson(`${origin}/v1/user/info`);
    if (sf.ok && sf.data?.data) {
      const rem = finiteNonNeg(sf.data.data.totalBalance ?? sf.data.data.balance);
      if (rem !== null) {
        const ready = makeReady({ remaining: rem, currency: 'CNY', source: 'siliconflow-balance' });
        if (ready) return ready;
      }
    } else if (sf.status === 401 || sf.status === 403) sawAuthError = true;
    else if (sf.status === 0) sawNetworkError = true;
  } else {
    // Generic OpenAI / OneAPI / NewAPI key-accessible billing endpoints (unknown compatible relays only)
    const basePrefix = /\/v1$/i.test(endpoint.baseUrl) ? endpoint.baseUrl : `${origin}/v1`;
    const grants = await safeGetJson(`${basePrefix}/dashboard/billing/credit_grants`);
    if (grants.ok && grants.data && typeof grants.data === 'object') {
      const available = finiteNonNeg(grants.data.total_available);
      const granted = finiteNonNeg(grants.data.total_granted);
      const used = finiteNonNeg(grants.data.total_used);
      const rem = available ?? (granted !== null && used !== null ? Math.max(0, granted - used) : null);
      if (rem !== null) {
        const ready = makeReady({ remaining: rem, used, limit: granted, currency: 'USD', source: 'billing-credit-grants' });
        if (ready) return ready;
      }
    } else if (grants.status === 401 || grants.status === 403) sawAuthError = true;
    else if (grants.status === 0) sawNetworkError = true;

    const sub = await safeGetJson(`${basePrefix}/dashboard/billing/subscription`);
    if (sub.ok && sub.data && typeof sub.data === 'object') {
      const explicitRemaining = finiteNonNeg(sub.data.remaining_usd ?? sub.data.balance_usd);
      const limit = finiteNonNeg(sub.data.hard_limit_usd ?? sub.data.system_hard_limit_usd);
      if (explicitRemaining !== null) {
        const ready = makeReady({ remaining: explicitRemaining, limit, currency: 'USD', source: 'billing-subscription-exact' });
        if (ready) return ready;
      }
      // Never derive an unverified remaining balance by subtracting a fixed-window usage query from hard_limit_usd.
      // Report the honest current-month usage and/or hard limit directly.
      if (limit !== null) {
        const now = new Date();
        const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
        const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
        const usageRes = await safeGetJson(`${basePrefix}/dashboard/billing/usage?start_date=${dateYmd(monthStart)}&end_date=${dateYmd(tomorrow)}`);
        const rawUsage = usageRes.ok ? finiteNonNeg(usageRes.data?.total_usage) : null;
        const usedUsd = rawUsage !== null ? Number((rawUsage / 100).toFixed(4)) : null;
        const limFmt = formatMoney(limit, 'USD');
        const usedFmt = usedUsd !== null ? formatMoney(usedUsd, 'USD') : null;
        return {
          supported: true,
          status: 'limit_only',
          label: usedFmt ? `本月已用 ${usedFmt} / 上限 ${limFmt}` : `额度上限 ${limFmt}`,
          formatted: limFmt,
          remaining: null,
          used: usedUsd,
          limit: Number(limit.toFixed(4)),
          currency: 'USD',
          source: 'billing-subscription-limit',
          checkedAt,
        };
      }
    } else if (sub.status === 401 || sub.status === 403) sawAuthError = true;
    else if (sub.status === 0) sawNetworkError = true;
  }

  if (sawAuthError) {
    return {
      supported: false,
      status: 'auth_error',
      label: '密钥鉴权失败',
      remaining: null,
      used: null,
      limit: null,
      currency: null,
      source: 'auth-error',
      checkedAt,
    };
  }
  if (sawNetworkError) {
    return {
      supported: false,
      status: 'error',
      label: '余额探测失败',
      remaining: null,
      used: null,
      limit: null,
      currency: null,
      source: 'network-error',
      checkedAt,
    };
  }
  return {
    supported: false,
    status: 'unsupported',
    label: '未开放余额接口',
    remaining: null,
    used: null,
    limit: null,
    currency: null,
    source: 'unsupported',
    checkedAt,
  };
}

export const LATENCY_STALE_MS = 30 * 60 * 1000;

/**
 * In-memory relay health snapshot & consecutive transient-failure (5xx/timeout/network) gentle circuit-breaker tracker.
 */
export class RelayHealthTracker {
  constructor() {
    this.entries = new Map();
  }

  _ensure(relayId, meta = {}) {
    let entry = this.entries.get(relayId);
    if (!entry) {
      entry = {
        relayId,
        providerId: meta.providerId ?? null,
        name: meta.name ?? '',
        baseUrl: meta.baseUrl ?? '',
        latency: null,
        balance: null,
        consecutiveTransientFailures: 0,
        consecutive5xx: 0,
        lastErrorStatus: null,
        lastErrorAt: null,
        failureEpoch: 0,
        dismissedEpoch: 0,
        dismissedAtCount: 0,
        updatedAt: null,
      };
      this.entries.set(relayId, entry);
    } else {
      if (meta.providerId !== undefined) entry.providerId = meta.providerId;
      if (meta.name) entry.name = meta.name;
      if (meta.baseUrl) entry.baseUrl = meta.baseUrl;
    }
    return entry;
  }

  setProbeResult(relayId, { providerId, name, baseUrl, latency = undefined, balance = undefined } = {}) {
    if (!relayId) return null;
    const entry = this._ensure(relayId, { providerId, name, baseUrl });
    if (latency !== undefined) entry.latency = latency;
    if (balance !== undefined) entry.balance = balance;
    entry.updatedAt = new Date().toISOString();
    return structuredClone(entry);
  }

  /**
   * Record an upstream turn/request outcome to maintain consecutive transient-failure count.
   * Non-5xx client/auth errors (4xx) explicitly break any consecutive 5xx streak so `500 -> 401 -> 500` never false-triggers.
   * @param {string} relayId
   * @param {{ ok: boolean, status?: number | string | null, providerId?: string | null, name?: string, baseUrl?: string }} outcome
   */
  recordOutcome(relayId, { ok, status = null, providerId, name = '', baseUrl = '' } = {}) {
    if (!relayId) return null;
    const entry = this._ensure(relayId, { providerId, name, baseUrl });
    if (ok) {
      entry.consecutiveTransientFailures = 0;
      entry.consecutive5xx = 0;
      entry.lastErrorStatus = null;
      entry.lastErrorAt = null;
      entry.dismissedAtCount = 0;
    } else {
      const numeric = Number(status);
      const isTransientFault = (Number.isInteger(numeric) && numeric >= 500 && numeric <= 599)
        || status === 'timeout'
        || status === 'network';
      const isClientError = Number.isInteger(numeric) && numeric >= 400 && numeric <= 499;
      if (isTransientFault) {
        if (entry.consecutiveTransientFailures === 0) {
          entry.failureEpoch += 1;
          entry.dismissedAtCount = 0;
        }
        entry.consecutiveTransientFailures += 1;
        entry.consecutive5xx = entry.consecutiveTransientFailures;
        entry.lastErrorStatus = Number.isInteger(numeric) ? `HTTP ${numeric}` : (status === 'timeout' ? '请求超时' : '网络中断');
        entry.lastErrorAt = new Date().toISOString();
      } else if (isClientError) {
        // Explicit 4xx response proves upstream answered; reset transient 5xx streak.
        entry.consecutiveTransientFailures = 0;
        entry.consecutive5xx = 0;
        entry.lastErrorStatus = null;
        entry.lastErrorAt = null;
        entry.dismissedAtCount = 0;
      }
    }
    entry.updatedAt = new Date().toISOString();
    return structuredClone(entry);
  }

  dismissWarning(relayId) {
    const entry = this.entries.get(relayId);
    if (!entry) return false;
    entry.dismissedEpoch = entry.failureEpoch;
    entry.dismissedAtCount = entry.consecutiveTransientFailures;
    return true;
  }

  /**
   * Build an active gentle circuit-breaker warning when the active relay hits >= 2 consecutive 5xx/timeouts.
   * Recommends the fastest healthy, non-stale, non-auth-error fallback relay if one is configured.
   * @param {string | null} activeRelayId
   * @param {Array<{ relayId: string, name: string, available?: boolean, providerId?: string | null, profileId?: string | null }>} [candidates]
   */
  activeWarning(activeRelayId, candidates = [], nowMs = Date.now()) {
    if (!activeRelayId) return null;
    const current = this.entries.get(activeRelayId);
    if (!current || current.consecutiveTransientFailures < CIRCUIT_BREAKER_THRESHOLD) return null;
    if (current.dismissedEpoch === current.failureEpoch && current.dismissedAtCount >= current.consecutiveTransientFailures) {
      return null;
    }

    const fallbacks = (Array.isArray(candidates) ? candidates : [])
      .filter(c => c && c.relayId && c.relayId !== activeRelayId && c.available !== false)
      .map(c => {
        const health = this.entries.get(c.relayId);
        const lat = health?.latency ?? null;
        const checkedMs = lat?.checkedAt ? Date.parse(lat.checkedAt) : NaN;
        const isFresh = Number.isFinite(checkedMs) && (nowMs - checkedMs) <= LATENCY_STALE_MS;
        const isAuthError = lat?.status === 'auth_error' || health?.balance?.status === 'auth_error';
        const latencyMs = lat?.ok && isFresh && Number.isFinite(lat.latencyMs) ? lat.latencyMs : null;
        return {
          relayId: c.relayId,
          name: c.name || health?.name || c.relayId,
          providerId: c.providerId ?? health?.providerId ?? null,
          profileId: c.profileId ?? null,
          latencyMs,
          balanceLabel: health?.balance?.label ?? null,
          consecutiveTransientFailures: health?.consecutiveTransientFailures ?? 0,
          consecutive5xx: health?.consecutive5xx ?? 0,
          isAuthError,
        };
      })
      .filter(f => !f.isAuthError && f.consecutiveTransientFailures < CIRCUIT_BREAKER_THRESHOLD)
      .sort((a, b) => {
        if (a.latencyMs !== null && b.latencyMs !== null) return a.latencyMs - b.latencyMs;
        if (a.latencyMs !== null) return -1;
        if (b.latencyMs !== null) return 1;
        return a.name.localeCompare(b.name);
      })
      .map(({ isAuthError: _omit, ...rest }) => rest);

    return {
      relayId: current.relayId,
      relayName: current.name || activeRelayId,
      consecutiveTransientFailures: current.consecutiveTransientFailures,
      consecutive5xx: current.consecutive5xx,
      failureEpoch: current.failureEpoch,
      lastErrorStatus: current.lastErrorStatus || 'HTTP 5xx',
      lastErrorAt: current.lastErrorAt,
      latestLatencyLabel: current.latency?.label ?? null,
      fallback: fallbacks[0] ?? null,
      fallbacks: fallbacks.slice(0, 4),
    };
  }

  snapshot(activeRelayId = null, candidates = []) {
    const relays = {};
    for (const [id, entry] of this.entries.entries()) {
      relays[id] = structuredClone(entry);
    }
    return {
      relays,
      activeRelayId,
      warning: this.activeWarning(activeRelayId, candidates),
    };
  }
}
