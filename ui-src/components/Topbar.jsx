import { useEffect, useRef, useState } from 'preact/hooks';
import { computed } from '@preact/signals';
import { copyText } from '@ui/messages.mjs';
import { Icon } from './Icons.jsx';
import { ProjectIcon } from './ProjectIcon.jsx';
import { useModalFocus } from '../lib/modal-focus.js';
import {
  activeItemsSignal,
  activeThreadSignal,
  activeTurnSignal,
  composingNewSignal,
  displayProjectPath,
  forkActiveThread,
  getBridge,
  hostStateSignal,
  isSettingsShellPage,
  monitorOpenSignal,
  moveThreadToProject,
  openProjectInApp,
  pageNames,
  pageSignal,
  projectFocusSignal,
  projectNameOf,
  pruneNavHistoryThread,
  refreshConversationCatalog,
  renamingHeaderSignal,
  rightPaneBadgeSignal,
  rightPaneOpenSignal,
  terminalOpenSignal,
  toast,
  toggleMonitorCard,
  toggleRightPane,
  toggleTerminalPane,
} from '../store/app-store.js';

function itemsToPlainMarkdown(title, items = []) {
  const lines = [`# ${title || '会话'}`, ''];
  for (const item of items) {
    if (item.role === 'user' && item.text) {
      lines.push(`## 用户\n\n${item.text}\n`);
    } else if (item.role === 'assistant' && item.text) {
      lines.push(`## 助手\n\n${item.text}\n`);
    }
  }
  return lines.join('\n').trim() + '\n';
}

const hasActiveItemsSignal = computed(() => activeItemsSignal.value.length > 0);

// 顶栏：克制 4 键（··· / ☑≡ / ⬓ / ◫），彻底无分享键、无红底连接胶囊
export function Topbar() {
  void projectFocusSignal.value;

  const state = hostStateSignal.value;
  const page = pageSignal.value;
  const composingNew = composingNewSignal.value;
  const hasActiveItems = hasActiveItemsSignal.value;
  const activeTurn = activeTurnSignal.value;
  const activeThreadId = activeThreadSignal.value ?? state?.activeThread ?? null;
  const monitorOpen = monitorOpenSignal.value;
  const terminalOpen = terminalOpenSignal.value;
  const rightPaneOpen = rightPaneOpenSignal.value;
  const rightPaneBadge = rightPaneBadgeSignal.value;
  const renaming = renamingHeaderSignal.value;

  const [moreOpen, setMoreOpen] = useState(false);
  const [moreSub, setMoreSub] = useState(null); // 'copy' | 'open' | null
  const [renameDraft, setRenameDraft] = useState('');
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  const moreWrapRef = useRef(null);
  const renameInputRef = useRef(null);
  const renameTargetRef = useRef(null);
  const renameCancelRef = useRef(false);
  const deleteConfirmRef = useRef(null);
  const deleteCancelBtnRef = useRef(null);

  const root = displayProjectPath() || state?.settings?.workspacePath || '';
  const currentProjectObj = state?.projects?.find(p => p.path === root) ?? state?.currentProject ?? null;
  const projectName = currentProjectObj?.name ?? projectNameOf(root) ?? '';
  const hasItems = hasActiveItems || Boolean(state?.items?.length);
  const activeThread = !composingNew && activeThreadId
    ? state?.threads?.find(item => item.id === activeThreadId) ?? null
    : null;
  const isWelcome = page === 'conversation' && (!activeThread || (!hasItems && !activeTurn));
  const isThreadRunning = Boolean(
    activeThread && (activeTurn || state?.runningThreads?.some(t => t.threadId === activeThread.id)),
  );
  const threadProject = activeThread?.projectId
    ? state?.projects?.find(p => p.id === activeThread.projectId) ?? null
    : null;

  useEffect(() => {
    if (isWelcome && moreOpen) {
      setMoreOpen(false);
      setMoreSub(null);
    }
  }, [isWelcome, moreOpen]);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = event => {
      if (!moreWrapRef.current?.contains(event.target)) {
        setMoreOpen(false);
        setMoreSub(null);
      }
    };
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMoreOpen(false);
        setMoreSub(null);
        return;
      }
      if (!activeThread || event.metaKey || event.ctrlKey || event.altKey) return;
      const k = event.key.toLowerCase();
      if (k === 'r') { event.preventDefault(); startRename(); }
      else if (k === 'p') { event.preventDefault(); void handleTogglePin(); }
      else if (k === 'a') { event.preventDefault(); void handleArchive(); }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [moreOpen, activeThread?.id, activeThread?.pinned]);

  useEffect(() => {
    if (!deleteConfirmOpen) return;
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setDeleteConfirmOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [deleteConfirmOpen]);

  useModalFocus(deleteConfirmRef, deleteConfirmOpen, { initialFocusRef: deleteCancelBtnRef });

  // 切换会话/切页/进入新对话草稿时自动取消顶栏重命名，防止跨会话串写。
  useEffect(() => {
    const target = renameTargetRef.current;
    if (!renaming || !target) return;
    if (
      page !== 'conversation'
      || composingNew
      || target.profileId !== state?.profileId
      || target.threadId !== activeThread?.id
    ) {
      renameCancelRef.current = true;
      renameTargetRef.current = null;
      renamingHeaderSignal.value = false;
    }
  }, [renaming, page, composingNew, state?.profileId, activeThread?.id]);

  useEffect(() => {
    if (renaming) {
      if (!renameTargetRef.current && activeThread && state?.profileId) {
        renameTargetRef.current = {
          profileId: state.profileId,
          threadId: activeThread.id,
          originalTitle: activeThread.title || '',
          titleLockedByUser: Boolean(activeThread.titleLockedByUser),
        };
      }
      renameCancelRef.current = false;
      setRenameDraft(renameTargetRef.current?.originalTitle ?? activeThread?.title ?? '');
      requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
    }
  }, [renaming]);

  const closeMore = () => {
    setMoreOpen(false);
    setMoreSub(null);
  };

  const startRename = () => {
    if (!activeThread || !state?.profileId) return;
    closeMore();
    renameCancelRef.current = false;
    renameTargetRef.current = {
      profileId: state.profileId,
      threadId: activeThread.id,
      originalTitle: activeThread.title || '',
      titleLockedByUser: Boolean(activeThread.titleLockedByUser),
    };
    setRenameDraft(activeThread.title || '');
    renamingHeaderSignal.value = true;
  };

  const cancelRename = () => {
    renameCancelRef.current = true;
    renameTargetRef.current = null;
    renamingHeaderSignal.value = false;
  };

  const commitRename = async () => {
    if (renameCancelRef.current) return;
    const target = renameTargetRef.current;
    renameCancelRef.current = true;
    renameTargetRef.current = null;
    renamingHeaderSignal.value = false;
    const trimmed = renameDraft.trim();
    if (!target || !trimmed) return;
    // 若标题尚未落用户硬锁，即便原名确认也调用 conversationUpdate 落硬锁防止自动短标题回写。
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

  const handleTogglePin = async () => {
    if (!activeThread) return;
    closeMore();
    const nextPinned = !activeThread.pinned;
    try {
      await getBridge()?.invoke('conversationUpdate', {
        profileId: state.profileId,
        threadId: activeThread.id,
        pinned: nextPinned,
      });
      await refreshConversationCatalog();
      toast(nextPinned ? '已置顶会话' : '已取消置顶');
    } catch (err) {
      toast(err?.message || '操作失败');
    }
  };

  const handleFork = async () => {
    closeMore();
    await forkActiveThread();
  };

  const handleCopy = async kind => {
    closeMore();
    try {
      if (kind === 'path') {
        if (!root) { toast('当前未挂载工作目录'); return; }
        await copyText(root);
        toast(`已复制路径：${root}`);
      } else if (kind === 'content') {
        const liveItems = activeItemsSignal.peek();
        const items = liveItems.length || !state?.items?.length ? liveItems : state.items;
        const md = itemsToPlainMarkdown(activeThread?.title, items);
        await copyText(md);
        toast('已复制会话内容');
      } else if (kind === 'id') {
        if (!activeThread?.id) { toast('暂无活动会话 ID'); return; }
        await copyText(`thecode:${state.profileId}/${activeThread.id}`);
        toast('已复制会话 ID');
      }
    } catch (err) {
      toast(err?.message || '复制失败');
    }
  };

  const handleOpenInApp = async target => {
    closeMore();
    await openProjectInApp(target, root);
  };

  const handleArchive = async () => {
    if (!activeThread) return;
    closeMore();
    try {
      await getBridge()?.invoke('conversationUpdate', {
        profileId: state.profileId,
        threadId: activeThread.id,
        archived: true,
      });
      pruneNavHistoryThread(activeThread.id);
      await refreshConversationCatalog();
      toast('已归档会话，可在「设置 · 数据与归档」中找回');
    } catch (err) {
      toast(err?.message || '归档失败');
    }
  };

  const handleConfirmDelete = async () => {
    setDeleteConfirmOpen(false);
    if (!activeThread) return;
    try {
      await getBridge()?.invoke('conversationDelete', {
        profileId: state.profileId,
        threadId: activeThread.id,
      });
      pruneNavHistoryThread(activeThread.id);
      await refreshConversationCatalog();
      toast('已删除会话');
    } catch (err) {
      toast(err?.message || '删除失败');
    }
  };

  const handleRemoveFromProject = async () => {
    if (!activeThread) return;
    closeMore();
    await moveThreadToProject(activeThread.id, null);
  };

  // 设置壳层（含规则与记忆、插件中心）及 Bot 规划页自成一体，不再在主区顶部重复渲染顶栏
  if (isSettingsShellPage(page) || page === 'bot') return null;

  return (
    <>
      <header class="topbar" id="topbar">
        <div class="workspace-title">
          {page === 'conversation' ? (
            isWelcome ? null : (
              <div class="header-crumb">
                {currentProjectObj ? (
                  <ProjectIcon icon={currentProjectObj.icon} color={currentProjectObj.color} size={14} />
                ) : null}
                {projectName ? <span class="header-folder-pill">{`${projectName} /`}</span> : null}
                {renaming ? (
                  <input
                    ref={renameInputRef}
                    id="header-rename-input"
                    type="text"
                    class="header-rename-input"
                    maxLength={120}
                    value={renameDraft}
                    onInput={e => setRenameDraft(e.currentTarget.value)}
                    onBlur={() => void commitRename()}
                    onKeyDown={e => {
                      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); void commitRename(); }
                      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelRename(); }
                    }}
                  />
                ) : (
                  <span id="workspace-name" class="header-thread-title" title={activeThread?.title || ''}>
                    {activeThread?.title || '新的会话'}
                  </span>
                )}
              </div>
            )
          ) : (
            <span id="workspace-name" class="header-thread-title">{pageNames[page] ?? '工作空间'}</span>
          )}
        </div>

        {page === 'conversation' ? (
          <div class="topbar-actions">
            {/* 新对话欢迎页精简为 2 键（底部终端 + 右侧面板）；发出首条消息进入正式对话后完整展示 4 键 */}
            {!isWelcome ? (
              <>
                {/* 1. ··· 更多操作（Codex 同款悬浮菜单） */}
                <div ref={moreWrapRef} class="topbar-more-wrap">
                  <button
                    id="btn-more"
                    type="button"
                    class={`ghost-icon-btn${moreOpen ? ' is-active' : ''}`}
                    aria-label="更多操作"
                    aria-haspopup="menu"
                    aria-expanded={String(moreOpen)}
                    title="更多操作"
                    onClick={e => {
                      e.stopPropagation();
                      setMoreOpen(v => !v);
                      setMoreSub(null);
                    }}
                  >
                    <Icon id="i-more" />
                  </button>

                  {moreOpen ? (
                    <div id="more-menu" class="codex-more-menu floating-card" role="menu" aria-label="会话更多操作">
                      <button type="button" role="menuitem" class="codex-menu-item" disabled={!activeThread} onClick={startRename}>
                        <span class="codex-menu-left"><Icon id="i-edit" /><span>重命名</span></span>
                        <kbd>R</kbd>
                      </button>

                      <button type="button" role="menuitem" class="codex-menu-item" disabled={!activeThread} onClick={() => void handleTogglePin()}>
                        <span class="codex-menu-left"><Icon id="i-pin" /><span>{activeThread?.pinned ? '取消置顶' : '置顶会话'}</span></span>
                        <kbd>P</kbd>
                      </button>

                      <button type="button" role="menuitem" class="codex-menu-item" disabled={!activeThread} onClick={() => void handleFork()}>
                        <span class="codex-menu-left"><Icon id="i-fork" /><span>创建会话分叉</span></span>
                      </button>

                      <div class="codex-submenu-wrap">
                        <button
                          type="button"
                          role="menuitem"
                          class="codex-menu-item"
                          aria-expanded={String(moreSub === 'copy')}
                          onClick={e => { e.stopPropagation(); setMoreSub(s => (s === 'copy' ? null : 'copy')); }}
                        >
                          <span class="codex-menu-left"><Icon id="i-copy" /><span>复制</span></span>
                          <span class="muted">›</span>
                        </button>
                        {moreSub === 'copy' ? (
                          <div class="codex-submenu floating-card" role="menu">
                            <button type="button" role="menuitem" class="codex-menu-item" onClick={() => void handleCopy('path')}>复制工作目录路径</button>
                            <button type="button" role="menuitem" class="codex-menu-item" disabled={!activeThread} onClick={() => void handleCopy('content')}>复制会话内容</button>
                            <button type="button" role="menuitem" class="codex-menu-item" disabled={!activeThread} onClick={() => void handleCopy('id')}>复制会话 ID</button>
                          </div>
                        ) : null}
                      </div>

                      <div class="codex-submenu-wrap">
                        <button
                          type="button"
                          role="menuitem"
                          class="codex-menu-item"
                          aria-expanded={String(moreSub === 'open')}
                          onClick={e => { e.stopPropagation(); setMoreSub(s => (s === 'open' ? null : 'open')); }}
                        >
                          <span class="codex-menu-left"><Icon id="i-external" /><span>打开方式</span></span>
                          <span class="muted">›</span>
                        </button>
                        {moreSub === 'open' ? (
                          <div class="codex-submenu floating-card" role="menu">
                            <button type="button" role="menuitem" class="codex-menu-item" onClick={() => void handleOpenInApp('vscode')}>VS Code</button>
                            <button type="button" role="menuitem" class="codex-menu-item" onClick={() => void handleOpenInApp('explorer')}>资源管理器</button>
                            <button type="button" role="menuitem" class="codex-menu-item" onClick={() => void handleOpenInApp('terminal')}>系统终端</button>
                          </div>
                        ) : null}
                      </div>

                      <button type="button" role="menuitem" class="codex-menu-item" disabled={!activeThread || isThreadRunning} onClick={() => void handleArchive()}>
                        <span class="codex-menu-left"><Icon id="i-archive" /><span>归档</span></span>
                        <kbd>A</kbd>
                      </button>

                      <button
                        type="button"
                        role="menuitem"
                        class="codex-menu-item is-danger"
                        disabled={!activeThread || isThreadRunning}
                        onClick={() => { closeMore(); setDeleteConfirmOpen(true); }}
                      >
                        <span class="codex-menu-left"><Icon id="i-trash" /><span>删除会话</span></span>
                      </button>

                      {activeThread && threadProject ? (
                        <>
                          <div class="codex-menu-divider" />
                          <div class="codex-menu-section-name truncate">{threadProject.name}</div>
                          <button
                            type="button"
                            role="menuitem"
                            class="codex-menu-item"
                            disabled={isThreadRunning}
                            onClick={() => void handleRemoveFromProject()}
                          >
                            <span class="codex-menu-left truncate">
                              <Icon id="i-folder-minus" />
                              <span class="truncate">{`从“${threadProject.name}”中移除`}</span>
                            </span>
                          </button>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {/* 2. ☑≡ 任务监控（悬浮卡 + 可钉住） */}
                <button
                  id="btn-monitor"
                  type="button"
                  class={`ghost-icon-btn${monitorOpen ? ' is-active' : ''}`}
                  aria-label="任务监控"
                  aria-expanded={String(monitorOpen)}
                  title="任务监控（悬浮卡片，可钉住）"
                  onClick={e => { e.stopPropagation(); closeMore(); toggleMonitorCard(); }}
                >
                  <Icon id="i-checklist" />
                </button>
              </>
            ) : null}

            {/* 3. ⬓ 底部终端面板 */}
            <button
              id="btn-terminal"
              type="button"
              class={`ghost-icon-btn${terminalOpen ? ' is-active' : ''}`}
              aria-label="底部终端面板"
              aria-expanded={String(terminalOpen)}
              title="底部终端面板"
              onClick={e => { e.stopPropagation(); closeMore(); toggleTerminalPane(); }}
            >
              <Icon id="i-bottom-panel" />
            </button>

            {/* 4. ◫ 右侧产物与改动面板 */}
            <button
              id="btn-right-pane"
              type="button"
              class={`ghost-icon-btn right-pane-trigger${rightPaneOpen ? ' is-active' : ''}`}
              aria-label="右侧产物与改动面板"
              aria-expanded={String(rightPaneOpen)}
              title="右侧产物与改动面板"
              onClick={e => { e.stopPropagation(); closeMore(); toggleRightPane(); }}
            >
              <Icon id="i-right-panel" />
              {rightPaneBadge && !rightPaneOpen ? (
                <span id="right-pane-dot" class="right-pane-badge-dot" aria-label="有新成品" />
              ) : null}
            </button>
          </div>
        ) : null}
      </header>

      {/* 二次确认删除弹层 */}
      {deleteConfirmOpen ? (
        <div class="thread-confirm-layer" onPointerDown={e => { if (e.target === e.currentTarget) setDeleteConfirmOpen(false); }}>
          <div ref={deleteConfirmRef} class="thread-confirm" role="alertdialog" aria-modal="true" aria-label="确认删除会话">
            <p>{`删除会话「${activeThread?.title || '当前会话'}」？删除后不可恢复。`}</p>
            <div class="thread-confirm-actions">
              <button ref={deleteCancelBtnRef} type="button" class="button" onClick={() => setDeleteConfirmOpen(false)}>取消</button>
              <button type="button" class="button confirm-danger" onClick={() => void handleConfirmDelete()}>确认删除</button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
