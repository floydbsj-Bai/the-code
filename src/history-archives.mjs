import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { safeDirectory } from './profile-store.mjs';
import { HISTORY_ID, HISTORY_LIMITS as LIMIT, historyDirectory, readHistoryManifest } from './history-format.mjs';
import { maskHistoryResult } from './history-reader.mjs';

export const HISTORY_METHODS = new Set(['historyList', 'historyBuild', 'historySearch', 'historyRead', 'historyContext', 'historyCancel']);
export class HistoryArchives extends EventEmitter {
  constructor(runtimeRoot) {
    super(); this.root = path.join(runtimeRoot, 'history-archives'); this.archives = [];
    this.verified = new Map(); this.jobs = new Set(); this.buildJob = null; this.readJob = null;
    this.progress = null; this.closed = false; this.building = false; this.buildCancelled = false;
  }
  async init() { await safeDirectory(this.root); await this.refresh(); return this; }
  view() { return { archives: structuredClone(this.archives), progress: this.progress ? { ...this.progress } : null }; }
  async refresh() {
    await historyDirectory(this.root);
    const archives = [];
    for (const name of (await fs.readdir(this.root)).sort()) {
      if (!HISTORY_ID.test(name)) continue;
      if (archives.length >= LIMIT.archives) throw new Error('档案数量超过上限。');
      try {
        await historyDirectory(path.join(this.root, name));
        const manifest = await readHistoryManifest(path.join(this.root, name), name);
        archives.push({ id: name, label: manifest.label, threads: manifest.threads, messages: manifest.messages,
          warningThreads: manifest.warningThreads, createdAt: manifest.createdAt, status: 'available' });
      } catch { archives.push({ id: name, label: '档案需要核验', status: 'unavailable' }); }
    }
    this.archives = archives; this.emit('change');
    return this.view();
  }
  worker(operation, options, params, { timeout = 15000, progress } = {}) {
    if (this.closed) throw new Error('档案服务已关闭。');
    const worker = new Worker(new URL('./history-worker.mjs', import.meta.url), { workerData: { operation, options, params }, resourceLimits: { maxOldGenerationSizeMb: 192 } });
    const job = { worker, promise: null, cancelTimer: null };
    job.promise = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, result) => { if (settled) return; settled = true; error ? reject(error) : resolve(result); };
      worker.on('message', value => {
        if (value.progress) progress?.(value.progress);
        else if (value.error) finish(new Error(value.error));
        else if (Object.hasOwn(value, 'result')) finish(null, value.result);
      });
      worker.on('error', error => finish(error));
      worker.on('exit', code => { this.jobs.delete(job); clearTimeout(job.cancelTimer); clearTimeout(timer); if (!settled) finish(new Error(code ? '档案操作已中止，来源未修改。' : '档案未返回结果。')); });
      const timer = setTimeout(() => { finish(new Error('档案查询超时，已取消；可缩小搜索范围或改用三个以上字符。')); void worker.terminate(); }, timeout);
    });
    this.jobs.add(job); return job;
  }
  cancel(job) {
    if (!job || !this.jobs.has(job)) return;
    job.worker.postMessage('cancel');
    job.cancelTimer = setTimeout(() => { void job.worker.terminate(); }, 1500);
  }
  async invoke(method, params = {}, secrets = []) {
    if (this.closed) throw new Error('档案服务已关闭。');
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('档案操作参数无效。');
    if (method === 'historyList') return this.refresh();
    if (method === 'historyCancel') {
      if (params.scope === 'build') { this.buildCancelled = this.building; this.cancel(this.buildJob); }
      else this.cancel(this.readJob);
      return this.view();
    }
    if (method === 'historyBuild') {
      if (this.building) throw new Error('正在建立另一份档案。');
      if (this.archives.length >= LIMIT.archives) throw new Error('档案数量超过上限。');
      this.building = true; this.buildCancelled = false;
      const id = 'ha-' + randomUUID().replaceAll('-', ''), staging = path.join(this.root, '.building-' + id);
      this.progress = { phase: 'preparing', files: 0, totalFiles: 0, messages: 0 }; this.emit('change');
      try {
        await historyDirectory(this.root);
        if (this.buildCancelled) throw new Error('已取消建立档案，来源文件未修改。');
        this.buildJob = this.worker('build', { sourceRoot: params.sourceRoot, destination: staging, id,
          label: typeof params.label === 'string' ? params.label : '', secrets }, {}, { timeout: 30 * 60 * 1000,
          progress: value => { this.progress = value; this.emit('change'); } });
        await this.buildJob.promise;
        if (this.buildCancelled) throw new Error('已取消发布档案，完整的临时索引已保留，来源未修改。');
        await historyDirectory(this.root); await historyDirectory(staging);
        await fs.rename(staging, path.join(this.root, id));
        return { ...await this.refresh(), createdArchiveId: id };
      } finally { this.buildJob = null; this.building = false; this.progress = null; this.emit('change'); }
    }
    if (!HISTORY_ID.test(params.archiveId ?? '') || !this.archives.some(item => item.id === params.archiveId && item.status === 'available')) throw new Error('请先选择可用的只读档案。');
    if (this.readJob) throw new Error('上一项档案查询尚未结束。');
    const root = path.join(this.root, params.archiveId);
    let verified = this.verified.get(params.archiveId);
    try {
      if (!verified) {
        this.readJob = this.worker('verify', { root, id: params.archiveId, verify: true }, {}, { timeout: 60000 });
        verified = await this.readJob.promise;
        this.verified.set(params.archiveId, verified);
      }
      this.readJob = this.worker(method === 'historySearch' ? 'search' : method === 'historyRead' ? 'read' : 'context',
        { root, id: params.archiveId, expectedHash: verified.manifest.databaseSha256, expectedIdentity: verified.identity }, params);
      return maskHistoryResult(await this.readJob.promise, secrets);
    } finally { this.readJob = null; }
  }
  async close() {
    this.closed = true;
    const jobs = [...this.jobs];
    for (const job of jobs) this.cancel(job);
    await Promise.allSettled(jobs.map(job => job.promise));
    await Promise.allSettled([...this.jobs].map(job => job.worker.terminate()));
  }
}
