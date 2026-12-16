import { spawn } from 'node:child_process';
import { codeModeHostPath, requireEngineSupport } from '../src/engine-support.mjs';

// Exercise the real companion protocol and V8 runtime without inference/network.
export async function checkCodeMode(enginePath) {
  await requireEngineSupport(enginePath);
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(SystemRoot|WINDIR|SYSTEMDRIVE|TEMP|TMP)$/i.test(name)));
    const child = spawn(codeModeHostPath(enginePath), [], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = Buffer.alloc(0), finished = false;
    const timer = setTimeout(() => finish(new Error('工具运行组件自检超时。')), 10000);
    function finish(error) {
      if (finished) return;
      finished = true; clearTimeout(timer); child.kill();
      error ? reject(error) : resolve({ handshake: true, realV8Execution: true, modelCalls: 0 });
    }
    function send(value) {
      const data = Buffer.from(JSON.stringify(value)), header = Buffer.alloc(4);
      header.writeUInt32LE(data.length); child.stdin.write(Buffer.concat([header, data]));
    }
    child.on('error', finish);
    child.on('exit', code => { if (!finished) finish(new Error(`工具运行组件提前退出：${code}`)); });
    child.stdin.on('error', finish); child.stderr.resume();
    child.stdout.on('data', data => {
      buffer = Buffer.concat([buffer, data]);
      if (buffer.length > 1024 * 1024) return finish(new Error('工具组件自检响应超限。'));
      while (buffer.length >= 4 && buffer.length >= buffer.readUInt32LE(0) + 4) {
        const size = buffer.readUInt32LE(0);
        let message;
        try { message = JSON.parse(buffer.subarray(4, size + 4)); } catch { return finish(new Error('工具组件自检协议无效。')); }
        buffer = buffer.subarray(size + 4);
        if (message.type === 'connection/ready') send({ type: 'operation/request', id: 1, request: { method: 'session/open', sessionId: 'private-engine-check' } });
        else if (message.type === 'operation/response' && message.id === 1 && message.result?.status === 'ok') {
          send({ type: 'operation/request', id: 2, request: { method: 'session/execute', sessionId: 'private-engine-check', request: { tool_call_id: 'check', enabled_tools: [], source: 'text("PRIVATE_V8_OK")', yield_time_ms: 1000, max_output_tokens: 100 } } });
        } else if (message.type === 'execute/initialResponse') {
          const output = message.result?.value?.Result;
          if (message.result?.status !== 'ok' || output?.error_text || !output?.content_items?.some(item => item.text === 'PRIVATE_V8_OK')) return finish(new Error('工具组件未完成真实 V8 自检。'));
          finish();
        } else if (message.result?.status === 'error' || message.type === 'connection/rejected') finish(new Error('工具组件拒绝自检协议。'));
      }
    });
    send({ type: 'connection/hello', supportedVersions: [1], requiredCapabilities: [], optionalCapabilities: [] });
  });
}
