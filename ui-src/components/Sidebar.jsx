import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { displayCombo } from '@ui/keymap.mjs';
import { copyText } from '@ui/messages.mjs';
import { FrozenIcon, Icon } from './Icons.jsx';
import { ProjectIcon } from './ProjectIcon.jsx';
import { useModalFocus } from '../lib/modal-focus.js';
import {
  $,
  addProject,
  busyMethodSignal,
  busySignal,
  catalogRowsSignal,
  channelOnlineSignal,
  closeOverlay,
  composingNewSignal,
  composerTransitionSignal,
  controlPendingSignal,
  displayProjectPath,
  draftTransitionSignal,
  getBridge,
  go,
  getState,
  hostStateSignal,
  isSettingsShellPage,
  keyBindingsSignal,
  markThreadRead,
  moveThreadToProject,
  newThread,
  openLocalConversation,
  openProjectInApp,
  openProjectModal,
  pageSignal,
  projectFocusSignal,
  pruneNavHistoryThread,
  refreshConversationCatalog,
  removeProjectFromList,
  selectSidebarProject,
  showComposerNotice,
  toast,
  togglePinProject,
  unreadCompletedThreadsSignal,
} from '../store/app-store.js';

function readCollapsedProjects() {
  try {
    const raw = JSON.parse(window.localStorage.getItem('thecode.collapsedProjects') || '[]');
    return Array.isArray(raw) ? new Set(raw) : new Set();
  } catch { return new Set(); }
}

function readProjectSortMode() {
  try {
    const raw = window.localStorage.getItem('thecode.projectSortMode');
    return raw === 'name' ? 'name' : 'recent';
  } catch { return 'recent'; }
}

function BrandScanBars() {
  return (
    <svg
      class="sidebar-scan-bars m-c"
      width="14"
      height="14"
      viewBox="0 0 18 18"
      fill="none"
      aria-label="运行中"
    >
      <rect class="bar b1" x="2" y="3.2" width="14" height="2.4" rx="1.2" fill="currentColor" />
      <rect class="bar b2" x="2" y="7.8" width="9.8" height="2.4" rx="1.2" fill="currentColor" opacity="0.86" />
      <rect class="bar b3" x="2" y="12.4" width="6.2" height="2.4" rx="1.2" fill="var(--link, #0d9488)" />
    </svg>
  );
}

function UnreadDoneDot() {
  return (
    <span class="sidebar-done-dot" aria-label="后台已完成未读">
      <span class="done-ring-twice" />
      <span class="done-core-dot" />
    </span>
  );
}

function clampMenuCoords(x, y, menuW = 152, menuH = 160) {
  const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, Math.round(x)));
  const top = Math.max(8, Math.min(window.innerHeight - menuH - 8, Math.round(y)));
  return { left, top };
}

/**
 * Resolve strictly prioritized single-slot status for a sidebar thread row.
 * Priority: approval > ask > error > running > unread-done > quiet.
 */
export function resolveThreadRowStatus({
  threadId,
  state,
  row,
  runningSet,
  unreadSet,
} = {}) {
  if (!threadId) return 'quiet';
  if (state?.approvalThreads?.includes(threadId)) return 'approval';
  if (state?.questionThreads?.includes(threadId)) return 'ask';

  const isFailed = Boolean(
    row?.failed
    || row?.error
    || row?.status === 'failed'
    || row?.status === 'error'
    || row?.outcome === 'failed'
    || state?.failedThreads?.includes(threadId)
    || state?.errorThreads?.includes(threadId)
    || (state?.activeThread === threadId && (state?.requestOutcome === 'failed' || state?.lastSubmissionError))
    || state?.terminalThreadOutcomes?.some(entry => entry.threadId === threadId && entry.outcome === 'failed')
  );
  if (isFailed) return 'error';

  const isRunning = runningSet
    ? runningSet.has(threadId)
    : Boolean(state?.runningThreads?.some(item => item.threadId === threadId));
  if (isRunning) return 'running';

  if (unreadSet?.has(threadId)) return 'unread-done';
  return 'quiet';
}

/**
 * Lightweight 500ms ShiftGuard preventing accidental clicks on rows that just
 * shifted into position due to background status reorders (450ms guard window;
 * zero latency on static lists or clicks on the already-active thread).
 */
export function createRowShiftGuard({ windowMs = 450, retentionMs = 500 } = {}) {
  let prevOrder = null;
  let lastReorderAt = 0;
  const shiftedAt = new Map();

  function prune(now) {
    for (const [id, ts] of shiftedAt) {
      if (now - ts > retentionMs) shiftedAt.delete(id);
    }
  }

  function recordOrder(orderedIds, now = Date.now()) {
    const next = Array.isArray(orderedIds) ? [...orderedIds] : [];
    if (prevOrder === null) {
      prevOrder = next;
      return false;
    }
    const prevIndex = new Map();
    for (let i = 0; i < prevOrder.length; i += 1) {
      prevIndex.set(prevOrder[i], i);
    }
    let moved = false;
    for (let i = 0; i < next.length; i += 1) {
      const id = next[i];
      const oldIdx = prevIndex.get(id);
      if (oldIdx !== undefined && oldIdx !== i) {
        shiftedAt.set(id, now);
        moved = true;
      }
    }
    if (moved) {
      lastReorderAt = now;
    }
    prune(now);
    prevOrder = next;
    return moved;
  }

  function shouldBlockClick(threadId, { isActive = false, keyboard = false, now = Date.now() } = {}) {
    if (!threadId || isActive || keyboard) return false;
    if (!lastReorderAt || now - lastReorderAt >= windowMs) return false;
    const ts = shiftedAt.get(threadId);
    return ts !== undefined && now - ts < windowMs;
  }

  function getLastReorderAt() {
    return lastReorderAt;
  }

  return { recordOrder, shouldBlockClick, getLastReorderAt };
}

// 第二列：项目分组会话栏（置顶 / 项目悬停工具+彩色图标 / 最近）+ Codex Pointer Events 丝滑拖拽 + Antigravity 原位悬停切换
export function Sidebar() {
  void projectFocusSignal.value;

  const [collapsed, setCollapsed] = useState(readCollapsedProjects);
  const [sortMode, setSortMode] = useState(readProjectSortMode);
  const [draggingThreadId, setDraggingThreadId] = useState(null);

  // Thread row menu, inline rename, delete confirm, and project context menu
  const [openThreadMenu, setOpenThreadMenu] = useState(null); // { row, left, top } | null
  const [openProjectMenu, setOpenProjectMenu] = useState(null); // { project, left, top } | null
  const [renamingThread, setRenamingThread] = useState(null); // { profileId, threadId, originalTitle } | null
  const [renameDraft, setRenameDraft] = useState('');
  const [pendingDeleteRow, setPendingDeleteRow] = useState(null);
  const [pendingRemoveProject, setPendingRemoveProject] = useState(null);

  const state = hostStateSignal.value;
  const page = pageSignal.value;
  const composingNew = composingNewSignal.value;
  const online = channelOnlineSignal.value;
  const busy = busySignal.value;
  const busyMethod = busyMethodSignal.value;
  const controlPending = controlPendingSignal.value;
  const composerTransition = composerTransitionSignal.value;
  const draftTransition = draftTransitionSignal.value;
  const bindings = keyBindingsSignal.value;
  const catalogRows = catalogRowsSignal.value;
  const unreadSet = unreadCompletedThreadsSignal.value;

  const groupsRef = useRef(null);
  const ghostRef = useRef(null);
  const dropLineRef = useRef(null);
  const threadMenuRef = useRef(null);
  const projectMenuRef = useRef(null);
  const renameInputRef = useRef(null);
  const renameCancelRef = useRef(false);
  const deleteConfirmRef = useRef(null);
  const deleteCancelBtnRef = useRef(null);
  const removeProjectConfirmRef = useRef(null);
  const removeProjectCancelBtnRef = useRef(null);
  const shiftGuardRef = useRef(null);
  if (!shiftGuardRef.current) {
    shiftGuardRef.current = createRowShiftGuard({ windowMs: 450, retentionMs: 500 });
  }

  // Pointer drag state held in ref for zero-jitter 60fps pointermove updates
  const dragRef = useRef({
    pending: false,
    active: false,
    row: null,
    startX: 0,
    startY: 0,
    dropTarget: null,
    hoverExpandTimer: null,
    hoverExpandPid: null,
    scrollRaf: 0,
    pointerY: 0,
    pointerX: 0,
    lastLineY: null,
  });

  const newThreadDisabled = !state
    || (busy && busyMethod !== 'send')
    || controlPending
    || composerTransition
    || draftTransition;

  const addProjectDisabled = !state || !online || busy || controlPending;
  const approvalThreads = state?.approvalThreads ?? [];
  const runningSet = useMemo(
    () => new Set((state?.runningThreads ?? []).map(item => item.threadId)),
    [state?.runningThreads]
  );

  // Close floating row/project menus on outside click, Escape, or scroll
  useEffect(() => {
    if (!openThreadMenu && !openProjectMenu) return;
    const onPointerDown = event => {
      if (openThreadMenu && threadMenuRef.current?.contains(event.target)) return;
      if (openProjectMenu && projectMenuRef.current?.contains(event.target)) return;
      if (event.target.closest?.('[data-menu-trigger="true"]')) return;
      setOpenThreadMenu(null);
      setOpenProjectMenu(null);
    };
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpenThreadMenu(null);
        setOpenProjectMenu(null);
      }
    };
    const onScroll = () => {
      setOpenThreadMenu(null);
      setOpenProjectMenu(null);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    groupsRef.current?.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      groupsRef.current?.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [Boolean(openThreadMenu), Boolean(openProjectMenu)]);

  useEffect(() => {
    if (!pendingDeleteRow && !pendingRemoveProject) return;
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setPendingDeleteRow(null);
        setPendingRemoveProject(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [Boolean(pendingDeleteRow), Boolean(pendingRemoveProject)]);

  useModalFocus(deleteConfirmRef, Boolean(pendingDeleteRow), { initialFocusRef: deleteCancelBtnRef });
  useModalFocus(removeProjectConfirmRef, Boolean(pendingRemoveProject), { initialFocusRef: removeProjectCancelBtnRef });

  useEffect(() => {
    if (!renamingThread) return;
    requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
  }, [renamingThread?.threadId]);

  // Merge live state.threads with conversationCatalog so sidebar is always instantaneous & accurate
  const activeRows = useMemo(() => {
    const currentProfileId = state?.profileId ?? null;
    const projectById = new Map((state?.projects ?? []).map(p => [p.id, p]));
    const catalogById = new Map(
      (catalogRows ?? [])
        .filter(r => !currentProfileId || r.profileId === currentProfileId)
        .map(r => [r.threadId, r])
    );
    const list = [];
    const seen = new Set();

    for (const t of state?.threads ?? []) {
      if (t.archived) continue;
      seen.add(t.id);
      const cat = catalogById.get(t.id);
      const explicitNull = t.projectId === null;
      const pid = explicitNull ? null : (typeof t.projectId === 'string' && projectById.has(t.projectId) ? t.projectId : (state?.currentProject?.id ?? null));
      const proj = pid ? projectById.get(pid) : null;
      list.push({
        profileId: currentProfileId,
        threadId: t.id,
        title: t.title || cat?.title || '新的会话',
        projectId: pid,
        workspacePath: proj?.path ?? cat?.workspacePath ?? state?.settings?.workspacePath ?? '',
        pinned: Boolean(t.pinned),
        archived: false,
        titleLockedByUser: Boolean(t.titleLockedByUser ?? cat?.titleLockedByUser),
        createdAt: t.createdAt ?? cat?.createdAt ?? null,
        status: t.status ?? cat?.status ?? null,
        outcome: t.outcome ?? cat?.outcome ?? null,
        failed: Boolean(t.failed ?? cat?.failed),
        error: t.error ?? cat?.error ?? null,
      });
    }
    for (const cat of catalogRows ?? []) {
      if (cat.archived) continue;
      if (currentProfileId && cat.profileId !== currentProfileId) continue;
      if (seen.has(cat.threadId)) continue;
      list.push(cat);
    }
    return list;
  }, [state?.profileId, state?.threads, state?.projects, state?.currentProject?.id, catalogRows]);

  const validProjects = useMemo(() => {
    const base = (state?.projects ?? []).filter(p => p.pathValid !== false);
    const pinRank = (a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (sortMode === 'name') {
      return [...base].sort((a, b) => pinRank(a, b) || a.name.localeCompare(b.name, 'zh-CN'));
    }
    // 'recent' mode: pinned first, then rank by earliest appearance of a thread belonging to the project
    const rankMap = new Map();
    activeRows.forEach((row, idx) => {
      if (row.projectId && !rankMap.has(row.projectId)) rankMap.set(row.projectId, idx);
    });
    return base
      .map((p, origIdx) => ({ p, origIdx, rank: rankMap.has(p.id) ? rankMap.get(p.id) : 100000 + origIdx }))
      .sort((a, b) => pinRank(a.p, b.p) || a.rank - b.rank || a.origIdx - b.origIdx)
      .map(item => item.p);
  }, [state?.projects, sortMode, activeRows]);

  const persistCollapsed = nextSet => {
    try { window.localStorage.setItem('thecode.collapsedProjects', JSON.stringify([...nextSet])); } catch {}
  };

  const toggleProjectCollapse = pid => {
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(pid)) next.delete(pid);
      else next.add(pid);
      persistCollapsed(next);
      return next;
    });
  };

  const expandProject = pid => {
    setCollapsed(prev => {
      if (!prev.has(pid)) return prev;
      const next = new Set(prev);
      next.delete(pid);
      persistCollapsed(next);
      return next;
    });
  };

  const toggleAllProjects = () => {
    if (!validProjects.length) return;
    const anyOpen = validProjects.some(p => !collapsed.has(p.id));
    const next = anyOpen ? new Set(validProjects.map(p => p.id)) : new Set();
    setCollapsed(next);
    persistCollapsed(next);
    toast(anyOpen ? '已全部折叠项目' : '已全部展开项目');
  };

  const toggleSortProjects = () => {
    const next = sortMode === 'recent' ? 'name' : 'recent';
    setSortMode(next);
    try { window.localStorage.setItem('thecode.projectSortMode', next); } catch {}
    toast(next === 'name' ? '已按名称排序' : '已按最近活跃排序');
  };

  // --- Thread row actions ---
  const handleArchiveRow = async (row, event) => {
    event?.stopPropagation();
    setOpenThreadMenu(null);
    if (runningSet.has(row.threadId)) {
      showComposerNotice({ category: 'running', text: `「${row.title}」正在运行任务，请先停止后再归档` });
      return;
    }
    try {
      await getBridge()?.invoke('conversationUpdate', {
        profileId: row.profileId,
        threadId: row.threadId,
        archived: true,
      });
      pruneNavHistoryThread(row.threadId);
      await refreshConversationCatalog();
      toast(`已归档「${row.title}」（可在设置 · 数据与归档找回）`);
    } catch (err) {
      toast(err?.message || '归档失败');
    }
  };

  const handlePinRow = async (row, event) => {
    event?.stopPropagation();
    setOpenThreadMenu(null);
    const nextPinned = !row.pinned;
    try {
      await getBridge()?.invoke('conversationUpdate', {
        profileId: row.profileId,
        threadId: row.threadId,
        pinned: nextPinned,
      });
      await refreshConversationCatalog();
      toast(nextPinned ? '已置顶会话' : '已取消置顶');
    } catch (err) {
      toast(err?.message || '操作失败');
    }
  };

  const startRenameRow = (row, event) => {
    event?.stopPropagation();
    setOpenThreadMenu(null);
    renameCancelRef.current = false;
    setRenamingThread({
      profileId: row.profileId,
      threadId: row.threadId,
      originalTitle: row.title,
      titleLockedByUser: Boolean(row.titleLockedByUser),
    });
    setRenameDraft(row.title);
  };

  const cancelRenameRow = () => {
    renameCancelRef.current = true;
    setRenamingThread(null);
  };

  const commitRenameRow = async () => {
    if (renameCancelRef.current) return;
    const target = renamingThread;
    if (!target) return;
    renameCancelRef.current = true;
    const trimmed = renameDraft.trim();
    setRenamingThread(null);
    if (!trimmed) return;
    if (trimmed === target.originalTitle && target.titleLockedByUser) return;
    try {
      await getBridge()?.invoke('conversationUpdate', {
        profileId: target.profileId,
        threadId: target.threadId,
        title: trimmed,
      });
      await refreshConversationCatalog();
      toast('已重命名会话');
    } catch (err) {
      toast(err?.message || '重命名失败');
    }
  };

  const requestDeleteRow = (row, event) => {
    event?.stopPropagation();
    setOpenThreadMenu(null);
    if (runningSet.has(row.threadId)) {
      showComposerNotice({ category: 'running', text: `「${row.title}」正在运行任务，请先停止后再删除` });
      return;
    }
    setPendingDeleteRow(row);
  };

  const confirmDeleteRow = async () => {
    const row = pendingDeleteRow;
    setPendingDeleteRow(null);
    if (!row) return;
    try {
      await getBridge()?.invoke('conversationDelete', {
        profileId: row.profileId,
        threadId: row.threadId,
      });
      pruneNavHistoryThread(row.threadId);
      await refreshConversationCatalog();
      toast('已删除会话');
    } catch (err) {
      toast(err?.message || '删除失败');
    }
  };

  const toggleRowMenu = (row, event) => {
    event.stopPropagation();
    setOpenProjectMenu(null);
    if (openThreadMenu?.row?.threadId === row.threadId) {
      setOpenThreadMenu(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const { left, top } = clampMenuCoords(rect.right - 148, rect.bottom + 4, 152, 168);
    setOpenThreadMenu({ row, left, top });
  };

  const openProjectContextMenu = (project, event) => {
    event.preventDefault();
    event.stopPropagation();
    setOpenThreadMenu(null);
    if (event.type === 'click' && openProjectMenu?.project?.id === project.id) {
      setOpenProjectMenu(null);
      return;
    }
    const isClickBtn = event.type === 'click';
    const x = isClickBtn ? event.currentTarget.getBoundingClientRect().right - 196 : event.clientX;
    const y = isClickBtn ? event.currentTarget.getBoundingClientRect().bottom + 4 : event.clientY;
    const { left, top } = clampMenuCoords(x, y, 200, 214);
    setOpenProjectMenu({ project, left, top });
  };

  const handleCopyProjectPath = async project => {
    setOpenProjectMenu(null);
    if (!project?.path) return;
    try {
      await copyText(project.path);
      toast(`已复制项目路径：${project.path}`);
    } catch {
      toast('复制项目路径失败');
    }
  };

  const handleOpenProjectExplorer = async project => {
    setOpenProjectMenu(null);
    if (!project?.path) return;
    await openProjectInApp('explorer', project.path);
  };

  const handleConfirmRemoveProject = async () => {
    const target = pendingRemoveProject;
    setPendingRemoveProject(null);
    if (!target) return;
    await removeProjectFromList(target);
  };

  const startNewThreadInProject = async project => {
    setOpenProjectMenu(null);
    if (project.id !== state?.currentProject?.id) {
      const ok = await selectSidebarProject(project.path, project.id);
      if (!ok) return;
    }
    await newThread();
  };

  // ===== Codex / Linear Pointer Events Drag Engine =====
  useEffect(() => {
    const clearHighlights = () => {
      groupsRef.current?.querySelectorAll('.folder-drop-active').forEach(el => el.classList.remove('folder-drop-active'));
      if (dropLineRef.current) dropLineRef.current.hidden = true;
      dragRef.current.lastLineY = null;
    };

    const positionDropLine = (y, left, width) => {
      const line = dropLineRef.current;
      if (!line) return;
      const roundedY = Math.round(y);
      if (dragRef.current.lastLineY !== null && Math.abs(roundedY - dragRef.current.lastLineY) < 3) {
        line.hidden = false;
        return;
      }
      dragRef.current.lastLineY = roundedY;
      line.style.top = `${roundedY}px`;
      line.style.left = `${Math.round(left)}px`;
      line.style.width = `${Math.max(40, Math.round(width))}px`;
      line.hidden = false;
    };

    const stepEdgeScroll = () => {
      const d = dragRef.current;
      if (!d.active) { d.scrollRaf = 0; return; }
      const box = groupsRef.current;
      if (box) {
        const rect = box.getBoundingClientRect();
        if (d.pointerX >= rect.left && d.pointerX <= rect.right) {
          if (d.pointerY < rect.top + 28) box.scrollTop -= 7;
          else if (d.pointerY > rect.bottom - 28) box.scrollTop += 7;
        }
      }
      d.scrollRaf = requestAnimationFrame(stepEdgeScroll);
    };

    const onPointerMove = event => {
      const d = dragRef.current;
      if (!d.pending && !d.active) return;
      d.pointerX = event.clientX;
      d.pointerY = event.clientY;
      const dx = event.clientX - d.startX;
      const dy = event.clientY - d.startY;

      // 5px anti-misclick deadzone
      if (!d.active) {
        if (Math.hypot(dx, dy) < 5) return;
        d.active = true;
        d.pending = false;
        setOpenThreadMenu(null);
        setOpenProjectMenu(null);
        setDraggingThreadId(d.row.threadId);
        const ghost = ghostRef.current;
        if (ghost) {
          ghost.textContent = d.row.title;
          ghost.hidden = false;
          ghost.classList.remove('drag-blocked');
        }
        document.body.style.cursor = 'grabbing';
        if (!d.scrollRaf) d.scrollRaf = requestAnimationFrame(stepEdgeScroll);
      }

      const ghost = ghostRef.current;
      if (ghost) {
        ghost.style.left = `${event.clientX + 16}px`;
        ghost.style.top = `${event.clientY}px`;
      }

      clearHighlights();
      d.dropTarget = null;
      const isRunning = getState()?.runningThreads?.some(t => t.threadId === d.row.threadId);
      const hit = document.elementFromPoint(event.clientX, event.clientY);
      if (!hit) return;

      // 1) Folder header hover (500ms auto-expand collapsed folder)
      const folderBtn = hit.closest?.('[data-folder-header]');
      if (folderBtn) {
        const pid = folderBtn.getAttribute('data-folder-header');
        folderBtn.classList.add('folder-drop-active');
        d.dropTarget = { type: 'project', projectId: pid };
        if (folderBtn.getAttribute('data-collapsed') === 'true' && d.hoverExpandPid !== pid) {
          clearTimeout(d.hoverExpandTimer);
          d.hoverExpandPid = pid;
          d.hoverExpandTimer = setTimeout(() => {
            expandProject(pid);
          }, 500);
        }
        ghost?.classList.toggle('drag-blocked', Boolean(isRunning && d.row.projectId !== pid));
        return;
      }
      clearTimeout(d.hoverExpandTimer);
      d.hoverExpandPid = null;

      // 2) Thread item hover: top/bottom insertion line
      const rowEl = hit.closest?.('[data-thread-id]');
      if (rowEl) {
        const targetTid = rowEl.getAttribute('data-thread-id');
        const zone = rowEl.getAttribute('data-zone');
        const pid = rowEl.getAttribute('data-project-id') || null;
        const rect = rowEl.getBoundingClientRect();
        const isTop = event.clientY < rect.top + rect.height / 2;
        positionDropLine(isTop ? rect.top - 1 : rect.bottom + 1, rect.left + 8, rect.width - 16);
        d.dropTarget = { type: zone, projectId: pid, refThreadId: targetTid, place: isTop ? 'before' : 'after' };
        const blocked = Boolean(isRunning && zone !== 'pinned' && d.row.projectId !== pid);
        ghost?.classList.toggle('drag-blocked', blocked);
        return;
      }

      // 3) Drop zone container empty area
      const zoneEl = hit.closest?.('[data-drop-zone]');
      if (zoneEl) {
        const zone = zoneEl.getAttribute('data-drop-zone');
        const pid = zoneEl.getAttribute('data-project-id') || null;
        zoneEl.classList.add('folder-drop-active');
        const rect = zoneEl.getBoundingClientRect();
        positionDropLine(rect.bottom - 2, rect.left + 10, rect.width - 20);
        d.dropTarget = { type: zone, projectId: pid };
        const blocked = Boolean(isRunning && zone !== 'pinned' && d.row.projectId !== pid);
        ghost?.classList.toggle('drag-blocked', blocked);
      }
    };

    const onPointerUp = () => {
      const d = dragRef.current;
      clearTimeout(d.hoverExpandTimer);
      d.hoverExpandPid = null;
      if (d.scrollRaf) { cancelAnimationFrame(d.scrollRaf); d.scrollRaf = 0; }

      if (d.pending && !d.active) {
        const clickedRow = d.row;
        d.pending = false;
        d.row = null;
        if (clickedRow) {
          const liveState = getState();
          const isClickedActive = pageSignal.value === 'conversation'
            && !composingNewSignal.value
            && liveState?.activeThread === clickedRow.threadId;
          if (shiftGuardRef.current.shouldBlockClick(clickedRow.threadId, { isActive: isClickedActive })) {
            return;
          }
          void openLocalConversation(clickedRow);
        }
        return;
      }
      if (!d.active) return;

      const draggedRow = d.row;
      const target = d.dropTarget;
      d.active = false;
      d.pending = false;
      d.row = null;
      d.dropTarget = null;
      setDraggingThreadId(null);
      if (ghostRef.current) ghostRef.current.hidden = true;
      document.body.style.cursor = '';
      clearHighlights();

      if (!target || !draggedRow) return;
      const curState = getState();
      const isRunning = curState?.runningThreads?.some(t => t.threadId === draggedRow.threadId);
      const changingProject = (target.type === 'project' && draggedRow.projectId !== target.projectId)
        || (target.type === 'recent' && draggedRow.projectId !== null);

      if (isRunning && changingProject) {
        showComposerNotice({
          category: 'running',
          text: `「${draggedRow.title}」正在运行任务，完成后再跨目录移动`,
        });
        return;
      }

      if (target.type === 'pinned') {
        if (!draggedRow.pinned) {
          void getBridge()?.invoke('conversationUpdate', {
            profileId: draggedRow.profileId,
            threadId: draggedRow.threadId,
            pinned: true,
          }).then(() => {
            void refreshConversationCatalog();
            toast(`已置顶「${draggedRow.title}」（保留原目录）`);
          }).catch(err => toast(err?.message || '置顶失败'));
        }
        return;
      }

      if (target.type === 'project' && target.projectId) {
        void moveThreadToProject(draggedRow.threadId, target.projectId, { unpin: draggedRow.pinned });
        return;
      }

      if (target.type === 'recent') {
        void moveThreadToProject(draggedRow.threadId, null, { unpin: draggedRow.pinned });
      }
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      if (dragRef.current.scrollRaf) cancelAnimationFrame(dragRef.current.scrollRaf);
      clearTimeout(dragRef.current.hoverExpandTimer);
    };
  }, []);

  const onThreadPointerDown = (event, row) => {
    if (event.button !== 0) return;
    if (event.target.closest?.('.slot-actions, [data-row-action="true"], input, textarea')) return;
    dragRef.current.pending = true;
    dragRef.current.active = false;
    dragRef.current.row = row;
    dragRef.current.startX = event.clientX;
    dragRef.current.startY = event.clientY;
    dragRef.current.dropTarget = null;
  };

  const handlePendingApprovals = async () => {
    const threadIds = state?.approvalThreads ?? [];
    const threadId = threadIds.find(id => id !== state.activeThread) ?? threadIds[0];
    if (threadId && await openLocalConversation({ profileId: state.profileId, threadId })) {
      $('messages')?.querySelector('.approval-card button')?.focus();
    }
  };

  const pinnedRows = activeRows.filter(r => r.pinned);
  const recentRows = activeRows.filter(r => !r.pinned && r.projectId === null);
  const focusPath = displayProjectPath();
  const currentPid = state?.currentProject?.id ?? null;
  const anyProjectExpanded = validProjects.some(p => !collapsed.has(p.id));

  const renderedThreadOrder = useMemo(() => {
    const ids = [];
    for (const r of pinnedRows) ids.push(r.threadId);
    for (const p of validProjects) {
      if (collapsed.has(p.id)) continue;
      for (const r of activeRows) {
        if (!r.pinned && r.projectId === p.id) ids.push(r.threadId);
      }
    }
    for (const r of recentRows) ids.push(r.threadId);
    return ids;
  }, [pinnedRows, validProjects, collapsed, activeRows, recentRows]);

  useLayoutEffect(() => {
    shiftGuardRef.current.recordOrder(renderedThreadOrder);
  }, [renderedThreadOrder]);

  const renderThreadRow = (row, zone) => {
    const isActive = page === 'conversation' && !composingNew && state?.activeThread === row.threadId;
    const isDragging = draggingThreadId === row.threadId;
    const isRunning = runningSet.has(row.threadId);
    const rowStatus = resolveThreadRowStatus({
      threadId: row.threadId,
      state,
      row,
      runningSet,
      unreadSet,
    });
    const isQuiet = !isActive && rowStatus === 'quiet';
    const isMenuPinned = openThreadMenu?.row?.threadId === row.threadId;
    const isRenaming = renamingThread?.threadId === row.threadId;

    return (
      <div
        key={row.threadId}
        class={`thread-row sidebar-thread-item${isDragging ? ' dragging-source' : ''}${isActive ? ' is-selected' : ''}${isQuiet ? ' is-quiet' : ''}${isMenuPinned ? ' menu-pinned' : ''}`}
        data-thread-id={row.threadId}
        data-conversation-key={`${row.profileId}/${row.threadId}`}
        data-zone={zone}
        data-project-id={row.projectId || ''}
        data-status={rowStatus}
        data-running={isRunning ? 'true' : undefined}
        onPointerDown={e => onThreadPointerDown(e, row)}
      >
        {isRenaming ? (
          <div class="sidebar-thread-rename-wrap">
            <input
              ref={renameInputRef}
              type="text"
              class="sidebar-thread-rename-input"
              maxLength={120}
              value={renameDraft}
              aria-label="重命名会话"
              onInput={e => setRenameDraft(e.currentTarget.value)}
              onBlur={() => void commitRenameRow()}
              onKeyDown={e => {
                if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); void commitRenameRow(); }
                else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelRenameRow(); }
              }}
            />
          </div>
        ) : (
          <>
            <button
              type="button"
              class={`thread-button sidebar-thread-btn${isActive ? ' selected' : ''}`}
              aria-current={isActive ? 'true' : 'false'}
              title={row.title}
              onClick={e => {
                if (e.detail === 0) {
                  // Keyboard activation (Enter/Space) bypasses ShiftGuard with zero latency.
                  markThreadRead(row.threadId);
                  void openLocalConversation(row);
                }
              }}
            >
              <span class="sidebar-thread-title truncate">{row.title}</span>
              <span class="sidebar-thread-right slot-status">
                {rowStatus === 'approval' ? (
                  <span class="sidebar-st-dot is-approval" title="等待审批" aria-label="等待审批" />
                ) : rowStatus === 'ask' ? (
                  <span class="sidebar-st-dot is-ask" title="有问题待回答" aria-label="有问题待回答" />
                ) : rowStatus === 'error' ? (
                  <span class="sidebar-st-dot is-error" title="上次任务出错" aria-label="上次任务出错" />
                ) : rowStatus === 'running' ? (
                  <BrandScanBars />
                ) : rowStatus === 'unread-done' ? (
                  <UnreadDoneDot />
                ) : null}
              </span>
            </button>

            {/* Antigravity 同款原位悬停切换槽位：柔和渐变遮罩 + [归档] + [···] */}
            <div class="slot-actions" onPointerDown={e => e.stopPropagation()}>
              <button
                type="button"
                data-row-action="true"
                class="thread-slot-btn"
                title={isRunning ? '任务运行中，暂不可归档' : '归档会话'}
                aria-label={`归档会话：${row.title}`}
                disabled={isRunning}
                onClick={e => void handleArchiveRow(row, e)}
              >
                <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" aria-hidden="true">
                  <rect x="2" y="2.6" width="12" height="3" rx="0.9" />
                  <path d="M3 5.6v6.6a1.2 1.2 0 0 0 1.2 1.2h7.6a1.2 1.2 0 0 0 1.2-1.2V5.6M8 7.6v3.2M6.5 9.4L8 11l1.5-1.6" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>
              <button
                type="button"
                data-row-action="true"
                data-menu-trigger="true"
                class={`thread-slot-btn${isMenuPinned ? ' is-active' : ''}`}
                title="更多操作"
                aria-label={`更多操作：${row.title}`}
                aria-haspopup="menu"
                aria-expanded={String(isMenuPinned)}
                onClick={e => toggleRowMenu(row, e)}
              >
                <FrozenIcon name="dots" size={15} />
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <aside class="sidebar" id="sidebar" aria-label="项目与会话导航" hidden={isSettingsShellPage(page)}>
      <div class="sidebar-head">
        <strong id="navigation-title" class="sidebar-brand-title">The Code</strong>
        <div class="sidebar-head-actions">
          <button
            id="close-nav"
            type="button"
            class="ghost-icon-btn nav-close"
            aria-label="关闭导航"
            title="关闭导航"
            onClick={() => closeOverlay()}
          >
            <Icon id="i-close" />
          </button>
        </div>
      </div>

      <div class="sidebar-new-wrap">
        <button
          id="new-thread"
          type="button"
          class={`sidebar-new-btn${composingNew && page === 'conversation' ? ' is-active' : ''}`}
          title={`新的会话 ${displayCombo(bindings.newThread)}`}
          disabled={newThreadDisabled}
          aria-current={composingNew && page === 'conversation' ? 'page' : undefined}
          onClick={() => void newThread()}
        >
          <Icon id="i-plus" />
          <span>新的会话</span>
        </button>
        <button
          id="nav-automations"
          type="button"
          class={`sidebar-new-btn sidebar-automations${page === 'automations' ? ' is-active' : ''}`}
          aria-current={page === 'automations' ? 'page' : undefined}
          onClick={() => go('automations')}
        >
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M8 3.5v2.6M16 3.5v2.6M4.2 9.2h15.6M11.6 19.6H6.5a2.3 2.3 0 0 1-2.3-2.3V7.5a2.3 2.3 0 0 1 2.3-2.3h11a2.3 2.3 0 0 1 2.3 2.3v4.2" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" />
            <circle cx="16.8" cy="16.8" r="4.1" stroke="#0d9488" stroke-width="1.65" />
            <path d="M16.8 14.9v2.1l1.4.9" stroke="#0d9488" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span>自动化</span>
          {state?.automations?.unread > 0 && <span id="side-unread" class="automation-unread">{state.automations.unread}</span>}
        </button>
      </div>

      {approvalThreads.length > 0 ? (
        <button
          id="pending-approvals"
          type="button"
          class="sidebar-approval-banner"
          onClick={() => void handlePendingApprovals()}
        >
          {`待审批 ${approvalThreads.length}`}
        </button>
      ) : null}

      <nav ref={groupsRef} id="threads" class="sidebar-groups" aria-label="会话列表">
        {/* 置顶分区：有置顶会话或正在拖拽时显示 */}
        {pinnedRows.length > 0 || draggingThreadId ? (
          <div data-drop-zone="pinned" class="sidebar-zone">
            <div class="sidebar-zone-label">置顶</div>
            {pinnedRows.length > 0
              ? pinnedRows.map(row => renderThreadRow(row, 'pinned'))
              : <div class="sidebar-drop-hint">拖到此处置顶（保留原目录）</div>}
          </div>
        ) : null}

        {/* 项目分区：标题行平时极简纯文字「项目」，去重后悬停仅留 项目 ▾ + [排序] + [+] */}
        <div class="sidebar-projects-block">
          <div class="sidebar-projects-head">
            <button
              type="button"
              class="sidebar-projects-title-btn"
              title="全部折叠 / 展开项目"
              onClick={toggleAllProjects}
            >
              <span>项目</span>
              <svg
                class={`sec-hover-only sidebar-projects-caret${anyProjectExpanded ? '' : ' is-collapsed'}`}
                width="11"
                height="11"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                aria-hidden="true"
              >
                <path d="M4.5 6.5L8 10l3.5-3.5" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </button>

            <div class="sec-hover-only sidebar-projects-tools">
              <button
                id="sidebar-sort-projects"
                type="button"
                class="sidebar-sec-tool-btn"
                title={sortMode === 'name' ? '当前按名称排序，点击切回最近活跃' : '当前按最近活跃排序，点击按名称排序'}
                aria-label="切换项目排序"
                onClick={toggleSortProjects}
              >
                <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" aria-hidden="true">
                  <path d="M2.5 5h11M2.5 11h11" />
                  <circle cx="10" cy="5" r="1.4" fill="var(--side)" />
                  <circle cx="6" cy="11" r="1.4" fill="var(--side)" />
                </svg>
              </button>

              <button
                id="add-project"
                type="button"
                class="sidebar-sec-tool-btn is-primary-tool"
                title="新建项目"
                aria-label="新建项目"
                disabled={addProjectDisabled}
                onClick={() => void addProject()}
              >
                <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" aria-hidden="true">
                  <path d="M8 3.2v9.6M3.2 8h9.6" />
                </svg>
              </button>
            </div>
          </div>

          {validProjects.map(project => {
            const isCollapsed = collapsed.has(project.id);
            const pRows = activeRows.filter(r => !r.pinned && r.projectId === project.id);
            const isCurrent = project.id === currentPid || (focusPath && project.path === focusPath);
            const isProjMenuOpen = openProjectMenu?.project?.id === project.id;
            return (
              <div
                key={project.id}
                data-drop-zone="project"
                data-project-id={project.id}
                data-project-pinned={project.pinned ? 'true' : undefined}
                class="sidebar-project-group"
              >
                <div
                  class={`sidebar-folder-row${isCurrent ? ' is-current' : ''}${isProjMenuOpen ? ' menu-pinned' : ''}`}
                  onContextMenu={e => openProjectContextMenu(project, e)}
                >
                  <button
                    type="button"
                    data-folder-header={project.id}
                    data-collapsed={String(isCollapsed)}
                    aria-expanded={String(!isCollapsed)}
                    aria-label={`${isCollapsed ? '展开会话：' : '收起会话：'}${project.path}`}
                    class="sidebar-folder-btn"
                    title={project.path}
                    onClick={() => toggleProjectCollapse(project.id)}
                  >
                    <ProjectIcon icon={project.icon} color={project.color} size={14} className="sidebar-folder-icon" />
                    <span class="sidebar-folder-name truncate">{project.name}</span>
                    {project.pinned ? (
                      <span class="sidebar-project-pin-mark" title="已置顶" aria-label="已置顶">
                        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M5.5 2.5h5l-.8 4.2 2 1.8v1.2H4.3V8.5l2-1.8-.8-4.2Z" />
                          <path d="M8 9.7V14" />
                        </svg>
                      </span>
                    ) : null}
                  </button>
                  <div class="sidebar-folder-actions">
                    <button
                      type="button"
                      data-menu-trigger="true"
                      data-project-more={project.id}
                      class={`sidebar-folder-action-btn${isProjMenuOpen ? ' is-active' : ''}`}
                      title="更多项目操作"
                      aria-label={`项目更多操作：${project.name}`}
                      aria-haspopup="menu"
                      aria-expanded={String(isProjMenuOpen)}
                      onClick={e => openProjectContextMenu(project, e)}
                    >
                      <FrozenIcon name="dots" size={15} />
                    </button>
                    <button
                      type="button"
                      class="sidebar-folder-new sidebar-folder-action-btn"
                      title={`在 ${project.name} 新建会话`}
                      aria-label={`在 ${project.name} 新建会话`}
                      onClick={async e => {
                        e.stopPropagation();
                        await startNewThreadInProject(project);
                      }}
                    >
                      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" aria-hidden="true">
                        <path d="M8 3.5v9M3.5 8h9" />
                      </svg>
                    </button>
                  </div>
                </div>

                {!isCollapsed ? (
                  <div class="sidebar-project-threads">
                    {pRows.length > 0
                      ? pRows.map(row => renderThreadRow(row, 'project'))
                      : <div class="sidebar-empty-hint">暂无会话</div>}
                  </div>
                ) : null}
              </div>
            );
          })}
          {!validProjects.length ? (
            <div class="sidebar-empty-hint">
              <span>暂无项目，</span>
              <button type="button" class="text-button" onClick={() => void addProject()}>新建项目</button>
            </div>
          ) : null}
        </div>

        {/* 最近（未绑定项目）分区 */}
        {recentRows.length > 0 || draggingThreadId ? (
          <div data-drop-zone="recent" class="sidebar-zone">
            <div class="sidebar-zone-label">最近</div>
            {recentRows.length > 0
              ? recentRows.map(row => renderThreadRow(row, 'recent'))
              : <div class="sidebar-drop-hint">拖到此处移出项目</div>}
          </div>
        ) : null}
      </nav>

      {/* 对话行 ··· 浮层菜单（固定视口坐标，绝不被侧栏滚动裁切） */}
      {openThreadMenu ? (
        <div
          ref={threadMenuRef}
          id="sidebar-thread-menu"
          class="sidebar-row-menu floating-card"
          role="menu"
          aria-label="会话操作菜单"
          style={{ left: `${openThreadMenu.left}px`, top: `${openThreadMenu.top}px` }}
          onClick={e => e.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            class="sidebar-row-menu-item"
            onClick={e => void handlePinRow(openThreadMenu.row, e)}
          >
            {openThreadMenu.row.pinned ? '取消置顶' : '置顶会话'}
          </button>
          <button
            type="button"
            role="menuitem"
            class="sidebar-row-menu-item"
            onClick={e => startRenameRow(openThreadMenu.row, e)}
          >
            重命名
          </button>
          <button
            type="button"
            role="menuitem"
            class="sidebar-row-menu-item"
            disabled={runningSet.has(openThreadMenu.row.threadId)}
            onClick={e => void handleArchiveRow(openThreadMenu.row, e)}
          >
            归档会话
          </button>
          <button
            type="button"
            role="menuitem"
            class="sidebar-row-menu-item is-danger"
            disabled={runningSet.has(openThreadMenu.row.threadId)}
            onClick={e => requestDeleteRow(openThreadMenu.row, e)}
          >
            删除会话
          </button>
        </div>
      ) : null}

      {/* 完整 5 项项目操作菜单（统一 13.5px / 1.35px 细线图标，全部接真实后端与状态） */}
      {openProjectMenu ? (
        <div
          ref={projectMenuRef}
          id="sidebar-project-menu"
          class="sidebar-row-menu sidebar-project-menu floating-card"
          role="menu"
          aria-label="项目操作菜单"
          style={{ left: `${openProjectMenu.left}px`, top: `${openProjectMenu.top}px` }}
          onClick={e => e.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            class="sidebar-row-menu-item sidebar-menu-with-icon"
            onClick={() => {
              const target = openProjectMenu.project;
              setOpenProjectMenu(null);
              void togglePinProject(target);
            }}
          >
            <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M5.5 2.5h5l-.8 4.2 2 1.8v1.2H4.3V8.5l2-1.8-.8-4.2Z" />
              <path d="M8 9.7V14" />
            </svg>
            <span>{openProjectMenu.project.pinned ? '取消置顶' : '置顶项目'}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            class="sidebar-row-menu-item sidebar-menu-with-icon"
            onClick={() => {
              const target = openProjectMenu.project;
              setOpenProjectMenu(null);
              openProjectModal('edit', target);
            }}
          >
            <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M11.4 2.6l2 2L5.5 12.5 3 13l.5-2.5 7.9-7.9Z" />
            </svg>
            <span>编辑项目…</span>
          </button>

          <button
            type="button"
            role="menuitem"
            class="sidebar-row-menu-item sidebar-menu-with-icon"
            onClick={() => void handleCopyProjectPath(openProjectMenu.project)}
          >
            <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" aria-hidden="true">
              <rect x="5.2" y="5.2" width="8.3" height="8.3" rx="1.5" />
              <path d="M10.8 5.2V3.8A1.3 1.3 0 0 0 9.5 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.7a1.3 1.3 0 0 0 1.3 1.3h1.4" />
            </svg>
            <span>复制项目路径</span>
          </button>

          <button
            type="button"
            role="menuitem"
            class="sidebar-row-menu-item sidebar-menu-with-icon"
            onClick={() => void handleOpenProjectExplorer(openProjectMenu.project)}
          >
            <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" aria-hidden="true">
              <path d="M2.2 4.5A1.2 1.2 0 0 1 3.4 3.3h3l1.2 1.3h5a1.2 1.2 0 0 1 1.2 1.2v5.7a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2V4.5Z" />
            </svg>
            <span>在资源管理器中打开</span>
          </button>

          <div class="sidebar-row-menu-sep" role="separator" />

          <button
            type="button"
            role="menuitem"
            class="sidebar-row-menu-item sidebar-menu-with-icon is-danger"
            onClick={() => {
              const target = openProjectMenu.project;
              setOpenProjectMenu(null);
              setPendingRemoveProject(target);
            }}
          >
            <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M2.8 4.4h10.4M6 4.4V3.1a.9.9 0 0 1 .9-.9h2.2a.9.9 0 0 1 .9.9v1.3M4.2 4.4l.7 8.4a1.2 1.2 0 0 0 1.2 1.1h3.8a1.2 1.2 0 0 0 1.2-1.1l.7-8.4" />
            </svg>
            <span>从列表中移除</span>
          </button>
        </div>
      ) : null}

      {/* 从列表移除项目二次确认（仅解绑，绝不删除硬盘文件） */}
      {pendingRemoveProject ? (
        <div class="thread-confirm-layer" onPointerDown={e => { if (e.target === e.currentTarget) setPendingRemoveProject(null); }}>
          <div ref={removeProjectConfirmRef} id="project-remove-confirm" class="thread-confirm" role="alertdialog" aria-modal="true" aria-label="确认从列表中移除项目">
            <p>{`将「${pendingRemoveProject.name}」从项目列表中移除？仅解除列表绑定，绝不删除电脑硬盘上的任何文件。`}</p>
            <div class="thread-confirm-actions">
              <button ref={removeProjectCancelBtnRef} type="button" class="button" onClick={() => setPendingRemoveProject(null)}>取消</button>
              <button type="button" class="button confirm-danger" onClick={() => void handleConfirmRemoveProject()}>从列表中移除</button>
            </div>
          </div>
        </div>
      ) : null}

      {/* 删除对话确认弹窗 */}
      {pendingDeleteRow ? (
        <div class="thread-confirm-layer" onPointerDown={e => { if (e.target === e.currentTarget) setPendingDeleteRow(null); }}>
          <div ref={deleteConfirmRef} class="thread-confirm" role="alertdialog" aria-modal="true" aria-label="确认删除会话">
            <p>{`删除会话「${pendingDeleteRow.title}」？删除后不可恢复。`}</p>
            <div class="thread-confirm-actions">
              <button ref={deleteCancelBtnRef} type="button" class="button" onClick={() => setPendingDeleteRow(null)}>取消</button>
              <button type="button" class="button confirm-danger" onClick={() => void confirmDeleteRow()}>确认删除</button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Pointer 跟手浮卡 & 插入线 */}
      <div ref={ghostRef} id="drag-ghost" class="drag-ghost" hidden />
      <div ref={dropLineRef} id="drop-line" class="drop-line" hidden />
    </aside>
  );
}
