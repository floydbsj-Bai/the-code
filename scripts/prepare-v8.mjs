import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

// Same sandbox-enabled Windows artifacts selected by the upstream MODULE.bazel.
const RELEASE = 'https://github.com/openai/codex/releases/download/rusty-v8-v150.4.0/';
const FILES = [
  ['rusty_v8_ptrcomp_sandbox_release_x86_64-pc-windows-msvc.lib.gz', '732ec5da4243aa166799780c8519a5eea6f32f6e47657a323342794dc3c239d6'],
  ['src_binding_ptrcomp_sandbox_release_x86_64-pc-windows-msvc.rs', 'dabf78ba1faac127660db9862b1d0354175c71b8db2d4fcb5bacbd9c93576b16'],
];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function prepareWindowsV8(projectRoot) {
  if (process.platform !== 'win32' || process.arch !== 'x64') return {};
  const target = await fs.realpath(path.join(projectRoot, 'codex-rs', 'target'));
  const cache = path.join(path.dirname(target), 'v8', '150.4.0');
  await fs.mkdir(cache, { recursive: true });
  for (const [name, expected] of FILES) {
    const file = path.join(cache, name);
    let bytes = await fs.readFile(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (!bytes) {
      console.log(`Downloading pinned upstream build input ${name}`);
      try {
        const response = await fetch(RELEASE + name, { signal: AbortSignal.timeout(180000) });
        if (!response.ok) throw new Error(`V8 input download failed: HTTP ${response.status}`);
        bytes = Buffer.from(await response.arrayBuffer());
      } catch (error) {
        const temporary = file + '.download';
        await fs.lstat(temporary).then(() => { throw new Error(`Previous build download exists: ${temporary}`); }, e => { if (e.code !== 'ENOENT') throw e; });
        try {
          await new Promise((resolve, reject) => {
            const child = spawn('curl.exe', ['--fail', '--location', '--connect-timeout', '15', '--max-time', '180', '--output', temporary, RELEASE + name], { stdio: 'inherit', windowsHide: true });
            child.on('error', reject); child.on('exit', code => code === 0 ? resolve() : reject(new Error(`V8 curl download exited ${code}: ${error.message}`)));
          });
          bytes = await fs.readFile(temporary);
        } finally { await fs.unlink(temporary).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
      }
      if (digest(bytes) !== expected) throw new Error(`V8 input SHA-256 mismatch: ${name}`);
      await fs.writeFile(file, bytes, { flag: 'wx' });
    }
    if (digest(bytes) !== expected) throw new Error(`Cached V8 input SHA-256 mismatch: ${name}`);
  }
  // Cargo's Windows V8 build creates gn_root even with prebuilts. A directory
  // junction provides the same resolved target without symlink privileges.
  const registry = path.join(process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'), 'registry', 'src');
  let v8Source;
  for (const entry of await fs.readdir(registry, { withFileTypes: true })) {
    const candidate = path.join(registry, entry.name, 'v8-150.4.0');
    if (entry.isDirectory() && await fs.stat(path.join(candidate, 'Cargo.toml')).then(s => s.isFile(), () => false)) { v8Source = candidate; break; }
  }
  if (!v8Source) throw new Error('Run cargo fetch --locked before building the Windows V8 companion.');
  const junction = path.join(target, 'dev-small', 'gn_root');
  const existing = await fs.realpath(junction).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (existing && existing.toLowerCase() !== (await fs.realpath(v8Source)).toLowerCase()) throw new Error('Existing gn_root points to a different source; refusing to replace it.');
  if (!existing) { await fs.mkdir(path.dirname(junction), { recursive: true }); await fs.symlink(v8Source, junction, 'junction'); }
  return { RUSTY_V8_ARCHIVE: path.join(cache, FILES[0][0]), RUSTY_V8_SRC_BINDING_PATH: path.join(cache, FILES[1][0]) };
}
