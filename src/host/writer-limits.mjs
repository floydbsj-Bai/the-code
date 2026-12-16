import os from 'node:os';
import path from 'node:path';
import { optionalJson, writeJson } from '../profile-store.mjs';
import { LOW_WATER_BYTES } from '../resource-guard.mjs';

const GiB = 1024 ** 3;
export const MAX_WRITERS = 64;
const valid = value => value === 'auto' || (Number.isSafeInteger(value) && value >= 1 && value <= MAX_WRITERS);

// These are admission estimates, not a measurement of an agent's peak RAM.
// Keep one starter on small devices. Leave a CPU and memory margin for the
// desktop, tests and builds. Never evict a turn when capacity drops.
export function writerCapacity(setting, running, {
  total = os.totalmem, free = os.freemem, parallelism = os.availableParallelism, minimum = LOW_WATER_BYTES,
} = {}) {
  const auto = setting === 'auto';
  const cpu = auto ? Math.floor(parallelism() / 2) : 0;
  const ram = auto ? Math.floor((total() / GiB - 8) / 8) : 0;
  const estimate = Math.min(MAX_WRITERS, cpu, ram);
  const limit = auto ? Math.max(1, Number.isFinite(estimate) ? estimate : 1) : valid(setting) ? setting : 1;
  const available = free();
  const reserve = Math.max(minimum, running > 0 ? 2 * GiB : LOW_WATER_BYTES);
  const blocked = running >= limit ? 'limit' : !Number.isFinite(available) || available < reserve ? 'memory' : null;
  return { setting, running, limit, maximum: MAX_WRITERS, blocked };
}

// Capacity belongs to the machine, not the project or relay profile. Keep it
// outside the versioned profile index so an older client can still open it.
export class WriterLimits {
  constructor(root, override, budget) {
    this.file = path.join(root, 'write-concurrency.json');
    this.override = override === undefined ? undefined : valid(override) ? override : 1;
    this.budget = budget;
    this.setting = 1;
  }

  async init() {
    if (this.override !== undefined) return;
    try {
      const saved = await optionalJson(this.file, { setting: 1 });
      if (!valid(saved?.setting)) throw new Error();
      this.setting = saved.setting;
    } catch {
      this.issue = '未能读取本机的并发设置，暂时只运行一个写入任务。';
    }
  }

  async save({ setting, ...extra }) {
    if (this.override !== undefined) throw new Error('启动参数已指定并发上限。');
    if (this.issue) throw new Error(this.issue);
    if (!valid(setting) || Object.keys(extra).length) throw new Error(`请选自动或 1 至 ${MAX_WRITERS} 之间的整数。`);
    await writeJson(this.file, { setting });
    this.setting = setting;
  }

  view(running) {
    return {
      ...writerCapacity(this.override ?? this.setting, running, this.budget),
      fixed: this.override !== undefined, issue: this.issue ?? null,
    };
  }
}
