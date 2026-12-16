import { spawn } from 'node:child_process';
import { ENGINE_PATH } from '../src/agent-host.mjs';
import { requireEngineSupport } from '../src/engine-support.mjs';
import { checkCodeMode } from './check-code-mode.mjs';

try {
  await requireEngineSupport(ENGINE_PATH);
  await new Promise((resolve, reject) => {
    const child = spawn(ENGINE_PATH, ['--version'], { stdio: 'inherit', windowsHide: true });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`专用引擎退出：${code}`)));
  });
  console.log(JSON.stringify(await checkCodeMode(ENGINE_PATH)));
} catch (error) { console.error('专用引擎或工具组件不可用：', error.message); process.exitCode = 1; }
