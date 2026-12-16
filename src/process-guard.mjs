/**
 * Zero-AV-trigger cross-platform managed process guard and process-tree reaper.
 *
 * Uses strictly signed native OS primitives with zero shell scripting or runtime compilation:
 * - Windows: `taskkill.exe /PID <pid> /T /F` via `execFile(..., { windowsHide: true })`
 *   to terminate an entire process subtree atomically without orphaning grandchildren.
 * - POSIX (macOS/Linux): dedicated process group (`detached: true` on managed spawns)
 *   with graceful `SIGTERM` then `SIGKILL` strictly scoped to tracked process groups
 *   (`entry.pgid === true`) and verified via `process.kill(-pid, 0)`.
 * - Optional hook (`registerNativeJobHelper`) for a future pre-compiled, code-signed
 *   native OS Job Object helper (never runtime source compilation).
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * @typedef {{
 *   enrollSelf?: (pid: number) => Promise<void> | void,
 *   enrollChild?: (pid: number) => Promise<void> | void,
 *   isolateChild?: (pid: number) => Promise<void> | void,
 * }} NativeJobHelper
 */

/** @type {Promise<void> | null} */
let enrollment = null;
let enrollmentGeneration = 0;

/** @type {NativeJobHelper | null} */
let nativeJobHelper = null;

/** @type {Map<number, { child: import('node:child_process').ChildProcess | null, isolated: boolean, pgid: boolean }>} */
const managedChildren = new Map();

let exitHookInstalled = false;

/**
 * Resolve and validate the system `taskkill.exe` executable path from `SystemRoot`.
 * Rejects UNC shares, relative paths, semicolons, and control characters.
 * @returns {string}
 */
function resolveWindowsTaskkillPath() {
  const raw = process.env.SystemRoot;
  const systemRoot = raw === undefined ? 'C:\\Windows' : raw;
  if (
    typeof systemRoot !== 'string'
    || !systemRoot
    || /[\x00-\x1f\x7f;]/.test(systemRoot)
    || /^(?:\\\\|\/\/)/.test(systemRoot)
    || !/^[A-Za-z]:[\\/]/.test(systemRoot)
  ) {
    throw new Error('SystemRoot 不是合法的本地绝对路径');
  }
  return path.win32.join(path.win32.normalize(systemRoot), 'System32', 'taskkill.exe');
}

/**
 * Register an optional pre-compiled signed native Job Object helper (or `null` to clear).
 * Runtime compilation is never permitted here; only a pre-built helper object with callback methods is accepted.
 * @param {NativeJobHelper | null} helper
 */
export function registerNativeJobHelper(helper) {
  if (helper !== null && (typeof helper !== 'object' || Array.isArray(helper))) {
    throw new TypeError('Native Job helper 必须是对象或 null。');
  }
  enrollmentGeneration++;
  nativeJobHelper = helper;
  enrollment = null;
}

/**
 * Return the currently registered optional native Job helper, if any.
 * @returns {NativeJobHelper | null}
 */
export function getNativeJobHelper() {
  return nativeJobHelper;
}

/**
 * Check whether an OS process with `pid` is currently alive.
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Check whether any process in POSIX process group `pgid` is still alive (`process.kill(-pgid, 0)`).
 * Always returns `false` on Windows.
 * @param {number} pgid
 * @returns {boolean}
 */
function isProcessGroupAlive(pgid) {
  if (process.platform === 'win32' || !Number.isSafeInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Check whether a tracked target (process, or POSIX process group when `usePgid === true`) still has live processes.
 * @param {number} pid
 * @param {boolean} usePgid
 * @returns {boolean}
 */
function isTrackedTargetAlive(pid, usePgid) {
  if (isProcessAlive(pid)) return true;
  return usePgid ? isProcessGroupAlive(pid) : false;
}

/**
 * Explicitly track a managed subprocess PID (e.g. a PTY process owned by `WorkspaceTerminal`)
 * so host shutdown and reaper utilities can clean up its process tree.
 * @param {number} pid
 * @param {{ isolated?: boolean, pgid?: boolean }} [meta]
 * @returns {boolean}
 */
export function trackManagedPid(pid, { isolated = false, pgid = false } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  installExitCleanupHook();
  const existing = managedChildren.get(pid);
  managedChildren.set(pid, {
    child: existing?.child ?? null,
    isolated: Boolean(isolated || existing?.isolated),
    pgid: Boolean(pgid || existing?.pgid),
  });
  return true;
}

/**
 * Untrack a managed subprocess PID once it has fully exited.
 * @param {number} pid
 * @returns {boolean}
 */
export function untrackManagedPid(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  return managedChildren.delete(pid);
}

/**
 * Register a managed child process for process-tree cleanup and auto-untrack it upon exit
 * (on POSIX with `pgid: true`, keeps tracking if descendant group members remain alive).
 * @param {import('node:child_process').ChildProcess} child
 * @param {{ isolated?: boolean, pgid?: boolean }} [meta]
 */
function trackManagedChild(child, { isolated = false, pgid = false } = {}) {
  const pid = child?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  const existing = managedChildren.get(pid);
  const entry = {
    child,
    isolated: Boolean(isolated || existing?.isolated),
    pgid: Boolean(pgid || existing?.pgid),
  };
  managedChildren.set(pid, entry);
  if (!existing && typeof child.once === 'function') {
    const cleanup = () => {
      const current = managedChildren.get(pid);
      if (current?.child !== child) return;
      // On POSIX PGID-tracked trees, keep tracking if any descendant in the process group survived root exit.
      if (process.platform !== 'win32' && current.pgid && isProcessGroupAlive(pid)) return;
      managedChildren.delete(pid);
    };
    child.once('exit', cleanup);
    child.once('close', cleanup);
  }
}

/**
 * Best-effort synchronous process-tree cleanup invoked only if the host process exits
 * with managed child processes still alive (never touches externally detached processes).
 */
function installExitCleanupHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    if (!managedChildren.size) return;
    let taskkill = null;
    if (process.platform === 'win32') {
      try { taskkill = resolveWindowsTaskkillPath(); } catch { taskkill = null; }
    }
    for (const [pid, entry] of [...managedChildren.entries()]) {
      const usePgid = process.platform !== 'win32' && entry.pgid === true;
      if (!isTrackedTargetAlive(pid, usePgid)) continue;
      if (process.platform === 'win32') {
        if (!taskkill) continue;
        try {
          execFileSync(taskkill, ['/PID', String(pid), '/T', '/F'], {
            windowsHide: true,
            timeout: 2500,
            stdio: 'ignore',
          });
        } catch { /* Process may have exited concurrently */ }
      } else {
        if (usePgid) {
          try { process.kill(-pid, 'SIGKILL'); continue; } catch { /* Fall back to single pid */ }
        }
        try { process.kill(pid, 'SIGKILL'); } catch { /* Already exited */ }
      }
    }
    managedChildren.clear();
  });
}

/**
 * Return PIDs of currently tracked managed child processes (or live POSIX process groups).
 * @returns {number[]}
 */
export function getTrackedManagedPids() {
  const live = [];
  for (const [pid, entry] of managedChildren.entries()) {
    const usePgid = process.platform !== 'win32' && entry.pgid === true;
    if (isTrackedTargetAlive(pid, usePgid)) live.push(pid);
    else managedChildren.delete(pid);
  }
  return live;
}

/**
 * Extract all terminated PIDs reported by `taskkill.exe /PID <pid> /T /F` stdout
 * across English and localized Windows builds (including Chinese GBK bytes preceding `PID`).
 * @param {string | Buffer | null | undefined} output
 * @returns {number[]}
 */
export function parseTaskkillPids(output) {
  if (!output) return [];
  const text = Buffer.isBuffer(output) ? output.toString('latin1') : String(output);
  const pids = new Set();
  for (const line of text.split(/\r?\n/)) {
    // Each taskkill /T line lists the terminated PID first, then "(child process of PID <parent>)"
    // which for the root child is our own `process.pid`! Only take the first PID per line and never self.
    const match = /(?:^|[^A-Za-z0-9_])PID[^\d]{1,24}(\d+)/i.exec(line);
    if (!match) continue;
    const num = Number(match[1]);
    if (Number.isSafeInteger(num) && num > 0 && num !== process.pid) pids.add(num);
  }
  return [...pids];
}

/**
 * Terminate a Windows process tree via `taskkill.exe /PID <pid> /T /F` and return
 * both completion status and every PID mentioned in the terminated subtree.
 * @param {number} pid
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, pids: number[] }>}
 */
function killWindowsProcessTree(pid, { timeoutMs = 4000 } = {}) {
  let taskkill;
  try {
    taskkill = resolveWindowsTaskkillPath();
  } catch {
    return Promise.resolve({ ok: !isProcessAlive(pid), pids: [] });
  }
  return new Promise(resolve => {
    execFile(
      taskkill,
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024, encoding: 'buffer' },
      (error, stdout) => {
        const pids = parseTaskkillPids(stdout);
        resolve({ ok: !error || !isProcessAlive(pid), pids });
      },
    );
  });
}

/**
 * Terminate an entire process tree using native OS primitives:
 * - Windows: `taskkill.exe /PID <pid> /T /F` (hidden, zero shell).
 * - POSIX: negative process-group signal `process.kill(-pid, signal)` ONLY when `useProcessGroup`
 *   is explicitly enabled or the PID is tracked with `pgid === true`; otherwise signals `pid` alone.
 *
 * @param {number} pid
 * @param {{ timeoutMs?: number, signal?: NodeJS.Signals, useProcessGroup?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export async function killProcessTree(pid, { timeoutMs = 4000, signal = 'SIGKILL', useProcessGroup } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (process.platform !== 'win32') {
    const usePgid = useProcessGroup !== undefined
      ? Boolean(useProcessGroup)
      : managedChildren.get(pid)?.pgid === true;
    if (usePgid) {
      try {
        process.kill(-pid, signal);
        return true;
      } catch {
        // Group may have no remaining members or leader exited before setpgid; fall back to single pid.
      }
    }
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  const result = await killWindowsProcessTree(pid, { timeoutMs });
  return result.ok;
}

/**
 * Gracefully stop a managed child or PID, then force-terminate its entire process tree
 * so neither children nor grandchildren survive as zombies.
 *
 * On Windows, invokes `taskkill.exe /PID <pid> /T /F` BEFORE closing `stdin` so fast-exiting
 * parents cannot exit first and break the PPID tree. On POSIX, sweeps `-pid` only when
 * `entry.pgid === true` and confirms the entire process group is dead via `process.kill(-pid, 0)`.
 *
 * @param {import('node:child_process').ChildProcess | number} target
 * @param {{ graceMs?: number, timeoutMs?: number }} [options]
 * @returns {Promise<{ pid: number | null, exited: boolean, forced: boolean }>}
 */
export async function reapProcessTree(target, { graceMs = 1200, timeoutMs = 4000 } = {}) {
  const pid = typeof target === 'number' ? target : target?.pid;
  const entry = Number.isSafeInteger(pid) && pid > 0 ? managedChildren.get(pid) : undefined;
  const child = typeof target === 'number' ? (entry?.child ?? null) : target;
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { pid: null, exited: true, forced: false };
  }

  const usePgid = process.platform !== 'win32' && entry?.pgid === true;

  const waitAllDead = async (pids, maxWaitMs) => {
    const deadline = Date.now() + Math.max(0, maxWaitMs);
    while (Date.now() < deadline) {
      if (pids.every(p => !isTrackedTargetAlive(p, p === pid ? usePgid : false))) return true;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return pids.every(p => !isTrackedTargetAlive(p, p === pid ? usePgid : false));
  };

  if (!isTrackedTargetAlive(pid, usePgid)) {
    try { child?.stdin?.end?.(); } catch {}
    managedChildren.delete(pid);
    return { pid, exited: true, forced: false };
  }

  if (process.platform === 'win32') {
    // CRITICAL: On Windows, execute `taskkill.exe /PID <pid> /T /F` BEFORE closing `child.stdin`
    // or waiting for voluntary exit. Processes such as `codex-app-server.exe` exit promptly on
    // stdin EOF while leaving background grandchildren (e.g. `git.exe`) alive; once the parent
    // PID disappears, `taskkill /T` can no longer walk its PPID subtree and grandchildren leak.
    const childClosed = child && typeof child.once === 'function' && child.exitCode === null && child.signalCode == null
      ? new Promise(resolve => {
          const onClose = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            child.removeListener?.('close', onClose);
            resolve();
          }, Math.min(timeoutMs, 1500));
          timer.unref?.();
          child.once('close', onClose);
        })
      : Promise.resolve();
    const { pids: killedPids } = await killWindowsProcessTree(pid, { timeoutMs });
    try { child?.stdin?.end?.(); } catch {}
    const treePids = [...new Set([pid, ...killedPids])];
    const [dead] = await Promise.all([
      waitAllDead(treePids, Math.min(timeoutMs, 1500)),
      childClosed,
    ]);
    // Allow Windows NTFS & minifilter kernel handles from force-terminated descendants
    // (such as background `git.exe` processes) to finish releasing before callers rename/remove dirs.
    if (dead) {
      await new Promise(resolve => setTimeout(resolve, 80));
      managedChildren.delete(pid);
    }
    return { pid, exited: dead, forced: true };
  }

  try { child?.stdin?.end?.(); } catch {}

  // POSIX: send SIGTERM first (to `-pid` strictly when `usePgid === true`), then SIGKILL after graceMs.
  // Also sweeps surviving descendants in the process group even if the root PID already exited!
  await killProcessTree(pid, { signal: 'SIGTERM', timeoutMs, useProcessGroup: usePgid });
  if (graceMs > 0) {
    const voluntary = await waitAllDead([pid], graceMs);
    if (voluntary) {
      managedChildren.delete(pid);
      return { pid, exited: true, forced: false };
    }
  }
  await killProcessTree(pid, { signal: 'SIGKILL', timeoutMs, useProcessGroup: usePgid });
  const dead = await waitAllDead([pid], Math.min(timeoutMs, 1500));
  if (dead) managedChildren.delete(pid);
  return { pid, exited: dead, forced: true };
}

/**
 * Reap all currently tracked managed child process trees cleanly.
 * @param {{ graceMs?: number, timeoutMs?: number }} [options]
 * @returns {Promise<Array<{ pid: number | null, exited: boolean, forced: boolean }>>}
 */
export async function reapAllManagedProcesses({ graceMs = 1200, timeoutMs = 4000 } = {}) {
  const entries = [...managedChildren.entries()];
  const results = await Promise.all(
    entries.map(([pid, info]) => reapProcessTree(info.child ?? pid, { graceMs, timeoutMs })),
  );
  return results;
}

/**
 * Verify native OS process-tree guard availability (and enroll with any optional pre-compiled native Job helper).
 * Concurrent calls within the same generation share the same pending promise; failures and helper switches
 * clear stale enrollments cleanly with zero generation races.
 * @returns {Promise<void>}
 */
export function ensureProcessGuard() {
  installExitCleanupHook();
  if (enrollment) return enrollment;

  const gen = enrollmentGeneration;
  const helper = nativeJobHelper;

  if (process.platform !== 'win32') {
    if (!helper?.enrollSelf) return Promise.resolve();
    const pending = Promise.resolve()
      .then(() => helper.enrollSelf(process.pid))
      .then(
        () => {
          if (gen !== enrollmentGeneration && enrollment === pending) enrollment = null;
        },
        error => {
          if (enrollment === pending) enrollment = null;
          throw error;
        },
      );
    enrollment = pending;
    return pending;
  }

  const pending = (async () => {
    let taskkill;
    try {
      taskkill = resolveWindowsTaskkillPath();
      const info = await fs.stat(taskkill);
      if (!info.isFile()) {
        throw new Error('系统 taskkill.exe 不是普通可执行文件');
      }
    } catch (error) {
      throw new Error(`Windows 进程树托管失败，已取消启动：${String(error?.message || error).slice(0, 400)}`);
    }
    if (helper?.enrollSelf) {
      await helper.enrollSelf(process.pid);
    }
  })().then(
    () => {
      if (gen !== enrollmentGeneration && enrollment === pending) enrollment = null;
    },
    error => {
      if (enrollment === pending) enrollment = null;
      throw error;
    },
  );
  enrollment = pending;
  return pending;
}

/**
 * Spawn a managed child process tracked for zero-zombie process-tree cleanup.
 * On POSIX, creates a dedicated process group (`detached: true`) unless caller explicitly overrides `detached`.
 * If an optional `nativeJobHelper.enrollChild` throws, the spawned child tree is reaped before rethrowing.
 *
 * @param {string} file
 * @param {string[]} [args]
 * @param {import('node:child_process').SpawnOptions} [options]
 * @returns {Promise<import('node:child_process').ChildProcess>}
 */
export async function spawnManaged(file, args = [], options = {}) {
  await ensureProcessGuard();
  const spawnOptions = process.platform !== 'win32' && options && options.detached === undefined
    ? { ...options, detached: true }
    : options;
  const child = spawn(file, args, spawnOptions);
  const hasPgid = process.platform !== 'win32' && Boolean(spawnOptions?.detached);
  trackManagedChild(child, { pgid: hasPgid });
  const helper = nativeJobHelper;
  if (helper?.enrollChild && Number.isSafeInteger(child.pid) && child.pid > 0) {
    try {
      await helper.enrollChild(child.pid);
    } catch (error) {
      await reapProcessTree(child, { graceMs: 0 }).catch(() => {});
      throw error;
    }
  }
  return child;
}

/**
 * Register a managed engine child for isolated process-tree cleanup (and optional pre-compiled native Job helper).
 * Preserves existing `pgid` metadata if the child was spawned via `spawnManaged`.
 * @param {import('node:child_process').ChildProcess} child
 * @returns {Promise<void>}
 */
export async function isolateManagedChild(child) {
  if (!child || !Number.isSafeInteger(child.pid) || child.pid <= 0) return;
  installExitCleanupHook();
  trackManagedChild(child, { isolated: true });
  const helper = nativeJobHelper;
  if (helper?.isolateChild) {
    await helper.isolateChild(child.pid);
  }
}

/**
 * Estimate Windows command-line length for validation against the Win32 32,767-char CreateProcessW limit.
 * @param {string} value
 * @returns {string}
 */
function quoteWindowsArg(value) {
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')}"`;
}

/**
 * Launch an external application fully detached from the host process tree (not tracked by managed cleanup).
 * Uses native OS process creation via `child_process.spawn(..., { detached: true, shell: false })`.
 *
 * @param {string} file
 * @param {string[]} [args]
 * @param {{ cwd?: string, windowsHide?: boolean }} [options]
 * @returns {Promise<number>}
 */
export async function spawnExternalDetached(file, args = [], { cwd = process.cwd(), windowsHide = false } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0') ||
      typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0') ||
      typeof windowsHide !== 'boolean' || !Array.isArray(args) ||
      Array.from(args).some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new TypeError('外部应用启动参数无效。');
  }
  const directory = await fs.realpath(cwd);
  if (!(await fs.stat(directory)).isDirectory()) throw new Error('外部应用的工作目录无效。');
  const application = path.normalize(file);

  if (process.platform === 'win32') {
    if (!/^(?:[a-z]:\\|\\\\[^\\?.]+\\[^\\]+\\)/i.test(application) || path.extname(application).toLowerCase() !== '.exe') {
      throw new TypeError('外部应用必须是绝对路径的 Windows 可执行文件。');
    }
    const commandLine = [application, ...args].map(quoteWindowsArg).join(' ');
    if (commandLine.length >= 32_767) throw new RangeError('外部应用启动参数过长。');
  }

  const child = spawn(application, args, {
    cwd: directory,
    windowsHide,
    detached: true,
    stdio: 'ignore',
    shell: false,
  });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  const pid = child.pid;
  child.unref();
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('无法确认外部应用进程。');
  return pid;
}
