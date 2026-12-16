import { useEffect, useRef, useState } from 'preact/hooks';
import { FrozenIcon } from './Icons.jsx';
import {
  QUOTA_BUDGET_PRESETS,
  deriveQuotaSnapshot,
  formatCompactTokens,
  readQuotaBudgetTokens,
  saveQuotaBudgetTokens,
} from '../lib/quota-summary.js';
import {
  action,
  composerMenusCloseTickSignal,
  composerModelId,
  exitComposingNew,
  go,
  hostStateSignal,
  modelDisplayName,
  pageSignal,
  quotaPopoverOpenSignal,
  showKnowledge,
  showSettings,
} from '../store/app-store.js';
import {
  conversationDefaultsVersionSignal,
  relayModelsVersionSignal,
} from '../store/composer-store.js';

export function resolveQuotaDisplay(state, { budgetTokens = null, modelDisplayName = '' } = {}) {
  const summary = state?.quotaSummary && typeof state.quotaSummary === 'object' ? state.quotaSummary : null;
  const activeBalance = state?.relayHealth?.activeEntry?.balance ?? null;
  const hasProviderBalance = Boolean(
    activeBalance?.supported
    || summary?.providerBalanceAvailable
    || Number.isFinite(summary?.balanceUsd)
    || Number.isFinite(summary?.remainingUsd)
  );

  if (hasProviderBalance) {
    const snap = deriveQuotaSnapshot(state, { budgetTokens, modelDisplayName });
    return {
      ...snap,
      hasProviderBalance: true,
      ...(activeBalance?.supported ? { basisLabel: `已获取中转站只读余额（${activeBalance.formatted}）` } : {}),
    };
  }

  // 渠道未提供真实余额接口时，绝不把单会话上下文窗口占比冒充为账户余额
  const sanitizedState = state
    ? {
        ...state,
        usage: state.usage ? { total: state.usage.total } : null,
      }
    : state;

  const base = deriveQuotaSnapshot(sanitizedState, { budgetTokens, modelDisplayName });
  const basisLabel = base.mode === 'budget' && base.budgetTokens
    ? `中转站未提供余额（按日预算参考 · ${formatCompactTokens(base.budgetTokens)}）`
    : base.mode === 'bridge'
      ? '中转站未提供余额（按本地接口日配额参考）'
      : '中转站未提供余额（按日预算参考）';
  const badge = base.mode === 'idle' && base.sessionTokensToday > 0
    ? '按日预算参考'
    : base.badge;

  return {
    ...base,
    hasProviderBalance: false,
    basisLabel,
    badge,
  };
}

// 第一列：最左 52px 窄轨 —— 上 3 + 下 3 同心平滑方圆角双框（16/12）
// 上框：主页（冻结 E 原样放大 18.5px）/ 自主助手 Bot / 规则与记忆
// 下框（固定顺序）：插件扩展 → 双色额度对比环 → 设置（微圆角柔和六边形）
export function IconRail() {
  void relayModelsVersionSignal.value;
  void conversationDefaultsVersionSignal.value;
  const page = pageSignal.value;
  const state = hostStateSignal.value;

  const isHome = page === 'conversation';
  const isBot = page === 'bot';
  const isKnowledge = page === 'knowledge';
  const isExtensions = page === 'extensions';
  const isSettings = page === 'settings';

  const quotaOpen = quotaPopoverOpenSignal.value;
  const setQuotaOpen = next => {
    const resolved = typeof next === 'function' ? next(quotaPopoverOpenSignal.value) : Boolean(next);
    if (resolved) composerMenusCloseTickSignal.value += 1;
    quotaPopoverOpenSignal.value = resolved;
  };
  const [budgetTokens, setBudgetTokens] = useState(() => readQuotaBudgetTokens());
  const [probingHealth, setProbingHealth] = useState(false);

  const handleProbeActiveRelay = async () => {
    if (probingHealth) return;
    setProbingHealth(true);
    try {
      await action('probeRelayHealth', { mode: 'all' }, { silentSuccess: true });
    } finally {
      setProbingHealth(false);
    }
  };
  const quotaBtnRef = useRef(null);
  const quotaPopoverRef = useRef(null);

  const effectiveModel = composerModelId();
  const displayModel = effectiveModel ? modelDisplayName(effectiveModel) : '';
  const quota = resolveQuotaDisplay(state, {
    budgetTokens,
    modelDisplayName: displayModel,
  });

  useEffect(() => {
    if (!quotaOpen) return undefined;
    const onPointerDown = event => {
      if (quotaPopoverRef.current?.contains(event.target) || quotaBtnRef.current?.contains(event.target)) return;
      quotaPopoverOpenSignal.value = false;
    };
    const onKeyDown = event => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      // 不抢占原生 modal dialog 或打开中的子浮层
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], #ctx-popover')) return;
      event.preventDefault();
      event.stopPropagation();
      quotaPopoverOpenSignal.value = false;
      quotaBtnRef.current?.focus({ preventScroll: true });
    };
    const onResize = () => { quotaPopoverOpenSignal.value = false; };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [quotaOpen]);

  const handleSelectBudget = tokens => {
    const saved = saveQuotaBudgetTokens(tokens);
    setBudgetTokens(saved);
  };

  return (
    <nav class="icon-rail" id="icon-rail" aria-label="主导航">
      {/* 上框（3 枚）：工作空间入口 */}
      <div class="icon-rail-capsule icon-rail-capsule-top" role="group" aria-label="工作空间">
        <button
          id="nav-home"
          type="button"
          class={`rail-pill-btn${isHome ? ' is-active' : ''}`}
          aria-label="会话主页"
          aria-current={isHome ? 'page' : undefined}
          title="主页（会话）"
          onClick={() => {
            setQuotaOpen(false);
            if (page === 'conversation') exitComposingNew();
            go('conversation');
          }}
        >
          <FrozenIcon name="home" size={18.5} />
        </button>

        <button
          id="nav-bot"
          type="button"
          data-page-link="bot"
          class={`rail-pill-btn${isBot ? ' is-active' : ''}`}
          aria-label="自主助手 Bot"
          aria-current={isBot ? 'page' : undefined}
          title="自主助手 Bot（规划中 · OpenClaw 类生态）"
          onClick={() => {
            setQuotaOpen(false);
            go('bot');
          }}
        >
          <FrozenIcon name="bot" size={18.5} />
        </button>

        <button
          id="nav-knowledge"
          type="button"
          data-page-link="knowledge"
          class={`rail-pill-btn${isKnowledge ? ' is-active' : ''}`}
          aria-label="规则与记忆"
          aria-current={isKnowledge ? 'page' : undefined}
          title="规则与记忆"
          onClick={event => {
            if (!event.isTrusted) return;
            setQuotaOpen(false);
            showKnowledge();
          }}
        >
          <FrozenIcon name="memory" size={18.5} />
        </button>
      </div>

      <div class="icon-rail-spacer" aria-hidden="true" />

      {/* 下框（3 枚 · 固定顺序）：插件扩展 → 双色额度对比环 → 设置 */}
      <div class="icon-rail-capsule icon-rail-capsule-bottom" role="group" aria-label="扩展、额度与设置">
        <button
          id="nav-extensions"
          type="button"
          data-page-link="extensions"
          class={`rail-pill-btn${isExtensions ? ' is-active' : ''}`}
          aria-label="插件扩展"
          aria-current={isExtensions ? 'page' : undefined}
          title="插件扩展（技能与 MCP）"
          onClick={() => {
            setQuotaOpen(false);
            showSettings('extensions');
          }}
        >
          <FrozenIcon name="plugins" size={18.5} />
        </button>

        <button
          ref={quotaBtnRef}
          id="nav-quota"
          type="button"
          class={`rail-pill-btn rail-quota-btn${quotaOpen ? ' is-active' : ''}`}
          data-quota-tone={quota.tone}
          data-quota-percent={String(quota.percent)}
          aria-label={`额度与今日用量 ${quota.percent}%`}
          aria-haspopup="dialog"
          aria-expanded={String(quotaOpen)}
          aria-controls="quota-popover"
          title={`额度与今日用量 · 已用 ${quota.percent}%（${quota.basisLabel}）`}
          onClick={event => {
            event.stopPropagation();
            setQuotaOpen(prev => !prev);
          }}
        >
          <svg
            id="quota-ring-svg"
            class="quota-ring-svg"
            width="19"
            height="19"
            viewBox="0 0 24 24"
            fill="none"
            stroke="none"
            aria-hidden="true"
          >
            {quota.ring.remVisible ? (
              <circle
                id="quota-ring-rem"
                cx="12"
                cy="12"
                r="8.2"
                fill="none"
                stroke="var(--brand-teal)"
                stroke-width="2.4"
                stroke-linecap="round"
                stroke-dasharray={quota.ring.remDashArray}
                stroke-dashoffset={quota.ring.remDashOffset}
                transform="rotate(-90 12 12)"
              />
            ) : null}
            {quota.ring.usedVisible ? (
              <circle
                id="quota-ring-used"
                cx="12"
                cy="12"
                r="8.2"
                fill="none"
                stroke={quota.usedStroke}
                stroke-width="2.4"
                stroke-linecap="round"
                stroke-dasharray={quota.ring.usedDashArray}
                stroke-dashoffset={quota.ring.usedDashOffset}
                transform="rotate(-90 12 12)"
              />
            ) : null}
          </svg>
        </button>

        <button
          id="open-settings"
          type="button"
          data-page-link="settings"
          class={`rail-pill-btn rail-bottom-btn${isSettings ? ' is-active' : ''}`}
          aria-label="设置"
          aria-current={isSettings ? 'page' : undefined}
          title="设置（Ctrl+,）"
          onClick={() => {
            setQuotaOpen(false);
            showSettings('general');
          }}
        >
          <FrozenIcon name="settings" size={18.5} />
        </button>
      </div>

      {/* 双色额度对比环轻玻璃明细浮卡 */}
      {quotaOpen ? (
        <div
          ref={quotaPopoverRef}
          id="quota-popover"
          class="quota-popover floating-card"
          role="dialog"
          aria-label="额度与用量概览"
          onClick={event => event.stopPropagation()}
        >
          <div class="qp-head">
            <span class="qp-title">额度与用量概览</span>
            <span class={`qp-badge is-${quota.tone}`} id="qp-status">{quota.badge}</span>
          </div>

          <div class="qp-basis" id="qp-basis">{quota.basisLabel}</div>

          <div class="qp-meter-block">
            <div class="qp-legend">
              <span>已用 <strong id="qp-used-txt">{`${quota.percent}%`}</strong></span>
              <span>剩余 <strong id="qp-rem-txt" class="qp-rem-strong">{`${quota.remainingPercent}%`}</strong></span>
            </div>
            <div class="qp-bar" aria-hidden="true">
              {quota.percent > 0 ? (
                <div
                  class={`qp-bar-used is-${quota.tone}`}
                  id="qp-bar-used"
                  style={{ width: `${quota.percent}%` }}
                />
              ) : null}
              {quota.remainingPercent > 0 ? (
                <div class="qp-bar-rem" style={{ flex: quota.remainingPercent }} />
              ) : null}
            </div>
          </div>

          <div class="qp-rows">
            <div class="qp-row w5-qp-balance-row" id="qp-relay-balance-row">
              <span>中转站真实余额</span>
              <span class="w5-qp-balance-ctrl">
                <span class={`mono ${quota.relayBalance?.supported ? 'w5-text-teal' : ''}`} id="qp-relay-balance">
                  {quota.relayBalance?.supported
                    ? quota.relayBalance.formatted
                    : (quota.relayBalance?.label || '未查询')}
                </span>
                <button
                  id="qp-probe-relay"
                  type="button"
                  class="text-button w5-qp-refresh-btn"
                  disabled={probingHealth}
                  onClick={() => void handleProbeActiveRelay()}
                >
                  {probingHealth ? '探测中…' : '测速/查余'}
                </button>
              </span>
            </div>
            <div class="qp-row">
              <span>当前站点连通延迟</span>
              <span class={`mono ${quota.relayLatency?.tone === 'ok' ? 'w5-text-ok' : quota.relayLatency?.tone === 'warn' ? 'w5-text-warn' : quota.relayLatency?.tone === 'danger' ? 'w5-text-danger' : ''}`} id="qp-relay-latency">
                {quota.relayLatency?.label || '未测速'}
              </span>
            </div>
            <div class="qp-row">
              <span>今日累计会话 Token</span>
              <span class="mono" id="qp-session-tokens">{quota.sessionTokensText}</span>
            </div>
            <div class="qp-row">
              <span>本地接口今日配额</span>
              <span class="mono" id="qp-bridge-quota">{quota.bridgeText}</span>
            </div>
            <div class="qp-row">
              <span>当前连接模型</span>
              <span class="mono truncate qp-conn-val" title={quota.connectionText} id="qp-connection">{quota.connectionText}</span>
            </div>
          </div>

          <div class="qp-budget-row">
            <span class="qp-budget-label">参考日预算</span>
            <div class="qp-budget-seg" role="group" aria-label="设置参考日 Token 预算">
              {QUOTA_BUDGET_PRESETS.map(preset => {
                const active = budgetTokens === preset.tokens;
                return (
                  <button
                    key={preset.label}
                    type="button"
                    class={`qp-budget-btn${active ? ' is-active' : ''}`}
                    data-quota-budget={preset.tokens === null ? 'auto' : String(preset.tokens)}
                    aria-pressed={String(active)}
                    onClick={() => handleSelectBudget(preset.tokens)}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          </div>

          <p class="qp-caliber-anchor" id="qp-caliber-anchor">
            口径：仅统计账户/日预算额度，不代表单会话上下文容量。
          </p>
        </div>
      ) : null}
    </nav>
  );
}
