import fs from 'node:fs';
import path from 'node:path';
import { LOG_FILE_BYTES, LOG_FILE_COUNT } from '../src/resource-guard.mjs';

// 主进程诊断日志：只记录桌面壳自身的异常与生命周期事件（崩溃、无响应、
// 启动失败、退出清理），写在数据根的 desktop/logs 下（运行快照本就排除
// desktop 目录）。写入同步完成——崩溃路径上来不及等异步 I/O。
// 绝不写入密钥、令牌、口令；写之前统一脱敏，并限制单条长度与文件总量。

export const LOG_LIMITS = Object.freeze({ maxBytes: LOG_FILE_BYTES, keep: LOG_FILE_COUNT - 1, entryChars: 4000 });

const SECRET_PATTERNS = [
  [/\b(sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, '$1-***'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***'],
  [/\b(authorization|proxy-authorization)\s*[:=]\s*[^\s,;"']+(?:\s+[^\s,;"']+)?/gi, '$1: ***'],
  [/(["']?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|pwd|client[_-]?secret)["']?\s*[:=]\s*)(["'])[^"']*\2/gi, '$1$2***$2'],
  [/\b((?:api[_-]?key|apikey|access[_-]?token|token|secret|password|passwd|pwd|key)=)[^\s&"']+/gi, '$1***'],
  [/(\/\/[^\s/:@]+:)[^\s/@]+@/g, '$1***@'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, 'gh*_***'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA***'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, 'jwt-***'],
];

export function redact(value) {
  let text = typeof value === 'string' ? value : value instanceof Error ? `${value.name}: ${value.message}\n${value.stack ?? ''}` : (() => {
    try { return JSON.stringify(value); } catch { return String(value); }
  })();
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  return text;
}

export function formatEntry(level, event, detail, now = new Date()) {
  const body = detail === undefined || detail === null ? '' : ' ' + redact(detail).replace(/\r?\n/g, '\n    ');
  const line = `${now.toISOString()} [${level}] ${String(event).replace(/[^\w.:-]/g, '_').slice(0, 64)}${body}`;
  return (line.length > LOG_LIMITS.entryChars ? line.slice(0, LOG_LIMITS.entryChars) + ' …（已截断）' : line) + '\n';
}

function rotate(file, keep) {
  fs.rmSync(keep ? `${file}.${keep}` : file, { force: true });
  for (let index = keep; index >= 1; index--) {
    const from = index === 1 ? file : `${file}.${index - 1}`;
    const to = `${file}.${index}`;
    if (fs.existsSync(from)) fs.renameSync(from, to);
  }
}

export function createDiagnosticsLog(file, { maxBytes = LOG_LIMITS.maxBytes, keep = LOG_LIMITS.keep } = {}) {
  let ready = false, broken = false;
  function write(level, event, detail) {
    if (broken || !file) return false;
    try {
      if (!ready) {
        const directory = path.dirname(file), base = path.basename(file);
        fs.mkdirSync(directory, { recursive: true });
        for (const name of fs.readdirSync(directory)) {
          if (!name.startsWith(base + '.')) continue;
          const suffix = name.slice(base.length + 1);
          const target = path.join(directory, name);
          if (/^(?:[\da-f-]{36}\.)?tmp$/.test(suffix)
              || /^\d+$/.test(suffix) && (Number(suffix) > keep || fs.lstatSync(target).size > maxBytes)) {
            fs.rmSync(target, { force: true });
          }
        }
        ready = true;
      }
      const entry = formatEntry(level, event, detail);
      if (Buffer.byteLength(entry) > maxBytes) return false;
      let size = 0;
      try { size = fs.statSync(file).size; } catch { size = 0; }
      if (size > maxBytes) { fs.rmSync(file); size = 0; }
      if (size > 0 && size + Buffer.byteLength(entry) > maxBytes) rotate(file, keep);
      fs.appendFileSync(file, entry, { encoding: 'utf8', mode: 0o600 });
      return true;
    } catch {
      // 日志盘满或目录不可写时静默停用，不能让诊断本身再制造崩溃。
      broken = true;
      return false;
    }
  }
  return {
    file,
    info: (event, detail) => write('info', event, detail),
    warn: (event, detail) => write('warn', event, detail),
    error: (event, detail) => write('error', event, detail),
  };
}
