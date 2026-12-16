import { useEffect } from 'preact/hooks';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function focusableElements(container) {
  if (!container) return [];
  return [...container.querySelectorAll(FOCUSABLE_SELECTOR)].filter(el => {
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    return el.getClientRects().length > 0;
  });
}

// 自定义弹窗统一焦点管理：打开时聚焦指定初始控件，Tab/Shift+Tab 锁在弹窗内循环，关闭时归还原焦点。
export function useModalFocus(containerRef, active, { initialFocusRef = null, initialSelector = null, deps = [] } = {}) {
  useEffect(() => {
    if (!active) return undefined;
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = requestAnimationFrame(() => {
      const container = containerRef.current;
      if (!container) return;
      const explicit = initialFocusRef?.current
        || (initialSelector ? container.querySelector(initialSelector) : null);
      if (explicit instanceof HTMLElement && !explicit.disabled && explicit.getClientRects().length > 0) {
        explicit.focus({ preventScroll: true });
        return;
      }
      const list = focusableElements(container);
      if (list[0]) list[0].focus({ preventScroll: true });
      else if (container instanceof HTMLElement) {
        if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1');
        container.focus({ preventScroll: true });
      }
    });

    const onKeyDown = event => {
      if (event.key !== 'Tab') return;
      const container = containerRef.current;
      if (!container) return;
      const list = focusableElements(container);
      if (!list.length) {
        event.preventDefault();
        return;
      }
      const first = list[0];
      const last = list[list.length - 1];
      const current = document.activeElement;
      if (event.shiftKey) {
        if (current === first || !container.contains(current)) {
          event.preventDefault();
          last.focus();
        }
      } else if (current === last || !container.contains(current)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKeyDown, true);
      if (prev && prev.isConnected && typeof prev.focus === 'function') {
        requestAnimationFrame(() => {
          if (prev.isConnected) prev.focus({ preventScroll: true });
        });
      }
    };
  }, [active, ...deps]);
}
