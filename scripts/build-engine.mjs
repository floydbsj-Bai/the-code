import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PROJECT_ROOT } from '../src/agent-host.mjs';
import { prepareWindowsV8 } from './prepare-v8.mjs';

function build(args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('cargo', ['+stable', 'build', '--locked', ...args, '--profile', 'dev-small', '-j', '2'], {
      cwd: path.join(PROJECT_ROOT, 'codex-rs'), env: { ...process.env, ...extraEnv }, stdio: 'inherit', windowsHide: true,
    });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`Rust build exited ${code}`)));
  });
}
try {
  await build(['-p', 'codex-app-server', '--bin', 'bai-agent', '--features', 'bai-relay-only']);
  await build(['-p', 'codex-code-mode-host', '--bin', 'codex-code-mode-host'], await prepareWindowsV8(PROJECT_ROOT));
  // Cargo may hardlink its final binary to deps/. Ship an independent copy,
  // preserving the packaging rule that executable inputs have one link.
  for (const name of ['bai-agent','codex-code-mode-host']) {
    const binary = path.join(PROJECT_ROOT, 'codex-rs', 'target', 'dev-small', process.platform === 'win32' ? name+'.exe' : name);
    if ((await fs.lstat(binary)).nlink > 1) {
      const staged = binary + '.private-copy';
      await fs.copyFile(binary, staged, fs.constants.COPYFILE_EXCL);
      await fs.rename(staged, binary);
    }
  }
} catch (error) { console.error('无法完成专用引擎及工具组件构建：', error.message); process.exitCode = 1; }
