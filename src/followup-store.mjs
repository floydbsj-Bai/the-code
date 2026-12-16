import fs from 'node:fs/promises';
import path from 'node:path';
import { assertNoLinks, optionalJson, safeDirectory, writeJson } from './profile-store.mjs';

export const FOLLOWUP_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 32;

export class FollowupStore {
  constructor(root) {
    this.dir = path.join(root, 'followups');
    this.pending = Promise.resolve();
  }

  run(operation) {
    const next = this.pending.then(async () => {
      await safeDirectory(this.dir);
      return operation();
    });
    this.pending = next.catch(() => {});
    return next;
  }

  file(requestId) {
    if (typeof requestId !== 'string' || !FOLLOWUP_ID.test(requestId)) throw new Error('追加消息编号无效。');
    return path.join(this.dir, `${requestId}.json`);
  }

  async files() {
    const names = await fs.readdir(this.dir);
    return names.filter(name => name.endsWith('.json') && FOLLOWUP_ID.test(name.slice(0, -5)));
  }

  async read(requestId) {
    const file = this.file(requestId);
    let info;
    try { info = await fs.lstat(file); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (!info.isFile() || info.size > MAX_BYTES) throw new Error('追加恢复文件无效，原文件已保留。');
    return optionalJson(file, null);
  }

  save(item) {
    return this.run(async () => {
      const file = this.file(item.requestId);
      if (await this.read(item.requestId)) throw new Error('这条追加已保存。');
      const files = await this.files();
      let size = Buffer.byteLength(JSON.stringify(item, null, 2) + '\n');
      for (const name of files) {
        const info = await fs.lstat(path.join(this.dir, name));
        if (!info.isFile()) throw new Error('追加恢复目录不可用。');
        size += info.size;
      }
      if (files.length >= MAX_ENTRIES || size > MAX_BYTES) throw new Error('追加恢复空间已满，请先处理已有消息。');
      await writeJson(file, item, { backup: false });
    });
  }

  update(identity, status) {
    return this.run(async () => {
      const file = this.file(identity.requestId);
      const item = await this.read(identity.requestId);
      if (!item) return false;
      if (item.profileId !== identity.profileId || item.threadId !== identity.threadId) throw new Error('这条追加不属于此会话。');
      if (identity.expectedTurnId !== undefined && item.expectedTurnId !== identity.expectedTurnId) throw new Error('这条追加不属于此任务。');
      if (status === null) {
        await assertNoLinks(file);
        await fs.rm(file);
      } else {
        await writeJson(file, { ...item, status }, { backup: false });
      }
      return true;
    });
  }

  holdThread(params = {}) {
    return this.run(async () => {
      if (!params || typeof params !== 'object') throw new Error('暂停排队参数无效。');
      const { profileId, threadId, expectedTurnId, ...extra } = params;
      if (Object.keys(extra).length || typeof profileId !== 'string' || !profileId.trim()
        || typeof threadId !== 'string' || !threadId.trim()) {
        throw new Error('暂停排队的会话参数无效。');
      }
      if (expectedTurnId !== undefined && (typeof expectedTurnId !== 'string' || !expectedTurnId.trim())) {
        throw new Error('暂停排队的轮次参数无效。');
      }
      let heldCount = 0;
      for (const name of await this.files()) {
        const requestId = name.slice(0, -5);
        const item = await this.read(requestId);
        if (!item || item.profileId !== profileId || item.threadId !== threadId) continue;
        if (expectedTurnId !== undefined && item.expectedTurnId !== expectedTurnId) continue;
        if (item.status === 'held') {
          heldCount += 1;
          continue;
        }
        // Only hold queued/waiting items; preserve already-dispatched 'sending' or 'rejected' receipts
        if (item.status === 'queued' || item.status === 'waiting') {
          await writeJson(this.file(requestId), { ...item, status: 'held' }, { backup: false });
          heldCount += 1;
        }
      }
      return heldCount;
    });
  }

  list(lookup) {
    return this.run(async () => {
      const result = [];
      for (const name of await this.files()) {
        const item = await this.read(name.slice(0, -5));
        if (!item || item.requestId !== name.slice(0, -5) || !Array.isArray(item.attachments)
          || typeof item.text !== 'string' || !['queued', 'waiting', 'held', 'sending', 'rejected'].includes(item.status)) {
          throw new Error('追加恢复文件无法读取，原文件已保留。');
        }
        const receipt = lookup(item);
        if (receipt === 'accepted') {
          const file = this.file(item.requestId);
          await assertNoLinks(file);
          await fs.rm(file);
        } else if (receipt) {
          const status = receipt === 'rejected' || item.status === 'rejected' ? 'rejected'
            : item.status === 'sending' || receipt === 'uncertain' ? 'uncertain' : 'held';
          result.push({ ...item, status });
        }
      }
      return result.sort((a, b) => a.savedAt - b.savedAt);
    });
  }
}
