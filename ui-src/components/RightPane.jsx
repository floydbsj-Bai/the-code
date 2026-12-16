import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { renderMarkdown } from '@ui/markdown.mjs';
import { bindContentActions, copyText } from '@ui/messages.mjs';
import { Icon } from './Icons.jsx';
import { WorktreeReview } from './WorktreeReview.jsx';
import { extractThreadArtifacts } from '../lib/thread-monitor.js';
import {
  attachIframeElementPicker,
  buildFallbackPageQuote,
  injectSandboxedPickerBridge,
} from '../lib/preview-picker.js';
import {
  buildCodeRangeQuote,
  buildDiffRangeQuote,
  createTokenizedCheckTracker,
  fileBadgeOf,
  formatFriendlyFileError,
  highlightCodeLines,
  normalizePreviewFileKey,
  parseUnifiedDiffForQuote,
  reconstructBeforeTextFromDiff,
  runBoundedAutoPreviewProbe,
  validateLocalWebPreviewUrl,
} from '../lib/right-pane-utils.js';
import { addComposerQuote } from '../store/composer-quotes.js';
import {
  action,
  activeItemsSignal,
  activeThreadSignal,
  activeTurnSignal,
  clearRightPaneFileTabs,
  closeRightPaneManually,
  closeRightPaneTab,
  displayProjectPath,
  getBridge,
  getDraftPersistence,
  gitMetaSignal,
  hostStateSignal,
  openLocalFileTarget,
  openProjectInApp,
  openRightPaneTab,
  openRightPaneWebTab,
  pageSignal,
  projectFocusSignal,
  projectNameOf,
  refreshGitMeta,
  refreshSnapshotsSummary,
  rightPaneActiveTabSignal,
  rightPaneDiffFocusSignal,
  rightPaneDismissedSignal,
  rightPaneExpandedSignal,
  rightPaneOpenSignal,
  rightPaneTabsSignal,
  rightPaneWidthSignal,
  setRightPaneWidth,
  snapshotsSummarySignal,
  toast,
  toggleRightPaneExpanded,
  updateRightPaneWebTab,
  upsertRightPaneFileTab,
} from '../store/app-store.js';

const VISUAL_AUTO_PREVIEW_EXTS = new Set(['.html', '.htm', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp']);
const HTML_PREVIEW_EXTS = new Set(['.html', '.htm']);
const MAX_PREVIEW_BASELINE_CACHE = 24;

function extOfFilePath(filePath) {
  const clean = String(filePath ?? '').replace(/\\/g, '/');
  const base = clean.split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

function setBoundedMapEntry(map, key, value, maxSize = MAX_PREVIEW_BASELINE_CACHE) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

function UnifiedDiffMount({ diffText, cacheKey, filePath = '' }) {
  const [limit, setLimit] = useState(500);
  const [anchorIdx, setAnchorIdx] = useState(null);
  const [selectedRange, setSelectedRange] = useState(null);

  useEffect(() => {
    setLimit(500);
    setAnchorIdx(null);
    setSelectedRange(null);
  }, [cacheKey, diffText]);

  const rows = useMemo(() => parseUnifiedDiffForQuote(diffText, filePath), [diffText, filePath]);

  if (!diffText || !rows.length) {
    return (
      <div class="right-diff-mount">
        <p class="field-note">没有可显示的文本差异。</p>
      </div>
    );
  }

  const visibleRows = rows.slice(0, limit);
  const remaining = Math.max(0, rows.length - limit);

  const handleDiffRowClick = (rowIndex, event) => {
    const clicked = rows[rowIndex];
    if (!clicked || !clicked.quotable) return;
    const useAnchor = event?.shiftKey && anchorIdx !== null && rows[anchorIdx]?.file === clicked.file
      ? anchorIdx
      : rowIndex;
    const lo = Math.min(useAnchor, rowIndex);
    const hi = Math.max(useAnchor, rowIndex);
    if (!event?.shiftKey || anchorIdx === null || rows[anchorIdx]?.file !== clicked.file) {
      setAnchorIdx(rowIndex);
    }
    setSelectedRange({ start: lo, end: hi, file: clicked.file || filePath || '' });
    const quote = buildDiffRangeQuote(rows, useAnchor, rowIndex, filePath);
    if (quote) {
      addComposerQuote(quote, { focus: true });
    }
  };

  return (
    <div class="right-diff-mount">
      <div class="diff-view">
        <pre
          class="diff-lines"
          tabIndex={0}
          aria-label="统一差异"
          data-scroll-key={cacheKey || 'right-pane-diff'}
        >
          {visibleRows.map(row => {
            const isQuoted = Boolean(
              selectedRange
              && row.quotable
              && row.index >= selectedRange.start
              && row.index <= selectedRange.end
              && (!selectedRange.file || !row.file || row.file === selectedRange.file),
            );
            const primaryLine = row.newLine ?? row.oldLine ?? '';
            return (
              <span
                key={row.index}
                class={`diff-line diff-${row.type}${isQuoted ? ' is-quoted' : ''}`}
                data-diff-index={row.index}
                data-diff-file={row.file || undefined}
              >
                {row.quotable ? (
                  <>
                    <button
                      type="button"
                      class="diff-number diff-number-btn"
                      data-diff-quote-line={primaryLine}
                      title="点击引用该改动行（按住 Shift 点另一行可选连续区间）"
                      aria-label={`引用原文件第 ${row.oldLine ?? '-'} 行`}
                      onClick={e => handleDiffRowClick(row.index, e)}
                    >
                      <span class="diff-ln-plus" aria-hidden="true">+</span>
                      <span>{row.oldLine ?? ''}</span>
                    </button>
                    <button
                      type="button"
                      class="diff-number diff-number-btn"
                      data-diff-quote-line={primaryLine}
                      title="点击引用该改动行（按住 Shift 点另一行可选连续区间）"
                      aria-label={`引用新文件第 ${row.newLine ?? '-'} 行`}
                      onClick={e => handleDiffRowClick(row.index, e)}
                    >
                      <span>{row.newLine ?? ''}</span>
                    </button>
                  </>
                ) : (
                  <>
                    <span class="diff-number" aria-hidden="true" />
                    <span class="diff-number" aria-hidden="true" />
                  </>
                )}
                <span class="diff-code">{row.text}</span>
              </span>
            );
          })}
        </pre>
        {remaining > 0 ? (
          <button
            type="button"
            class="show-more"
            onClick={() => setLimit(v => v + 500)}
          >
            {`还有 ${remaining} 行 · 继续展开`}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function CodeViewer({ text, ext, filePath = '' }) {
  const lines = useMemo(() => highlightCodeLines(text, ext), [text, ext]);
  const [anchorLine, setAnchorLine] = useState(null);
  const [selectedRange, setSelectedRange] = useState(null);

  useEffect(() => {
    setAnchorLine(null);
    setSelectedRange(null);
  }, [filePath]);

  const handleLineClick = (lineNum, event) => {
    const start = event?.shiftKey && anchorLine !== null ? Math.min(anchorLine, lineNum) : lineNum;
    const end = event?.shiftKey && anchorLine !== null ? Math.max(anchorLine, lineNum) : lineNum;
    if (!event?.shiftKey || anchorLine === null) {
      setAnchorLine(lineNum);
    }
    setSelectedRange({ start, end });
    const quote = buildCodeRangeQuote(text, filePath, start, end);
    if (quote) {
      addComposerQuote(quote, { focus: true });
    }
  };

  return (
    <div class="right-code-viewer" role="region" aria-label="代码内容预览">
      {lines.map(line => {
        const isQuoted = Boolean(selectedRange && line.number >= selectedRange.start && line.number <= selectedRange.end);
        return (
          <div
            key={line.number}
            class={`code-line${isQuoted ? ' is-quoted' : ''}`}
            data-line-number={line.number}
          >
            <button
              type="button"
              class="code-ln"
              data-quote-line={line.number}
              title="点击引用该行（按住 Shift 点另一行可选连续区间）"
              aria-label={`引用第 ${line.number} 行`}
              onClick={e => handleLineClick(line.number, e)}
            >
              <span class="code-ln-plus" aria-hidden="true">+</span>
              <span class="code-ln-num">{line.number}</span>
            </button>
            <span class="code-src" dangerouslySetInnerHTML={{ __html: line.html }} />
          </div>
        );
      })}
    </div>
  );
}

// 右侧多标签内容工作区：文件资源管理器 / 动态文件预览 / 本地网页预览 / 改动审阅 / 恢复点
export function RightPane() {
  void projectFocusSignal.value;
  const open = rightPaneOpenSignal.value;
  const activeTabId = rightPaneActiveTabSignal.value;
  const openTabs = rightPaneTabsSignal.value;
  const expanded = rightPaneExpandedSignal.value;
  const diffFocus = rightPaneDiffFocusSignal.value;
  const width = rightPaneWidthSignal.value;
  const page = pageSignal.value;
  const state = hostStateSignal.value;
  const activeItems = activeItemsSignal.value;
  const activeTurn = activeTurnSignal.value;
  const activeThread = activeThreadSignal.value ?? state?.activeThread ?? null;
  const gitMeta = gitMetaSignal.value;
  const snapshotsSummary = snapshotsSummarySignal.value;

  const visible = open && page === 'conversation' && openTabs.length > 0;
  const root = displayProjectPath() || state?.settings?.workspacePath || '';
  const projectName = state?.projects?.find(p => p.path === root)?.name ?? projectNameOf(root) ?? '当前项目';
  const items = activeItems.length || !state?.items?.length ? activeItems : state.items;

  const artifacts = useMemo(() => extractThreadArtifacts(items, root), [items, root]);

  const activeTab = openTabs.find(t => t.id === activeTabId)
    ?? openTabs.find(t => t.kind === 'web' && t.url)
    ?? openTabs.find(t => t.kind === 'file' && VISUAL_AUTO_PREVIEW_EXTS.has(`.${String(t.relativePath || t.name || '').split('.').pop()?.toLowerCase()}`))
    ?? openTabs[0]
    ?? null;
  const activeDynamic = activeTab && activeTab.kind !== 'builtin' ? activeTab : null;
  const isExplorer = activeTab?.id === 'explorer';
  const isDiff = activeTab?.id === 'diff';
  const isSnapshots = activeTab?.id === 'snapshots';
  const isFileTab = activeDynamic?.kind === 'file';
  const isWebTab = activeDynamic?.kind === 'web';

  const [dragging, setDragging] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const plusWrapRef = useRef(null);
  const plusBtnRef = useRef(null);

  // Explorer state (real lazy project file tree)
  const [treeCache, setTreeCache] = useState({}); // { [dirRelPath]: { entries, truncated, loading, error } }
  const [expandedDirs, setExpandedDirs] = useState({});
  const treeRootRef = useRef(root);
  const dirSeqRef = useRef(new Map());
  const dirOpSeqRef = useRef(0);
  const diffSeqRef = useRef(0);
  const snapOpSeqRef = useRef(0);
  const webOriginsSeqRef = useRef(0);
  const projectIdRef = useRef(state?.currentProject?.id ?? null);
  projectIdRef.current = state?.currentProject?.id ?? null;
  const resizeCleanupRef = useRef(null);
  const mdContainerRef = useRef(null);
  const tabsScrollRef = useRef(null);

  // File preview state
  const [previewData, setPreviewData] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState(null); // structured { kind, missing, title, detail }
  const [previewMode, setPreviewMode] = useState('render'); // 'render' | 'source'
  const [previewRefreshSeq, setPreviewRefreshSeq] = useState(0);
  const [htmlPreviewUrl, setHtmlPreviewUrl] = useState('');
  const [htmlBeforePreviewUrl, setHtmlBeforePreviewUrl] = useState('');

  // Preview viewport, before/after comparison & interactive element picker state
  const [previewViewport, setPreviewViewport] = useState('desktop'); // 'desktop' | 'mobile'
  const [compareMode, setCompareMode] = useState('after'); // 'after' | 'before' | 'split'
  const [pickMode, setPickMode] = useState(false);
  const [pickNotice, setPickNotice] = useState(null); // null | { kind: 'picking' | 'cross-origin', text: string, pickedCount?: number }
  const [baselineVersion, setBaselineVersion] = useState(0);
  const previewBaselinesRef = useRef(new Map()); // key -> { beforeText, beforeRevision, currentText, currentRevision }
  const previewDataRef = useRef(null);
  previewDataRef.current = previewData;
  const silentPollInFlightRef = useRef(false);
  const diskCheckSeqRef = useRef(0);
  const diskCheckTargetRef = useRef(null);
  const htmlIframeRef = useRef(null);
  const webIframeRef = useRef(null);
  const htmlBridgeTokenRef = useRef(`pk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
  const seenVisualArtifactsRef = useRef(new Map()); // threadId -> Set<string>
  const inFlightVisualArtifactsRef = useRef(new Map()); // threadId -> Set<string>
  const gitBeforeCheckedRef = useRef(null); // tokenized LRU tracker: `${fileKey}::${revision}` -> { status, token }
  if (!gitBeforeCheckedRef.current) {
    gitBeforeCheckedRef.current = createTokenizedCheckTracker(MAX_PREVIEW_BASELINE_CACHE);
  }
  const prevOpenFileTabsRef = useRef(new Map()); // tabId -> fileKey
  const hasDesktopHtmlPreview = typeof getBridge()?.registerHtmlPreview === 'function';

  // Local web preview state
  const [webInput, setWebInput] = useState('');
  const [webError, setWebError] = useState('');
  const [webFrameKey, setWebFrameKey] = useState(0);

  // Diff tab state
  const [selectedDiff, setSelectedDiff] = useState(null);
  const [diffText, setDiffText] = useState('');
  const [diffLoading, setDiffLoading] = useState(false);

  // Snapshots tab state
  const [snapPreview, setSnapPreview] = useState(null);
  const [snapBusy, setSnapBusy] = useState(false);
  const [snapStatus, setSnapStatus] = useState('');

  const blockedBridgePorts = useMemo(() => {
    const ports = [];
    if (Number.isSafeInteger(state?.localBridge?.port)) ports.push(state.localBridge.port);
    if (!ports.includes(47891)) ports.push(47891);
    return ports;
  }, [state?.localBridge?.port]);

  const loadDirectory = async (dirPath = '') => {
    const reqRoot = root;
    if (!reqRoot) return;
    const seq = ++dirOpSeqRef.current;
    dirSeqRef.current.set(dirPath, seq);
    setTreeCache(prev => ({
      ...prev,
      [dirPath]: { ...(prev[dirPath] || { entries: [] }), loading: true, error: '' },
    }));
    try {
      const result = await getBridge().invoke('workspaceList', { root: reqRoot, path: dirPath });
      if (reqRoot !== treeRootRef.current || dirSeqRef.current.get(dirPath) !== seq) return;
      setTreeCache(prev => ({
        ...prev,
        [dirPath]: {
          entries: Array.isArray(result?.entries) ? result.entries : [],
          truncated: Boolean(result?.truncated),
          loading: false,
          error: '',
        },
      }));
    } catch (err) {
      if (reqRoot !== treeRootRef.current || dirSeqRef.current.get(dirPath) !== seq) return;
      const friendly = formatFriendlyFileError(err, dirPath || reqRoot);
      setTreeCache(prev => ({
        ...prev,
        [dirPath]: { entries: [], truncated: false, loading: false, error: friendly.detail || friendly.title },
      }));
    }
  };

  // 项目根切换或清空时统一清理旧文件标签与树缓存：与 visible 解耦，防止关闭态切项目后再点新产物卡片时被误清标签。
  useEffect(() => {
    const nextRoot = root || '';
    if (treeRootRef.current && treeRootRef.current !== nextRoot) {
      treeRootRef.current = nextRoot;
      dirOpSeqRef.current += 1;
      dirSeqRef.current.clear();
      diskCheckSeqRef.current += 1;
      previewBaselinesRef.current.clear();
      gitBeforeCheckedRef.current.clear();
      prevOpenFileTabsRef.current.clear();
      inFlightVisualArtifactsRef.current.clear();
      setBaselineVersion(v => v + 1);
      setTreeCache({});
      setExpandedDirs({});
      setPreviewData(null);
      setPreviewError(null);
      setHtmlPreviewUrl('');
      setHtmlBeforePreviewUrl('');
      setPickMode(false);
      setPickNotice(null);
      setCompareMode('after');
      clearRightPaneFileTabs();
    } else if (!treeRootRef.current && nextRoot) {
      treeRootRef.current = nextRoot;
    }
  }, [root]);

  const evictFileBaselineByKey = fileKey => {
    if (!fileKey) return;
    let changed = previewBaselinesRef.current.delete(fileKey);
    const removed = gitBeforeCheckedRef.current.evictPrefix(`${fileKey}::`);
    if (removed > 0) changed = true;
    if (changed) setBaselineVersion(v => v + 1);
  };

  const handleCloseRightTab = tabItem => {
    if (tabItem?.kind === 'file' && root) {
      const key = normalizePreviewFileKey(root, tabItem.relativePath || tabItem.path || '');
      evictFileBaselineByKey(key);
    }
    closeRightPaneTab(tabItem.id);
  };

  // 关闭或淘汰文件标签时立即释放其基线缓存与 gitBeforeChecked 记录，防止大 HTML 驻留内存
  useEffect(() => {
    const nextMap = new Map();
    for (const tab of openTabs) {
      if (tab.kind === 'file' && root) {
        const key = normalizePreviewFileKey(root, tab.relativePath || tab.path || '');
        if (key) nextMap.set(tab.id, key);
      }
    }
    const activeKeys = new Set(nextMap.values());
    for (const [prevId, prevKey] of prevOpenFileTabsRef.current.entries()) {
      if (!nextMap.has(prevId) && !activeKeys.has(prevKey)) {
        evictFileBaselineByKey(prevKey);
      }
    }
    prevOpenFileTabsRef.current = nextMap;
  }, [openTabs, root]);

  const recordPreviewRevision = (fileKey, nextText, nextRevision, fileExt = '', explicitBefore = null) => {
    if (!fileKey || typeof nextText !== 'string') return;
    // 基线缓存仅针对可对照 HTML（.html/.htm），避免大源码/JSON/MD 占用内存
    if (!HTML_PREVIEW_EXTS.has(String(fileExt || '').toLowerCase())) return;
    const map = previewBaselinesRef.current;
    const prev = map.get(fileKey);
    if (!prev) {
      const beforeText = typeof explicitBefore === 'string' && explicitBefore !== nextText ? explicitBefore : null;
      setBoundedMapEntry(map, fileKey, {
        beforeText,
        beforeRevision: beforeText ? 'git-before' : null,
        currentText: nextText,
        currentRevision: nextRevision || null,
      }, MAX_PREVIEW_BASELINE_CACHE);
      setBaselineVersion(v => v + 1);
      return;
    }
    if (prev.currentRevision !== nextRevision || prev.currentText !== nextText) {
      const candidateBefore = prev.beforeText !== null ? prev.beforeText : prev.currentText;
      const beforeText = candidateBefore !== nextText ? candidateBefore : null;
      setBoundedMapEntry(map, fileKey, {
        beforeText,
        beforeRevision: beforeText ? (prev.beforeRevision || prev.currentRevision || 'prev') : null,
        currentText: nextText,
        currentRevision: nextRevision || null,
      }, MAX_PREVIEW_BASELINE_CACHE);
      setBaselineVersion(v => v + 1);
    } else if (prev.beforeText === null && typeof explicitBefore === 'string' && explicitBefore !== nextText) {
      setBoundedMapEntry(map, fileKey, {
        ...prev,
        beforeText: explicitBefore,
        beforeRevision: 'git-before',
      }, MAX_PREVIEW_BASELINE_CACHE);
      setBaselineVersion(v => v + 1);
    }
  };

  // Load root directory lazily when Explorer is visible
  useEffect(() => {
    if (!visible || !root) return;
    if (isExplorer && !treeCache['']) {
      void loadDirectory('');
    }
  }, [visible, isExplorer, root, treeCache]);

  // 同步当前活跃本地回环网页预览 origin 集合给主进程，关闭/切离/删标签时自动回收权限。
  const activeWebUrls = useMemo(() => (
    visible ? openTabs.filter(t => t.kind === 'web' && t.url).map(t => t.url) : []
  ), [visible, openTabs]);
  const activeWebUrlsKey = activeWebUrls.join('\n');
  useEffect(() => {
    const syncFn = getBridge()?.setWebPreviewOrigins;
    if (typeof syncFn !== 'function') return;
    webOriginsSeqRef.current += 1;
    void syncFn(activeWebUrls).catch(() => {});
  }, [activeWebUrlsKey]);
  useEffect(() => () => {
    webOriginsSeqRef.current += 1;
    void getBridge()?.setWebPreviewOrigins?.([]).catch?.(() => {});
  }, []);

  const activeFileRelPath = isFileTab && activeDynamic ? (activeDynamic.relativePath || activeDynamic.path || '') : '';
  const activeFileBaselineKey = normalizePreviewFileKey(root, activeFileRelPath);
  const activeBaselineEntry = useMemo(() => {
    void baselineVersion;
    return activeFileBaselineKey ? (previewBaselinesRef.current.get(activeFileBaselineKey) ?? null) : null;
  }, [activeFileBaselineKey, baselineVersion]);
  const activeBeforeHtmlText = activeBaselineEntry?.beforeText ?? null;

  // Load real file content for active dynamic file tab
  useEffect(() => {
    if (!visible || !isFileTab || !activeDynamic || !root) return;
    let cancelled = false;
    setPreviewData(null);
    setPreviewLoading(true);
    setPreviewError(null);
    setPreviewMode('render');
    setCompareMode('after');
    const relOrAbs = activeDynamic.relativePath || activeDynamic.path;
    const fileKey = normalizePreviewFileKey(root, relOrAbs);
    getBridge().invoke('workspaceFilePreview', { root, path: relOrAbs })
      .then(result => {
        if (cancelled) return;
        if (result?.missing) {
          setPreviewData(result);
          setPreviewError({
            kind: 'missing',
            missing: true,
            title: '文件已移动或删除',
            detail: `原路径 ${result.path || relOrAbs} 下已找不到该文件。`,
          });
        } else {
          setPreviewData(result);
          setPreviewError(null);
          if (typeof result?.text === 'string') {
            const loadedExt = result.ext || extOfFilePath(relOrAbs);
            recordPreviewRevision(fileKey, result.text, result.revision, loadedExt);
          }
        }
      })
      .catch(err => {
        if (cancelled) return;
        setPreviewData(null);
        setPreviewError(formatFriendlyFileError(err, relOrAbs));
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
      setPreviewData(null);
      setHtmlPreviewUrl('');
      setHtmlBeforePreviewUrl('');
    };
  }, [visible, isFileTab, activeDynamic?.id, activeDynamic?.relativePath, root, previewRefreshSeq]);

  // 同步当前静默磁盘检查目标（供稳定轮询与事件驱动防抖共享，避免流式消息更新打断在途请求）
  diskCheckTargetRef.current = (visible && isFileTab && activeDynamic && root)
    ? {
        root,
        tabId: activeDynamic.id,
        relOrAbs: activeDynamic.relativePath || activeDynamic.path,
        fileKey: normalizePreviewFileKey(root, activeDynamic.relativePath || activeDynamic.path),
        loading: previewLoading,
      }
    : null;

  const runSilentDiskCheck = async () => {
    const target = diskCheckTargetRef.current;
    if (!target || target.loading || silentPollInFlightRef.current) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const reqSeq = diskCheckSeqRef.current;
    silentPollInFlightRef.current = true;
    try {
      const result = await getBridge().invoke('workspaceFilePreview', { root: target.root, path: target.relOrAbs });
      if (reqSeq !== diskCheckSeqRef.current || target.root !== treeRootRef.current) return;
      const latestTarget = diskCheckTargetRef.current;
      if (!latestTarget || latestTarget.tabId !== target.tabId || latestTarget.root !== target.root) return;
      const prev = previewDataRef.current;
      if (result?.missing) {
        if (!prev?.missing) {
          setPreviewData(result);
          setPreviewError({
            kind: 'missing',
            missing: true,
            title: '文件已移动或删除',
            detail: `原路径 ${result.path || target.relOrAbs} 下已找不到该文件。`,
          });
        }
        return;
      }
      const changed = !prev || prev.missing || result.revision !== prev.revision;
      if (changed) {
        if (typeof result?.text === 'string') {
          const loadedExt = result.ext || extOfFilePath(target.relOrAbs);
          recordPreviewRevision(target.fileKey, result.text, result.revision, loadedExt);
        }
        setPreviewData(result);
        setPreviewError(null);
      }
    } catch {
      // Ignore transient disk read races (e.g. atomic write in progress)
    } finally {
      silentPollInFlightRef.current = false;
    }
  };

  // 稳定 2500ms 磁盘轮询（仅依赖面板可见性与当前文件标签，流式消息变化绝不重置定时器或取消在途请求）
  useEffect(() => {
    diskCheckSeqRef.current += 1;
    if (!visible || !isFileTab || !activeDynamic?.id || !root) return undefined;
    const pollTimer = setInterval(() => { void runSilentDiskCheck(); }, 2500);
    return () => {
      diskCheckSeqRef.current += 1;
      clearInterval(pollTimer);
    };
  }, [visible, isFileTab, root, activeDynamic?.id, activeDynamic?.relativePath]);

  // 事件驱动轻量防抖刷新（gitMeta / activeTurn / 消息项变动时触发，仅清防抖计时器而不取消在途读盘）
  useEffect(() => {
    if (!visible || !isFileTab || !activeDynamic?.id || !root) return undefined;
    const debounceTimer = setTimeout(() => { void runSilentDiskCheck(); }, 250);
    return () => {
      clearTimeout(debounceTimer);
    };
  }, [visible, isFileTab, root, activeDynamic?.id, gitMeta, activeTurn, items.length]);

  // 预览优先：当会话中通过真实文件修改新产出 HTML/SVG/图片产物时，平滑聚焦预览（纯后端项目绝不弹出空白页）
  const activeThreadId = activeThread || '__default__';
  const visualDeliverables = useMemo(
    () => artifacts.filter(a => VISUAL_AUTO_PREVIEW_EXTS.has(a.ext) && a.source === 'fileChange'),
    [artifacts],
  );
  const visualDeliverablesKey = visualDeliverables.map(a => a.relativePath || a.path).join('\n');
  const visualDeliverablesRef = useRef(visualDeliverables);
  visualDeliverablesRef.current = visualDeliverables;

  useEffect(() => {
    if (page !== 'conversation' || !root) return undefined;
    const deliverables = visualDeliverablesRef.current;
    const seenMap = seenVisualArtifactsRef.current;
    const inFlightMap = inFlightVisualArtifactsRef.current;
    if (!seenMap.has(activeThreadId)) {
      seenMap.set(
        activeThreadId,
        new Set(deliverables.map(a => normalizePreviewFileKey(root, a.relativePath || a.path)).filter(Boolean)),
      );
      return undefined;
    }
    const seen = seenMap.get(activeThreadId);
    if (!inFlightMap.has(activeThreadId)) inFlightMap.set(activeThreadId, new Set());
    const inFlight = inFlightMap.get(activeThreadId);

    const fresh = [];
    for (const item of deliverables) {
      const key = normalizePreviewFileKey(root, item.relativePath || item.path);
      if (key && !seen.has(key) && !inFlight.has(key)) {
        fresh.push({ item, key });
      }
    }
    if (!fresh.length || rightPaneDismissedSignal.value) return undefined;

    const chosen = fresh.find(entry => ['.html', '.htm', '.svg'].includes(entry.item.ext)) || fresh[0];
    inFlight.add(chosen.key);
    return runBoundedAutoPreviewProbe({
      probe: () => getBridge()?.invoke?.('workspaceFilePreview', { root, path: chosen.item.relativePath || chosen.item.path }),
      isDismissed: () => Boolean(rightPaneDismissedSignal.value),
      onReady: () => {
        upsertRightPaneFileTab(chosen.item, { activate: true, openPane: true });
        seen.add(chosen.key);
      },
      onRelease: () => {
        inFlight.delete(chosen.key);
      },
    });
  }, [page, root, activeThreadId, visualDeliverablesKey]);

  // 单文件 .html 预览走主进程受控 thecode-preview:// 沙箱协议，拥有专属沙箱 CSP（允许内联脚本/样式，connect-src 'none' 禁外连）
  const activePreviewExt = previewData?.ext || (activeDynamic?.relativePath ? `.${activeDynamic.relativePath.split('.').pop()?.toLowerCase()}` : '');
  const activeIsHtml = Boolean(visible && isFileTab && activeDynamic && previewData && previewData.kind !== 'image' && ['.html', '.htm'].includes(activePreviewExt) && previewMode === 'render' && typeof previewData.text === 'string');
  useEffect(() => {
    if (!activeIsHtml) {
      setHtmlPreviewUrl('');
      return undefined;
    }
    const register = getBridge()?.registerHtmlPreview;
    if (typeof register !== 'function') {
      setHtmlPreviewUrl('');
      return undefined;
    }
    let cancelled = false;
    let registeredToken = null;
    setHtmlPreviewUrl('');
    const bridgedHtml = injectSandboxedPickerBridge(previewData.text, htmlBridgeTokenRef.current);
    register(activeDynamic.id, bridgedHtml)
      .then(result => {
        if (cancelled) {
          if (result?.token) void getBridge()?.unregisterHtmlPreview?.({ token: result.token })?.catch?.(() => {});
          return;
        }
        registeredToken = result?.token ?? null;
        setHtmlPreviewUrl(result?.url || '');
      })
      .catch(() => {
        if (!cancelled) setHtmlPreviewUrl('');
      });
    return () => {
      cancelled = true;
      if (registeredToken) {
        void getBridge()?.unregisterHtmlPreview?.({ token: registeredToken })?.catch?.(() => {});
      }
    };
  }, [activeIsHtml, activeDynamic?.id, previewData?.revision, previewData?.text]);

  // 当 Git 元数据就绪且当前 HTML 文件尚无改前基线时，尝试从精确 unified diff 反推改前版本（失配即弃，绝不伪造）
  useEffect(() => {
    if (!activeIsHtml || !activeFileBaselineKey || activeBeforeHtmlText !== null || !gitMeta?.isRepo || !root) return undefined;
    if (typeof previewData?.text !== 'string') return undefined;
    const normRel = String(previewData.path || activeFileRelPath || '').replace(/\\/g, '/');
    if (!normRel) return undefined;
    const isUnstaged = (gitMeta.unstaged ?? []).some(item => String(item.path || '').replace(/\\/g, '/') === normRel);
    const isStaged = !isUnstaged && (gitMeta.staged ?? []).some(item => String(item.path || '').replace(/\\/g, '/') === normRel);
    if (!isUnstaged && !isStaged) return undefined;

    const checkKey = `${activeFileBaselineKey}::${previewData.revision || ''}`;
    const tracker = gitBeforeCheckedRef.current;
    const reqToken = tracker.begin(checkKey);
    if (reqToken === null) return undefined;

    let cancelled = false;
    getBridge().invoke('workspaceGitDiff', { root, path: normRel, staged: isStaged })
      .then(diffRes => {
        if (cancelled) {
          tracker.cancel(checkKey, reqToken);
          return;
        }
        if (!tracker.complete(checkKey, reqToken)) return;
        if (!diffRes?.diff) return;
        const reconstructed = reconstructBeforeTextFromDiff(previewData.text, diffRes.diff);
        if (reconstructed !== null) {
          recordPreviewRevision(activeFileBaselineKey, previewData.text, previewData.revision, activePreviewExt, reconstructed);
        }
      })
      .catch(() => {
        tracker.cancel(checkKey, reqToken);
      });
    return () => {
      cancelled = true;
      tracker.cancel(checkKey, reqToken);
    };
  }, [activeIsHtml, activePreviewExt, activeFileBaselineKey, activeFileRelPath, activeBeforeHtmlText, gitMeta, root, previewData?.revision, previewData?.text, previewData?.path]);

  // 为改前/对照视图在桌面端独立注册 `${tabId}:before` 沙箱预览，避免覆盖主预览 token
  const needBeforeHtmlSandbox = Boolean(activeIsHtml && activeBeforeHtmlText && (compareMode === 'before' || compareMode === 'split'));
  useEffect(() => {
    if (!needBeforeHtmlSandbox) {
      setHtmlBeforePreviewUrl('');
      return undefined;
    }
    const register = getBridge()?.registerHtmlPreview;
    if (typeof register !== 'function') {
      setHtmlBeforePreviewUrl('');
      return undefined;
    }
    let cancelled = false;
    let registeredToken = null;
    setHtmlBeforePreviewUrl('');
    register(`${activeDynamic.id}:before`, activeBeforeHtmlText)
      .then(result => {
        if (cancelled) {
          if (result?.token) void getBridge()?.unregisterHtmlPreview?.({ token: result.token })?.catch?.(() => {});
          return;
        }
        registeredToken = result?.token ?? null;
        setHtmlBeforePreviewUrl(result?.url || '');
      })
      .catch(() => {
        if (!cancelled) setHtmlBeforePreviewUrl('');
      });
    return () => {
      cancelled = true;
      if (registeredToken) {
        void getBridge()?.unregisterHtmlPreview?.({ token: registeredToken })?.catch?.(() => {});
      }
    };
  }, [needBeforeHtmlSandbox, activeDynamic?.id, activeBeforeHtmlText]);

  // 若无改前基线则回退到改后视图，避免展示空白对比页
  useEffect(() => {
    if (compareMode !== 'after' && (!activeIsHtml || !activeBeforeHtmlText)) {
      setCompareMode('after');
    }
  }, [compareMode, activeIsHtml, activeBeforeHtmlText]);

  // 切标签、关闭面板、切源码或切纯改前视图时退出元素指认态
  useEffect(() => {
    if (!visible || (!activeIsHtml && !(isWebTab && activeDynamic?.url)) || (activeIsHtml && compareMode === 'before')) {
      if (pickMode) setPickMode(false);
      if (pickNotice) setPickNotice(null);
    }
  }, [visible, activeTab?.id, activeIsHtml, isWebTab, activeDynamic?.url, compareMode, webFrameKey]);

  // 挂载/卸载预览元素指认器（同源直连 / 桌面沙箱 postMessage / 跨源诚实降级）
  const canPickActivePreview = Boolean(
    visible
    && ((activeIsHtml && compareMode !== 'before') || (isWebTab && activeDynamic?.url)),
  );
  useEffect(() => {
    if (!pickMode || !canPickActivePreview) return undefined;
    const iframe = isWebTab ? webIframeRef.current : htmlIframeRef.current;
    const pageUrl = isWebTab
      ? (activeDynamic?.url || '')
      : (activeDynamic?.relativePath || activeDynamic?.name || '');
    const desktopBridgeToken = activeIsHtml && hasDesktopHtmlPreview
      ? htmlBridgeTokenRef.current
      : '';

    setPickNotice({
      kind: 'picking',
      text: '点击画面元素即可引用 · ↑↓ 调父子层级 · Ctrl/⌘+点击可连选 · Esc 退出',
      pickedCount: 0,
    });

    if (!iframe) {
      setPickNotice({
        kind: 'cross-origin',
        text: '预览画布尚未就绪，可点右侧快捷按钮引用当前页面地址与视口',
      });
      return undefined;
    }

    const detach = attachIframeElementPicker(iframe, {
      pageUrl,
      bridgeToken: desktopBridgeToken,
      onPick: (quote, { multi }) => {
        addComposerQuote(quote, { focus: !multi });
        if (multi) {
          setPickNotice(prev => {
            const count = (prev?.pickedCount || 0) + 1;
            return {
              kind: 'picking',
              pickedCount: count,
              text: `已连续引用 ${count} 个元素 · 按住 Ctrl/⌘ 继续点选，或按 Esc 退出`,
            };
          });
        } else {
          setPickMode(false);
          setPickNotice(null);
          toast('已将页面元素引用到输入框');
        }
      },
      onCancel: () => {
        setPickMode(false);
        setPickNotice(null);
      },
      onCrossOrigin: () => {
        setPickNotice({
          kind: 'cross-origin',
          text: '该本地服务为跨源页面，可点右侧快捷按钮引用当前页面地址与视口',
        });
      },
    });

    return () => {
      detach();
    };
  }, [pickMode, canPickActivePreview, compareMode, isWebTab, activeIsHtml, activeDynamic?.id, activeDynamic?.url, htmlPreviewUrl, webFrameKey]);

  // Sync web input bar when switching web tabs
  useEffect(() => {
    if (!isWebTab || !activeDynamic) return;
    setWebInput(activeDynamic.url || '');
    setWebError('');
  }, [isWebTab, activeDynamic?.id]);

  // Refresh Git status when Diff tab opens or pane opens
  useEffect(() => {
    if (!visible) return;
    if (isDiff || !gitMeta) void refreshGitMeta(root);
  }, [visible, isDiff, root, activeTurn]);

  // Auto-select focused or first changed file when diff tab opens
  useEffect(() => {
    if (!visible || !isDiff || !gitMeta?.isRepo) return;
    const allFiles = [
      ...(gitMeta.staged ?? []).map(f => ({ ...f, area: 'staged' })),
      ...(gitMeta.unstaged ?? []).map(f => ({ ...f, area: 'unstaged' })),
      ...(gitMeta.untracked ?? []).map(f => ({ ...f, area: 'untracked' })),
    ];
    if (!allFiles.length) {
      setSelectedDiff(null);
      setDiffText('');
      return;
    }
    if (diffFocus) {
      const normFocus = String(diffFocus).replace(/\\/g, '/').toLowerCase();
      const matched = allFiles.find(f => {
        const p = String(f.path || '').replace(/\\/g, '/').toLowerCase();
        return p === normFocus || normFocus.endsWith(`/${p}`) || p.endsWith(`/${normFocus}`);
      });
      rightPaneDiffFocusSignal.value = null;
      if (matched) {
        void loadFileDiff(matched, matched.area);
        return;
      }
    }
    if (!selectedDiff || !allFiles.some(f => f.path === selectedDiff.path && f.area === selectedDiff.area)) {
      void loadFileDiff(allFiles[0], allFiles[0].area);
    }
  }, [visible, isDiff, gitMeta, diffFocus]);

  // Refresh snapshots when snapshots tab opens or project changes (bump opSeq to invalidate stale restore/preview calls)
  useEffect(() => {
    snapOpSeqRef.current += 1;
    setSnapPreview(null);
    setSnapStatus('');
    setSnapBusy(false);
    if (!visible || !isSnapshots) return;
    void refreshSnapshotsSummary();
  }, [visible, isSnapshots, state?.currentProject?.id]);

  // Escape closes panel manually (respects defaultPrevented from inner overlays/menus/rename inputs & picker mode)
  useEffect(() => {
    if (!visible) return;
    const onKey = event => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape' && !document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')) {
        if (event.target?.closest?.('input, textarea, select')) return;
        event.preventDefault();
        if (pickMode) {
          setPickMode(false);
          setPickNotice(null);
          return;
        }
        closeRightPaneManually();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [visible, pickMode]);

  // Clean up window pointer listeners if RightPane unmounts mid-drag
  useEffect(() => () => {
    resizeCleanupRef.current?.();
    resizeCleanupRef.current = null;
  }, []);

  // Close "+" quick-open menu when pane hides, clicking outside, or pressing Escape (without closing pane)
  useEffect(() => {
    if (!visible && plusMenuOpen) setPlusMenuOpen(false);
  }, [visible, plusMenuOpen]);

  useEffect(() => {
    if (!plusMenuOpen) return;
    const onPointerDown = event => {
      if (!plusWrapRef.current?.contains(event.target)) {
        setPlusMenuOpen(false);
      }
    };
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const shouldRestoreFocus = plusWrapRef.current?.contains(document.activeElement);
        setPlusMenuOpen(false);
        if (shouldRestoreFocus) {
          requestAnimationFrame(() => plusBtnRef.current?.focus());
        }
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [plusMenuOpen]);

  // Auto-scroll active RightPane tab cleanly into view when tabs overflow
  useEffect(() => {
    if (!visible || !tabsScrollRef.current) return;
    const activeEl = tabsScrollRef.current.querySelector('[aria-selected="true"]');
    activeEl?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [visible, activeTab?.id, openTabs.length]);

  // Bind copy-code / external link / local-file link actions inside Markdown preview
  useEffect(() => {
    const el = mdContainerRef.current;
    if (!el || el.dataset.actionsBound) return;
    el.dataset.actionsBound = '1';
    bindContentActions(el, {
      toast,
      openExternal: url => getBridge()?.openExternal?.(url),
      openLocalFile: ({ path: targetPath, line }) => {
        if (!targetPath) return;
        void openLocalFileTarget({ path: targetPath, line });
      },
    });
  });

  const loadFileDiff = async (entry, area) => {
    const seq = ++diffSeqRef.current;
    const reqRoot = root;
    setSelectedDiff({ ...entry, area });
    setDiffLoading(true);
    setDiffText('');
    try {
      const result = await getBridge().invoke('workspaceGitDiff', {
        root: reqRoot,
        path: entry.path,
        staged: area === 'staged',
      });
      if (seq !== diffSeqRef.current || reqRoot !== treeRootRef.current) return;
      setDiffText(result?.diff || '');
    } catch (err) {
      if (seq !== diffSeqRef.current || reqRoot !== treeRootRef.current) return;
      const friendly = formatFriendlyFileError(err, entry.path);
      setDiffText(`无法读取差异：${friendly.detail || friendly.title}`);
    } finally {
      if (seq === diffSeqRef.current) setDiffLoading(false);
    }
  };

  const handleToggleDir = dirEntry => {
    const dirPath = dirEntry.path;
    const nextOpen = !expandedDirs[dirPath];
    setExpandedDirs(prev => ({ ...prev, [dirPath]: nextOpen }));
    if (nextOpen && !treeCache[dirPath]) {
      void loadDirectory(dirPath);
    }
  };

  const handleOpenTreeFile = entry => {
    const abs = root ? `${root.replace(/[\\/]+$/, '')}/${entry.path}` : entry.path;
    upsertRightPaneFileTab({
      path: abs,
      relativePath: entry.path,
      name: entry.name,
    }, { activate: true, openPane: true });
  };

  const handleOpenMissingParent = async () => {
    const parentCandidate = previewData?.parentDir;
    if (parentCandidate) {
      try {
        await getBridge()?.openInApp?.('explorer', parentCandidate);
        return;
      } catch { /* parent may also be gone; fall back to project root */ }
    }
    if (root) {
      await openProjectInApp('explorer', root);
    }
  };

  const handleCopyPreviewSource = async () => {
    if (typeof previewData?.text !== 'string') return;
    try {
      await copyText(previewData.text);
      toast('已复制源码');
    } catch {
      toast('复制失败');
    }
  };

  const handleOpenPreviewInVSCode = async () => {
    const target = previewData?.absolutePath || activeDynamic?.path;
    if (!target) return;
    await openProjectInApp('vscode', target);
  };

  const handleOpenPreviewExternal = async () => {
    const target = previewData?.absolutePath || activeDynamic?.path;
    if (!target) return;
    if (typeof getBridge()?.openLocalFile === 'function') {
      try {
        await getBridge().openLocalFile(target);
        return;
      } catch { /* fallback to explorer */ }
    }
    await openProjectInApp('explorer', target);
  };

  const handleWebSubmit = async event => {
    event?.preventDefault?.();
    if (!activeDynamic || activeDynamic.kind !== 'web') return;
    const check = validateLocalWebPreviewUrl(webInput, { blockedPorts: blockedBridgePorts });
    if (!check.ok) {
      setWebError(check.reason);
      return;
    }
    setWebError('');
    setWebInput(check.url);
    const nextOrigins = [
      ...openTabs
        .filter(t => t.kind === 'web' && t.id !== activeDynamic.id && t.url)
        .map(t => t.url),
      check.url,
    ];
    const targetTabId = activeDynamic.id;
    const syncSeq = ++webOriginsSeqRef.current;
    const syncFn = getBridge()?.setWebPreviewOrigins;
    if (typeof syncFn === 'function') {
      try {
        await syncFn(nextOrigins);
      } catch (err) {
        setWebError(err?.message || '无法登记本机预览地址，请重试。');
        return;
      }
      if (syncSeq !== webOriginsSeqRef.current) return;
      if (!rightPaneTabsSignal.value.some(t => t.id === targetTabId && t.kind === 'web')) return;
    }
    updateRightPaneWebTab(targetTabId, {
      url: check.url,
      label: `${check.host}:${check.port}`,
    });
    setWebFrameKey(k => k + 1);
  };

  const handlePreviewSnapshot = async checkpoint => {
    const projectId = state?.currentProject?.id;
    if (!projectId || snapBusy) return;
    const opSeq = ++snapOpSeqRef.current;
    setSnapBusy(true);
    setSnapStatus('正在核对文件差异…');
    try {
      const result = await getBridge().invoke('projectSnapshotPreview', { projectId, id: checkpoint.id });
      if (opSeq !== snapOpSeqRef.current || projectId !== projectIdRef.current) return;
      setSnapPreview({ ...result, id: checkpoint.id, projectId, label: checkpoint.label || checkpoint.createdAt });
      setSnapStatus('');
    } catch (err) {
      if (opSeq !== snapOpSeqRef.current || projectId !== projectIdRef.current) return;
      setSnapPreview(null);
      setSnapStatus(formatFriendlyFileError(err).detail);
    } finally {
      if (opSeq === snapOpSeqRef.current) setSnapBusy(false);
    }
  };

  const handleRestoreSnapshot = async () => {
    const preview = snapPreview;
    if (!preview || snapBusy) return;
    const reqProjectId = preview.projectId;
    const reqRoot = root;
    if (!reqProjectId || reqProjectId !== projectIdRef.current) return;
    const opSeq = ++snapOpSeqRef.current;
    setSnapBusy(true);
    setSnapStatus('正在安全回滚（原状态将自动留档）…');
    try {
      await getDraftPersistence()?.flush();
      if (opSeq !== snapOpSeqRef.current || reqProjectId !== projectIdRef.current) return;
      let restoreErr = '';
      const result = await action('projectSnapshotRestore', {
        projectId: reqProjectId,
        id: preview.id,
        token: preview.token,
      }, { onError: msg => { restoreErr = msg; } });
      if (opSeq !== snapOpSeqRef.current || reqProjectId !== projectIdRef.current) return;
      if (result) {
        setSnapPreview(null);
        setSnapStatus('已无损还原至该恢复点。');
        void refreshGitMeta(reqRoot);
        void refreshSnapshotsSummary();
        toast('项目文件已回滚至所选恢复点');
      } else {
        setSnapStatus(restoreErr || '恢复未完成');
      }
    } catch (err) {
      if (opSeq !== snapOpSeqRef.current || reqProjectId !== projectIdRef.current) return;
      setSnapStatus(formatFriendlyFileError(err).detail);
    } finally {
      if (opSeq === snapOpSeqRef.current) setSnapBusy(false);
    }
  };

  const onResizePointerDown = event => {
    if (expanded) return;
    event.preventDefault();
    resizeCleanupRef.current?.();
    setDragging(true);
    const startX = event.clientX;
    const startW = width;
    const onMove = moveEvent => {
      setRightPaneWidth(startW + (startX - moveEvent.clientX));
    };
    const cleanup = () => {
      setDragging(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null;
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  const renderTreeLevel = (dirPath, depth) => {
    const node = treeCache[dirPath];
    if (!node) return null;
    if (node.loading && !node.entries.length) {
      return (
        <div class="right-tree-note" style={{ paddingLeft: `${12 + depth * 16}px` }}>
          正在读取目录…
        </div>
      );
    }
    if (node.error) {
      return (
        <div class="right-tree-note" style={{ paddingLeft: `${12 + depth * 16}px` }}>
          {node.error}
        </div>
      );
    }
    if (!node.entries.length) {
      return (
        <div class="right-tree-note" style={{ paddingLeft: `${12 + depth * 16}px` }}>
          空目录
        </div>
      );
    }
    return node.entries.map(entry => {
      if (entry.type === 'blocked') return null;
      const isDir = entry.type === 'directory';
      const isOpenDir = Boolean(expandedDirs[entry.path]);
      const isDim = String(entry.name || '').startsWith('.');
      const extHint = isDir ? '' : fileBadgeOf(entry.name).label.toLowerCase();
      return (
        <div key={entry.path} class="right-tree-branch">
          <button
            type="button"
            class={`right-tree-row${isDir ? ' is-dir' : ' is-file'}${isDim ? ' is-dim' : ''}`}
            data-tree-path={entry.path}
            data-tree-type={entry.type}
            style={{ paddingLeft: `${8 + depth * 16}px` }}
            title={entry.path}
            onClick={() => (isDir ? handleToggleDir(entry) : handleOpenTreeFile(entry))}
          >
            <span class="right-tree-main">
              {isDir ? (
                <>
                  <span class={`right-tree-chev${isOpenDir ? ' is-open' : ''}`} aria-hidden="true">
                    <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
                      <path d="M4.5 2.5L8 6l-3.5 3.5" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                  </span>
                  <svg class="right-tree-ico" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path d="M3.5 7.2A2.2 2.2 0 0 1 5.7 5h3.7l1.8 2h7.1a2.2 2.2 0 0 1 2.2 2.2v7.6a2.2 2.2 0 0 1-2.2 2.2H5.7a2.2 2.2 0 0 1-2.2-2.2V7.2Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
                  </svg>
                </>
              ) : (
                <>
                  <span class="right-tree-chev is-leaf" aria-hidden="true" />
                  <svg class="right-tree-ico" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path d="M7 3.8h7l4.5 4.5V19a1.8 1.8 0 0 1-1.8 1.8H7A1.8 1.8 0 0 1 5.2 19V5.6A1.8 1.8 0 0 1 7 3.8Z" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round" />
                    <path d="M14 4v4.5h4.5" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round" />
                  </svg>
                </>
              )}
              <span class="right-tree-name truncate">{entry.name}</span>
            </span>
            {extHint ? (
              <span class="right-tree-ext mono">{extHint}</span>
            ) : null}
          </button>
          {isDir && isOpenDir ? renderTreeLevel(entry.path, depth + 1) : null}
        </div>
      );
    });
  };

  const svgDataUrl = useMemo(() => {
    if (!previewData || previewData.kind === 'image' || typeof previewData.text !== 'string') return '';
    const extNow = previewData.ext || (activeDynamic?.relativePath ? `.${activeDynamic.relativePath.split('.').pop()?.toLowerCase()}` : '');
    return extNow === '.svg' ? `data:image/svg+xml;base64,${utf8ToBase64(previewData.text)}` : '';
  }, [previewData?.kind, previewData?.ext, previewData?.text, activeDynamic?.relativePath]);

  if (!visible) return null;

  const ext = previewData?.ext || (activeDynamic?.relativePath ? `.${activeDynamic.relativePath.split('.').pop()?.toLowerCase()}` : '');
  const isImage = previewData?.kind === 'image';
  const isSvg = !isImage && ext === '.svg';
  const isHtml = !isImage && ['.html', '.htm'].includes(ext);
  const isHtmlOrSvg = isHtml || isSvg;
  const isMarkdown = !isImage && ['.md', '.markdown'].includes(ext);
  const fileBadge = activeDynamic?.kind === 'file' ? fileBadgeOf(activeDynamic.relativePath || activeDynamic.name) : null;

  const diffGroups = gitMeta?.isRepo
    ? [
        ['已暂存', 'staged', gitMeta.staged ?? []],
        ['未暂存', 'unstaged', gitMeta.unstaged ?? []],
        ['未跟踪', 'untracked', gitMeta.untracked ?? []],
      ].filter(([, , list]) => list.length > 0)
    : [];

  const diffHasStats = Boolean(gitMeta?.isRepo && ((gitMeta.added ?? 0) > 0 || (gitMeta.removed ?? 0) > 0));
  const localHtmlDeliverables = artifacts.filter(a => ['.html', '.htm', '.svg'].includes(a.ext));

  const handleQuickQuoteCurrentPage = () => {
    const pageUrl = isWebTab
      ? (activeDynamic?.url || '')
      : (activeDynamic?.relativePath || activeDynamic?.name || '');
    const title = isWebTab ? (activeDynamic?.label || '') : (activeDynamic?.name || '');
    addComposerQuote(buildFallbackPageQuote({ url: pageUrl, viewport: previewViewport, title }), { focus: true });
    setPickMode(false);
    setPickNotice(null);
    toast('已引用当前页面地址与视口');
  };

  const renderPreviewSubbar = ({ allowCompare, compareDisabledReason }) => (
    <>
      <div class="right-preview-subbar" role="toolbar" aria-label="预览视口、对比与元素指认">
        <div class="right-preview-subbar-group">
          <div class="right-mode-seg" role="group" aria-label="视口宽度">
            <button
              type="button"
              class={`right-mode-btn${previewViewport === 'desktop' ? ' is-active' : ''}`}
              aria-pressed={String(previewViewport === 'desktop')}
              data-viewport-option="desktop"
              onClick={() => setPreviewViewport('desktop')}
            >
              桌面
            </button>
            <button
              type="button"
              class={`right-mode-btn${previewViewport === 'mobile' ? ' is-active' : ''}`}
              aria-pressed={String(previewViewport === 'mobile')}
              data-viewport-option="mobile"
              onClick={() => setPreviewViewport('mobile')}
            >
              手机
            </button>
          </div>

          <div class="right-mode-seg" role="group" aria-label="改动对比视图">
            <button
              type="button"
              class={`right-mode-btn${compareMode === 'before' ? ' is-active' : ''}`}
              aria-pressed={String(compareMode === 'before')}
              data-compare-option="before"
              disabled={!allowCompare}
              title={allowCompare ? '查看修改前基线版本' : compareDisabledReason}
              onClick={() => setCompareMode('before')}
            >
              改前
            </button>
            <button
              type="button"
              class={`right-mode-btn${compareMode === 'after' ? ' is-active' : ''}`}
              aria-pressed={String(compareMode === 'after')}
              data-compare-option="after"
              title="查看当前最新版本"
              onClick={() => setCompareMode('after')}
            >
              改后
            </button>
            <button
              type="button"
              class={`right-mode-btn${compareMode === 'split' ? ' is-active' : ''}`}
              aria-pressed={String(compareMode === 'split')}
              data-compare-option="split"
              disabled={!allowCompare}
              title={allowCompare ? '左右对照改前与改后画面' : compareDisabledReason}
              onClick={() => setCompareMode('split')}
            >
              对照
            </button>
          </div>
        </div>

        <button
          type="button"
          class={`right-preview-pick-btn${pickMode ? ' is-picking' : ''}`}
          data-preview-pick={String(pickMode)}
          aria-pressed={String(pickMode)}
          disabled={activeIsHtml && compareMode === 'before'}
          title={activeIsHtml && compareMode === 'before'
            ? '请先切回「改后」或「对照」视图再指认页面元素'
            : (pickMode ? '点击退出指认态 (Esc)' : '点击画面元素直接引用到输入框')}
          onClick={() => {
            if (pickMode) {
              setPickMode(false);
              setPickNotice(null);
            } else {
              setPickMode(true);
            }
          }}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="8" cy="8" r="4.5" />
            <path d="M8 1.8v2.2M8 12v2.2M1.8 8H4M12 8h2.2" />
          </svg>
          <span>{pickMode ? '指认中' : '指出位置'}</span>
        </button>
      </div>

      {pickNotice ? (
        <div
          class={`right-preview-notice${pickNotice.kind === 'picking' ? ' is-picking' : ' is-cross-origin'}`}
          role="status"
          data-preview-notice={pickNotice.kind}
        >
          <span class="right-preview-notice-text">{pickNotice.text}</span>
          <div class="right-preview-notice-actions">
            {pickNotice.kind === 'cross-origin' ? (
              <button
                type="button"
                class="right-tool-btn is-outlined"
                data-preview-quote-page="true"
                onClick={handleQuickQuoteCurrentPage}
              >
                引用页面与视口
              </button>
            ) : null}
            <button
              type="button"
              class="right-tool-btn"
              onClick={() => {
                setPickMode(false);
                setPickNotice(null);
              }}
            >
              退出
            </button>
          </div>
        </div>
      ) : null}
    </>
  );

  const renderHtmlIframe = ({ isBefore = false }) => {
    const iframeId = isBefore ? 'right-html-before-iframe' : 'right-html-preview-iframe';
    const refProp = isBefore ? undefined : htmlIframeRef;
    const titleText = isBefore
      ? `${activeDynamic.name || 'HTML'}（改前）`
      : (activeDynamic.name || 'HTML 预览');
    if (hasDesktopHtmlPreview) {
      const targetUrl = isBefore ? htmlBeforePreviewUrl : htmlPreviewUrl;
      return targetUrl ? (
        <iframe
          ref={refProp}
          id={iframeId}
          class="right-preview-iframe"
          sandbox="allow-scripts"
          title={titleText}
          src={targetUrl}
        />
      ) : (
        <div class="right-empty-state">
          <p class="field-note">正在准备沙箱预览…</p>
        </div>
      );
    }
    // Browser HTTP preview fallback: keep scripts disabled (no allow-scripts!) so
    // same-origin DOM element picking works safely without relaxing parent CSP.
    return (
      <iframe
        ref={refProp}
        id={iframeId}
        class="right-preview-iframe"
        sandbox="allow-same-origin"
        title={titleText}
        srcdoc={isBefore ? (activeBeforeHtmlText || '') : (previewData.text || '')}
      />
    );
  };

  return (
    <>
      {!expanded ? (
        <div
          id="right-resize-handle"
          class={`resize-v${dragging ? ' dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整右侧面板宽度"
          onPointerDown={onResizePointerDown}
        />
      ) : null}

      <aside
        id="right-pane"
        class={`right-pane${expanded ? ' is-expanded' : ''}${dragging ? ' is-dragging' : ''}`}
        style={expanded ? undefined : { width: `${width}px` }}
        aria-label="右侧多标签工作区"
      >
        {/* 顶部精致多标签栏（所有标签平等可关闭，平时无 ×、悬停或聚焦柔和浮现 ×）+ 四项快速呼出 (+) + 全宽展开 (⤢) + 收起 */}
        <div class="right-pane-head">
          <div ref={tabsScrollRef} class="right-pane-tabs" role="tablist" aria-label="右侧工作区标签">
            {openTabs.map(tabItem => {
              const isAct = activeTab?.id === tabItem.id;
              const isBuiltin = tabItem.kind === 'builtin';
              const builtinId = isBuiltin ? `right-tab-${tabItem.id}` : undefined;
              return (
                <div
                  key={tabItem.id}
                  data-right-tab-wrap={tabItem.id}
                  class={`right-pane-tab-wrap${isAct ? ' is-active' : ''}`}
                >
                  <button
                    id={builtinId}
                    type="button"
                    role="tab"
                    data-right-tab={tabItem.id}
                    aria-selected={String(isAct)}
                    class={`right-pane-tab${isAct ? ' is-active' : ''}`}
                    title={tabItem.relativePath || tabItem.url || tabItem.label}
                    onClick={() => openRightPaneTab(tabItem.id)}
                  >
                    <span class={isBuiltin ? undefined : 'truncate right-tab-label'}>{tabItem.label}</span>
                    {tabItem.id === 'diff' && diffHasStats ? (
                      <span class="right-tab-diff-badge mono">
                        <span class="tone-add">{`+${gitMeta.added ?? 0}`}</span>
                        {' '}
                        <span class="tone-del">{`-${gitMeta.removed ?? 0}`}</span>
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    class="right-tab-close"
                    data-close-tab={tabItem.id}
                    aria-label={`关闭标签 ${tabItem.label}`}
                    title="关闭标签"
                    onClick={e => {
                      e.stopPropagation();
                      handleCloseRightTab(tabItem);
                    }}
                  >
                    <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                      <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
                    </svg>
                  </button>
                </div>
              );
            })}
          </div>

          <div ref={plusWrapRef} class="right-pane-head-tools">
            <button
              ref={plusBtnRef}
              id="right-plus-btn"
              type="button"
              class={`ghost-icon-btn right-head-tool-btn right-tip-down${plusMenuOpen ? ' is-active' : ''}`}
              aria-label="新建或打开面板标签"
              aria-haspopup="menu"
              aria-expanded={String(plusMenuOpen)}
              data-tip="新建或打开面板标签"
              title="新建或打开面板标签"
              onClick={e => {
                e.stopPropagation();
                setPlusMenuOpen(v => !v);
              }}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
                <path d="M8 3.2v9.6M3.2 8h9.6" />
              </svg>
            </button>
            <button
              id="right-expand-toggle"
              type="button"
              class={`ghost-icon-btn right-head-tool-btn right-tip-down${expanded ? ' is-active' : ''}`}
              aria-label={expanded ? '还原分屏视图' : '全宽展开右侧面板'}
              data-tip={expanded ? '还原分屏' : '全宽展开'}
              title={expanded ? '还原分屏' : '全宽展开'}
              onClick={() => {
                setPlusMenuOpen(false);
                toggleRightPaneExpanded();
              }}
            >
              {expanded ? (
                <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M6.5 2.5v4h-4M9.5 13.5v-4h4M2.5 2.5l4 4M13.5 13.5l-4-4" />
                </svg>
              ) : (
                <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M10 2.5h3.5V6M6 13.5H2.5V10M13.5 2.5l-4.2 4.2M2.5 13.5l4.2-4.2" />
                </svg>
              )}
            </button>
            <button
              id="right-pane-close"
              type="button"
              class="ghost-icon-btn right-head-tool-btn right-tip-down"
              aria-label="关闭右侧面板"
              data-tip="收起右侧工作区 (Esc)"
              title="收起右侧工作区 (Esc)"
              onClick={() => {
                setPlusMenuOpen(false);
                closeRightPaneManually();
              }}
            >
              <Icon id="i-close" />
            </button>

            {plusMenuOpen ? (
              <div id="right-plus-menu" class="right-plus-menu" role="menu" aria-label="快速打开面板标签">
                {[
                  { id: 'explorer', label: '文件资源管理器' },
                  { id: 'diff', label: '改动审阅' },
                  { id: 'snapshots', label: '恢复点' },
                  { id: 'web', label: '本地网页预览' },
                ].map(item => {
                  const isOpenItem = item.id === 'web'
                    ? openTabs.some(t => t.kind === 'web')
                    : openTabs.some(t => t.id === item.id);
                  return (
                    <button
                      key={item.id}
                      id={`right-plus-${item.id}`}
                      type="button"
                      role="menuitem"
                      data-plus-item={item.id}
                      class={`right-plus-item${isOpenItem ? ' is-open' : ''}`}
                      onClick={() => {
                        setPlusMenuOpen(false);
                        if (item.id === 'web') openRightPaneWebTab('');
                        else openRightPaneTab(item.id);
                      }}
                    >
                      <span class="right-plus-item-label">{item.label}</span>
                      <span class="right-plus-dot" aria-hidden="true" title={isOpenItem ? '已打开' : undefined} />
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>

        {/* 内容主体 */}
        <div class="right-pane-body">
          {/* 1. 文件资源管理器（无锁只读真实项目文件树） */}
          {isExplorer ? (
            <div id="right-explorer-view" class="right-explorer-wrap">
              <div class="right-toolbar">
                <span class="right-toolbar-title truncate" title={root}>{projectName}</span>
                <div class="right-toolbar-actions">
                  <button
                    id="right-explorer-refresh"
                    type="button"
                    class="ghost-icon-btn right-head-tool-btn right-tip-down"
                    aria-label="刷新文件树"
                    data-tip="刷新文件树"
                    title="刷新文件树"
                    onClick={() => void loadDirectory('')}
                  >
                    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M20 11a8 8 0 1 0 2 5.3M20 4v7h-7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                  </button>
                  {root ? (
                    <button
                      id="right-explorer-open-dir"
                      type="button"
                      class="ghost-icon-btn right-head-tool-btn right-tip-down"
                      aria-label="在资源管理器中打开"
                      data-tip="在资源管理器中打开"
                      title="在资源管理器中打开"
                      onClick={() => void openProjectInApp('explorer', root)}
                    >
                      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
                        <path d="M14 5h5v5M10 14L19 5M19 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
                      </svg>
                    </button>
                  ) : null}
                </div>
              </div>

              <div class="right-tree-scroll" role="tree" aria-label="项目文件树">
                {!root ? (
                  <p class="field-note right-empty-note">当前尚未挂载项目目录。</p>
                ) : (
                  renderTreeLevel('', 0)
                )}
              </div>
            </div>
          ) : null}

          {/* 2. 动态文件预览标签（代码行号高亮 / Markdown 阅读·源码 / 图片 / HTML·SVG / 友好缺失空态） */}
          {isFileTab && activeDynamic ? (
            <div id="right-file-view" class="right-file-wrap">
              <div class="right-toolbar">
                <div class="right-toolbar-left min-w-0">
                  {fileBadge ? (
                    <span class={`right-ext-badge tone-${fileBadge.tone} mono`}>{fileBadge.label}</span>
                  ) : null}
                  <span class="mono truncate right-toolbar-path" title={activeDynamic.relativePath || activeDynamic.path}>
                    {activeDynamic.relativePath || activeDynamic.name}
                  </span>
                  {previewData?.bytes != null && !previewData?.missing ? (
                    <span class="right-file-size mono">{formatByteSize(previewData.bytes)}</span>
                  ) : null}
                </div>

                <div class="right-toolbar-actions">
                  {!previewError && (isHtmlOrSvg || isMarkdown) ? (
                    <div class="right-mode-seg" role="group" aria-label="视图切换">
                      <button
                        type="button"
                        class={`right-mode-btn${previewMode === 'render' ? ' is-active' : ''}`}
                        onClick={() => setPreviewMode('render')}
                      >
                        {isMarkdown ? '阅读' : '预览'}
                      </button>
                      <button
                        type="button"
                        class={`right-mode-btn${previewMode === 'source' ? ' is-active' : ''}`}
                        onClick={() => setPreviewMode('source')}
                      >
                        源码
                      </button>
                    </div>
                  ) : null}
                  {!previewError && !isImage && typeof previewData?.text === 'string' ? (
                    <button type="button" class="right-tool-btn" onClick={() => void handleCopyPreviewSource()}>
                      复制
                    </button>
                  ) : null}
                  {!previewError && previewData?.absolutePath ? (
                    <button
                      type="button"
                      class="right-tool-btn is-outlined"
                      onClick={() => void handleOpenPreviewInVSCode()}
                    >
                      VS Code 打开
                    </button>
                  ) : null}
                  {!previewError && previewData?.absolutePath && (isMarkdown || isImage) ? (
                    <button
                      type="button"
                      class="right-tool-btn"
                      onClick={() => void handleOpenPreviewExternal()}
                    >
                      外开
                    </button>
                  ) : null}
                </div>
              </div>

              {previewLoading ? (
                <div class="right-empty-state">
                  <p class="field-note">正在读取文件…</p>
                </div>
              ) : previewError ? (
                <div id="right-missing-card" class="right-missing-card" role="status">
                  <div class="right-missing-icon" aria-hidden="true">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
                      <path d="M14 3v5h5M9.5 13.5l5 5M14.5 13.5l-5 5" />
                    </svg>
                  </div>
                  <div class="right-missing-title">{previewError.title}</div>
                  <div class="right-missing-desc">
                    <span class="mono">{activeDynamic.relativePath || activeDynamic.name}</span>
                    <span>{` — ${previewError.detail}`}</span>
                  </div>
                  <div class="right-missing-actions">
                    <button
                      type="button"
                      class="right-tool-btn is-outlined"
                      onClick={() => void handleOpenMissingParent()}
                    >
                      打开所在目录
                    </button>
                    {!previewError.missing ? (
                      <button
                        type="button"
                        class="right-tool-btn"
                        onClick={() => setPreviewRefreshSeq(n => n + 1)}
                      >
                        重试
                      </button>
                    ) : null}
                    <button
                      type="button"
                      class="right-tool-btn is-soft"
                      onClick={() => handleCloseRightTab(activeDynamic)}
                    >
                      关闭标签
                    </button>
                  </div>
                </div>
              ) : previewData ? (
                isImage ? (
                  <div class="right-image-stage">
                    <img
                      class="right-preview-image"
                      src={previewData.dataUrl}
                      alt={activeDynamic.name || '图片预览'}
                    />
                  </div>
                ) : isSvg && previewMode === 'render' ? (
                  <div class="right-image-stage">
                    <img
                      id="right-svg-preview-img"
                      class="right-preview-image"
                      src={svgDataUrl}
                      alt={activeDynamic.name || 'SVG 预览'}
                    />
                  </div>
                ) : isHtml && previewMode === 'render' ? (
                  <>
                    {renderPreviewSubbar({
                      allowCompare: Boolean(activeBeforeHtmlText),
                      compareDisabledReason: '尚无改前版本记录，文件发生更新后自动启用对比',
                    })}
                    <div
                      class="right-preview-stage"
                      data-preview-viewport={previewViewport}
                      data-preview-compare={compareMode}
                    >
                      {compareMode === 'split' && activeBeforeHtmlText ? (
                        <div class="right-preview-split">
                          <div class="right-preview-split-col">
                            <div class="right-preview-split-head">
                              <span>改前</span>
                              <span class="mono">{previewViewport === 'mobile' ? '390px' : '桌面'}</span>
                            </div>
                            <div class="right-preview-split-body">
                              <div class="right-preview-device-frame">
                                <div class="right-preview-frame-wrap">
                                  {renderHtmlIframe({ isBefore: true })}
                                </div>
                              </div>
                            </div>
                          </div>
                          <div class="right-preview-split-col">
                            <div class="right-preview-split-head">
                              <span>改后</span>
                              <span class="mono">{previewViewport === 'mobile' ? '390px' : '桌面'}</span>
                            </div>
                            <div class="right-preview-split-body">
                              <div class="right-preview-device-frame">
                                <div class="right-preview-frame-wrap">
                                  {renderHtmlIframe({ isBefore: false })}
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <div class="right-preview-device-frame">
                          <div class="right-preview-frame-wrap">
                            {renderHtmlIframe({ isBefore: compareMode === 'before' && Boolean(activeBeforeHtmlText) })}
                          </div>
                        </div>
                      )}
                    </div>
                  </>
                ) : isMarkdown && previewMode === 'render' ? (
                  <div
                    ref={mdContainerRef}
                    class="right-preview-markdown markdown-body"
                    dangerouslySetInnerHTML={{ __html: renderMarkdown(previewData.text) }}
                  />
                ) : (
                  <div class="right-code-scroll">
                    <CodeViewer
                      text={previewData.text}
                      ext={ext}
                      filePath={activeDynamic.relativePath || activeDynamic.name || ''}
                    />
                  </div>
                )
              ) : null}
            </div>
          ) : null}

          {/* 3. 轻量本地网页预览标签（仅限 127.0.0.1 / localhost 沙箱 iframe） */}
          {isWebTab && activeDynamic ? (
            <div id="right-web-view" class="right-web-wrap">
              <form class="right-web-bar" onSubmit={handleWebSubmit}>
                <button
                  type="button"
                  class="ghost-icon-btn right-head-tool-btn"
                  aria-label="刷新本地预览"
                  title="刷新"
                  disabled={!activeDynamic.url}
                  onClick={() => setWebFrameKey(k => k + 1)}
                >
                  <Icon id="i-refresh" />
                </button>
                <input
                  id="right-web-url-input"
                  type="text"
                  class="right-web-input mono"
                  placeholder="输入本机地址，如 http://127.0.0.1:5173"
                  aria-label="本地网页预览地址"
                  autocomplete="off"
                  value={webInput}
                  onInput={e => {
                    setWebInput(e.currentTarget.value);
                    if (webError) setWebError('');
                  }}
                />
                <button id="right-web-go" type="submit" class="right-tool-btn is-outlined">
                  加载
                </button>
                <button
                  type="button"
                  class="right-tool-btn"
                  disabled={!activeDynamic.url}
                  onClick={() => {
                    if (activeDynamic.url) void getBridge()?.openExternal?.(activeDynamic.url);
                  }}
                >
                  系统浏览器打开
                </button>
              </form>

              {webError ? (
                <div id="right-web-error" class="right-web-alert" role="alert">
                  {webError}
                </div>
              ) : null}

              {activeDynamic.url ? (
                <>
                  {renderPreviewSubbar({
                    allowCompare: false,
                    compareDisabledReason: '本地开发服务实时展示当前版本；改前/改后对比请预览项目 HTML 文件或在改动审阅查看差异',
                  })}
                  <div
                    class="right-preview-stage"
                    data-preview-viewport={previewViewport}
                    data-preview-compare="after"
                  >
                    <div class="right-preview-device-frame">
                      <div class="right-preview-frame-wrap right-web-frame-wrap">
                        <iframe
                          ref={webIframeRef}
                          key={`${activeDynamic.id}:${webFrameKey}`}
                          id="right-web-iframe"
                          class="right-preview-iframe"
                          sandbox="allow-scripts allow-forms allow-same-origin"
                          title={`本地网页预览 ${activeDynamic.url}`}
                          src={activeDynamic.url}
                        />
                      </div>
                    </div>
                  </div>
                </>
              ) : (
                <div class="right-web-empty">
                  <div class="right-web-guide-card">
                    <span class="right-web-pill mono">轻量沙箱预览 · 仅本机回环地址</span>
                    <div class="right-web-guide-title">预览本地开发服务或前端作品</div>
                    <p class="right-web-guide-desc">
                      支持本机开发地址（如 <code class="mono">http://127.0.0.1:5173</code> 或 <code class="mono">http://localhost:3000</code>），严禁访问外网且零常驻重型浏览器进程。
                    </p>
                    {localHtmlDeliverables.length > 0 ? (
                      <div class="right-web-quick-files">
                        <span class="muted small">本会话 HTML / SVG 作品：</span>
                        {localHtmlDeliverables.slice(0, 4).map(file => (
                          <button
                            key={file.path}
                            type="button"
                            class="right-tool-btn is-outlined"
                            onClick={() => upsertRightPaneFileTab(file, { activate: true, openPane: true })}
                          >
                            {file.name}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>
              )}
            </div>
          ) : null}

          {/* 4. 改动审阅（Diff） */}
          {isDiff ? (
            <div id="right-diff-view" class="right-diff-wrap">
              <WorktreeReview state={state} root={root} Diff={UnifiedDiffMount}>
                <div class="right-toolbar">
                  <span class="mono truncate right-toolbar-path" title={root}>
                    {`${projectName}${gitMeta?.isRepo && gitMeta.branch ? ` · ${gitMeta.branch}` : ''}`}
                  </span>
                  <div class="right-toolbar-actions">
                    {gitMeta?.isRepo ? (
                      <span class="mono">
                        <span class="tone-add">{`+${gitMeta.added ?? 0}`}</span>{' '}
                        <span class="tone-del">{`-${gitMeta.removed ?? 0}`}</span>
                      </span>
                    ) : null}
                    <button
                      type="button"
                      class="ghost-icon-btn"
                      title="刷新 Git 改动"
                      aria-label="刷新 Git 改动"
                      onClick={() => void refreshGitMeta(root)}
                    >
                      <Icon id="i-refresh" />
                    </button>
                  </div>
                </div>

                <div class="right-diff-scroll">
                  {gitMeta && !gitMeta.isRepo ? (
                    <p class="field-note right-empty-note">{gitMeta.reason || '当前目录不是独立 Git 仓库。'}</p>
                  ) : null}
                  {gitMeta?.isRepo && !diffGroups.length ? (
                    <p class="field-note right-empty-note">工作区干净，暂无未提交改动。</p>
                  ) : null}

                  {diffGroups.map(([label, area, list]) => (
                    <div key={area} class="diff-drawer-group">
                      <h3>{`${label}（${list.length}）`}</h3>
                      <ul class="diff-drawer-list">
                        {list.map(entry => {
                          const isSel = selectedDiff?.path === entry.path && selectedDiff?.area === area;
                          return (
                            <li key={`${area}:${entry.path}`}>
                              <button
                                type="button"
                                class={`diff-drawer-file${isSel ? ' selected' : ''}`}
                                onClick={() => void loadFileDiff(entry, area)}
                              >
                                <span class="diff-drawer-status">{entry.status || (area === 'untracked' ? '?' : 'M')}</span>
                                <span class="diff-drawer-path" title={entry.path}>{entry.path}</span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ))}

                  {selectedDiff ? (
                    <div class="diff-drawer-preview">
                      <div class="diff-drawer-preview-head">
                        <strong class="mono truncate" title={selectedDiff.path}>{selectedDiff.path}</strong>
                        <div class="diff-drawer-preview-actions">
                          <button
                            type="button"
                            class="right-tool-btn"
                            data-quote-diff-file={selectedDiff.path}
                            title="将此改动文件作为引用加入输入框"
                            onClick={() => addComposerQuote({
                              kind: 'file',
                              file: selectedDiff.path,
                              summary: selectedDiff.path,
                            }, { focus: true })}
                          >
                            引用整文件
                          </button>
                          <button
                            type="button"
                            class="right-tool-btn"
                            onClick={() => {
                              const abs = root ? `${root.replace(/[\\/]+$/, '')}/${selectedDiff.path}` : selectedDiff.path;
                              upsertRightPaneFileTab({
                                path: abs,
                                relativePath: selectedDiff.path,
                                name: selectedDiff.path.split('/').pop(),
                              }, { activate: true, openPane: true });
                            }}
                          >
                            查看完整文件
                          </button>
                        </div>
                      </div>
                      {!diffLoading ? (
                        <UnifiedDiffMount
                          diffText={diffText}
                          cacheKey={`${selectedDiff.area}:${selectedDiff.path}`}
                          filePath={selectedDiff.path}
                        />
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </WorktreeReview>
            </div>
          ) : null}

          {/* 5. 恢复点 */}
          {isSnapshots ? (
            <div id="right-snapshots-view" class="right-snapshots-wrap">
              <div class="right-toolbar">
                <span class="truncate right-toolbar-title">{`${projectName} · 恢复点`}</span>
                <button
                  type="button"
                  class="ghost-icon-btn"
                  title="刷新恢复点"
                  aria-label="刷新恢复点"
                  onClick={() => void refreshSnapshotsSummary()}
                >
                  <Icon id="i-refresh" />
                </button>
              </div>

              <div class="right-snapshots-scroll">
                {snapStatus ? <p class="field-note">{snapStatus}</p> : null}
                {snapshotsSummary.error ? <p class="field-note">{snapshotsSummary.error}</p> : null}
                {snapshotsSummary.loading ? <p class="field-note">正在读取恢复点…</p> : null}

                {snapPreview ? (
                  <div class="right-snapshot-card">
                    <div class="right-snapshot-head">
                      <strong>确认回滚影响</strong>
                      <button type="button" class="ghost-text-btn" onClick={() => setSnapPreview(null)}>返回</button>
                    </div>
                    <p class="field-note">
                      {`覆盖 ${snapPreview.overwrite?.length ?? 0} 个 · 重建 ${snapPreview.recreate?.length ?? 0} 个 · 移除 ${snapPreview.remove?.length ?? 0} 个文件`}
                    </p>
                    <div class="right-snapshot-actions">
                      <button
                        type="button"
                        class="button small primary"
                        disabled={snapBusy}
                        onClick={() => void handleRestoreSnapshot()}
                      >
                        确认回滚
                      </button>
                    </div>
                  </div>
                ) : null}

                {!snapshotsSummary.loading && !snapshotsSummary.snapshots.length ? (
                  <p class="field-note right-empty-note">当前项目暂无可用恢复点。下次发消息前会自动保存。</p>
                ) : null}

                {(snapshotsSummary.snapshots ?? []).map(snap => {
                  const dt = snap.createdAt ? new Date(snap.createdAt) : null;
                  const timeText = dt && !Number.isNaN(dt.getTime())
                    ? `${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`
                    : snap.id;
                  const labelText = snap.task?.label || snap.label || '';
                  const count = snap.files ?? snap.fileCount;
                  return (
                    <div key={snap.id} class="right-snapshot-card">
                      <div class="right-snapshot-head">
                        <span class="truncate">{`${timeText}${labelText ? ` · ${labelText}` : ''}`}</span>
                        <button
                          type="button"
                          class="ghost-text-btn"
                          disabled={snapBusy}
                          onClick={() => void handlePreviewSnapshot(snap)}
                        >
                          回滚
                        </button>
                      </div>
                      {count != null ? (
                        <div class="muted small">{`已记录 ${count} 个文件快照`}</div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </aside>
    </>
  );
}
