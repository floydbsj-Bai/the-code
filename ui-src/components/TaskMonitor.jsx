import { useEffect } from 'preact/hooks';
import { Icon } from './Icons.jsx';
import {
  extractThreadArtifacts,
  extractThreadSubtasks,
  extractThreadSummary,
} from '../lib/thread-monitor.js';
import {
  activeItemsSignal,
  activeThreadSignal,
  activeTurnSignal,
  composingNewSignal,
  displayProjectPath,
  gitMetaSignal,
  hostStateSignal,
  monitorOpenSignal,
  monitorPinnedSignal,
  openFolderMenu,
  openRightPaneTab,
  pageSignal,
  projectFocusSignal,
  projectNameOf,
  snapshotsSummarySignal,
  toggleMonitorCard,
  toggleMonitorPin,
} from '../store/app-store.js';

export function TaskMonitor({ pinnedMode = false }) {
  const open = monitorOpenSignal.value;
  const pinned = monitorPinnedSignal.value;
  const page = pageSignal.value;
  const composingNew = composingNewSignal.value;
  const state = hostStateSignal.value;
  const gitMeta = gitMetaSignal.value;
  const snapshotsSummary = snapshotsSummarySignal.value;
  const activeThreadId = activeThreadSignal.value ?? state?.activeThread ?? null;

  const activeThread = !composingNew && activeThreadId
    ? state?.threads?.find(item => item.id === activeThreadId) ?? null
    : null;
  const shouldInspectStream = page === 'conversation' && open && Boolean(activeThread) && (pinnedMode ? pinned : !pinned);
  const rawItems = shouldInspectStream ? activeItemsSignal.value : [];
  const items = shouldInspectStream
    ? (rawItems.length || !state?.items?.length ? rawItems : state.items)
    : [];
  const activeTurn = shouldInspectStream ? activeTurnSignal.value : null;
  const isWelcome = page === 'conversation' && (!activeThread || (!items.length && !activeTurn));
  const visible = shouldInspectStream && !isWelcome;

  useEffect(() => {
    if (!visible || pinnedMode) return;
    const onKey = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        toggleMonitorCard(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [visible, pinnedMode]);

  if (!visible) return null;

  void projectFocusSignal.value;
  const root = displayProjectPath() || state?.settings?.workspacePath || '';
  const projectName = state?.projects?.find(p => p.path === root)?.name ?? projectNameOf(root) ?? '未选择项目';
  const summary = extractThreadSummary(items, activeTurn);
  const artifacts = extractThreadArtifacts(items, root);
  const subtasks = extractThreadSubtasks(items);
  const added = gitMeta?.added ?? 0;
  const removed = gitMeta?.removed ?? 0;
  const branch = gitMeta?.isRepo ? gitMeta.branch : '非 Git 目录';
  const snapshotCount = snapshotsSummary.count ?? 0;

  return (
    <aside
      id={pinnedMode ? 'monitor-pinned' : 'monitor-floating'}
      class={pinnedMode ? 'monitor-panel monitor-pinned' : 'monitor-panel monitor-floating floating-card'}
      aria-label="任务监控"
      onClick={event => event.stopPropagation()}
    >
      <div class="monitor-head">
        <span class="monitor-title">任务监控</span>
        <div class="monitor-head-actions">
          <button
            type="button"
            class={`ghost-icon-btn${pinned ? ' is-active' : ''}`}
            aria-label={pinned ? '取消钉住' : '钉住到右侧'}
            title={pinned ? '取消钉住（恢复悬浮）' : '钉住到右侧'}
            onClick={() => toggleMonitorPin()}
          >
            <Icon id="i-pin" />
          </button>
          <button
            type="button"
            class="ghost-icon-btn"
            aria-label="收起任务监控"
            title="收起 (Esc)"
            onClick={() => toggleMonitorCard(false)}
          >
            <Icon id="i-close" />
          </button>
        </div>
      </div>

      <div class="monitor-body">
        <div class="monitor-stage-card">
          <div class="monitor-stage-head">
            <span class="monitor-stage-label">当前阶段</span>
            {summary.timeLabel ? <span class="monitor-stage-time">{`更新于 ${summary.timeLabel}`}</span> : null}
          </div>
          <p class="monitor-stage-text">{summary.text}</p>
        </div>

        <div class="monitor-group">
          <div class="monitor-group-title">环境与改动</div>

          <button
            type="button"
            class="monitor-row monitor-row-btn"
            onClick={() => openRightPaneTab('diff')}
          >
            <span class="monitor-row-left">
              <Icon id="i-git-branch" />
              <span>未提交</span>
            </span>
            <span class="monitor-row-right mono">
              {gitMeta?.isRepo ? (
                <>
                  <span class="tone-add">{`+${added}`}</span>{' '}
                  <span class="tone-del">{`-${removed}`}</span>
                </>
              ) : (
                <span class="muted">—</span>
              )}
            </span>
          </button>

          <button
            type="button"
            class="monitor-row monitor-row-btn"
            onClick={() => {
              if (!pinned) toggleMonitorCard(false);
              openFolderMenu();
            }}
          >
            <span class="monitor-row-left">
              <Icon id="i-monitor" />
              <span>本地</span>
            </span>
            <span class="monitor-row-right truncate" title={root}>{projectName}</span>
          </button>

          <div class="monitor-row">
            <span class="monitor-row-left">
              <Icon id="i-git-branch" />
              <span>分支</span>
            </span>
            <span class="monitor-row-right mono truncate">{branch}</span>
          </div>

          <button
            type="button"
            class="monitor-row monitor-row-btn"
            onClick={() => openRightPaneTab('snapshots')}
          >
            <span class="monitor-row-left">
              <Icon id="i-refresh" />
              <span>恢复点</span>
            </span>
            <span class="monitor-row-right">
              {snapshotsSummary.loading ? '读取中…' : `${snapshotCount} 个可回滚`}
            </span>
          </button>
        </div>

        {artifacts.length > 0 ? (
          <div class="monitor-group">
            <div class="monitor-group-title">产出</div>
            {artifacts.slice(0, 8).map(file => (
              <button
                key={file.path}
                type="button"
                class="monitor-row monitor-row-btn"
                title={file.path}
                onClick={() => openRightPaneTab('preview', file)}
              >
                <span class="monitor-row-left truncate">
                  <span class="artifact-ext-pill">{file.badge}</span>
                  <span class="truncate">{file.name}</span>
                </span>
                <span class="monitor-row-right muted">预览 ›</span>
              </button>
            ))}
          </div>
        ) : null}

        {subtasks.length > 0 ? (
          <div class="monitor-group monitor-group-divider">
            <div class="monitor-group-title">子任务与来源</div>
            {subtasks.map(row => (
              <div key={row.label} class="monitor-row">
                <span class="muted">{row.label}</span>
                <span class={row.tone === 'success' ? 'tone-add' : row.tone === 'danger' ? 'tone-del' : 'muted'}>
                  {row.value}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </aside>
  );
}
