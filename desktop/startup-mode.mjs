import fs from 'node:fs';
import path from 'node:path';

export const WAKE_SIGNAL_FILE = '.wake-signal';
export const isBackgroundLaunch = argv => argv.slice(0, argv.indexOf('--') === -1 ? argv.length : argv.indexOf('--')).includes('--background');

export async function startBackgroundServices(host, onError) {
  const state = host.state();
  if (state.hasKey && state.settings && !state.chatPaused && state.phase === 'disconnected') {
    await host.connect().catch(onError);
  }
}

export function sendWakeSignal(runtimeRoot) {
  if (!runtimeRoot) return false;
  try {
    fs.mkdirSync(runtimeRoot, { recursive: true });
    fs.writeFileSync(path.join(runtimeRoot, WAKE_SIGNAL_FILE), `${Date.now()}:${process.pid}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function watchWakeSignal(runtimeRoot, onWake, { debounceMs = 150, minTimestampMs = Date.now() } = {}) {
  if (!runtimeRoot || typeof onWake !== 'function') return { close() {} };
  const signalPath = path.join(runtimeRoot, WAKE_SIGNAL_FILE);
  let timer = null;
  let closed = false;
  const readSignalTime = () => {
    try {
      const raw = fs.readFileSync(signalPath, 'utf8').trim();
      const parsed = Number(raw.split(':')[0]);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
      return fs.statSync(signalPath).mtimeMs;
    } catch {
      return null;
    }
  };
  const trigger = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!closed) onWake();
    }, debounceMs);
  };
  const consume = (checkMinTime = false) => {
    if (closed) return;
    const signalTime = readSignalTime();
    if (signalTime === null) return;
    try { fs.rmSync(signalPath, { force: true }); } catch { /* ignore */ }
    if (!checkMinTime || signalTime >= minTimestampMs) trigger();
  };
  let watcher = null;
  try {
    fs.mkdirSync(runtimeRoot, { recursive: true });
    watcher = fs.watch(runtimeRoot, (_eventType, filename) => {
      if (!filename || String(filename) === WAKE_SIGNAL_FILE) consume(false);
    });
    watcher.on('error', () => { /* keep app alive if fs.watch fails */ });
  } catch {
    watcher = null;
  }
  // Check any signal written after this process started but before fs.watch attached; purge older stale signals.
  consume(true);
  return {
    close() {
      if (closed) return;
      closed = true;
      if (timer) { clearTimeout(timer); timer = null; }
      try { watcher?.close(); } catch { /* ignore */ }
      try { fs.rmSync(signalPath, { force: true }); } catch { /* ignore */ }
    },
  };
}
