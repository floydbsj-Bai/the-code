import { spawn } from 'node:child_process';
import path from 'node:path';

// 退出兜底：宿主 close() 已负责停止引擎与终端；这里在其后再查一次本进程
// 的直接子进程，把仍然存活的非 Electron 子进程（引擎、终端宿主及其衍生
// 进程）连同子树一起结束，避免退出后留下孤儿进程继续占用数据根或端口。
// Electron 自己的渲染/GPU/崩溃上报辅助进程（与主进程同一可执行文件）
// 由 Electron 负责退出，不在此处理。

export function strayChildren(processes, { parentPid, electronExe }) {
  const own = typeof electronExe === 'string' ? path.resolve(electronExe).toLowerCase() : null;
  return (Array.isArray(processes) ? processes : []).filter(entry => Number.isInteger(entry?.pid) && entry.pid > 0
    && entry.parentPid === parentPid && entry.pid !== parentPid
    && !(own && typeof entry.executablePath === 'string' && path.resolve(entry.executablePath).toLowerCase() === own));
}

function run(file, args, timeoutMs, onSpawn) {
  return new Promise(resolve => {
    let output = '', settled = false;
    let child;
    try { child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { resolve(null); return; }
    onSpawn?.(child.pid);
    const finish = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } finish(null); }, timeoutMs);
    child.stdout.on('data', chunk => { if (output.length < 256 * 1024) output += chunk.toString(); });
    child.once('error', () => finish(null));
    child.once('close', code => finish(code === 0 ? output : null));
  });
}

const systemTool = (...parts) => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', ...parts);

export async function listChildProcesses(parentPid, { timeoutMs = 5000 } = {}) {
  if (process.platform !== 'win32' || !Number.isInteger(parentPid)) return [];
  const script = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${parentPid}" | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath | ConvertTo-Json -Compress`;
  let queryPid = null;
  const output = await run(systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], timeoutMs, pid => { queryPid = pid; });
  if (!output?.trim()) return [];
  try {
    const parsed = JSON.parse(output);
    // 查询用的 PowerShell 自己也是本进程的子进程，必须排除。
    return (Array.isArray(parsed) ? parsed : [parsed]).filter(entry => entry && entry.ProcessId !== queryPid).map(entry => ({
      pid: entry.ProcessId, parentPid: entry.ParentProcessId, name: entry.Name, executablePath: entry.ExecutablePath ?? null,
    }));
  } catch { return []; }
}

export async function killProcessTree(pid, { timeoutMs = 5000 } = {}) {
  if (process.platform !== 'win32') { try { process.kill(pid, 'SIGKILL'); return true; } catch { return false; } }
  return (await run(systemTool('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], timeoutMs)) !== null;
}

export async function sweepChildProcesses({ parentPid = process.pid, electronExe = process.execPath, log } = {}) {
  const strays = strayChildren(await listChildProcesses(parentPid), { parentPid, electronExe });
  const killed = [];
  for (const entry of strays) {
    if (await killProcessTree(entry.pid)) killed.push({ pid: entry.pid, name: entry.name });
  }
  if (strays.length) log?.warn('exit.sweep', { found: strays.map(({ pid, name }) => ({ pid, name })), killed });
  return { found: strays.length, killed };
}
