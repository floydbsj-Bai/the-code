/**
 * Workspace domain store: projects catalog, current project, zero-maintenance
 * project continuation summary (`projectResumeSummarySignal`), right pane tabs/
 * diff/files/preview, bottom terminal, snapshots, and worktree review signals.
 *
 * Isolation guarantee: streaming deltas in `session-store.js` never bump
 * `workspaceVersionSignal`.
 */
import { signal } from '@preact/signals';

/**
 * @typedef {object} ProjectSummary
 * @property {string} id
 * @property {string} name
 * @property {string} path
 * @property {boolean} [pathValid]
 * @property {boolean} [isCurrent]
 * @property {boolean} [pinned]
 * @property {object} [worktree]
 */

/**
 * @typedef {object} ProjectResumeCommit
 * @property {string} hash
 * @property {string} subject
 * @property {string} relativeTime
 */

/**
 * @typedef {object} ProjectResumeSummary
 * @property {string} projectId
 * @property {string} projectName
 * @property {string | null} branch
 * @property {ProjectResumeCommit | null} latestCommit
 * @property {number} dirtyCount
 * @property {string} stateSnippet
 * @property {string} nextStep
 * @property {string} updatedAt
 */

/**
 * @typedef {object} ProjectResumeSummaryState
 * @property {string | null} projectId
 * @property {boolean} loading
 * @property {ProjectResumeSummary | null} summary
 * @property {string} error
 */

/**
 * @typedef {object} RightPaneTab
 * @property {string} id
 * @property {'builtin' | 'file' | 'web'} kind
 * @property {string} label
 * @property {string} [name]
 * @property {string} [path]
 * @property {string} [relativePath]
 * @property {number | null} [line]
 * @property {string} [url]
 */

/**
 * @typedef {object} GitMetaSnapshot
 * @property {boolean} isRepo
 * @property {string | null} branch
 * @property {string} root
 * @property {Array<object>} staged
 * @property {Array<object>} unstaged
 * @property {Array<object>} untracked
 * @property {number} added
 * @property {number} removed
 * @property {number} dirtyCount
 * @property {boolean} [truncated]
 * @property {string} [reason]
 */

/**
 * @typedef {object} SnapshotsSummaryState
 * @property {string | null} projectId
 * @property {number} count
 * @property {Array<object>} snapshots
 * @property {boolean} loading
 * @property {string} error
 */

/**
 * @typedef {object} SnapshotsDialogState
 * @property {boolean} open
 * @property {string} context
 * @property {string} limits
 * @property {string} status
 * @property {Array<object>} snapshots
 * @property {string | null} projectId
 * @property {object | null} preview
 * @property {boolean} pending
 */

const METHOD_PROJECT_RESUME_SUMMARY = 'projectResumeSummary';

function readNumberPref(key, fallback, min, max) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback;
    const raw = Number(window.localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= min && raw <= max) return Math.round(raw);
  } catch { /* ignore storage failure */ }
  return fallback;
}

function writeStoragePref(key, value) {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, String(value));
    }
  } catch { /* ignore storage failure */ }
}

export const RIGHT_PANE_BUILTIN_TABS = Object.freeze({
  explorer: Object.freeze({ id: 'explorer', kind: 'builtin', label: '文件资源管理器' }),
  diff: Object.freeze({ id: 'diff', kind: 'builtin', label: '改动审阅' }),
  snapshots: Object.freeze({ id: 'snapshots', kind: 'builtin', label: '恢复点' }),
});

/**
 * Create the default set of right-pane tabs.
 * @returns {RightPaneTab[]}
 */
export function createDefaultRightPaneTabs() {
  return [
    { ...RIGHT_PANE_BUILTIN_TABS.explorer },
    { ...RIGHT_PANE_BUILTIN_TABS.diff },
    { ...RIGHT_PANE_BUILTIN_TABS.snapshots },
  ];
}

// --- Workspace Domain Signals ---
/** @type {import('@preact/signals').Signal<number>} */
export const workspaceVersionSignal = signal(0);
/** @type {import('@preact/signals').Signal<ProjectSummary[]>} */
export const projectsSignal = signal([]);
/** @type {import('@preact/signals').Signal<ProjectSummary | null>} */
export const currentProjectSignal = signal(null);
/** @type {import('@preact/signals').Signal<string | null>} */
export const projectFocusSignal = signal(null);
/** @type {import('@preact/signals').Signal<ProjectResumeSummaryState>} */
export const projectResumeSummarySignal = signal({
  projectId: null,
  loading: false,
  summary: null,
  error: '',
});
/** @type {import('@preact/signals').Signal<{ open: boolean, mode: string, project: ProjectSummary | null }>} */
export const projectModalSignal = signal({ open: false, mode: 'create', project: null });
/** @type {import('@preact/signals').Signal<boolean>} */
export const monitorOpenSignal = signal(false);
/** @type {import('@preact/signals').Signal<boolean>} */
export const monitorPinnedSignal = signal(false);
/** @type {import('@preact/signals').Signal<boolean>} */
export const terminalOpenSignal = signal(false);
/** @type {import('@preact/signals').Signal<number>} */
export const terminalHeightSignal = signal(readNumberPref('thecode.terminalHeight', 180, 110, 520));
/** @type {import('@preact/signals').Signal<boolean>} */
export const rightPaneOpenSignal = signal(false);
/** @type {import('@preact/signals').Signal<string | null>} */
export const rightPaneTabSignal = signal('explorer');
/** @type {import('@preact/signals').Signal<string | null>} */
export const rightPaneActiveTabSignal = signal('explorer');
/** @type {import('@preact/signals').Signal<RightPaneTab[]>} */
export const rightPaneTabsSignal = signal(createDefaultRightPaneTabs());
/** @type {import('@preact/signals').Signal<boolean>} */
export const rightPaneExpandedSignal = signal(false);
/** @type {import('@preact/signals').Signal<string | null>} */
export const rightPaneDiffFocusSignal = signal(null);
/** @type {import('@preact/signals').Signal<number>} */
export const rightPaneWidthSignal = signal(readNumberPref('thecode.rightPaneWidth', 440, 280, 920));
/** @type {import('@preact/signals').Signal<boolean>} */
export const rightPaneDismissedSignal = signal(false);
/** @type {import('@preact/signals').Signal<boolean>} */
export const rightPaneBadgeSignal = signal(false);
/** @type {import('@preact/signals').Signal<RightPaneTab | null>} */
export const rightPanePreviewFileSignal = signal(null);
/** @type {import('@preact/signals').Signal<boolean>} */
export const renamingHeaderSignal = signal(false);
/** @type {import('@preact/signals').Signal<number>} */
export const folderMenuToggleTickSignal = signal(0);
/** @type {import('@preact/signals').Signal<GitMetaSnapshot | null>} */
export const gitMetaSignal = signal(null);
/** @type {import('@preact/signals').Signal<SnapshotsSummaryState>} */
export const snapshotsSummarySignal = signal({ projectId: null, count: 0, snapshots: [], loading: false, error: '' });
/** @type {import('@preact/signals').Signal<SnapshotsDialogState>} */
export const snapshotsDialogSignal = signal({
  open: false,
  context: '',
  limits: '',
  status: '',
  snapshots: [],
  projectId: null,
  preview: null,
  pending: false,
});

// --- Workspace Registries ---
/** @type {Map<string, string>} */
export const projectRenameDrafts = new Map();
/** @type {Set<string>} */
export const projectRemovalsInFlight = new Set();

let webTabSeq = 1;
let resumeSummaryRequestSeq = 0;
let lastWorkspaceSignature = '';

/**
 * Increment the workspace domain version signal.
 * @returns {number}
 */
export function bumpWorkspaceVersion() {
  workspaceVersionSignal.value += 1;
  return workspaceVersionSignal.value;
}

/**
 * Extract the display folder name from a filesystem path.
 * @param {string | null | undefined} p
 * @returns {string | null}
 */
export const projectNameOf = p => (p ? p.split(/[\\/]/).filter(Boolean).at(-1) ?? null : null);

/**
 * Trigger the folder quick-switcher menu.
 */
export function openFolderMenu() {
  folderMenuToggleTickSignal.value += 1;
}

/**
 * Toggle or explicitly open/close the bottom terminal pane.
 * @param {boolean} [force]
 */
export function toggleTerminalPane(force) {
  const next = typeof force === 'boolean' ? force : !terminalOpenSignal.value;
  terminalOpenSignal.value = next;
  bumpWorkspaceVersion();
}

/**
 * Persist and clamp the bottom terminal pane height.
 * @param {number} height
 */
export function setTerminalHeight(height) {
  const clamped = Math.max(110, Math.min(520, Math.round(height)));
  terminalHeightSignal.value = clamped;
  writeStoragePref('thecode.terminalHeight', clamped);
}

/**
 * Persist and clamp the right pane width.
 * @param {number} width
 */
export function setRightPaneWidth(width) {
  const clamped = Math.max(280, Math.min(920, Math.round(width)));
  rightPaneWidthSignal.value = clamped;
  writeStoragePref('thecode.rightPaneWidth', clamped);
}

/**
 * Toggle or force right pane expanded mode.
 * @param {boolean} [force]
 */
export function toggleRightPaneExpanded(force) {
  rightPaneExpandedSignal.value = typeof force === 'boolean' ? force : !rightPaneExpandedSignal.value;
  bumpWorkspaceVersion();
}

/**
 * Close the right pane explicitly and mark it user-dismissed.
 */
export function closeRightPaneManually() {
  rightPaneOpenSignal.value = false;
  rightPaneExpandedSignal.value = false;
  rightPaneDismissedSignal.value = true;
  bumpWorkspaceVersion();
}

/**
 * Open the project creation / repoint modal.
 * @param {string} [mode]
 * @param {ProjectSummary | null} [project]
 */
export function openProjectModal(mode = 'create', project = null) {
  projectModalSignal.value = { open: true, mode, project };
}

/**
 * Close the project modal.
 */
export function closeProjectModal() {
  projectModalSignal.value = { open: false, mode: 'create', project: null };
}

/**
 * Normalize a file reference into a dynamic right-pane file tab entry.
 * @param {{ path?: string, relativePath?: string, name?: string, line?: number | null } | null | undefined} file
 * @returns {RightPaneTab | null}
 */
export function normalizeDynamicFileTab(file) {
  if (!file) return null;
  const rawPath = String(file.relativePath || file.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rawPath) return null;
  const name = file.name || rawPath.split('/').filter(Boolean).pop() || rawPath;
  const id = `file:${rawPath.toLowerCase()}`;
  return {
    id,
    kind: 'file',
    label: name,
    name,
    path: String(file.path || rawPath).replace(/\\/g, '/'),
    relativePath: String(file.relativePath || rawPath).replace(/\\/g, '/'),
    line: file.line ?? null,
  };
}

/**
 * Append a dynamic tab while capping the maximum number of dynamic tabs.
 * @param {RightPaneTab[]} current
 * @param {RightPaneTab} entry
 * @param {{ maxDynamic?: number, unregisterHtmlPreview?: (params: object) => any }} [options]
 * @returns {RightPaneTab[]}
 */
export function appendCappedDynamicTab(current, entry, { maxDynamic = 12, unregisterHtmlPreview } = {}) {
  const dynamicCount = current.filter(t => t.kind !== 'builtin').length;
  if (dynamicCount < maxDynamic) return [...current, entry];
  let dropped = false;
  const trimmed = current.filter(t => {
    if (!dropped && t.kind !== 'builtin') {
      dropped = true;
      if (t.kind === 'file') void unregisterHtmlPreview?.({ tabId: t.id })?.catch?.(() => {});
      return false;
    }
    return true;
  });
  return [...trimmed, entry];
}

/**
 * Synchronize active tab id, tab kind, and preview file signal.
 * @param {RightPaneTab | null} tab
 */
export function syncRightPaneTabKind(tab) {
  if (!tab) {
    rightPaneActiveTabSignal.value = null;
    rightPaneTabSignal.value = null;
    rightPanePreviewFileSignal.value = null;
    return;
  }
  rightPaneActiveTabSignal.value = tab.id;
  if (tab.kind === 'builtin') {
    rightPaneTabSignal.value = tab.id;
    rightPanePreviewFileSignal.value = null;
  } else if (tab.kind === 'web') {
    rightPaneTabSignal.value = 'web';
    rightPanePreviewFileSignal.value = null;
  } else {
    rightPaneTabSignal.value = 'preview';
    rightPanePreviewFileSignal.value = tab;
  }
}

/**
 * Insert or update a file preview tab in the right pane.
 * @param {{ path?: string, relativePath?: string, name?: string, line?: number | null }} file
 * @param {{ activate?: boolean, openPane?: boolean, unregisterHtmlPreview?: (params: object) => any }} [options]
 * @returns {RightPaneTab | null}
 */
export function upsertRightPaneFileTab(file, { activate = true, openPane = true, unregisterHtmlPreview } = {}) {
  const entry = normalizeDynamicFileTab(file);
  if (!entry) return null;
  const current = rightPaneTabsSignal.value;
  const idx = current.findIndex(t => t.id === entry.id);
  const next = idx >= 0
    ? current.map((t, i) => (i === idx ? { ...t, ...entry } : t))
    : appendCappedDynamicTab(current, entry, { unregisterHtmlPreview });
  rightPaneTabsSignal.value = next;
  rightPanePreviewFileSignal.value = entry;
  if (activate) {
    rightPaneActiveTabSignal.value = entry.id;
    rightPaneTabSignal.value = 'preview';
  }
  if (openPane) {
    rightPaneOpenSignal.value = true;
    rightPaneDismissedSignal.value = false;
    rightPaneBadgeSignal.value = false;
    if (monitorPinnedSignal.value) monitorPinnedSignal.value = false;
    monitorOpenSignal.value = false;
  }
  bumpWorkspaceVersion();
  return entry;
}

/**
 * Open or focus a local loopback web preview tab in the right pane.
 * @param {string} [initialUrl]
 * @param {{ unregisterHtmlPreview?: (params: object) => any }} [options]
 */
export function openRightPaneWebTab(initialUrl = '', { unregisterHtmlPreview } = {}) {
  const urlStr = String(initialUrl || '');
  const existing = urlStr
    ? rightPaneTabsSignal.value.find(t => t.kind === 'web' && t.url === urlStr)
    : rightPaneTabsSignal.value.find(t => t.kind === 'web' && !t.url);
  if (existing) {
    rightPaneActiveTabSignal.value = existing.id;
    rightPaneTabSignal.value = 'web';
  } else {
    const id = `web:${webTabSeq++}`;
    const tab = { id, kind: 'web', label: '本地网页预览', url: urlStr };
    rightPaneTabsSignal.value = appendCappedDynamicTab(rightPaneTabsSignal.value, tab, { unregisterHtmlPreview });
    rightPaneActiveTabSignal.value = id;
    rightPaneTabSignal.value = 'web';
  }
  rightPaneOpenSignal.value = true;
  rightPaneDismissedSignal.value = false;
  rightPaneBadgeSignal.value = false;
  if (monitorPinnedSignal.value) monitorPinnedSignal.value = false;
  monitorOpenSignal.value = false;
  bumpWorkspaceVersion();
}

/**
 * Patch a web preview tab's metadata (e.g. URL or title).
 * @param {string} tabId
 * @param {Partial<RightPaneTab>} patch
 */
export function updateRightPaneWebTab(tabId, patch) {
  rightPaneTabsSignal.value = rightPaneTabsSignal.value.map(t => (t.id === tabId ? { ...t, ...patch } : t));
  bumpWorkspaceVersion();
}

/**
 * Clear all dynamic file preview tabs from the right pane.
 * @param {{ unregisterHtmlPreview?: (params: object) => any }} [options]
 */
export function clearRightPaneFileTabs({ unregisterHtmlPreview } = {}) {
  const current = rightPaneTabsSignal.value;
  if (!current.some(t => t.kind === 'file')) return;
  const next = current.filter(t => t.kind !== 'file');
  rightPaneTabsSignal.value = next;
  rightPanePreviewFileSignal.value = null;
  void unregisterHtmlPreview?.({})?.catch?.(() => {});
  if (String(rightPaneActiveTabSignal.value || '').startsWith('file:')) {
    if (next.length > 0) {
      syncRightPaneTabKind(next[0]);
    } else if (rightPaneOpenSignal.value) {
      const restored = { ...RIGHT_PANE_BUILTIN_TABS.explorer };
      rightPaneTabsSignal.value = [restored];
      syncRightPaneTabKind(restored);
    } else {
      syncRightPaneTabKind(null);
    }
  }
  bumpWorkspaceVersion();
}

/**
 * Fetch the zero-maintenance project continuation summary (`STATE.md` + git metadata)
 * through the preload bridge or host invoke channel.
 * @param {Record<string, any> | null | undefined} bridge
 * @param {string | null} [projectId]
 * @returns {Promise<ProjectResumeSummary | null>}
 */
export async function fetchProjectResumeSummary(bridge, projectId = null) {
  const targetId = projectId ?? currentProjectSignal.value?.id ?? null;
  if (!bridge || !targetId) {
    projectResumeSummarySignal.value = { projectId: targetId, loading: false, summary: null, error: '' };
    return null;
  }
  const stamp = ++resumeSummaryRequestSeq;
  projectResumeSummarySignal.value = {
    ...projectResumeSummarySignal.value,
    projectId: targetId,
    loading: true,
    error: '',
  };
  try {
    const summary = typeof bridge.getProjectResumeSummary === 'function'
      ? await bridge.getProjectResumeSummary(targetId)
      : await bridge.invoke(METHOD_PROJECT_RESUME_SUMMARY, { projectId: targetId });
    if (stamp !== resumeSummaryRequestSeq) return null;
    projectResumeSummarySignal.value = {
      projectId: targetId,
      loading: false,
      summary: summary ?? null,
      error: '',
    };
    bumpWorkspaceVersion();
    return summary ?? null;
  } catch (error) {
    if (stamp !== resumeSummaryRequestSeq) return null;
    projectResumeSummarySignal.value = {
      projectId: targetId,
      loading: false,
      summary: null,
      error: error?.message || '读取项目续接摘要失败',
    };
    bumpWorkspaceVersion();
    return null;
  }
}

/**
 * Synchronize workspace domain signals from an authoritative host state snapshot.
 * @param {Record<string, any> | null | undefined} nextState
 */
export function syncWorkspaceFromHostState(nextState) {
  if (!nextState || typeof nextState !== 'object') return;
  const sig = JSON.stringify([
    nextState.currentProject ?? null,
    nextState.projects ?? [],
    nextState.workspace ?? null,
  ]);
  if (sig !== lastWorkspaceSignature) {
    lastWorkspaceSignature = sig;
    projectsSignal.value = Array.isArray(nextState.projects) ? nextState.projects : [];
    currentProjectSignal.value = nextState.currentProject ?? null;
    workspaceVersionSignal.value += 1;
  }
}

/**
 * Reset workspace domain store state (primarily for tests).
 */
export function resetWorkspaceStore() {
  workspaceVersionSignal.value = 0;
  projectsSignal.value = [];
  currentProjectSignal.value = null;
  projectFocusSignal.value = null;
  projectResumeSummarySignal.value = { projectId: null, loading: false, summary: null, error: '' };
  projectModalSignal.value = { open: false, mode: 'create', project: null };
  monitorOpenSignal.value = false;
  monitorPinnedSignal.value = false;
  terminalOpenSignal.value = false;
  rightPaneOpenSignal.value = false;
  rightPaneTabSignal.value = 'explorer';
  rightPaneActiveTabSignal.value = 'explorer';
  rightPaneTabsSignal.value = createDefaultRightPaneTabs();
  rightPaneExpandedSignal.value = false;
  rightPaneDiffFocusSignal.value = null;
  rightPaneDismissedSignal.value = false;
  rightPaneBadgeSignal.value = false;
  rightPanePreviewFileSignal.value = null;
  renamingHeaderSignal.value = false;
  folderMenuToggleTickSignal.value = 0;
  gitMetaSignal.value = null;
  snapshotsSummarySignal.value = { projectId: null, count: 0, snapshots: [], loading: false, error: '' };
  snapshotsDialogSignal.value = {
    open: false,
    context: '',
    limits: '',
    status: '',
    snapshots: [],
    projectId: null,
    preview: null,
    pending: false,
  };
  projectRenameDrafts.clear();
  projectRemovalsInFlight.clear();
  lastWorkspaceSignature = '';
}
