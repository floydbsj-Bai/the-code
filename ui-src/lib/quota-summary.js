// 双色额度对比环真实数据聚合与几何计算（绝不伪造假美元余额）
// 优先级：自定义参考日 Token 预算 > 本地接口日配额（已开启且有限额）> 当前对话上下文占比 > 空闲 0%

export const QUOTA_BUDGET_STORAGE_KEY = 'thecode.quotaDailyTokenBudget';

export const QUOTA_BUDGET_PRESETS = Object.freeze([
  { label: '自动', tokens: null },
  { label: '500k', tokens: 500_000 },
  { label: '1M', tokens: 1_000_000 },
  { label: '2M', tokens: 2_000_000 },
]);

const BUDGET_MIN = 10_000;
const BUDGET_MAX = 1_000_000_000;

function nonNegSafeInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseStrictBudget(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= BUDGET_MIN && raw <= BUDGET_MAX ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= BUDGET_MIN && parsed <= BUDGET_MAX ? parsed : null;
  }
  return null;
}

function resolveStorage(storage) {
  if (storage !== undefined) return storage;
  return typeof window !== 'undefined' ? window.localStorage : null;
}

export function formatCompactTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${m >= 10 ? Math.round(m) : Number(m.toFixed(1))}M`;
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}k`;
  }
  return String(Math.round(n));
}

export function readQuotaBudgetTokens(storage) {
  try {
    const store = resolveStorage(storage);
    const raw = store?.getItem?.(QUOTA_BUDGET_STORAGE_KEY);
    return parseStrictBudget(raw);
  } catch {
    return null;
  }
}

export function saveQuotaBudgetTokens(tokens, storage) {
  try {
    const store = resolveStorage(storage);
    if (tokens === null || tokens === undefined || tokens === '') {
      store?.removeItem?.(QUOTA_BUDGET_STORAGE_KEY);
      return null;
    }
    const parsed = parseStrictBudget(tokens);
    if (parsed === null) return null;
    store?.setItem?.(QUOTA_BUDGET_STORAGE_KEY, String(parsed));
    return parsed;
  } catch {
    return null;
  }
}

export function getQuotaTone(percent) {
  const raw = Number(percent);
  const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : 0;
  if (clamped >= 90) {
    return { tone: 'danger', stroke: 'var(--danger)', badge: '即将用尽' };
  }
  if (clamped >= 75) {
    return { tone: 'warning', stroke: 'var(--amber)', badge: '偏高注意' };
  }
  return { tone: 'normal', stroke: 'var(--text)', badge: '余量充足' };
}

export function computeQuotaRingGeometry(percent, radius = 8.2) {
  const rawPct = Number(percent);
  const pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
  const safeRadius = Number.isFinite(radius) && radius > 0 ? radius : 8.2;
  const circumference = 2 * Math.PI * safeRadius;
  const gap = Math.min(3.2, circumference * 0.12);

  if (pct <= 0) {
    return {
      percent: 0,
      circumference,
      usedDashArray: `0 ${circumference.toFixed(2)}`,
      usedDashOffset: '0',
      usedVisible: false,
      remDashArray: `${circumference.toFixed(2)} ${circumference.toFixed(2)}`,
      remDashOffset: '0',
      remVisible: true,
    };
  }

  if (pct >= 100) {
    return {
      percent: 100,
      circumference,
      usedDashArray: `${circumference.toFixed(2)} ${circumference.toFixed(2)}`,
      usedDashOffset: '0',
      usedVisible: true,
      remDashArray: `0 ${circumference.toFixed(2)}`,
      remDashOffset: '0',
      remVisible: false,
    };
  }

  // 严格保证 usedLen + remLen + 2 * gap <= circumference，杜绝极小/极大比例下的弧段重叠与越界
  const rawUsedArc = circumference * (pct / 100);
  const rawRemArc = circumference - rawUsedArc;
  const usedLen = rawUsedArc > gap ? rawUsedArc - gap : 0.01;
  const remLen = rawRemArc > gap ? rawRemArc - gap : 0.01;
  const usedStart = gap / 2;
  const remStart = Math.min(circumference - remLen - gap / 2, usedStart + usedLen + gap);

  return {
    percent: Math.round(pct),
    circumference,
    usedDashArray: `${usedLen.toFixed(2)} ${circumference.toFixed(2)}`,
    usedDashOffset: `${(-usedStart).toFixed(2)}`,
    usedVisible: true,
    remDashArray: `${remLen.toFixed(2)} ${circumference.toFixed(2)}`,
    remDashOffset: `${(-remStart).toFixed(2)}`,
    remVisible: true,
  };
}

export function deriveQuotaSnapshot(state, { budgetTokens = null, modelDisplayName = '' } = {}) {
  const summary = state?.quotaSummary && typeof state.quotaSummary === 'object' ? state.quotaSummary : null;
  const bridge = state?.localBridge && typeof state.localBridge === 'object' ? state.localBridge : null;

  const validBudget = parseStrictBudget(budgetTokens);

  const sessionTokensToday = nonNegSafeInt(summary?.sessionTokensToday)
    ?? nonNegSafeInt(state?.usage?.total?.totalTokens)
    ?? 0;

  const bridgeEnabled = summary ? Boolean(summary.bridgeEnabled) : Boolean(bridge?.enabled);
  const needBridgeFallback = nonNegSafeInt(summary?.bridgeUsedToday) === null
    || nonNegSafeInt(summary?.bridgeDailyLimit) === null
    || nonNegSafeInt(summary?.bridgeActiveTokens) === null;
  const activeTokens = needBridgeFallback && Array.isArray(bridge?.tokens)
    ? bridge.tokens.filter(t => t && typeof t === 'object' && !t.revokedAt)
    : [];

  const bridgeActiveTokens = nonNegSafeInt(summary?.bridgeActiveTokens) ?? activeTokens.length;
  const bridgeUsedToday = nonNegSafeInt(summary?.bridgeUsedToday)
    ?? activeTokens.reduce((sum, t) => sum + (nonNegSafeInt(t.usedToday) ?? 0), 0);
  const bridgeDailyLimit = nonNegSafeInt(summary?.bridgeDailyLimit)
    ?? activeTokens.reduce((sum, t) => sum + (nonNegSafeInt(t.dailyLimit) ?? 0), 0);

  const ctxInput = nonNegSafeInt(state?.usage?.last?.inputTokens);
  const ctxWindow = nonNegSafeInt(state?.usage?.modelContextWindow);
  const hasContext = ctxInput !== null && ctxWindow !== null && ctxWindow > 0;

  let mode = 'idle';
  let basisLabel = '尚无今日用量基准';
  let rawRatioPct = 0;

  if (validBudget !== null) {
    mode = 'budget';
    basisLabel = `按今日参考 Token 预算（${formatCompactTokens(validBudget)}）`;
    rawRatioPct = (sessionTokensToday / validBudget) * 100;
  } else if (bridgeEnabled && bridgeDailyLimit > 0) {
    mode = 'bridge';
    basisLabel = '按本地接口今日配额';
    rawRatioPct = (bridgeUsedToday / bridgeDailyLimit) * 100;
  } else if (hasContext) {
    mode = 'context';
    basisLabel = '按当前会话上下文占比';
    rawRatioPct = (ctxInput / ctxWindow) * 100;
  }

  const clampedRawPct = Number.isFinite(rawRatioPct) ? Math.max(0, Math.min(100, rawRatioPct)) : 0;
  const percent = Math.round(clampedRawPct);
  const remainingPercent = Math.max(0, 100 - percent);
  // 阈值按真实比例判定（避免 74.5% 提前变警告、89.5% 提前变危险），仅对 100%+ 满额用超额/用尽语义
  const toneInfo = getQuotaTone(clampedRawPct);
  const ring = computeQuotaRingGeometry(clampedRawPct);

  let hostLabel = '';
  try {
    if (typeof state?.settings?.baseUrl === 'string' && state.settings.baseUrl) {
      hostLabel = new URL(state.settings.baseUrl).hostname;
    }
  } catch {
    hostLabel = '';
  }
  const connectionText = [modelDisplayName || state?.settings?.model || '', hostLabel].filter(Boolean).join(' · ') || '未连接';

  const bridgeText = !bridgeEnabled
    ? '未开启'
    : bridgeDailyLimit > 0
      ? `${bridgeUsedToday} / ${bridgeDailyLimit} 次`
      : bridgeActiveTokens > 0
        ? '已开启 · 无限额'
        : '已开启 · 未建令牌';

  const activeHealth = state?.relayHealth?.activeEntry ?? null;
  const relayBalance = activeHealth?.balance ?? null;
  const relayLatency = activeHealth?.latency ?? null;

  return {
    mode,
    basisLabel,
    percent,
    remainingPercent,
    tone: toneInfo.tone,
    usedStroke: toneInfo.stroke,
    badge: mode === 'idle' ? '尚无消耗' : (rawRatioPct > 100 ? '已超参考' : toneInfo.badge),
    ring,
    budgetTokens: validBudget,
    sessionTokensToday,
    sessionTokensText: validBudget !== null
      ? `${formatCompactTokens(sessionTokensToday)} / ${formatCompactTokens(validBudget)}`
      : `${formatCompactTokens(sessionTokensToday)} tokens`,
    bridgeEnabled,
    bridgeUsedToday,
    bridgeDailyLimit,
    bridgeText,
    contextText: hasContext ? `${formatCompactTokens(ctxInput)} / ${formatCompactTokens(ctxWindow)}` : '暂无数据',
    connectionText,
    relayBalance,
    relayLatency,
  };
}

/**
 * Fail-closed privacy guard for cross-relay switching:
 * Returns `false` ONLY when the current session is provably blank & synced;
 * returns `true` whenever history exists OR session/hydration state is unknown.
 * @param {{ composingNew?: boolean, state?: any, liveState?: any }} params
 * @returns {boolean}
 */
export function shouldRequireRelaySwitchConfirmation({ composingNew = false, state = null, liveState = null } = {}) {
  if (composingNew === true) return false;
  if (Boolean(state?.hydrating) || Boolean(state?.threadLoading)) return true;
  const activeThread = liveState?.activeThread ?? state?.activeThread ?? null;
  if (!activeThread) return false;
  const threads = Array.isArray(state?.threads) ? state.threads : [];
  const meta = threads.find(t => t && t.id === activeThread) ?? null;
  const items = liveState?.items;
  const provablyEmptyThread = Boolean(meta)
    && Number.isSafeInteger(meta.messageCount)
    && meta.messageCount === 0
    && Array.isArray(items)
    && items.length === 0;
  return !provablyEmptyThread;
}
