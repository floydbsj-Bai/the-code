import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { displayCombo } from '@ui/keymap.mjs';
import { Icon } from './Icons.jsx';
import {
  busyMethodSignal,
  busySignal,
  canStopComposerTurn,
  catalogRowsSignal,
  channelOnlineSignal,
  commandDialogSignal,
  composerTransitionSignal,
  controlPendingSignal,
  draftTransitionSignal,
  getBridge,
  getCommandReturnFocus,
  hooks,
  hostStateSignal,
  keyBindingsSignal,
  newThread,
  openLocalConversation,
  openSearchHit,
  pageNames,
  setCommandReturnFocus,
  showConversationFind,
  showKnowledge,
  showSettings,
  showShortcutHelp,
  stopComposerTurn,
} from '../store/app-store.js';

const CJK_PATTERN = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
const SQLITE_SEARCH_DEBOUNCE_MS = 160;

function shouldTriggerSqliteSearch(trimmed) {
  if (!trimmed) return false;
  return CJK_PATTERN.test(trimmed) ? trimmed.length >= 1 : trimmed.length >= 2;
}

function formatHitRole(hit) {
  const raw = String(hit?.role ?? hit?.kind ?? '').toLowerCase();
  if (raw === 'user' || raw === 'usermessage') return '你';
  if (raw === 'assistant' || raw === 'agentmessage') return '助手';
  if (raw === 'tool' || raw === 'commandexecution' || raw === 'filechange') return '工具';
  return '';
}

function formatHitTime(raw) {
  if (!raw) return '';
  const ts = typeof raw === 'number' ? raw : Date.parse(String(raw));
  if (!Number.isFinite(ts)) return '';
  try {
    const d = new Date(ts);
    const now = new Date();
    const sameYear = d.getFullYear() === now.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return sameYear ? `${mm}-${dd} ${hh}:${min}` : `${d.getFullYear()}-${mm}-${dd}`;
  } catch {
    return '';
  }
}

export function CommandDialog() {
  const dialogRef = useRef(null);
  const searchRef = useRef(null);
  const itemsRef = useRef(null);
  const openedVersionRef = useRef(0);
  const searchTimerRef = useRef(null);
  const searchSeqRef = useRef(0);
  const [query, setQuery] = useState('');
  const [sqliteHits, setSqliteHits] = useState([]);
  const [sqliteSearching, setSqliteSearching] = useState(false);

  const cmdState = commandDialogSignal.value;
  const state = hostStateSignal.value;
  const catalogRows = catalogRowsSignal.value;
  const bindings = keyBindingsSignal.value;
  const online = channelOnlineSignal.value;
  const busy = busySignal.value;
  const busyMethod = busyMethodSignal.value;
  const controlPending = controlPendingSignal.value;
  const composerTransition = composerTransitionSignal.value;
  const draftTransition = draftTransitionSignal.value;

  const cancelPendingSearch = () => {
    clearTimeout(searchTimerRef.current);
    searchTimerRef.current = null;
    searchSeqRef.current += 1;
    setSqliteSearching(false);
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (cmdState.open) {
      cancelPendingSearch();
      setQuery('');
      setSqliteHits([]);
      openedVersionRef.current = cmdState.version;
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => searchRef.current?.focus());
      } else {
        searchRef.current?.focus();
      }
    } else {
      cancelPendingSearch();
      setSqliteHits([]);
      if (dialog.open || dialog.hasAttribute('open')) {
        if (typeof dialog.close === 'function') dialog.close();
        else dialog.removeAttribute('open');
      }
    }
  }, [cmdState.open, cmdState.version]);

  useEffect(() => () => {
    clearTimeout(searchTimerRef.current);
    searchTimerRef.current = null;
    searchSeqRef.current += 1;
  }, []);

  // Debounced SQLite full-text search across up to 500k local messages.
  useEffect(() => {
    clearTimeout(searchTimerRef.current);
    searchTimerRef.current = null;
    const seq = ++searchSeqRef.current;
    const trimmed = query.trim();
    if (!cmdState.open || !online || !shouldTriggerSqliteSearch(trimmed)) {
      setSqliteSearching(false);
      setSqliteHits([]);
      return;
    }
    const bridge = getBridge();
    if (typeof bridge?.invoke !== 'function') {
      setSqliteSearching(false);
      setSqliteHits([]);
      return;
    }
    setSqliteSearching(true);
    searchTimerRef.current = setTimeout(async () => {
      try {
        const result = await bridge.invoke('conversationSearch', { query: trimmed });
        if (seq !== searchSeqRef.current) return;
        setSqliteHits(Array.isArray(result?.matches) ? result.matches.slice(0, 30) : []);
      } catch {
        if (seq === searchSeqRef.current) setSqliteHits([]);
      } finally {
        if (seq === searchSeqRef.current) setSqliteSearching(false);
      }
    }, SQLITE_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    };
  }, [cmdState.open, online, query, state?.profileId]);

  const newThreadDisabled = !state
    || (busy && busyMethod !== 'send')
    || controlPending
    || composerTransition
    || draftTransition;

  const staticCommands = useMemo(() => [
    ['新的会话', displayCombo(bindings.newThread), () => void newThread(), !newThreadDisabled, false, '常用操作'],
    ...['knowledge', 'extensions', 'settings'].map(page => [
      pageNames[page],
      '打开' + pageNames[page],
      () => (page === 'settings' ? showSettings('general') : page === 'knowledge' ? showKnowledge() : showSettings('extensions')),
      true,
      false,
      '页面',
    ]),
    ...[
      ['general', '常规', '设置 · 常规与偏好'],
      ['appearance', '外观', '设置 · 主题与阅读字号'],
      ['connection', '模型与连接', '设置 · Codex、轻聊天直连与 ACP 引擎'],
      ['bridge', '本地接口', '设置 · 127.0.0.1 与访问令牌'],
      ['data', '数据与归档', '设置 · 组件管理、缓存与已归档会话'],
      ['about', '关于', '设置 · 版本与诊断信息'],
    ].map(([id, label, hint]) => [
      label,
      hint,
      () => showSettings(id),
      Boolean(state),
      false,
      '设置',
    ]),
    ['停止本轮', '中断当前正在执行的任务', stopComposerTurn, canStopComposerTurn(), false, '常用操作'],
    ['浅色模式', '切换为浅色 · 极微暖', () => hooks.appearanceUI?.change({ theme: 'light' }), true, false, '外观'],
    ['深色模式', '切换为深色 · 温润炭灰', () => hooks.appearanceUI?.change({ theme: 'dark' }), true, false, '外观'],
    ['跟随系统外观', '跟随系统自动切换浅色或深色', () => hooks.appearanceUI?.change({ theme: 'system' }), true, false, '外观'],
    ['快捷键速查', displayCombo(bindings.help), () => showShortcutHelp(), true, false, '帮助'],
    ['会话内查找', displayCombo(bindings.find), showConversationFind, Boolean(state?.activeThread && state.items?.length), false, '常用操作'],
  ], [bindings, newThreadDisabled, state]);

  // Merge full catalogRowsSignal + live state.threads without truncating source rows at 50.
  const allActiveSessions = useMemo(() => {
    const currentProfileId = state?.profileId ?? null;
    const projectById = new Map((state?.projects ?? []).map(p => [p.id, p]));
    const catalogById = new Map(
      (catalogRows ?? [])
        .filter(row => !currentProfileId || row.profileId === currentProfileId)
        .map(row => [row.threadId, row]),
    );
    const merged = [];
    const seen = new Set();
    for (const thread of state?.threads ?? []) {
      if (thread.archived) continue;
      seen.add(thread.id);
      const cat = catalogById.get(thread.id);
      const pid = thread.projectId === null
        ? null
        : (typeof thread.projectId === 'string' && projectById.has(thread.projectId) ? thread.projectId : (state?.currentProject?.id ?? null));
      const proj = pid ? projectById.get(pid) : null;
      merged.push({
        profileId: currentProfileId,
        threadId: thread.id,
        title: thread.title || cat?.title || '未命名会话',
        projectName: proj?.name ?? '',
        workspacePath: proj?.path ?? cat?.workspacePath ?? state?.settings?.workspacePath ?? '',
        model: thread.model ?? cat?.model ?? '',
        archived: false,
      });
    }
    for (const row of catalogRows ?? []) {
      if (row.archived) continue;
      if (currentProfileId && row.profileId !== currentProfileId) continue;
      if (seen.has(row.threadId)) continue;
      seen.add(row.threadId);
      merged.push({
        profileId: row.profileId,
        threadId: row.threadId,
        title: row.title || '未命名会话',
        projectName: '',
        workspacePath: row.workspacePath || '',
        model: row.model || '',
        archived: false,
      });
    }
    return merged;
  }, [state?.profileId, state?.threads, state?.projects, state?.currentProject?.id, state?.settings?.workspacePath, catalogRows]);

  const terms = useMemo(
    () => query.trim().normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean),
    [query],
  );

  const filteredCommands = useMemo(() => {
    if (!terms.length) return staticCommands;
    return staticCommands.filter(([label, hint, , , , category]) =>
      terms.every(term => `${label} ${hint} ${category}`.normalize('NFKC').toLowerCase().includes(term)),
    );
  }, [staticCommands, terms]);

  const matchedSessions = useMemo(() => {
    if (!terms.length) return allActiveSessions.slice(0, 15);
    return allActiveSessions
      .filter(row => {
        const hay = `${row.title} ${row.projectName} ${row.workspacePath} ${row.model}`.normalize('NFKC').toLowerCase();
        return terms.every(term => hay.includes(term));
      })
      .slice(0, 30);
  }, [allActiveSessions, terms]);

  const trimmedQuery = query.trim();
  const hasSqliteQuery = shouldTriggerSqliteSearch(trimmedQuery);

  const closeDialog = () => {
    cancelPendingSearch();
    if (commandDialogSignal.value.open) {
      commandDialogSignal.value = { ...commandDialogSignal.value, open: false };
    }
    const dialog = dialogRef.current;
    if (dialog?.open || dialog?.hasAttribute('open')) {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
    }
  };

  const handleBackdropClick = event => {
    const dialog = dialogRef.current;
    if (!dialog || event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) {
      closeDialog();
    }
  };

  const handleClose = () => {
    cancelPendingSearch();
    if (
      !dialogRef.current?.open
      && commandDialogSignal.value.open
      && openedVersionRef.current === commandDialogSignal.value.version
    ) {
      commandDialogSignal.value = { ...commandDialogSignal.value, open: false };
    }
    const target = getCommandReturnFocus();
    setCommandReturnFocus(null);
    if (target?.isConnected && (document.activeElement === document.body || !document.activeElement)) {
      target.focus({ preventScroll: true });
    }
  };

  const runCommand = (label, handler, trusted) => {
    if (label === pageNames.knowledge && !trusted) return;
    closeDialog();
    handler();
  };

  const handleOpenSession = row => {
    closeDialog();
    if (hooks.workflowUI?.openById) {
      void hooks.workflowUI.openById(row.profileId, row.threadId);
    } else {
      void openLocalConversation(row);
    }
  };

  const handleOpenSqliteHit = hit => {
    closeDialog();
    void openSearchHit(hit, { onBeforeOpen: closeDialog });
  };

  const handleSearchKeyDown = event => {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDialog();
      return;
    }
    if (event.key === 'ArrowDown') {
      const first = itemsRef.current?.querySelector('button:not(:disabled)');
      if (first) {
        event.preventDefault();
        first.focus();
      }
      return;
    }
    if (event.key !== 'Enter') return;
    const firstCmd = filteredCommands.find(([, , , enabled = true]) => enabled);
    if (firstCmd) {
      event.preventDefault();
      runCommand(firstCmd[0], firstCmd[2], event.isTrusted);
      return;
    }
    if (online && matchedSessions.length > 0) {
      event.preventDefault();
      handleOpenSession(matchedSessions[0]);
      return;
    }
    if (online && sqliteHits.length > 0) {
      event.preventDefault();
      handleOpenSqliteHit(sqliteHits[0]);
    }
  };

  const handleItemsKeyDown = event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDialog();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = [...(itemsRef.current?.querySelectorAll('button:not(:disabled)') ?? [])];
    const index = items.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    if (event.key === 'Home') items[0]?.focus();
    else if (event.key === 'End') items.at(-1)?.focus();
    else if (event.key === 'ArrowUp') (index === 0 ? searchRef.current : items[index - 1])?.focus();
    else items[Math.min(index + 1, items.length - 1)]?.focus();
  };

  const hasAnyResults = filteredCommands.length > 0 || matchedSessions.length > 0 || sqliteHits.length > 0 || sqliteSearching;

  return (
    <dialog
      ref={dialogRef}
      id="command-dialog"
      aria-labelledby="command-title"
      onClick={handleBackdropClick}
      onClose={handleClose}
    >
      <div class="command-heading">
        <span id="command-title">快捷操作面板</span>
        <button
          id="close-command"
          class="icon-button small"
          type="button"
          aria-label="关闭快捷操作面板 Esc"
          title="关闭快捷操作面板 Esc"
          onClick={closeDialog}
        >
          <Icon id="i-close" />
        </button>
      </div>
      <label class="sr-only" for="command-search">搜索命令、会话或本地消息全文…</label>
      <input
        ref={searchRef}
        id="command-search"
        placeholder="搜索命令、会话或本地消息全文…"
        autocomplete="off"
        value={query}
        onInput={event => setQuery(event.currentTarget.value)}
        onKeyDown={handleSearchKeyDown}
      />
      <div ref={itemsRef} id="command-items" onKeyDown={handleItemsKeyDown}>
        {filteredCommands.length > 0 ? (
          <div class="command-group" data-command-group="commands">
            <div class="command-group-label">快捷命令</div>
            {filteredCommands.map(([label, hint, handler, enabled = true, readonly = false, category = '操作'], idx) => (
              <button
                key={`cmd-${category}-${label}-${idx}`}
                type="button"
                disabled={!enabled}
                aria-label={label}
                title={enabled ? `${category} · ${hint}` : `${label}当前不可用，请等待当前操作完成或确认连接状态。`}
                onClick={event => runCommand(label, handler, event.isTrusted)}
              >
                <span class="command-copy">
                  <strong>{label}</strong>
                  <span class="command-detail">{hint}</span>
                </span>
                <span class="command-category">{category}</span>
                {readonly ? <span class="command-readonly-tag">只读</span> : null}
              </button>
            ))}
          </div>
        ) : null}

        {matchedSessions.length > 0 ? (
          <div class="command-group" data-command-group="sessions">
            <div class="command-group-label">{terms.length ? '匹配会话' : '最近会话'}</div>
            {matchedSessions.map(row => (
              <button
                key={`session-${row.profileId}/${row.threadId}`}
                type="button"
                disabled={!online}
                aria-label={row.title}
                title={row.workspacePath ? `${row.title} · ${row.workspacePath}` : row.title}
                onClick={() => handleOpenSession(row)}
              >
                <span class="command-copy">
                  <strong>{row.title}</strong>
                  <span class="command-detail">{row.projectName || row.workspacePath || '打开会话'}</span>
                </span>
                <span class="command-category">会话</span>
              </button>
            ))}
          </div>
        ) : null}

        {hasSqliteQuery && (sqliteSearching || sqliteHits.length > 0) ? (
          <div class="command-group" data-command-group="sqlite-hits">
            <div class="command-group-label">
              {sqliteSearching ? '消息全文命中（SQLite · 检索中…）' : `消息全文命中（SQLite · ${sqliteHits.length}）`}
            </div>
            {sqliteHits.map((hit, idx) => {
              const roleLabel = formatHitRole(hit);
              const timeLabel = formatHitTime(hit.updatedAt ?? hit.createdAt);
              const isOtherProfile = Boolean(hit.profileId && state?.profileId && hit.profileId !== state.profileId);
              const metaParts = [roleLabel, timeLabel].filter(Boolean);
              return (
                <button
                  key={`hit-${hit.profileId}/${hit.threadId}/${hit.itemId ?? hit.turnId ?? idx}`}
                  type="button"
                  class="command-search-hit"
                  disabled={!online}
                  aria-label={`${hit.title || '未命名会话'} ${hit.snippet || ''}`}
                  onClick={() => handleOpenSqliteHit(hit)}
                >
                  <span class="command-copy">
                    <span class="command-hit-head">
                      <strong>{hit.title || '未命名会话'}</strong>
                      {hit.archived ? <span class="command-hit-badge">已归档</span> : null}
                      {isOtherProfile ? <span class="command-hit-badge">其他连接</span> : null}
                    </span>
                    <span class="command-hit-snippet">{hit.snippet || ''}</span>
                  </span>
                  {metaParts.length > 0 ? (
                    <span class="command-category">{metaParts.join(' · ')}</span>
                  ) : (
                    <span class="command-category">全文</span>
                  )}
                </button>
              );
            })}
          </div>
        ) : null}

        {!hasAnyResults ? (
          <p class="field-note">没有匹配项。</p>
        ) : null}
      </div>
    </dialog>
  );
}
