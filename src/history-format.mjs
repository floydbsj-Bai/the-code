import path from 'node:path';
import fs from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { assertNoLinks } from './profile-store.mjs';

export const HISTORY_PRODUCT = 'bai-inert-history-archive';
export const HISTORY_APPLICATION_ID = 0x42414948;
export const HISTORY_ID = /^ha-[a-f0-9]{32}$/;
export const HISTORY_LIMITS = Object.freeze({
  files: 10000, directories: 10000, sourceFile: 256 * 1024 * 1024,
  decodedFile: 512 * 1024 * 1024, decodedTotal: 12 * 1024 ** 3,
  line: 8 * 1024 * 1024, message: 64000, messages: 2000000,
  manifest: 64 * 1024, archives: 200, context: 20000, selected: 30,
});
export const containsPath = (parent, child) => {
  const relative = path.relative(parent, child);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
};
export function historyAbsolute(value) {
  if (typeof value !== 'string' || value.length > 4096 || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw new Error('历史来源必须是明确的绝对目录。');
  const result = path.resolve(value);
  if (result === path.parse(result).root) throw new Error('不能把磁盘根目录作为历史来源。');
  return result;
}
export function historyText(value, secrets = [], limit = HISTORY_LIMITS.message) {
  let text = typeof value === 'string' ? value : '';
  for (const secret of secrets) if (secret) text = text.split(secret).join('[已隐藏密钥]');
  text = text.replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '[已隐藏密钥]')
    .replace(/\bBearer\s+[^\s"'\\<>]+/gi, 'Bearer [已隐藏密钥]')
    .replace(/((?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|authorization)["']?\s*[:=]\s*["']?)[^\s"'<>]+/gi, '$1[已隐藏密钥]')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  const truncated = text.length > limit;
  return { text: text.slice(0, limit), truncated, redacted: text !== value };
}
export async function historyDirectory(directory) {
  await assertNoLinks(directory);
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('历史目录必须是普通目录，不能包含目录联接。');
  return info;
}
export async function historyFile(file, limit = Infinity) {
  await assertNoLinks(file);
  const info = await fs.lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > limit) throw new Error('历史文件必须是有限大小的普通独立文件，不能含链接或硬链接。');
  return info;
}
export const fileIdentity = info => [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, info.nlink].join('/');
export async function historyHash(file, { signal } = {}) {
  const before = await historyFile(file);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (fileIdentity(await handle.stat()) !== fileIdentity(before)) throw new Error('历史文件在打开时发生变化。');
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(file, { fd: handle.fd, autoClose: false, signal })) hash.update(bytes);
    if (fileIdentity(await handle.stat()) !== fileIdentity(before) || fileIdentity(await historyFile(file)) !== fileIdentity(before)) throw new Error('读取期间历史文件发生变化，已拒绝使用。');
    return { sha256: hash.digest('hex'), identity: fileIdentity(before), size: before.size };
  } finally { await handle.close(); }
}
export function validateHistoryManifest(value, id) {
  if (!value || value.schema !== 1 || value.product !== HISTORY_PRODUCT || !HISTORY_ID.test(id) || value.id !== id
    || !/^[a-f0-9]{64}$/.test(value.databaseSha256 ?? '') || !Number.isSafeInteger(value.databaseBytes) || value.databaseBytes < 1
    || typeof value.label !== 'string' || value.label.length > 100 || typeof value.createdAt !== 'string'
    || !Number.isInteger(value.threads) || value.threads < 1 || value.threads > HISTORY_LIMITS.files
    || !Number.isInteger(value.messages) || value.messages < 0 || value.messages > HISTORY_LIMITS.messages
    || !Number.isInteger(value.warningThreads) || value.warningThreads < 0 || value.warningThreads > value.threads
    || value.rawSourcesCopied !== false || value.completeBackup !== false) throw new Error('只读档案格式无效或版本不受支持。');
  return value;
}
export async function readHistoryManifest(directory, id) {
  const file = path.join(directory, 'manifest.json');
  const before = await historyFile(file, HISTORY_LIMITS.manifest);
  const bytes = await fs.readFile(file);
  if (bytes.length > HISTORY_LIMITS.manifest || fileIdentity(before) !== fileIdentity(await historyFile(file))) throw new Error('档案清单在读取时发生变化。');
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new Error('只读档案清单损坏，原文件已保留。'); }
  return validateHistoryManifest(value, id);
}
