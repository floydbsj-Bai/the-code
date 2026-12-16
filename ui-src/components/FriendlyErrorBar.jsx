/**
 * Friendly inline error & recovery bar for ConversationPage.
 * Ultra-minimal single-line strip reusing tokens.css variables with optional
 * retry, pre-turn snapshot rollback, and dismiss controls.
 * @module ui-src/components/FriendlyErrorBar
 */

/**
 * @typedef {object} FriendlyErrorBarProps
 * @property {string} [message=''] Plain-Chinese error reason; bar renders nothing when empty.
 * @property {boolean} [hasSnapshot=false] Show rollback action only when a pre-turn snapshot exists.
 * @property {boolean} [retrying=false] True while retry action is running.
 * @property {boolean} [rollingBack=false] True while rollback action is running.
 * @property {() => void} [onRetry] Handler invoked when clicking 「重试」.
 * @property {() => void} [onRollback] Handler invoked when clicking 「回退到本轮前恢复点」.
 * @property {() => void} [onDismiss] Handler invoked when clicking close `×`.
 * @property {'error'|'warning'|'info'} [tone='error'] Subtle indicator dot tone.
 * @property {string} [id='friendly-error-bar'] DOM id attribute for the bar.
 */

/**
 * Render an ultra-minimal single-line inline error & recovery bar.
 * @param {FriendlyErrorBarProps} props
 * @returns {import('preact').VNode | null}
 */
export function FriendlyErrorBar({
  message = '',
  hasSnapshot = false,
  retrying = false,
  rollingBack = false,
  onRetry,
  onRollback,
  onDismiss,
  tone = 'error',
  id = 'friendly-error-bar',
} = {}) {
  const cleanMessage = typeof message === 'string' ? message.trim() : '';
  if (!cleanMessage) return null;

  const normalizedTone = tone === 'warning' || tone === 'info' ? tone : 'error';
  const busy = Boolean(retrying || rollingBack);

  return (
    <div class="friendly-error-wrap">
      <div
        id={id}
        class="friendly-error-bar"
        role="status"
        aria-live="polite"
        data-tone={normalizedTone}
      >
        <div class="friendly-error-main">
          <span class="friendly-error-dot" aria-hidden="true" />
          <span class="friendly-error-text">{cleanMessage}</span>
        </div>
        <div class="friendly-error-actions">
          {typeof onRetry === 'function' ? (
            <button
              type="button"
              class="friendly-error-action is-primary"
              data-error-action="retry"
              disabled={busy}
              onClick={onRetry}
            >
              {retrying ? '重试中…' : '重试'}
            </button>
          ) : null}
          {hasSnapshot && typeof onRollback === 'function' ? (
            <button
              type="button"
              class="friendly-error-action"
              data-error-action="rollback"
              disabled={busy}
              onClick={onRollback}
            >
              {rollingBack ? '回退中…' : '回退到本轮前恢复点'}
            </button>
          ) : null}
          {typeof onDismiss === 'function' ? (
            <button
              type="button"
              class="friendly-error-dismiss"
              data-error-action="dismiss"
              aria-label="关闭提示"
              title="关闭"
              onClick={onDismiss}
            >
              ×
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
