import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertNoLinks, optionalJson, writeJson } from './profile-store.mjs';
import { MODEL_ID } from './relay-models.mjs';
import { checkMemoryBudget } from './resource-guard.mjs';

export const AUTOMATION_METHODS = new Set([
  'automationList', 'automationSave', 'automationDelete', 'automationToggle', 'automationRunNow', 'automationMarkRead',
]);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MAX_RULES = 100;
const MAX_RESULTS = 200;
const SLOT_DELAY = '写入任务槽已满，定时任务已延后，稍后自动检查。';
const RAM_DELAY = '可用内存不足以增加写入任务，定时任务已延后，稍后自动检查。';

function scheduleValue(value) {
  if (value?.kind === 'manual') return { kind: 'manual' };
  if (value?.kind === 'interval' && [1, 2, 4, 6, 12].includes(value.hours)) {
    return { kind: 'interval', hours: value.hours };
  }
  if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value?.time ?? '')) {
    if (value.kind === 'daily') return { kind: 'daily', time: value.time };
    if (value.kind === 'weekly' && Number.isInteger(value.day) && value.day >= 0 && value.day <= 6) {
      return { kind: 'weekly', day: value.day, time: value.time };
    }
  }
  throw new Error('执行频率或时间无效。');
}

export function nextAutomationRun(schedule, now, previous = null) {
  if (schedule.kind === 'manual') return null;
  if (schedule.kind === 'interval') {
    const period = schedule.hours * HOUR;
    return previous == null ? now + period : previous + Math.max(0, Math.floor((now - previous) / period) + 1) * period;
  }
  const [hour, minute] = schedule.time.split(':').map(Number);
  const current = new Date(now);
  for (let offset = 0; offset <= 7; offset++) {
    const candidate = new Date(current.getFullYear(), current.getMonth(), current.getDate() + offset, hour, minute);
    if (candidate.getTime() <= now || (schedule.kind === 'weekly' && candidate.getDay() !== schedule.day)) continue;
    return candidate.getTime();
  }
  return null;
}

export class Automations {
  constructor(runtimeRoot, { launch, authorizeProject, clean, onChange, clock = Date.now, tickMs = 10_000, memoryBudget, writerBlock = () => null } = {}) {
    this.file = path.join(runtimeRoot, 'automations.json');
    this.launch = launch;
    this.authorizeProject = authorizeProject;
    this.clean = clean;
    this.onChange = onChange;
    this.clock = clock;
    this.tickMs = tickMs;
    this.memoryBudget = memoryBudget;
    this.writerBlock = writerBlock;
    this.data = { schema: 1, rules: [], inbox: [] };
    this.queue = Promise.resolve();
    this.running = new Map();
    this.revision = 0;
    this.error = null;
    this.closed = false;
  }

  async init() {
    await assertNoLinks(this.file);
    const stored = await optionalJson(this.file, this.data);
    if (stored?.schema !== 1 || !Array.isArray(stored.rules) || !Array.isArray(stored.inbox)) {
      throw new Error('自动化数据格式无效。');
    }
    const now = this.clock();
    let changed = false;
    for (const rule of stored.rules) {
      rule.schedule = scheduleValue(rule.schedule);
      if (rule.enabled && rule.schedule.kind !== 'manual' && (!Number.isFinite(rule.nextRun) || rule.nextRun <= now && !rule.memoryDeferred && !rule.slotDeferred)) {
        rule.nextRun = nextAutomationRun(rule.schedule, now, Number.isFinite(rule.nextRun) ? rule.nextRun : null);
        changed = true;
      }
    }
    for (const result of stored.inbox) {
      if (result.status !== 'running') continue;
      Object.assign(result, { status: 'error', summary: '上次退出时运行中断。', unread: true, finishedAt: now });
      changed = true;
    }
    if (changed) await writeJson(this.file, stored);
    this.data = stored;
    this.timer = setInterval(() => {
      void this.tick().catch(error => this.report(error));
    }, this.tickMs);
    this.timer.unref();
  }

  report(error) {
    this.error = this.clean(error.message);
    this.publish();
  }

  publish() {
    this.revision++;
    this.onChange();
  }

  summary() {
    return {
      revision: this.revision, unread: this.data.inbox.filter(item => item.unread).length,
      running: Boolean(this.timer) && !this.closed, error: this.error,
    };
  }

  view() {
    return { ...structuredClone(this.data), ...this.summary() };
  }

  transact(update) {
    const run = this.queue.then(async () => {
      const next = structuredClone(this.data);
      const result = await update(next);
      if (result === false) return result;
      await assertNoLinks(this.file);
      await writeJson(this.file, next);
      this.data = next;
      this.error = null;
      this.publish();
      return result;
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async invoke(method, params = {}) {
    if (method === 'automationList') return this.view();
    if (this.closed || !this.timer) throw new Error('本机调度器不可用。');
    if (method === 'automationRunNow') {
      if (typeof params.id !== 'string' || !params.id) throw new Error('请选择要运行的任务。');
      const jobs = await this.claim(this.clock(), params.id);
      for (const job of jobs) this.execute(job);
      return this.view();
    }
    await this.transact(async next => {
      const rule = next.rules.find(item => item.id === params.id);
      if (method === 'automationMarkRead') {
        const result = next.inbox.find(item => item.id === params.id);
        if (!result?.unread) return false;
        result.unread = false;
      } else if (method === 'automationSave') {
        if (params.id && !rule) throw new Error('该任务已删除。');
        if (!rule && next.rules.length >= MAX_RULES) throw new Error('自动化任务已达上限。');
        const name = typeof params.name === 'string' ? params.name.trim() : '';
        const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
        const permission = params.permission ?? 'project';
        const model = params.model || null;
        const schedule = scheduleValue(params.schedule);
        if (!name || name.length > 100 || !prompt || prompt.length > 50000 || !['project', 'full', 'read-only'].includes(permission)
            || (model !== null && (typeof model !== 'string' || !MODEL_ID.test(model)))) {
          throw new Error('请检查任务名称、执行权限、模型和指令。');
        }
        if (this.clean(name) !== name || this.clean(prompt) !== prompt) throw new Error('任务内容不能包含访问凭据。');
        const project = await this.authorizeProject(params.projectId);
        const enabled = rule?.enabled ?? true;
        const saved = {
          id: rule?.id ?? randomUUID(), name, prompt, permission, model, schedule, enabled,
          projectId: project.id, projectPath: project.path,
          nextRun: enabled ? nextAutomationRun(schedule, this.clock()) : null,
          lastRun: rule?.lastRun ?? null,
        };
        if (rule) Object.assign(rule, saved);
        else next.rules.unshift(saved);
      } else {
        if (!rule) throw new Error('该任务已删除。');
        if (method === 'automationDelete') next.rules = next.rules.filter(item => item !== rule);
        else if (method === 'automationToggle' && typeof params.enabled === 'boolean') {
          rule.enabled = params.enabled;
          rule.nextRun = rule.enabled ? nextAutomationRun(rule.schedule, this.clock()) : null;
        } else throw new Error('自动化操作参数无效。');
      }
    });
    return this.view();
  }

  async claim(now, manualId = null) {
    const jobs = [];
    await this.transact(next => {
      if (this.closed) return false;
      if (manualId !== null && !next.rules.some(rule => rule.id === manualId)) throw new Error('该任务已删除。');
      let changed = false;
      for (const rule of next.rules) {
        if (manualId !== null && rule.id !== manualId) continue;
        if (manualId === null) {
          if (!rule.enabled || rule.nextRun === null || rule.nextRun > now) continue;
          const due = rule.nextRun;
          rule.nextRun = nextAutomationRun(rule.schedule, now, due);
          changed = true;
          if (now - due >= MINUTE && !rule.memoryDeferred && !rule.slotDeferred) continue;
          if (!checkMemoryBudget(this.memoryBudget).ok) {
            rule.nextRun = now + MINUTE;
            if (!rule.memoryDeferred) next.inbox.unshift({
              id: randomUUID(), ruleId: rule.id, title: rule.name, startedAt: now, finishedAt: now,
              status: 'blocked', summary: '可用内存低于 512 MiB，定时任务已延后，稍后自动检查。', unread: true,
            });
            rule.memoryDeferred = true;
            continue;
          }
          delete rule.memoryDeferred;
          const blocked = rule.permission !== 'read-only' && this.writerBlock();
          if (blocked) {
            rule.nextRun = now + MINUTE;
            if (!rule.slotDeferred) next.inbox.unshift({
              id: randomUUID(), ruleId: rule.id, title: rule.name, startedAt: now, finishedAt: now,
              status: 'blocked', summary: blocked === 'memory' ? RAM_DELAY : SLOT_DELAY, unread: true,
            });
            rule.slotDeferred = true;
            continue;
          }
          delete rule.slotDeferred;
        }
        if (next.inbox.some(result => result.ruleId === rule.id && result.status === 'running')) {
          if (manualId !== null) throw new Error('该任务正在运行。');
          continue;
        }
        const result = {
          id: randomUUID(), ruleId: rule.id, title: rule.name, startedAt: now,
          status: 'running', summary: '会话正在运行', unread: false,
        };
        next.inbox.unshift(result);
        jobs.push({ rule: structuredClone(rule), result, scheduled: manualId === null });
        changed = true;
      }
      if (changed) {
        const finished = next.inbox.filter(result => result.status !== 'running');
        const expired = new Set(finished.slice(MAX_RESULTS).map(result => result.id));
        if (expired.size) next.inbox = next.inbox.filter(result => !expired.has(result.id));
      }
      return changed;
    });
    return jobs;
  }

  async tick() {
    if (this.closed) return;
    const jobs = await this.claim(this.clock());
    for (const job of jobs) this.execute(job);
  }

  execute({ rule, result, scheduled }) {
    const update = patch => this.transact(next => {
      const row = next.inbox.find(item => item.id === result.id);
      if (!row) return false;
      Object.assign(row, patch);
      if (patch.finishedAt) {
        const stored = next.rules.find(item => item.id === rule.id);
        if (stored) stored.lastRun = { at: patch.finishedAt, status: patch.status };
        if (stored?.enabled && patch.status === 'blocked' && [SLOT_DELAY, RAM_DELAY].includes(patch.summary) && stored.schedule.kind !== 'manual') {
          stored.nextRun = patch.finishedAt + MINUTE;
          stored.slotDeferred = true;
        }
      }
    });
    const work = (async () => {
      let outcome;
      try {
        if (this.closed) throw new Error('应用已退出。');
        const session = await this.launch(rule);
        await update({ threadId: session.threadId, profileId: session.profileId });
        outcome = await session.completion;
      } catch (error) {
        if (error.session) await update({ threadId: error.session.threadId, profileId: error.session.profileId });
        outcome = scheduled && error.code === 'HEAVY_SLOT_BUSY'
          ? { status: 'blocked', summary: error.reason === 'memory' ? RAM_DELAY : SLOT_DELAY }
          : { status: 'error', summary: this.clean(error.message) };
      }
      await update({
        status: outcome.status, summary: this.clean(outcome.summary).slice(0, 600),
        unread: true, finishedAt: this.clock(),
      });
    })();
    this.running.set(result.id, work);
    void work.catch(error => this.report(error)).finally(() => this.running.delete(result.id));
  }

  stop() {
    this.closed = true;
    clearInterval(this.timer);
    this.timer = null;
  }

  async close() {
    this.stop();
    await this.queue;
    await Promise.allSettled(this.running.values());
    await this.queue;
  }
}
