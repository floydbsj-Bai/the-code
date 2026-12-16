import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { displayCombo } from '@ui/keymap.mjs';
import { copyText } from '@ui/messages.mjs';
import { canGoBack, canGoForward } from '../lib/nav-history.js';
import { FrozenIcon } from './Icons.jsx';
import { ProjectIcon } from './ProjectIcon.jsx';
import {
  catalogRowsSignal,
  channelOnlineSignal,
  getBridge,
  getState,
  go,
  hooks,
  hostStateSignal,
  keyBindingsSignal,
  navigateBack,
  navigateForward,
  navHistorySignal,
  newThread,
  openLocalConversation,
  openProjectModal,
  openSearchHit,
  selectSidebarProject,
  showSettings,
  showShortcutHelp,
  toast,
  toggleNav,
  toggleRightPane,
  toggleTerminalPane,
  toggleTopSearch,
  topSearchOpenSignal,
} from '../store/app-store.js';

const MENU_CATEGORIES = [
  { id: 'file', label: '文件' },
  { id: 'edit', label: '编辑' },
  { id: 'view', label: '视图' },
  { id: 'help', label: '帮助' },
];

export function Titlebar() {
  const headerRef = useRef(null);
  const menuBtnRef = useRef(null);
  const menuCardRef = useRef(null);
  const searchBtnRef = useRef(null);
  const searchCardRef = useRef(null);
  const searchInputRef = useRef(null);
  const searchTimerRef = useRef(null);
  const searchStampRef = useRef(0);

  const [maximized, setMaximized] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuCategory, setMenuCategory] = useState('file');
  const [menuPos, setMenuPos] = useState({ left: 138, top: 40 });
  const [searchPos, setSearchPos] = useState({ left: 108, top: 40 });
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState(null);

  const navHistory = navHistorySignal.value;
  const bindings = keyBindingsSignal.value;
  const state = hostStateSignal.value;
  const catalogRows = catalogRowsSignal.value;
  const online = channelOnlineSignal.value;
  const searchOpen = topSearchOpenSignal.value;

  const canBack = canGoBack(navHistory);
  const canForward = canGoForward(navHistory);

  useEffect(() => {
    const controls = window.independentAgent?.windowControls;
    if (!controls) return;
    const sync = value => setMaximized(Boolean(value));
    const unsubscribe = controls.onMaximizedChange?.(sync);
    controls.state?.().then(st => sync(st?.maximized)).catch(() => {});
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = event => {
      if (menuCardRef.current?.contains(event.target) || menuBtnRef.current?.contains(event.target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        menuBtnRef.current?.focus({ preventScroll: true });
      }
    };
    const onResize = () => setMenuOpen(false);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [menuOpen]);

  // Global topbar search popover lifecycle: anchor, focus, outside click, Escape, and stale-request invalidation
  useEffect(() => {
    if (!searchOpen) {
      clearTimeout(searchTimerRef.current);
      searchStampRef.current += 1;
      setSearchHits(null);
      return;
    }
    setMenuOpen(false);
    if (searchBtnRef.current) {
      const rect = searchBtnRef.current.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - 360);
      setSearchPos({
        left: Math.min(Math.max(8, Math.round(rect.left)), maxLeft),
        top: Math.round(rect.bottom + 4),
      });
    }
    searchInputRef.current?.focus({ preventScroll: true });
    searchInputRef.current?.select?.();
    requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true });
    });
    const onPointerDown = event => {
      if (searchCardRef.current?.contains(event.target) || searchBtnRef.current?.contains(event.target)) return;
      topSearchOpenSignal.value = false;
    };
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        topSearchOpenSignal.value = false;
        searchBtnRef.current?.focus({ preventScroll: true });
      }
    };
    const onResize = () => { topSearchOpenSignal.value = false; };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [searchOpen]);

  useEffect(() => () => {
    clearTimeout(searchTimerRef.current);
    searchStampRef.current += 1;
  }, []);

  // Invalidate cached full-text hits whenever active profile changes
  useEffect(() => {
    searchStampRef.current += 1;
    setSearchHits(null);
  }, [state?.profileId]);

  const handleSearchInput = value => {
    setSearchQuery(value);
    const trimmed = value.trim();
    clearTimeout(searchTimerRef.current);
    const stamp = ++searchStampRef.current;
    setSearchHits(null);
    const hasCjk = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/.test(trimmed);
    if ((hasCjk ? trimmed.length < 1 : trimmed.length < 2) || !online) return;
    searchTimerRef.current = setTimeout(async () => {
      try {
        const result = await getBridge()?.invoke('conversationSearch', { query: trimmed });
        if (stamp !== searchStampRef.current) return;
        setSearchHits(result?.matches?.slice(0, 20) ?? []);
      } catch {
        if (stamp === searchStampRef.current) setSearchHits(null);
      }
    }, 200);
  };

  // Trigger content search if popover re-opens with an existing query
  useEffect(() => {
    if (!searchOpen) return;
    const trimmed = searchQuery.trim();
    const hasCjk = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/.test(trimmed);
    if ((hasCjk ? trimmed.length >= 1 : trimmed.length >= 2) && online && searchHits === null) {
      handleSearchInput(searchQuery);
    }
  }, [searchOpen]);

  const activeThreads = useMemo(() => {
    const currentProfileId = state?.profileId ?? null;
    const projectById = new Map((state?.projects ?? []).map(p => [p.id, p]));
    const catalogById = new Map(
      (catalogRows ?? [])
        .filter(r => !currentProfileId || r.profileId === currentProfileId)
        .map(r => [r.threadId, r])
    );
    const rows = [];
    const seen = new Set();
    for (const t of state?.threads ?? []) {
      if (t.archived) continue;
      seen.add(t.id);
      const cat = catalogById.get(t.id);
      const pid = t.projectId === null ? null : (typeof t.projectId === 'string' && projectById.has(t.projectId) ? t.projectId : (state?.currentProject?.id ?? null));
      const proj = pid ? projectById.get(pid) : null;
      rows.push({
        profileId: currentProfileId,
        threadId: t.id,
        title: t.title || cat?.title || '新的会话',
        projectName: proj?.name ?? '',
        workspacePath: proj?.path ?? cat?.workspacePath ?? state?.settings?.workspacePath ?? '',
        archived: false,
      });
    }
    for (const cat of catalogRows ?? []) {
      if (cat.archived) continue;
      if (currentProfileId && cat.profileId !== currentProfileId) continue;
      if (seen.has(cat.threadId)) continue;
      rows.push({
        profileId: cat.profileId,
        threadId: cat.threadId,
        title: cat.title || '新的会话',
        projectName: '',
        workspacePath: cat.workspacePath || '',
        archived: false,
      });
    }
    return rows;
  }, [state?.profileId, state?.threads, state?.projects, state?.currentProject?.id, catalogRows]);

  const validProjects = useMemo(
    () => (state?.projects ?? []).filter(p => p.pathValid !== false),
    [state?.projects]
  );

  const needle = searchQuery.trim().toLowerCase();
  const matchedProjects = useMemo(() => {
    if (!needle) return validProjects.slice(0, 4);
    return validProjects.filter(p =>
      p.name.toLowerCase().includes(needle) || (p.path || '').toLowerCase().includes(needle)
    ).slice(0, 6);
  }, [validProjects, needle]);

  const matchedThreads = useMemo(() => {
    if (!needle) return activeThreads.slice(0, 5);
    return activeThreads.filter(row =>
      row.title.toLowerCase().includes(needle)
      || (row.projectName || '').toLowerCase().includes(needle)
      || (row.workspacePath || '').toLowerCase().includes(needle)
    ).slice(0, 8);
  }, [activeThreads, needle]);

  const handleOpenSearchHit = hit => openSearchHit(hit, {
    onBeforeOpen: () => {
      topSearchOpenSignal.value = false;
    },
  });

  const handleHeaderDblClick = async event => {
    const controls = window.independentAgent?.windowControls;
    if (!controls) return;
    if (event.target.closest('button, a, input, select, textarea, summary, label, details, [role="button"], .titlebar-menu-card, .top-search-card')) return;
    try { setMaximized(Boolean(await controls.toggleMaximize())); } catch { /* shell gone */ }
  };

  const toggleMenu = event => {
    event.stopPropagation();
    topSearchOpenSignal.value = false;
    setMenuOpen(prev => {
      const next = !prev;
      if (next && menuBtnRef.current) {
        const rect = menuBtnRef.current.getBoundingClientRect();
        const maxLeft = Math.max(8, window.innerWidth - 300);
        setMenuPos({
          left: Math.min(Math.round(rect.left), maxLeft),
          top: Math.round(rect.bottom + 4),
        });
      }
      return next;
    });
  };

  const runDesktopMenuAction = async (actionName, fallback) => {
    setMenuOpen(false);
    const controls = window.independentAgent?.windowControls;
    if (typeof controls?.menuAction === 'function') {
      try {
        await controls.menuAction(actionName);
        return;
      } catch (err) {
        if (!fallback) toast(err?.message || '操作失败');
      }
    }
    if (typeof fallback === 'function') await fallback();
  };

  const openSettingsSection = section => {
    setMenuOpen(false);
    showSettings(section || 'general');
  };

  const handleToggleTheme = () => {
    setMenuOpen(false);
    const current = hooks.appearanceUI?.theme ?? document.documentElement.dataset.theme ?? 'light';
    const nextTheme = current === 'dark' ? 'light' : 'dark';
    hooks.appearanceUI?.change({ theme: nextTheme });
  };

  const copyVersionFallback = async () => {
    const s = getState();
    const b = s?.build;
    const text = [
      `The Code ${b?.display ?? s?.version ?? '未知'}`,
      `构建号：${b?.buildId ?? '开发模式'}`,
      `源码提交：${b?.git?.commit ?? '未知'}`,
      `数据目录：${s?.installation?.runtimeRoot ?? '未知'}`,
    ].join('\n');
    try {
      await copyText(text);
      toast('已复制版本与诊断信息');
    } catch {
      toast('复制失败');
    }
  };

  const hasDesktopShell = typeof window !== 'undefined' && typeof window.independentAgent?.windowControls?.menuAction === 'function';

  const menuItemsByCategory = {
    file: [
      { label: '新的会话', shortcut: displayCombo(bindings.newThread), onClick: () => { setMenuOpen(false); void newThread(); } },
      { label: '新建项目…', onClick: () => { setMenuOpen(false); openProjectModal('create'); } },
      { label: '设置', shortcut: 'Ctrl+,', onClick: () => openSettingsSection('general') },
      { label: '程序与数据位置', onClick: () => openSettingsSection('data') },
      { type: 'sep' },
      {
        label: '关闭窗口',
        shortcut: 'Ctrl+W',
        disabled: !hasDesktopShell,
        onClick: () => {
          setMenuOpen(false);
          void window.independentAgent?.windowControls?.close?.().catch(() => {});
        },
      },
      {
        label: '退出 The Code',
        danger: true,
        disabled: !hasDesktopShell,
        onClick: () => void runDesktopMenuAction('quit'),
      },
    ],
    edit: [
      { label: '撤销', shortcut: 'Ctrl+Z', onClick: () => void runDesktopMenuAction('undo', () => { try { document.execCommand('undo'); } catch {} }) },
      { label: '重做', shortcut: 'Ctrl+Y', onClick: () => void runDesktopMenuAction('redo', () => { try { document.execCommand('redo'); } catch {} }) },
      { type: 'sep' },
      { label: '剪切', shortcut: 'Ctrl+X', onClick: () => void runDesktopMenuAction('cut', () => { try { document.execCommand('cut'); } catch {} }) },
      { label: '复制', shortcut: 'Ctrl+C', onClick: () => void runDesktopMenuAction('copy', () => { try { document.execCommand('copy'); } catch {} }) },
      { label: '粘贴', shortcut: 'Ctrl+V', onClick: () => void runDesktopMenuAction('paste', () => { try { document.execCommand('paste'); } catch {} }) },
      { label: '全选', shortcut: 'Ctrl+A', onClick: () => void runDesktopMenuAction('selectAll', () => { try { document.execCommand('selectAll'); } catch {} }) },
    ],
    view: [
      { label: '展开 / 收起侧栏', shortcut: displayCombo(bindings.nav), onClick: () => { setMenuOpen(false); toggleNav(); } },
      { label: '底部终端面板', onClick: () => { setMenuOpen(false); toggleTerminalPane(); } },
      { label: '右侧产物与改动面板', onClick: () => { setMenuOpen(false); toggleRightPane(); } },
      { label: '切换浅色 / 深色', onClick: handleToggleTheme },
      { type: 'sep' },
      { label: '放大', shortcut: 'Ctrl+=', disabled: !hasDesktopShell, onClick: () => void runDesktopMenuAction('zoom-in') },
      { label: '缩小', shortcut: 'Ctrl+-', disabled: !hasDesktopShell, onClick: () => void runDesktopMenuAction('zoom-out') },
      { label: '实际大小', shortcut: 'Ctrl+0', disabled: !hasDesktopShell, onClick: () => void runDesktopMenuAction('zoom-reset') },
      { type: 'sep' },
      { label: '重新加载界面', onClick: () => void runDesktopMenuAction('reload', () => location.reload()) },
      { label: '开发者工具', disabled: !hasDesktopShell, onClick: () => void runDesktopMenuAction('toggle-devtools') },
      { label: '切换全屏', shortcut: 'F11', disabled: !hasDesktopShell, onClick: () => void runDesktopMenuAction('toggle-fullscreen') },
    ],
    help: [
      { label: '关于 The Code', onClick: () => openSettingsSection('about') },
      {
        label: '检查更新',
        onClick: () => void runDesktopMenuAction('check-update', () => openSettingsSection('about')),
      },
      { label: '快捷键一览', onClick: () => { setMenuOpen(false); showShortcutHelp(); } },
      { type: 'sep' },
      {
        label: '复制版本信息',
        disabled: !state,
        onClick: () => void runDesktopMenuAction('copy-version', copyVersionFallback).then(() => { if (hasDesktopShell) toast('已复制版本信息'); }),
      },
      {
        label: '打开诊断日志文件夹',
        disabled: !hasDesktopShell,
        onClick: () => void runDesktopMenuAction('open-logs'),
      },
    ],
  };

  const handleMin = () => {
    void window.independentAgent?.windowControls?.minimize?.().catch(() => {});
  };

  const handleMax = async () => {
    const controls = window.independentAgent?.windowControls;
    if (!controls?.toggleMaximize) return;
    try { setMaximized(Boolean(await controls.toggleMaximize())); } catch { /* shell gone */ }
  };

  const handleClose = () => {
    void window.independentAgent?.windowControls?.close?.().catch(() => {});
  };

  const maxLabel = maximized ? '还原' : '最大化';
  const hasAnySearchMatch = matchedProjects.length > 0 || matchedThreads.length > 0 || Boolean(searchHits?.length);

  return (
    <header
      ref={headerRef}
      class="window-titlebar"
      data-maximized={maximized ? '' : undefined}
      onDblClick={handleHeaderDblClick}
    >
      {/* 左侧 5 图形极简顶栏：[◫] 精准中轴对齐下方 52px 窄轨 + ← / → / 🔍 / ≡ */}
      <div class="titlebar-left">
        <div class="titlebar-rail-slot">
          <button
            id="toggle-nav"
            type="button"
            class="tb-icon-btn"
            aria-label="展开或收起侧栏"
            aria-controls="sidebar"
            aria-expanded="true"
            title={`展开/收起侧栏 ${displayCombo(bindings.nav)}`}
            onClick={() => { setMenuOpen(false); topSearchOpenSignal.value = false; toggleNav(); }}
          >
            <FrozenIcon name="sidebar" size={16.5} />
          </button>
        </div>

        <div class="titlebar-nav-group">
          <button
            id="go-back"
            type="button"
            class="tb-icon-btn"
            aria-label="后退"
            title="后退"
            disabled={!canBack}
            onClick={() => { setMenuOpen(false); topSearchOpenSignal.value = false; void navigateBack(); }}
          >
            <svg width="16.5" height="16.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M15 6l-6 6 6 6" />
            </svg>
          </button>

          <button
            id="go-forward"
            type="button"
            class="tb-icon-btn"
            aria-label="前进"
            title="前进"
            disabled={!canForward}
            onClick={() => { setMenuOpen(false); topSearchOpenSignal.value = false; void navigateForward(); }}
          >
            <svg width="16.5" height="16.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M9 6l6 6-6 6" />
            </svg>
          </button>

          <button
            ref={searchBtnRef}
            id="titlebar-search-btn"
            type="button"
            class={`tb-icon-btn${searchOpen ? ' is-active' : ''}`}
            aria-label="全局搜索"
            aria-expanded={String(searchOpen)}
            aria-controls="top-search-popover"
            title="全局搜索会话与项目（Ctrl+Shift+F）"
            onClick={event => {
              event.stopPropagation();
              setMenuOpen(false);
              toggleTopSearch();
            }}
          >
            <FrozenIcon name="search" size={16.5} />
          </button>

          <button
            ref={menuBtnRef}
            id="titlebar-menu-btn"
            type="button"
            class={`tb-icon-btn${menuOpen ? ' is-active' : ''}`}
            aria-label="应用菜单"
            aria-haspopup="menu"
            aria-expanded={String(menuOpen)}
            title="菜单（文件 / 编辑 / 视图 / 帮助）"
            onClick={toggleMenu}
          >
            <FrozenIcon name="menu" size={16.5} />
          </button>
        </div>
      </div>

      {/* 顶栏 🔍 全局搜索浮层（Antigravity 同款快捷入口，支持项目/对话/全文消息内容搜索与 Esc 关闭） */}
      {searchOpen ? (
        <div
          ref={searchCardRef}
          id="top-search-popover"
          class="top-search-card floating-card"
          role="region"
          aria-label="全局搜索会话与项目"
          style={{ left: `${searchPos.left}px`, top: `${searchPos.top}px` }}
          onClick={e => e.stopPropagation()}
        >
          <div class="top-search-input-wrap">
            <FrozenIcon name="search" size={14} className="top-search-icon" />
            <label class="sr-only" for="top-search-input">搜索会话、项目或消息内容</label>
            <input
              ref={searchInputRef}
              id="top-search-input"
              type="search"
              class="top-search-input"
              placeholder="搜索会话、项目或消息内容…"
              autocomplete="off"
              value={searchQuery}
              onInput={e => handleSearchInput(e.currentTarget.value)}
            />
            {searchQuery ? (
              <button
                type="button"
                class="top-search-clear"
                aria-label="清空搜索"
                onClick={() => {
                  handleSearchInput('');
                  searchInputRef.current?.focus({ preventScroll: true });
                }}
              >
                ×
              </button>
            ) : null}
          </div>

          <div class="top-search-results">
            {matchedProjects.length > 0 ? (
              <div class="top-search-group">
                <div class="top-search-group-label">{needle ? '匹配项目' : '项目'}</div>
                {matchedProjects.map(project => (
                  <button
                    key={project.id}
                    type="button"
                    class="top-search-item"
                    data-search-project={project.id}
                    onClick={async () => {
                      topSearchOpenSignal.value = false;
                      const ok = await selectSidebarProject(project.path, project.id);
                      if (ok) go('conversation');
                    }}
                  >
                    <ProjectIcon icon={project.icon} color={project.color} size={13.5} />
                    <span class="top-search-item-main">
                      <span class="top-search-item-title truncate">{project.name}</span>
                      <span class="top-search-item-sub mono truncate">{project.path}</span>
                    </span>
                  </button>
                ))}
              </div>
            ) : null}

            {matchedThreads.length > 0 ? (
              <div class="top-search-group">
                <div class="top-search-group-label">{needle ? '匹配会话' : '最近会话'}</div>
                {matchedThreads.map(row => (
                  <button
                    key={`${row.profileId}/${row.threadId}`}
                    type="button"
                    class="top-search-item"
                    data-search-thread={row.threadId}
                    onClick={async () => {
                      topSearchOpenSignal.value = false;
                      await openLocalConversation(row);
                    }}
                  >
                    <span class="top-search-item-main">
                      <span class="top-search-item-title truncate">{row.title}</span>
                      {row.projectName ? <span class="top-search-item-sub truncate">{row.projectName}</span> : null}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}

            {searchHits && searchHits.length > 0 ? (
              <div id="thread-search-results" class="top-search-group">
                <div class="top-search-group-label">{`内容命中（${searchHits.length}）`}</div>
                {searchHits.map(hit => (
                  <button
                    key={`${hit.profileId}/${hit.threadId}/${hit.itemId}`}
                    type="button"
                    class="thread-search-hit top-search-hit"
                    onClick={() => void handleOpenSearchHit(hit)}
                  >
                    <strong class="truncate">{hit.archived ? `${hit.title}（已归档）` : hit.title}</strong>
                    <span>{hit.snippet}</span>
                  </button>
                ))}
              </div>
            ) : null}

            {!hasAnySearchMatch ? (
              <div class="top-search-empty">
                {needle ? '未找到匹配的会话或项目' : '暂无可搜索的会话或项目'}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* ≡ 折叠桌面菜单两栏浮层（固定视口定位，不被裁切） */}
      {menuOpen ? (
        <div
          ref={menuCardRef}
          id="titlebar-menu-popover"
          class="titlebar-menu-card floating-card"
          role="menu"
          aria-label="桌面应用菜单"
          style={{ left: `${menuPos.left}px`, top: `${menuPos.top}px` }}
          onClick={e => e.stopPropagation()}
        >
          <div class="titlebar-menu-cats" role="tablist" aria-label="菜单分类">
            {MENU_CATEGORIES.map(cat => (
              <button
                key={cat.id}
                type="button"
                role="tab"
                data-menu-category={cat.id}
                aria-selected={String(menuCategory === cat.id)}
                class={`titlebar-menu-cat${menuCategory === cat.id ? ' is-active' : ''}`}
                onMouseEnter={() => setMenuCategory(cat.id)}
                onClick={() => setMenuCategory(cat.id)}
              >
                <span>{cat.label}</span>
                <span class="titlebar-menu-chevron" aria-hidden="true">›</span>
              </button>
            ))}
          </div>
          <div class="titlebar-menu-items" role="menu">
            {(menuItemsByCategory[menuCategory] ?? []).map((item, idx) => {
              if (item.type === 'sep') {
                return <div key={`sep-${idx}`} class="titlebar-menu-sep" role="separator" />;
              }
              return (
                <button
                  key={item.label}
                  type="button"
                  role="menuitem"
                  class={`titlebar-menu-item${item.danger ? ' is-danger' : ''}`}
                  disabled={Boolean(item.disabled)}
                  onClick={item.onClick}
                >
                  <span>{item.label}</span>
                  {item.shortcut ? <kbd>{item.shortcut}</kbd> : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* 右侧 Windows 11 / WinUI 3 像素级统一三键（全部 10×10 画布 · 1.1px 细线几何 SVG） */}
      <div class="window-controls" id="window-controls">
        <button class="window-btn" id="tb-min" type="button" aria-label="最小化" title="最小化" onClick={handleMin}>
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" aria-hidden="true">
            <path d="M0.5 5h9" />
          </svg>
        </button>
        <button class="window-btn" id="tb-max" type="button" aria-label={maxLabel} title={maxLabel} onClick={handleMax}>
          <svg class="tb-icon-max" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.1" aria-hidden="true">
            <rect x="0.75" y="0.75" width="8.5" height="8.5" rx="1.2" />
          </svg>
          <svg class="tb-icon-restore" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" aria-hidden="true">
            <rect x="0.75" y="2.45" width="6.8" height="6.8" rx="1.1" />
            <path d="M2.55 2.45V1.85A1.1 1.1 0 0 1 3.65 0.75H8.15A1.1 1.1 0 0 1 9.25 1.85V6.35A1.1 1.1 0 0 1 8.15 7.45H7.55" />
          </svg>
        </button>
        <button class="window-btn window-close" id="tb-close" type="button" aria-label="关闭" title="关闭" onClick={handleClose}>
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" aria-hidden="true">
            <path d="M1.2 1.2L8.8 8.8M8.8 1.2L1.2 8.8" />
          </svg>
        </button>
      </div>
    </header>
  );
}
