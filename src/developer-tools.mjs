import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const win = path.win32;
function resolveAsarUnpacked(filePath) {
  const marker = `${path.sep}app.asar${path.sep}`;
  const idx = filePath.toLowerCase().indexOf(marker.toLowerCase());
  if (idx >= 0) {
    const unpacked = `${filePath.slice(0, idx)}${path.sep}app.asar.unpacked${filePath.slice(idx + `${path.sep}app.asar`.length)}`;
    if (existsSync(unpacked)) return unpacked;
  }
  return filePath;
}
// This path moves with the application in both source and portable layouts.
// Neither an environment variable nor a parent process PATH can redirect it.
export const MANAGED_TOOLS_DIRECTORY = resolveAsarUnpacked(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'bin'));

function managedToolsAvailable() {
  try {
    for (const directory of [path.dirname(MANAGED_TOOLS_DIRECTORY), MANAGED_TOOLS_DIRECTORY]) {
      const info = lstatSync(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) return false;
    }
    return ['rg.exe', 'node.exe'].some(command => regularFile(path.join(MANAGED_TOOLS_DIRECTORY, command)));
  } catch { return false; }
}

function environmentDirectory(env, name, fallback) {
  const key = Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase());
  const value = key === undefined ? fallback : env[key];
  return typeof value === 'string' && win.isAbsolute(value) && !/[\x00-\x1f\x7f;]/.test(value)
    ? win.normalize(value) : fallback;
}

function regularFile(file) {
  try { const info = lstatSync(file); return info.isFile() && !info.isSymbolicLink(); }
  catch { return false; }
}

function directoryNames(root) {
  try { return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(entry => entry.name); }
  catch { return []; }
}

function rustToolchain(home) {
  if (!home) return null;
  const rustup = win.join(home, '.rustup');
  let selected;
  try {
    // Read only rustup's bounded installation metadata, never credentials or PATH.
    const file = win.join(rustup, 'settings.toml');
    const info = lstatSync(file);
    if (info.isFile() && !info.isSymbolicLink() && info.size <= 64 * 1024) {
      selected = /^default_toolchain\s*=\s*"([A-Za-z0-9._-]+)"\s*$/m.exec(readFileSync(file, 'utf8'))?.[1];
    }
  } catch { /* An unconfigured rustup installation simply supplies no default. */ }
  // Use direct toolchain binaries: rustup shims otherwise resolve against the
  // terminal's intentionally private USERPROFILE and fail to find installed Rust.
  const names = selected ? [selected] : directoryNames(win.join(rustup, 'toolchains')).filter(name => /^stable-[A-Za-z0-9._-]+$/.test(name)).sort();
  for (const name of names) {
    const bin = win.join(rustup, 'toolchains', name, 'bin');
    if (regularFile(win.join(bin, 'cargo.exe')) && regularFile(win.join(bin, 'rustc.exe'))) return bin;
  }
  return null;
}

// Only fixed installation layouts and the explicitly trusted host executable
// contribute entries. Inherited PATH, registry commands, startup scripts and
// arbitrary environment-supplied tool roots are never searched or executed.
export function windowsDeveloperPath({ parentEnv = process.env, executablePath = process.execPath } = {}) {
  const systemRoot = environmentDirectory(parentEnv, 'SystemRoot', 'C:\\Windows');
  const programFiles = environmentDirectory(parentEnv, 'ProgramFiles', 'C:\\Program Files');
  const programFilesX86 = environmentDirectory(parentEnv, 'ProgramFiles(x86)', undefined);
  const home = environmentDirectory(parentEnv, 'USERPROFILE', undefined);
  const localAppData = home ? win.join(home, 'AppData', 'Local') : undefined;
  const system32 = win.join(systemRoot, 'System32');
  const entries = [system32, systemRoot, win.join(system32, 'Wbem'), win.join(system32, 'WindowsPowerShell', 'v1.0')];
  if (process.platform === 'win32' && managedToolsAvailable()) entries.unshift(MANAGED_TOOLS_DIRECTORY);
  // In production this is process.execPath, whose directory is already executing
  // the host. Explicit injection remains available to the terminal's unit tests.
  const executable = environmentDirectory({ executablePath }, 'executablePath', undefined);
  if (executable) entries.push(win.dirname(executable));
  const add = (dir, commands) => { if (commands.every(command => regularFile(win.join(dir, command)))) entries.push(dir); };
  for (const root of [programFiles, programFilesX86].filter(Boolean)) {
    // Optional PowerShell 7 is discoverable as pwsh. The terminal's default
    // remains the OS Windows PowerShell chosen by WorkspaceTerminal.
    add(win.join(root, 'PowerShell', '7'), ['pwsh.exe']);
    add(win.join(root, 'nodejs'), ['node.exe']);
    add(win.join(root, 'Git', 'cmd'), ['git.exe']);
  }
  if (localAppData) {
    add(win.join(localAppData, 'Programs', 'nodejs'), ['node.exe']);
    add(win.join(localAppData, 'Programs', 'Git', 'cmd'), ['git.exe']);
  }
  const pythonRoots = [localAppData && win.join(localAppData, 'Programs', 'Python'), programFiles, programFilesX86].filter(Boolean);
  for (const root of pythonRoots) {
    for (const name of directoryNames(root).filter(name => /^Python3\d+[A-Za-z0-9._-]*$/.test(name)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
      const dir = win.join(root, name);
      add(dir, ['python.exe']);
      if (regularFile(win.join(dir, 'python.exe'))) add(win.join(dir, 'Scripts'), ['pip.exe']);
    }
  }
  const rust = rustToolchain(home);
  if (rust) entries.push(rust);
  // Do not add .cargo/bin: rustup shims depend on a different home and user
  // installed commands are not part of this fixed development-tool allowlist.
  return [...new Map(entries.map(entry => [entry.toLowerCase(), entry])).values()].join(';');
}
