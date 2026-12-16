import os from 'node:os';
import fs from 'node:fs/promises';

export const LOW_WATER_BYTES = 512 * 1024 * 1024;
export const LOG_FILE_BYTES = 5 * 1024 * 1024;
export const LOG_FILE_COUNT = 3;
export const SHUTDOWN_MS = 8000;
export const TRUNCATED = '\n[…输出已截断…]\n';

export function checkMemoryBudget({ free = os.freemem, minimum = LOW_WATER_BYTES } = {}) {
  const available = free();
  return { available, ok: available >= minimum };
}

export async function requireDiskBudget(root, { statfs = fs.statfs, minimum = LOW_WATER_BYTES } = {}) {
  const volume = await statfs(root, { bigint: true });
  if (BigInt(volume.bavail) * BigInt(volume.bsize) < BigInt(minimum)) {
    throw Object.assign(new Error('数据盘可用空间不足，暂缓新写入。请释放一些空间后再试，现有恢复点已保留。'), { code: 'DISK_LOW_WATER' });
  }
}

export function boundOutput(text, limit) {
  if (text.length <= limit) return text;
  const head = Math.floor((limit - TRUNCATED.length) / 2);
  return text.slice(0, head) + TRUNCATED + text.slice(-(limit - TRUNCATED.length - head));
}

export function appendOutput(previous, delta, limit) {
  const marker = previous.indexOf(TRUNCATED);
  if (marker < 0) return boundOutput(previous + (delta.length > limit ? boundOutput(delta, limit * 2) : delta), limit);
  const prefix = previous.slice(0, marker + TRUNCATED.length);
  const tailSize = limit - prefix.length;
  return prefix + (previous.slice(prefix.length) + delta.slice(-tailSize)).slice(-tailSize);
}

export function appendTail(previous, delta, limit) {
  let tail = (previous.slice(-limit) + delta.slice(-limit)).slice(-limit);
  if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
  return { tail, dropped: previous.length + delta.length - tail.length };
}
