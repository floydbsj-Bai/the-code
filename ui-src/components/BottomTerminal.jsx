import { useEffect, useRef, useState } from 'preact/hooks';
import { Terminal, FitAddon } from '@ui/vendor/terminal.mjs';
import { Icon } from './Icons.jsx';
import {
  channelOnlineSignal,
  displayProjectPath,
  getBridge,
  hostStateSignal,
  pageSignal,
  projectFocusSignal,
  setTerminalHeight,
  terminalHeightSignal,
  terminalOpenSignal,
  toast,
  toggleTerminalPane,
} from '../store/app-store.js';

const utf8 = new TextEncoder();

function terminalInputChunks(data) {
  const chunks = [];
  let chunk = '', bytes = 0;
  for (const point of data) {
    const length = utf8.encode(point).byteLength;
    if (bytes + length > 16384) { chunks.push(chunk); chunk = ''; bytes = 0; }
    chunk += point;
    bytes += length;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function samePath(a, b) {
  return String(a ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    === String(b ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

const TERMINAL_THEME_LIGHT = Object.freeze({
  background: '#fafafb',
  foreground: '#1d1c1a',
  cursor: '#1d1c1a',
  cursorAccent: '#fafafb',
  selectionBackground: 'rgba(13, 148, 136, 0.22)',
  black: '#1d1c1a',
  red: '#dc2626',
  green: '#15803d',
  yellow: '#a16207',
  blue: '#2563eb',
  magenta: '#9333ea',
  cyan: '#0d9488',
  white: '#6c6a65',
  brightBlack: '#6c6a65',
  brightRed: '#ef4444',
  brightGreen: '#16a34a',
  brightYellow: '#b45309',
  brightBlue: '#3b82f6',
  brightMagenta: '#a855f7',
  brightCyan: '#0f766e',
  brightWhite: '#1d1c1a',
});

const TERMINAL_THEME_DARK = Object.freeze({
  background: '#151514',
  foreground: '#e5e4e0',
  cursor: '#eeede9',
  cursorAccent: '#151514',
  selectionBackground: 'rgba(20, 184, 166, 0.28)',
  black: '#151514',
  red: '#f87171',
  green: '#4ade80',
  yellow: '#facc15',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#2dd4bf',
  white: '#e5e4e0',
  brightBlack: '#9a9892',
  brightRed: '#fca5a5',
  brightGreen: '#86efac',
  brightYellow: '#fde047',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#5eead4',
  brightWhite: '#ffffff',
});

function isOpaqueColor(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return false;
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(raw)) return true;
  if (/^rgb\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\)$/i.test(raw)) return true;
  return false;
}

export function readTerminalTheme() {
  const isDark = document.documentElement.dataset.theme === 'dark';
  const base = isDark ? TERMINAL_THEME_DARK : TERMINAL_THEME_LIGHT;
  const styles = getComputedStyle(document.documentElement);
  const cssBg = styles.getPropertyValue('--term-bg').trim();
  const cssFg = styles.getPropertyValue('--term-fg').trim();
  return {
    ...base,
    background: isOpaqueColor(cssBg) ? cssBg : base.background,
    foreground: isOpaqueColor(cssFg) ? cssFg : base.foreground,
  };
}

// 底部终端面板（方案 B 通宽压底）：严格位于主工作区最底沿，可拖拽调高、自动跟随当前目录、真实可执行命令
export function BottomTerminal() {
  void projectFocusSignal.value;
  const open = terminalOpenSignal.value;
  const height = terminalHeightSignal.value;
  const page = pageSignal.value;
  const state = hostStateSignal.value;
  const online = channelOnlineSignal.value;

  const root = displayProjectPath() || state?.settings?.workspacePath || '';
  const visible = open && page === 'conversation';
  const workspaceId = state?.workspace?.id ?? null;
  const terminalSnapshot = state?.workspace?.terminal ?? null;
  const terminalRoot = state?.workspace?.root ?? '';

  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [dragging, setDragging] = useState(false);

  const canvasRef = useRef(null);
  const termRef = useRef(null);
  const fitRef = useRef(null);
  const busyRef = useRef(false);
  const pendingRootRef = useRef(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const terminalRootRef = useRef(terminalRoot);
  terminalRootRef.current = terminalRoot;
  const resizeCleanupRef = useRef(null);
  const metaRef = useRef({ id: null, end: 0, lastSize: '', writeQueue: Promise.resolve(), queued: 0 });
  const outputRef = useRef(null);
  const rootRef = useRef(root);
  rootRef.current = root;
  const activeSessionRef = useRef(null); // immutable { workspaceId, terminalSessionId } pair
  const snapRef = useRef(terminalSnapshot);
  snapRef.current = terminalSnapshot;
  const cwdMatchesNow = Boolean(terminalRoot && root && samePath(terminalRoot, root));

  const focusTerminalIfSafe = () => {
    if (!visibleRef.current) return;
    const active = document.activeElement;
    if (
      active
      && active !== document.body
      && active !== document.documentElement
      && !active.closest?.('#bottom-terminal, #btn-terminal')
    ) {
      return;
    }
    termRef.current?.focus();
  };
  if (workspaceId && terminalSnapshot?.id && terminalSnapshot.status === 'running') {
    const cur = activeSessionRef.current;
    if (!cur || cur.workspaceId !== workspaceId || cur.terminalSessionId !== terminalSnapshot.id) {
      activeSessionRef.current = { workspaceId, terminalSessionId: terminalSnapshot.id };
    }
  } else if (!workspaceId || !terminalSnapshot || terminalSnapshot.status !== 'running') {
    if (!busyRef.current) activeSessionRef.current = null;
  }

  const fitAndResize = () => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit || !canvasRef.current?.offsetHeight) return;
    try { fit.fit(); } catch { return; }
    const cols = Math.min(300, Math.max(20, term.cols || 80));
    const rows = Math.min(100, Math.max(5, term.rows || 12));
    const sig = `${cols}x${rows}`;
    const snap = snapRef.current;
    const handle = activeSessionRef.current;
    if (snap?.status === 'running' && handle && handle.terminalSessionId === snap.id && sig !== metaRef.current.lastSize) {
      metaRef.current.lastSize = sig;
      void getBridge()?.invoke('terminalResize', {
        workspaceId: handle.workspaceId,
        terminalSessionId: handle.terminalSessionId,
        id: handle.terminalSessionId,
        cols,
        rows,
      }).catch(() => {});
    }
  };

  const ensureTerminalInstance = () => {
    if (termRef.current || !canvasRef.current) return termRef.current;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12.5,
      lineHeight: 1.5,
      fontFamily: '"Cascadia Code", Consolas, monospace',
      theme: readTerminalTheme(),
      minimumContrastRatio: 5,
      scrollback: 2000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(canvasRef.current);
    term.onData(data => {
      const snap = snapRef.current;
      const handle = activeSessionRef.current;
      const rootMatched = Boolean(terminalRootRef.current && rootRef.current && samePath(terminalRootRef.current, rootRef.current));
      if (!channelOnlineSignal.value || snap?.status !== 'running' || !rootMatched || !handle || handle.terminalSessionId !== snap.id) return;
      const bytes = utf8.encode(data).byteLength;
      if (metaRef.current.queued + bytes > 131072) { toast('终端输入过长，请分批粘贴。'); return; }
      const { workspaceId: wsId, terminalSessionId: id } = handle;
      metaRef.current.queued += bytes;
      for (const chunk of terminalInputChunks(data)) {
        metaRef.current.writeQueue = metaRef.current.writeQueue.then(() => {
          const liveHandle = activeSessionRef.current;
          const liveMatched = Boolean(terminalRootRef.current && rootRef.current && samePath(terminalRootRef.current, rootRef.current));
          if (
            !channelOnlineSignal.value
            || !liveMatched
            || snapRef.current?.id !== id
            || snapRef.current?.status !== 'running'
            || !liveHandle
            || liveHandle.workspaceId !== wsId
            || liveHandle.terminalSessionId !== id
          ) return;
          return getBridge().invoke('terminalWrite', { workspaceId: wsId, terminalSessionId: id, id, data: chunk });
        }).catch(err => setErrorMsg(err?.message || '终端写入失败'));
      }
      metaRef.current.writeQueue = metaRef.current.writeQueue.finally(() => {
        metaRef.current.queued = Math.max(0, metaRef.current.queued - bytes);
      });
    });
    termRef.current = term;
    fitRef.current = fit;
    return term;
  };

  const startShell = async (targetRoot = rootRef.current) => {
    if (!targetRoot || !online) return;
    if (busyRef.current) {
      pendingRootRef.current = targetRoot;
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setErrorMsg('');
    try {
      const term = visibleRef.current ? ensureTerminalInstance() : null;
      if (term) fitAndResize();
      const cols = Math.min(300, Math.max(20, term?.cols || 90));
      const rows = Math.min(100, Math.max(5, term?.rows || 10));
      const started = await getBridge().invoke('terminalStart', { root: targetRoot, cols, rows });
      if (started?.workspaceId && (started?.terminalSessionId || started?.id)) {
        activeSessionRef.current = {
          workspaceId: started.workspaceId,
          terminalSessionId: started.terminalSessionId || started.id,
        };
      }
      if (visibleRef.current) {
        requestAnimationFrame(() => {
          if (!visibleRef.current) return;
          fitAndResize();
          focusTerminalIfSafe();
        });
      }
    } catch (err) {
      const msg = err?.message || '终端未能启动';
      const alreadySameDir = snapRef.current?.status === 'running'
        && terminalRootRef.current
        && samePath(terminalRootRef.current, targetRoot);
      if (!(alreadySameDir && /已有终端/.test(msg))) {
        setErrorMsg(msg);
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
      const queuedRoot = pendingRootRef.current;
      pendingRootRef.current = null;
      if (
        queuedRoot
        && visibleRef.current
        && channelOnlineSignal.value
        && (!terminalRootRef.current || !samePath(terminalRootRef.current, queuedRoot) || snapRef.current?.status !== 'running')
      ) {
        void startShell(queuedRoot);
      }
    }
  };

  const stopShell = async () => {
    const snap = snapRef.current;
    const handle = activeSessionRef.current;
    if (!snap || snap.status !== 'running' || !handle || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await getBridge().invoke('terminalStop', {
        workspaceId: handle.workspaceId,
        terminalSessionId: handle.terminalSessionId,
        id: handle.terminalSessionId,
      });
    } catch (err) {
      setErrorMsg(err?.message || '结束终端失败');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const sendCommand = async cmd => {
    if (!cmd) return;
    const snap = snapRef.current;
    if (!snap || snap.status !== 'running') {
      await startShell();
    }
    const live = snapRef.current;
    const handle = activeSessionRef.current;
    if (live?.status === 'running' && handle) {
      await getBridge().invoke('terminalWrite', {
        workspaceId: handle.workspaceId,
        terminalSessionId: handle.terminalSessionId,
        id: handle.terminalSessionId,
        data: `${cmd}\r`,
      }).catch(() => {});
      termRef.current?.focus();
    }
  };

  // 每次可见时挂载全新 xterm 实例；收起（visible -> false）或卸载时彻底销毁实例并重置游标，
  // 杜绝二次重开 DOM 失联变纯白死壳，同时保证重新打开后完整回放 snap.output 并聚焦可敲字。
  useEffect(() => {
    if (!visible) return;
    ensureTerminalInstance();
    let rafId = requestAnimationFrame(() => {
      rafId = 0;
      fitAndResize();
      if (snapRef.current?.status === 'running' && terminalRootRef.current && rootRef.current && samePath(terminalRootRef.current, rootRef.current)) {
        focusTerminalIfSafe();
      }
    });

    const ro = new ResizeObserver(() => fitAndResize());
    if (canvasRef.current) ro.observe(canvasRef.current);
    const mo = new MutationObserver(() => {
      if (termRef.current) {
        termRef.current.options.theme = readTerminalTheme();
      }
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-design', 'data-mica'] });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      mo.disconnect();
      termRef.current?.dispose();
      termRef.current = null;
      fitRef.current = null;
      metaRef.current.id = null;
      metaRef.current.end = 0;
      metaRef.current.lastSize = '';
    };
  }, [visible]);

  // Auto-start shell on open or follow directory switch when open (queue root switch if startup in-flight)
  useEffect(() => {
    if (!visible || !root || !online) return;
    const running = terminalSnapshot?.status === 'running';
    const cwdMatches = terminalRoot && samePath(terminalRoot, root);
    if (!running || !cwdMatches) {
      if (busyRef.current) {
        pendingRootRef.current = root;
      } else {
        void startShell(root);
      }
    }
  }, [visible, root, online]);

  // Stream output from host snapshot into xterm (full replay after reopen because metaRef.end resets to 0)
  useEffect(() => {
    if (!visible || !termRef.current) return;
    let term = termRef.current;
    const snap = terminalSnapshot;
    if (!snap) {
      outputRef.current = null;
      if (metaRef.current.id !== null) {
        term.reset();
        metaRef.current.id = null;
        metaRef.current.end = 0;
        metaRef.current.lastSize = '';
      }
      return;
    }
    const offset = Number(snap.offset) || 0;
    const output = String(snap.output || '');
    if (metaRef.current.id !== snap.id) {
      if (metaRef.current.id !== null) {
        // Recreate xterm cleanly on PTY session ID change so no queued output from previous session bleeds through
        term.dispose();
        termRef.current = null;
        fitRef.current = null;
        term = ensureTerminalInstance();
        if (!term) return;
        requestAnimationFrame(() => fitAndResize());
      } else {
        term.reset();
      }
      metaRef.current.id = snap.id;
      metaRef.current.end = 0;
      metaRef.current.lastSize = '';
    }
    if (outputRef.current?.term !== term || outputRef.current?.id !== snap.id) {
      outputRef.current = { term, id: snap.id, writing: false, latest: null };
    }
    const stream = outputRef.current;
    stream.latest = { offset, output, head: snap.head };
    const pump = () => {
      if (stream.writing || !stream.latest || outputRef.current !== stream || termRef.current !== term) return;
      const next = stream.latest;
      stream.latest = null;
      const last = metaRef.current.end;
      const marker = next.offset > last
        ? `${last === 0 && next.head ? next.head.slice(0, Math.min(1024, next.offset)) : ''}\r\n[部分早期输出已省略]\r\n`
        : '';
      const text = marker + next.output.slice(Math.max(0, last - next.offset));
      if (!text) return;
      metaRef.current.end = next.offset + next.output.length;
      stream.writing = true;
      term.write(text, () => {
        stream.writing = false;
        if (outputRef.current !== stream || termRef.current !== term) return;
        term.scrollToBottom();
        pump();
      });
    };
    pump();
    term.options.disableStdin = !online || snap.status !== 'running' || !cwdMatchesNow;
  }, [visible, terminalSnapshot?.id, terminalSnapshot?.output, terminalSnapshot?.head, terminalSnapshot?.offset, terminalSnapshot?.status, online, cwdMatchesNow]);

  // Clean up window pointer listeners if component unmounts mid-drag
  useEffect(() => () => {
    resizeCleanupRef.current?.();
    resizeCleanupRef.current = null;
  }, []);

  // Drag resize handle
  const onResizePointerDown = event => {
    event.preventDefault();
    resizeCleanupRef.current?.();
    setDragging(true);
    const startY = event.clientY;
    const startH = height;
    const onMove = moveEvent => {
      const next = startH + (startY - moveEvent.clientY);
      setTerminalHeight(next);
    };
    const cleanup = () => {
      setDragging(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null;
      requestAnimationFrame(() => fitAndResize());
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  if (!visible) return null;

  const running = terminalSnapshot?.status === 'running';

  return (
    <>
      <div
        id="bottom-resize-handle"
        class={`resize-h${dragging ? ' dragging' : ''}`}
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整终端高度"
        onPointerDown={onResizePointerDown}
      />
      <section
        id="bottom-terminal"
        class="bottom-terminal"
        style={{ height: `${height}px` }}
        aria-label="底部终端面板"
      >
        <div class="bottom-terminal-head">
          <div class="bottom-terminal-meta">
            <span class={`bottom-terminal-dot${running ? ' is-running' : ''}`} aria-hidden="true" />
            <span class="bottom-terminal-title">终端</span>
            <span class="bottom-terminal-cwd mono truncate" title={root}>{root || '未选择目录'}</span>
            {errorMsg ? <span class="bottom-terminal-err truncate" title={errorMsg}>{errorMsg}</span> : null}
          </div>
          <div class="bottom-terminal-actions">
            <button
              type="button"
              class="ghost-text-btn"
              disabled={!online || busy || !root}
              title="快速运行 git status"
              onClick={() => void sendCommand('git status -sb')}
            >
              git status
            </button>
            <button
              type="button"
              class="ghost-text-btn"
              title="清空终端屏幕"
              onClick={() => {
                termRef.current?.clear();
                termRef.current?.focus();
              }}
            >
              清屏
            </button>
            {running ? (
              <button
                type="button"
                class="ghost-text-btn"
                disabled={busy}
                onClick={() => void stopShell()}
              >
                停止
              </button>
            ) : (
              <button
                type="button"
                class="ghost-text-btn"
                disabled={!online || busy || !root}
                onClick={() => void startShell(root)}
              >
                启动
              </button>
            )}
            <button
              id="bottom-terminal-close"
              type="button"
              class="ghost-icon-btn"
              aria-label="收起终端"
              title="收起终端（重开保留输出）"
              onClick={() => toggleTerminalPane(false)}
            >
              <Icon id="i-close" />
            </button>
          </div>
        </div>
        <div
          ref={canvasRef}
          class="bottom-terminal-canvas"
          onClick={() => termRef.current?.focus()}
        />
      </section>
    </>
  );
}
