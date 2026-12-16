/**
 * Virtualized Preact message list with deterministic window computation,
 * stable messageKey-indexed height caching, and non-intrusive sticky
 * auto-scroll-to-bottom semantics.
 * Preserves all existing #messages DOM classes, data attributes, approval cards,
 * artifact cards, diffs, and turn-summary contracts.
 * @module ui-src/components/MessageList
 */

import { useImperativeHandle, useLayoutEffect, useRef } from 'preact/hooks';
import { createMessageRenderer, messageKey } from '../lib/legacy-modules/messages.js';

/** Virtualization activates strictly above this message count. */
export const VIRTUALIZE_THRESHOLD = 60;
/** Default estimated vertical height (px) per message row before measurement. */
export const DEFAULT_ESTIMATED_ROW_HEIGHT = 120;
/** Number of extra rows buffered above and below the visible viewport. */
export const DEFAULT_OVERSCAN = 6;
/** Distance (px) from the bottom edge considered "sticky at bottom". */
export const BOTTOM_STICKY_THRESHOLD = 110;
/** Vertical margin gap matching `.message { margin-bottom: 32px; }`. */
const MESSAGE_ROW_GAP = 32;
/** Tolerance (px) for matching browser-delivered programmatic scroll positions. */
const PROGRAMMATIC_SCROLL_EPSILON = 2;

/**
 * @typedef {Map<number, number> | number[] | Record<number, number> | ((index: number) => number | undefined)} MeasuredHeightsSource
 */

/**
 * @typedef {object} VirtualWindowOptions
 * @property {number} totalCount Total number of items in the list.
 * @property {number} [scrollTop=0] Current vertical scroll offset in pixels.
 * @property {number} [viewportHeight=800] Visible scroll container height in pixels.
 * @property {number} [estimatedRowHeight=120] Fallback height for unmeasured items.
 * @property {number} [overscan=6] Extra rows rendered above and below viewport.
 * @property {MeasuredHeightsSource | null} [measuredHeights=null] Optional per-index measured row heights.
 * @property {number} [threshold=60] Minimum item count above which virtualization activates.
 */

/**
 * @typedef {object} VirtualWindowResult
 * @property {boolean} virtualized Whether windowed slicing is active.
 * @property {number} totalCount Total items considered.
 * @property {number} startIndex Inclusive start index of the rendered slice.
 * @property {number} endIndex Exclusive end index of the rendered slice.
 * @property {number} visibleCount Number of rendered rows (`endIndex - startIndex`).
 * @property {number} topSpacerHeight Pixel height of the top placeholder spacer.
 * @property {number} bottomSpacerHeight Pixel height of the bottom placeholder spacer.
 * @property {number} totalHeight Total estimated/measured scroll height in pixels.
 */

/**
 * @typedef {object} NearBottomMetrics
 * @property {number} scrollTop Current vertical scrollTop.
 * @property {number} scrollHeight Total scrollable content height.
 * @property {number} clientHeight Visible viewport height.
 * @property {number} [threshold=110] Pixel threshold below which scroll counts as at-bottom.
 */

/**
 * Read a measured height for a given item index from any supported height source.
 * @param {MeasuredHeightsSource | null | undefined} source
 * @param {number} index
 * @returns {number | undefined}
 */
function readMeasuredHeight(source, index) {
  if (!source) return undefined;
  if (source instanceof Map) return source.get(index);
  if (typeof source === 'function') return source(index);
  if (Array.isArray(source)) return source[index];
  if (typeof source === 'object') return source[index];
  return undefined;
}

/**
 * Determine whether a measuredHeights container actually holds measurements.
 * @param {MeasuredHeightsSource | null | undefined} source
 * @returns {boolean}
 */
function hasMeasuredHeights(source) {
  if (!source) return false;
  if (source instanceof Map) return source.size > 0;
  if (typeof source === 'function') return true;
  if (Array.isArray(source)) return source.length > 0;
  if (typeof source === 'object') return Object.keys(source).length > 0;
  return false;
}

/**
 * Build a per-index height lookup backed by a stable `messageKey(item)` Map.
 * Returns null when no measurements exist so `computeVirtualWindow` takes its O(1) path.
 * @param {Array<object>} items Ordered message items.
 * @param {Map<string, number> | null | undefined} measuredByKey Stable key -> height (px) cache.
 * @returns {((index: number) => number | undefined) | null}
 */
export function createKeyedHeightLookup(items, measuredByKey) {
  if (!measuredByKey || measuredByKey.size === 0 || !Array.isArray(items) || items.length === 0) {
    return null;
  }
  return index => {
    const item = items[index];
    return item ? measuredByKey.get(messageKey(item)) : undefined;
  };
}

/**
 * Determine whether a scroll container is currently anchored near the bottom.
 * @param {NearBottomMetrics} metrics
 * @returns {boolean}
 */
export function isNearBottom({
  scrollTop = 0,
  scrollHeight = 0,
  clientHeight = 0,
  threshold = BOTTOM_STICKY_THRESHOLD,
} = {}) {
  if (!Number.isFinite(scrollHeight) || !Number.isFinite(clientHeight)) return true;
  if (scrollHeight <= clientHeight) return true;
  const safeTop = Number.isFinite(scrollTop) ? scrollTop : 0;
  const limit = Number.isFinite(threshold) && threshold >= 0 ? threshold : BOTTOM_STICKY_THRESHOLD;
  return (scrollHeight - safeTop - clientHeight) < limit;
}

/**
 * Deterministically compute the visible virtual window and top/bottom spacer heights.
 * Runs in O(1) when uniform estimated heights are used and O(N) prefix-sum + O(log N)
 * binary search when variable per-item measured heights are supplied.
 *
 * @param {VirtualWindowOptions} options
 * @returns {VirtualWindowResult}
 */
export function computeVirtualWindow({
  totalCount = 0,
  scrollTop = 0,
  viewportHeight = 800,
  estimatedRowHeight = DEFAULT_ESTIMATED_ROW_HEIGHT,
  overscan = DEFAULT_OVERSCAN,
  measuredHeights = null,
  threshold = VIRTUALIZE_THRESHOLD,
} = {}) {
  const count = Number.isFinite(totalCount) && totalCount > 0 ? Math.floor(totalCount) : 0;
  if (count === 0) {
    return {
      virtualized: false,
      totalCount: 0,
      startIndex: 0,
      endIndex: 0,
      visibleCount: 0,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
      totalHeight: 0,
    };
  }

  const rowH = Number.isFinite(estimatedRowHeight) && estimatedRowHeight >= 16
    ? estimatedRowHeight
    : DEFAULT_ESTIMATED_ROW_HEIGHT;
  const vpH = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 800;
  const pad = Number.isFinite(overscan) && overscan >= 0 ? Math.floor(overscan) : DEFAULT_OVERSCAN;
  const minThreshold = Number.isFinite(threshold) && threshold >= 0
    ? Math.floor(threshold)
    : VIRTUALIZE_THRESHOLD;
  const hasMeasured = hasMeasuredHeights(measuredHeights);

  // Below or equal to threshold: render all rows directly with zero spacers.
  if (count <= minThreshold) {
    let totalHeight = count * rowH;
    if (hasMeasured) {
      totalHeight = 0;
      for (let i = 0; i < count; i += 1) {
        const m = readMeasuredHeight(measuredHeights, i);
        totalHeight += Number.isFinite(m) && m > 0 ? m : rowH;
      }
    }
    return {
      virtualized: false,
      totalCount: count,
      startIndex: 0,
      endIndex: count,
      visibleCount: count,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
      totalHeight: Math.round(totalHeight),
    };
  }

  const rawTop = Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0;

  // Fast O(1) uniform-height path.
  if (!hasMeasured) {
    const totalHeight = count * rowH;
    const effectiveTop = Math.min(rawTop, Math.max(0, totalHeight - 1));
    const effectiveBottom = effectiveTop + vpH;
    const firstVisible = Math.min(count - 1, Math.floor(effectiveTop / rowH));
    const lastVisible = Math.min(
      count - 1,
      Math.max(firstVisible, Math.ceil(effectiveBottom / rowH) - 1),
    );
    const startIndex = Math.max(0, firstVisible - pad);
    const endIndex = Math.min(count, lastVisible + 1 + pad);
    const topSpacerHeight = Math.round(startIndex * rowH);
    const bottomSpacerHeight = Math.round((count - endIndex) * rowH);
    return {
      virtualized: true,
      totalCount: count,
      startIndex,
      endIndex,
      visibleCount: endIndex - startIndex,
      topSpacerHeight,
      bottomSpacerHeight,
      totalHeight: Math.round(totalHeight),
    };
  }

  // Variable measured-height path using Float64Array prefix sums + binary search.
  const offsets = new Float64Array(count + 1);
  for (let i = 0; i < count; i += 1) {
    const m = readMeasuredHeight(measuredHeights, i);
    const h = Number.isFinite(m) && m > 0 ? m : rowH;
    offsets[i + 1] = offsets[i] + h;
  }
  const totalHeight = offsets[count];
  const effectiveTop = Math.min(rawTop, Math.max(0, totalHeight - 1));
  const effectiveBottom = effectiveTop + vpH;

  // Binary search first index i where offsets[i + 1] > effectiveTop.
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] <= effectiveTop) lo = mid + 1;
    else hi = mid;
  }
  const firstVisible = lo;

  // Binary search last index i where offsets[i] < effectiveBottom.
  lo = firstVisible;
  hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid] < effectiveBottom) lo = mid;
    else hi = mid - 1;
  }
  const lastVisible = lo;

  const startIndex = Math.max(0, firstVisible - pad);
  const endIndex = Math.min(count, lastVisible + 1 + pad);
  const topSpacerHeight = Math.round(offsets[startIndex]);
  const bottomSpacerHeight = Math.round(totalHeight - offsets[endIndex]);

  return {
    virtualized: true,
    totalCount: count,
    startIndex,
    endIndex,
    visibleCount: endIndex - startIndex,
    topSpacerHeight,
    bottomSpacerHeight,
    totalHeight: Math.round(totalHeight),
  };
}

/**
 * Estimate cumulative vertical offset for a target item index using stable messageKey heights.
 * @param {Array<object>} items
 * @param {number} targetIndex
 * @param {Map<string, number>} measuredByKey
 * @param {number} estimatedRowHeight
 * @returns {number}
 */
function estimateOffsetForIndex(items, targetIndex, measuredByKey, estimatedRowHeight) {
  const limit = Math.min(targetIndex, Array.isArray(items) ? items.length : 0);
  let y = 0;
  for (let i = 0; i < limit; i += 1) {
    const m = measuredByKey.get(messageKey(items[i]));
    y += Number.isFinite(m) && m > 0 ? m : estimatedRowHeight;
  }
  return y;
}

/**
 * @typedef {object} ScrollToItemOptions
 * @property {boolean} [openDetails=false] Whether to expand the first `<details>` inside the target message.
 * @property {number} [offset=0] Desired pixel offset from the top of the scroll container.
 */

/**
 * @typedef {object} MessageListController
 * @property {() => void} scrollToBottom Pin scroll smoothly to the latest message.
 * @property {(key: string, options?: ScrollToItemOptions) => boolean} scrollToItemKey Scroll to a specific item key or id (even when virtualized).
 * @property {(online: boolean, busy: boolean) => void} syncApprovalButtons Sync approval card button states.
 * @property {(override?: object) => void} renderNow Synchronously flush a render snapshot to DOM.
 * @property {() => HTMLElement | null} getContainer Return the #messages section element.
 */

/**
 * @typedef {object} MessageListProps
 * @property {Array<object>} [items=[]] Ordered message & activity items to display.
 * @property {string | null} [activeTurnId=null] Active running turn ID, or null when idle.
 * @property {string | null} [streamingItemId=null] Currently streaming item ID or messageKey.
 * @property {(actionType: string, payload?: object) => void} [onAction] Unified action callback.
 * @property {string} [renderKey=''] Stable key identifying current thread & activity filter.
 * @property {Array<object>} [approvals=[]] Pending approvals for the active conversation.
 * @property {boolean} [hasQuestion=false] True when an interactive question tray is active.
 * @property {string} [phase='ready'] Connection phase string.
 * @property {string} [basePath=''] Workspace base path for relative path display.
 * @property {boolean} [busy=false] True while host action is busy.
 * @property {boolean} [channelOnline=true] True when IPC channel is online.
 * @property {string} [runningLabel=''] Active turn progress text.
 * @property {object | null} [summary=null] Latest turn summary metadata.
 * @property {boolean} [showActivity=false] Whether execution details are expanded.
 * @property {boolean} [hidden=false] Whether #messages section is hidden.
 * @property {{ current: HTMLElement | null } | null} [scrollContainerRef=null] Ref to the scrollable ancestor.
 * @property {{ current: HTMLElement | null } | null} [sectionRef=null] Ref forwarded to #messages section.
 * @property {{ current: MessageListController | null } | ((ctrl: MessageListController | null) => void) | null} [controllerRef=null] Imperative controller ref populated via useImperativeHandle.
 * @property {number} [estimatedRowHeight=120] Estimated row height in px.
 * @property {number} [overscan=6] Extra buffered rows above/below viewport.
 * @property {number} [virtualizeThreshold=60] Threshold above which virtualization activates.
 * @property {(showJumpLatest: boolean) => void} [onStickyChange] Notified when user leaves/returns to bottom.
 * @property {(key: string) => void} [saveMemory] Direct save-memory callback.
 * @property {(msg: string, opts?: object) => void} [toast] Toast reporter.
 * @property {(url: string) => void} [openExternal] External URL opener.
 * @property {(target: object) => void} [openLocalFile] Local file opener.
 * @property {(diffPath?: string) => void} [onOpenDiffReview] Diff review tab opener.
 * @property {(token: string, decision: string) => void} [onApprove] Approval decision handler.
 * @property {(item: object) => void} [onQuestionFollowup] Question reply followup handler.
 * @property {(turnId: string) => void} [onViewChanges] View turn changes handler.
 * @property {() => void} [onRestore] Restore snapshot dialog opener.
 * @property {(key: string) => void} [onEditResend] Optional edit-resend handler.
 * @property {(key: string) => void} [onRegenerate] Optional regenerate handler.
 * @property {(key: string) => void} [onBranch] Optional branch handler.
 */

/**
 * Virtualized Preact MessageList component.
 * @param {MessageListProps} props
 * @returns {import('preact').VNode}
 */
export function MessageList({
  items = [],
  activeTurnId = null,
  streamingItemId = null,
  onAction = null,
  renderKey = '',
  approvals = [],
  hasQuestion = false,
  phase = 'ready',
  basePath = '',
  busy = false,
  channelOnline = true,
  runningLabel = '',
  summary = null,
  showActivity = false,
  hidden = false,
  scrollContainerRef = null,
  sectionRef = null,
  controllerRef = null,
  estimatedRowHeight = DEFAULT_ESTIMATED_ROW_HEIGHT,
  overscan = DEFAULT_OVERSCAN,
  virtualizeThreshold = VIRTUALIZE_THRESHOLD,
  onStickyChange = null,
  saveMemory = null,
  toast = null,
  openExternal = null,
  openLocalFile = null,
  onOpenDiffReview = null,
  onApprove = null,
  onQuestionFollowup = null,
  onViewChanges = null,
  onRestore = null,
  onEditResend = null,
  onRegenerate = null,
  onBranch = null,
} = {}) {
  const localSectionRef = useRef(null);
  const windowHostRef = useRef(null);
  const topSpacerRef = useRef(null);
  const bottomSpacerRef = useRef(null);
  const rendererRef = useRef(null);
  /** @type {{ current: Map<string, number> }} */
  const measuredHeightsRef = useRef(new Map());
  const stickyBottomRef = useRef(true);
  const stickyInitializedRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const expectedProgrammaticScrollTopRef = useRef(null);
  const programmaticResetRafRef = useRef(0);
  const stickyScrollRafRef = useRef(0);
  const lastRenderKeyRef = useRef(renderKey);
  const lastWindowRef = useRef({ startIndex: 0, endIndex: 0, virtualized: false });
  const viewportRef = useRef({ scrollTop: 0, viewportHeight: 800 });

  const callbacksRef = useRef({});
  callbacksRef.current = {
    onAction,
    onStickyChange,
    saveMemory,
    toast,
    openExternal,
    openLocalFile,
    onOpenDiffReview,
    onApprove,
    onQuestionFollowup,
    onViewChanges,
    onRestore,
    onEditResend,
    onRegenerate,
    onBranch,
  };

  const latestPayloadRef = useRef(null);
  latestPayloadRef.current = {
    items,
    activeTurnId,
    streamingItemId,
    renderKey,
    approvals,
    hasQuestion,
    phase,
    basePath,
    busy,
    channelOnline,
    runningLabel,
    summary,
    showActivity,
    hidden,
    estimatedRowHeight,
    overscan,
    virtualizeThreshold,
  };

  const bindSectionRef = el => {
    localSectionRef.current = el;
    if (sectionRef) sectionRef.current = el;
  };

  const cancelStickyScrollRaf = () => {
    if (stickyScrollRafRef.current && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(stickyScrollRafRef.current);
    }
    stickyScrollRafRef.current = 0;
  };

  const clearProgrammaticResetRaf = () => {
    if (programmaticResetRafRef.current && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(programmaticResetRafRef.current);
    }
    programmaticResetRafRef.current = 0;
  };

  /**
   * Apply a programmatic scrollTop adjustment and keep expectation active across
   * the browser's asynchronous `scroll` event dispatch (clearing on match or next rAF).
   * @param {HTMLElement | null} scrollEl
   * @param {number} nextTop
   */
  const applyProgrammaticScroll = (scrollEl, nextTop) => {
    if (!scrollEl) return;
    clearProgrammaticResetRaf();
    const targetTop = Math.max(0, nextTop);
    scrollEl.scrollTop = targetTop;
    const actualTop = scrollEl.scrollTop;
    lastScrollTopRef.current = actualTop;
    expectedProgrammaticScrollTopRef.current = actualTop;
    if (typeof requestAnimationFrame === 'function') {
      programmaticResetRafRef.current = requestAnimationFrame(() => {
        programmaticResetRafRef.current = 0;
        expectedProgrammaticScrollTopRef.current = null;
      });
    } else {
      expectedProgrammaticScrollTopRef.current = null;
    }
  };

  /**
   * Single imperative owner for spacer height/visibility and #messages virtual metadata.
   * @param {VirtualWindowResult} win
   */
  const applySpacerDom = win => {
    const topEl = topSpacerRef.current;
    const bottomEl = bottomSpacerRef.current;
    if (topEl) {
      topEl.style.height = win.virtualized && win.topSpacerHeight > 0 ? `${win.topSpacerHeight}px` : '0px';
      topEl.hidden = !win.virtualized || win.topSpacerHeight <= 0;
    }
    if (bottomEl) {
      bottomEl.style.height = win.virtualized && win.bottomSpacerHeight > 0 ? `${win.bottomSpacerHeight}px` : '0px';
      bottomEl.hidden = !win.virtualized || win.bottomSpacerHeight <= 0;
    }
    const section = localSectionRef.current;
    if (section) {
      section.dataset.virtualized = win.virtualized ? 'true' : 'false';
      section.dataset.totalCount = String(win.totalCount);
      section.dataset.windowStart = String(win.startIndex);
      section.dataset.windowEnd = String(win.endIndex);
    }
  };

  const renderSliceToDom = (payload, { restoring = false, scrollTopOverride = null, viewportHeightOverride = null } = {}) => {
    const host = windowHostRef.current;
    const renderer = rendererRef.current;
    if (!host || !renderer) return null;

    const list = Array.isArray(payload.items) ? payload.items : [];
    const scrollEl = scrollContainerRef?.current ?? null;
    const keyChanged = lastRenderKeyRef.current !== payload.renderKey;
    if (keyChanged) {
      cancelStickyScrollRaf();
      clearProgrammaticResetRaf();
      expectedProgrammaticScrollTopRef.current = null;
      measuredHeightsRef.current.clear();
      lastRenderKeyRef.current = payload.renderKey;
      // Do not inspect stale scroll metrics from the outgoing thread; default to sticky-bottom
      // until an explicit restore (`scrollToItemKey`) or user upward scroll disengages it.
      stickyInitializedRef.current = true;
      stickyBottomRef.current = true;
    } else if (scrollEl && !stickyInitializedRef.current) {
      stickyInitializedRef.current = true;
      stickyBottomRef.current = isNearBottom({
        scrollTop: scrollEl.scrollTop,
        scrollHeight: scrollEl.scrollHeight,
        clientHeight: scrollEl.clientHeight,
      });
    }

    const nearBottom = scrollEl
      ? (!restoring && !payload.hidden && stickyBottomRef.current)
      : stickyBottomRef.current;

    // Capture top visible message anchor when user scrolled up so reading position never jumps.
    let anchorKey = null;
    let anchorTop = 0;
    if (
      scrollTopOverride === null
      && scrollEl
      && !nearBottom
      && !restoring
      && !keyChanged
      && typeof scrollEl.getBoundingClientRect === 'function'
    ) {
      const scrollTopEdge = scrollEl.getBoundingClientRect().top;
      const anchor = [...host.children].find(
        el => el.dataset?.key && typeof el.getBoundingClientRect === 'function' && el.getBoundingClientRect().bottom > scrollTopEdge,
      );
      if (anchor) {
        anchorKey = anchor.dataset.key;
        anchorTop = anchor.getBoundingClientRect().top;
      }
    }

    const effectiveScrollTop = scrollTopOverride !== null
      ? scrollTopOverride
      : (scrollEl ? scrollEl.scrollTop : viewportRef.current.scrollTop);
    const effectiveViewportHeight = viewportHeightOverride !== null
      ? viewportHeightOverride
      : (scrollEl && scrollEl.clientHeight > 0 ? scrollEl.clientHeight : viewportRef.current.viewportHeight);
    viewportRef.current = { scrollTop: effectiveScrollTop, viewportHeight: effectiveViewportHeight };

    const heightLookup = createKeyedHeightLookup(list, measuredHeightsRef.current);

    let win = computeVirtualWindow({
      totalCount: list.length,
      scrollTop: effectiveScrollTop,
      viewportHeight: effectiveViewportHeight,
      estimatedRowHeight: payload.estimatedRowHeight,
      overscan: payload.overscan,
      measuredHeights: heightLookup,
      threshold: payload.virtualizeThreshold,
    });

    // When sticky at bottom and a burst of new items arrives, advance window directly to tail.
    if (nearBottom && win.virtualized && win.endIndex < list.length && scrollTopOverride === null) {
      win = computeVirtualWindow({
        totalCount: list.length,
        scrollTop: Math.max(0, win.totalHeight - effectiveViewportHeight),
        viewportHeight: effectiveViewportHeight,
        estimatedRowHeight: payload.estimatedRowHeight,
        overscan: payload.overscan,
        measuredHeights: heightLookup,
        threshold: payload.virtualizeThreshold,
      });
    }

    lastWindowRef.current = win;
    applySpacerDom(win);

    const slice = win.virtualized ? list.slice(win.startIndex, win.endIndex) : list;
    const isAtTail = !win.virtualized || win.endIndex >= list.length;
    const allApprovals = Array.isArray(payload.approvals) ? payload.approvals : [];
    const sliceKeys = win.virtualized ? new Set(slice.map(item => messageKey(item))) : null;
    const sliceApprovals = isAtTail
      ? allApprovals
      : allApprovals.filter(a => sliceKeys.has(messageKey({ id: a.itemId, turnId: a.turnId })));

    renderer.render(slice, {
      key: payload.renderKey,
      activeTurn: isAtTail ? payload.activeTurnId : null,
      approvals: sliceApprovals,
      hasQuestion: isAtTail ? Boolean(payload.hasQuestion) : false,
      phase: payload.phase,
      basePath: payload.basePath,
      busy: Boolean(payload.busy),
      channelOnline: payload.channelOnline !== false,
      runningLabel: isAtTail ? payload.runningLabel : '',
      summary: isAtTail ? payload.summary : null,
      showActivity: Boolean(payload.showActivity),
    });

    // Tag streaming item and cache measured row heights under stable `messageKey(item)`.
    const streamId = payload.streamingItemId;
    for (const article of host.querySelectorAll('article.message')) {
      const isStreaming = Boolean(
        streamId && (article.dataset.id === streamId || article.dataset.key === streamId),
      );
      if (isStreaming) article.dataset.streaming = 'true';
      else delete article.dataset.streaming;

      if (article.dataset.key && typeof article.offsetHeight === 'number' && article.offsetHeight > 0) {
        measuredHeightsRef.current.set(article.dataset.key, article.offsetHeight + MESSAGE_ROW_GAP);
      }
    }

    // Periodically prune stale keys after ring-buffer trimming so long sessions stay bounded.
    if (measuredHeightsRef.current.size > Math.max(list.length * 2, 1000)) {
      const liveKeys = new Set(list.map(item => messageKey(item)));
      for (const cachedKey of measuredHeightsRef.current.keys()) {
        if (!liveKeys.has(cachedKey)) measuredHeightsRef.current.delete(cachedKey);
      }
    }

    // Sticky bottom scroll: follow new messages ONLY when user is at bottom; never fight scroll-up.
    if (scrollTopOverride === null && scrollEl && !payload.hidden) {
      if (nearBottom) {
        cancelStickyScrollRaf();
        const scheduledKey = payload.renderKey;
        const runStickyScroll = () => {
          stickyScrollRafRef.current = 0;
          if (lastRenderKeyRef.current !== scheduledKey || !stickyBottomRef.current) return;
          applyProgrammaticScroll(scrollEl, scrollEl.scrollHeight);
          callbacksRef.current.onStickyChange?.(false);
        };
        if (typeof requestAnimationFrame === 'function') {
          stickyScrollRafRef.current = requestAnimationFrame(runStickyScroll);
        } else {
          runStickyScroll();
        }
      } else if (!restoring && anchorKey) {
        const restored = [...host.children].find(el => el.dataset?.key === anchorKey);
        if (restored && typeof restored.getBoundingClientRect === 'function') {
          const delta = restored.getBoundingClientRect().top - anchorTop;
          if (Math.abs(delta) > 0.5) {
            applyProgrammaticScroll(scrollEl, scrollEl.scrollTop + delta);
          }
        }
      }
    }

    return win;
  };

  // Mount imperative DOM renderer once against the dedicated inner host.
  useLayoutEffect(() => {
    const host = windowHostRef.current;
    if (!host) return undefined;

    rendererRef.current = createMessageRenderer(host, {
      saveMemory: key => {
        callbacksRef.current.saveMemory?.(key);
        callbacksRef.current.onAction?.('saveMemory', { key });
      },
      toast: (msg, opts) => callbacksRef.current.toast?.(msg, opts),
      openExternal: url => {
        callbacksRef.current.openExternal?.(url);
        callbacksRef.current.onAction?.('openExternal', { url });
      },
      openLocalFile: target => {
        callbacksRef.current.openLocalFile?.(target);
        callbacksRef.current.onAction?.('openLocalFile', { target });
      },
      onOpenDiffReview: diffPath => {
        callbacksRef.current.onOpenDiffReview?.(diffPath);
        callbacksRef.current.onAction?.('openDiffReview', { diffPath });
      },
      onApprove: (token, decision) => {
        callbacksRef.current.onApprove?.(token, decision);
        callbacksRef.current.onAction?.('approve', { token, decision });
      },
      onQuestionFollowup: item => {
        callbacksRef.current.onQuestionFollowup?.(item);
        callbacksRef.current.onAction?.('questionFollowup', { item });
      },
      onViewChanges: turnId => {
        callbacksRef.current.onViewChanges?.(turnId);
        callbacksRef.current.onAction?.('viewChanges', { turnId });
      },
      onRestore: () => {
        callbacksRef.current.onRestore?.();
        callbacksRef.current.onAction?.('restore', {});
      },
      ...(typeof onEditResend === 'function' ? {
        onEditResend: key => {
          callbacksRef.current.onEditResend?.(key);
          callbacksRef.current.onAction?.('editResend', { key });
        },
      } : {}),
      ...(typeof onRegenerate === 'function' ? {
        onRegenerate: key => {
          callbacksRef.current.onRegenerate?.(key);
          callbacksRef.current.onAction?.('regenerate', { key });
        },
      } : {}),
      ...(typeof onBranch === 'function' ? {
        onBranch: key => {
          callbacksRef.current.onBranch?.(key);
          callbacksRef.current.onAction?.('branch', { key });
        },
      } : {}),
    });

    return () => {
      cancelStickyScrollRaf();
      clearProgrammaticResetRaf();
      expectedProgrammaticScrollTopRef.current = null;
      rendererRef.current = null;
      host.replaceChildren();
    };
  }, []);

  // Expose imperative controller via useImperativeHandle for ConversationPage hooks & #jump-latest.
  useImperativeHandle(controllerRef, () => ({
    scrollToBottom() {
      cancelStickyScrollRaf();
      stickyInitializedRef.current = true;
      stickyBottomRef.current = true;
      const scrollEl = scrollContainerRef?.current;
      const payload = latestPayloadRef.current;
      const list = Array.isArray(payload?.items) ? payload.items : [];
      if (list.length > (payload?.virtualizeThreshold ?? VIRTUALIZE_THRESHOLD)) {
        const totalH = estimateOffsetForIndex(
          list,
          list.length,
          measuredHeightsRef.current,
          payload?.estimatedRowHeight ?? DEFAULT_ESTIMATED_ROW_HEIGHT,
        );
        const vpH = scrollEl?.clientHeight > 0 ? scrollEl.clientHeight : 800;
        const tailTop = Math.max(0, totalH - vpH);
        renderSliceToDom(payload, { restoring: false, scrollTopOverride: tailTop, viewportHeightOverride: vpH });
      }
      if (scrollEl) {
        applyProgrammaticScroll(scrollEl, scrollEl.scrollHeight);
      }
      callbacksRef.current.onStickyChange?.(false);
    },

    scrollToItemKey(targetKey, { openDetails = false, offset = 0 } = {}) {
      const host = windowHostRef.current;
      const payload = latestPayloadRef.current;
      if (!host || !payload || !targetKey) return false;
      const safeOffset = Number.isFinite(offset) ? offset : 0;
      const findNode = () => [...host.querySelectorAll('article.message[data-key]')].find(
        el => el.dataset.key === targetKey || el.dataset.id === targetKey,
      );
      let targetEl = findNode();
      const scrollEl = scrollContainerRef?.current ?? null;
      if (!targetEl && Array.isArray(payload.items)) {
        const idx = payload.items.findIndex(
          item => messageKey(item) === targetKey || item.id === targetKey,
        );
        if (idx < 0) return false;
        const vpH = scrollEl?.clientHeight > 0 ? scrollEl.clientHeight : 800;
        const targetTop = Math.max(
          0,
          estimateOffsetForIndex(
            payload.items,
            idx,
            measuredHeightsRef.current,
            payload.estimatedRowHeight,
          ) - safeOffset,
        );
        cancelStickyScrollRaf();
        stickyInitializedRef.current = true;
        stickyBottomRef.current = false;
        if (scrollEl) applyProgrammaticScroll(scrollEl, targetTop);
        renderSliceToDom(payload, { restoring: false, scrollTopOverride: targetTop, viewportHeightOverride: vpH });
        targetEl = findNode();
      } else if (targetEl) {
        cancelStickyScrollRaf();
        stickyInitializedRef.current = true;
        stickyBottomRef.current = false;
      }
      if (!targetEl) return false;
      if (openDetails) {
        const details = targetEl.querySelector('details');
        if (details) details.open = true;
      }
      targetEl.scrollIntoView?.({ block: 'start' });
      if (
        scrollEl
        && typeof targetEl.getBoundingClientRect === 'function'
        && typeof scrollEl.getBoundingClientRect === 'function'
      ) {
        const delta = targetEl.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top - safeOffset;
        if (Number.isFinite(delta) && Math.abs(delta) > 0.5) {
          applyProgrammaticScroll(scrollEl, scrollEl.scrollTop + delta);
        } else {
          applyProgrammaticScroll(scrollEl, scrollEl.scrollTop);
        }
      } else if (scrollEl) {
        applyProgrammaticScroll(scrollEl, scrollEl.scrollTop);
      }
      if (scrollEl) {
        viewportRef.current = {
          scrollTop: scrollEl.scrollTop,
          viewportHeight: scrollEl.clientHeight > 0 ? scrollEl.clientHeight : viewportRef.current.viewportHeight,
        };
      }
      return true;
    },

    syncApprovalButtons(online, isBusy) {
      const container = localSectionRef.current;
      if (!container) return;
      for (const card of container.querySelectorAll('.approval-card')) {
        for (const button of card.querySelectorAll('.approval-actions button')) {
          button.disabled = Boolean(isBusy) || !online;
        }
        const note = card.querySelector('.approval-state-note');
        if (note) {
          note.hidden = Boolean(online) && !isBusy;
          note.textContent = !online ? '界面已离线，恢复后可审批。' : '当前操作进行中，稍候。';
        }
      }
    },

    renderNow(override = {}) {
      const merged = { ...latestPayloadRef.current, ...override };
      latestPayloadRef.current = merged;
      renderSliceToDom(merged, { restoring: Boolean(override.restoring) });
    },

    getContainer() {
      return localSectionRef.current;
    },
  }), [scrollContainerRef]);

  // Passive scroll listener for single-pass 60fps virtual re-slicing & sticky-bottom detection.
  useLayoutEffect(() => {
    const scrollEl = scrollContainerRef?.current;
    if (!scrollEl) return undefined;

    let rafId = 0;
    const handleScroll = () => {
      const currentTop = scrollEl.scrollTop;
      const clientH = scrollEl.clientHeight > 0 ? scrollEl.clientHeight : 800;
      const near = isNearBottom({
        scrollTop: currentTop,
        scrollHeight: scrollEl.scrollHeight,
        clientHeight: clientH,
      });

      const expectedTop = expectedProgrammaticScrollTopRef.current;
      const isProgrammatic = expectedTop !== null
        && Math.abs(currentTop - expectedTop) <= PROGRAMMATIC_SCROLL_EPSILON;

      if (isProgrammatic) {
        expectedProgrammaticScrollTopRef.current = null;
        clearProgrammaticResetRaf();
      } else {
        if (expectedTop !== null) {
          expectedProgrammaticScrollTopRef.current = null;
          clearProgrammaticResetRaf();
        }
        if (currentTop < lastScrollTopRef.current - 2) {
          cancelStickyScrollRaf();
          stickyBottomRef.current = false;
        } else {
          stickyBottomRef.current = near;
        }
        callbacksRef.current.onStickyChange?.(!near);
      }
      lastScrollTopRef.current = currentTop;

      const payload = latestPayloadRef.current;
      const list = Array.isArray(payload?.items) ? payload.items : [];
      if (list.length <= (payload?.virtualizeThreshold ?? VIRTUALIZE_THRESHOLD)) return;

      if (rafId) return;
      const runWindowSlice = () => {
        rafId = 0;
        const latestTop = scrollEl.scrollTop;
        const latestHeight = scrollEl.clientHeight > 0 ? scrollEl.clientHeight : 800;
        const curPayload = latestPayloadRef.current;
        const curList = Array.isArray(curPayload?.items) ? curPayload.items : [];
        const nextWin = computeVirtualWindow({
          totalCount: curList.length,
          scrollTop: latestTop,
          viewportHeight: latestHeight,
          estimatedRowHeight: curPayload?.estimatedRowHeight,
          overscan: curPayload?.overscan,
          measuredHeights: createKeyedHeightLookup(curList, measuredHeightsRef.current),
          threshold: curPayload?.virtualizeThreshold,
        });
        const prevWin = lastWindowRef.current;
        if (
          nextWin.startIndex !== prevWin.startIndex
          || nextWin.endIndex !== prevWin.endIndex
          || nextWin.virtualized !== prevWin.virtualized
        ) {
          renderSliceToDom(curPayload, {
            restoring: false,
            scrollTopOverride: latestTop,
            viewportHeightOverride: latestHeight,
          });
        }
      };

      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(runWindowSlice);
      } else {
        runWindowSlice();
      }
    };

    scrollEl.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      scrollEl.removeEventListener('scroll', handleScroll);
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    };
  }, [scrollContainerRef]);

  // Keep DOM synchronized with reactive Preact prop updates (single pass; never re-triggered by scroll).
  useLayoutEffect(() => {
    renderSliceToDom(latestPayloadRef.current, { restoring: false });
  }, [
    items,
    activeTurnId,
    streamingItemId,
    renderKey,
    approvals,
    hasQuestion,
    phase,
    basePath,
    busy,
    channelOnline,
    runningLabel,
    summary,
    showActivity,
    hidden,
    estimatedRowHeight,
    overscan,
    virtualizeThreshold,
  ]);

  return (
    <section
      ref={bindSectionRef}
      id="messages"
      class="messages"
      aria-label="会话消息"
      hidden={hidden}
    >
      <div
        ref={topSpacerRef}
        class="message-virtual-spacer message-virtual-spacer-top"
        aria-hidden="true"
      />
      <div ref={windowHostRef} class="message-list-window" />
      <div
        ref={bottomSpacerRef}
        class="message-virtual-spacer message-virtual-spacer-bottom"
        aria-hidden="true"
      />
    </section>
  );
}
