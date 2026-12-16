// A bounded presentation model for the app-server v2 protocol. This module has
// no execution, approval, file-reading, or provider authority.
import { appendOutput, boundOutput, TRUNCATED } from './resource-guard.mjs';

export const EXECUTION_LIMITS = Object.freeze({ items: 500, text: 200000, output: 200000, changes: 200, diff: 400000, plan: 100, label: 32768 });
export const INLINE_IMAGE = /^data:image\/(?:png|jpeg|gif|webp|bmp);base64,[A-Za-z0-9+/]+={0,2}$/;
export function messageImages(inputs, budget = 24 * 1024 * 1024) {
  return array(inputs).filter(input => ['image', 'localImage'].includes(input?.type)).slice(0, 8).map(input => {
    if (typeof input.url !== 'string' || input.url.length > budget || !INLINE_IMAGE.test(input.url)) return { type: 'image' };
    budget -= input.url.length;
    return { type: 'image', url: input.url };
  });
}
const META = Symbol('execution-item-state');
const TERMINAL = new Set(['completed', 'failed', 'declined', 'interrupted']);
const DELTAS = new Map([
  ['item/agentMessage/delta', ['agentMessage', 'assistant', 'text']],
  ['item/plan/delta', ['plan', 'assistant', 'text']],
  ['item/commandExecution/outputDelta', ['commandExecution', 'activity', 'output']],
  ['item/fileChange/outputDelta', ['fileChange', 'activity', 'output']],
  ['item/reasoning/summaryTextDelta', ['reasoning', 'activity', 'text']],
]);
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const array = value => Array.isArray(value) ? value : [];
const own = (value, key) => Object.hasOwn(value, key);

// Engine item ids may be reused after resume. Their authority is limited to
// one turn; keep the raw id for protocol calls and qualify local identity.
export function executionItemKey(item) {
  return validId(item?.turnId) ? JSON.stringify([item.turnId, item.id]) : item?.id;
}
function itemIndex(items, incoming) {
  const exact = items.findIndex(item => executionItemKey(item) === executionItemKey(incoming));
  if (exact >= 0) return exact;
  if (incoming.type === 'userMessage' && validId(incoming.clientId)) {
    const correlated = items.findIndex(item => item.type === 'userMessage' && item.clientId === incoming.clientId
      && (!validId(item.turnId) || !validId(incoming.turnId) || item.turnId === incoming.turnId));
    if (correlated >= 0) return correlated;
  }
  // Older notifications can omit turnId. Only adopt an unambiguous match;
  // never let such a notification overwrite either of two known turns.
  const sameId = items.flatMap((item, index) => item.id === incoming.id ? [index] : []);
  if (sameId.length !== 1) return -1;
  const index = sameId[0];
  return !validId(items[index].turnId) || !validId(incoming.turnId) ? index : -1;
}

function mark(item, state) { Object.defineProperty(item, META, { value: state }); return item; }
function meta(item) { return item?.[META] ?? { rank: TERMINAL.has(item?.status) ? 2 : 0 }; }
function truncated(item, field) { item.truncated = { ...item.truncated, [field]: true }; }
function bounded(item, field, value, limit, tail = false) {
  if (typeof value !== 'string') return;
  item[field] = value.length > limit ? (tail ? boundOutput(value, limit) : value.slice(0, limit)) : value;
  if (value.length > limit) truncated(item, field);
}
function label(value) { return typeof value === 'string' ? value.slice(0, EXECUTION_LIMITS.label) : ''; }

function mergeStreamPrefix(prefix, stream) {
  if (!prefix || stream.startsWith(prefix)) return stream;
  if (!stream || prefix.endsWith(stream)) return prefix;
  // A late start snapshot can include part of an already observed delta. Find
  // the prefix/suffix overlap in linear time, even for large repetitive output.
  const fallback = new Uint32Array(stream.length);
  for (let index = 1, matched = 0; index < stream.length; index++) {
    while (matched && stream[index] !== stream[matched]) matched = fallback[matched - 1];
    if (stream[index] === stream[matched]) matched++;
    fallback[index] = matched;
  }
  let overlap = 0;
  for (let index = 0; index < prefix.length; index++) {
    while (overlap && prefix[index] !== stream[overlap]) overlap = fallback[overlap - 1];
    if (prefix[index] === stream[overlap]) overlap++;
    if (overlap === stream.length && index < prefix.length - 1) overlap = fallback[overlap - 1];
  }
  return prefix + stream.slice(overlap);
}

function changes(item, value) {
  if (!Array.isArray(value)) return;
  let remaining = EXECUTION_LIMITS.diff;
  item.changes = value.slice(0, EXECUTION_LIMITS.changes).flatMap(change => {
    if (!change || typeof change.path !== 'string') { truncated(item, 'changes'); return []; }
    if (change.path.length > EXECUTION_LIMITS.label || (change.kind?.move_path?.length ?? 0) > EXECUTION_LIMITS.label) truncated(item, 'changes');
    const kind = change.kind?.type;
    const normalized = ['add', 'delete', 'update'].includes(kind) ? { type: kind } : { type: 'unknown' };
    const rawMove = change.kind?.move_path ?? change.kind?.movePath;
    if (kind === 'update') normalized.move_path = typeof rawMove === 'string' ? label(rawMove) : null;
    const diff = typeof change.diff === 'string' ? change.diff : '';
    const retained = diff.slice(0, remaining);
    remaining -= retained.length;
    if (retained.length < diff.length) truncated(item, 'diff');
    return [{ path: label(change.path), kind: normalized, diff: retained }];
  });
  if (value.length > EXECUTION_LIMITS.changes) truncated(item, 'changes');
}

function plan(item, value) {
  if (!Array.isArray(value)) return;
  item.plan = value.slice(0, EXECUTION_LIMITS.plan).flatMap(entry => {
    if (!entry || typeof entry.step !== 'string') return [];
    return [{ step: label(entry.step), status: ['pending', 'inProgress', 'completed'].includes(entry.status) ? entry.status : 'pending' }];
  });
  if (value.length > EXECUTION_LIMITS.plan) truncated(item, 'plan');
}

function summaryText(item, parts) {
  // Index order, not arrival order, determines paragraph order.
  let remaining = EXECUTION_LIMITS.text;
  for (let index = 0; index < parts.length; index++) {
    const value = parts[index] ?? '';
    parts[index] = value.slice(0, remaining);
    remaining = Math.max(0, remaining - parts[index].length - 1);
    if (parts[index].length < value.length) truncated(item, 'text');
  }
  bounded(item, 'text', parts.join('\n'), EXECUTION_LIMITS.text);
}

export function projectExecutionItem(raw, { turnId, phase = 'snapshot' } = {}) {
  if (!raw || !validId(raw.id)) return null;
  const type = typeof raw.type === 'string' ? raw.type.slice(0, 128) : 'unknown';
  const item = { id: raw.id, type, role: 'activity', text: '' };
  if (validId(turnId)) item.turnId = turnId;
  if (typeof raw.status === 'string') item.status = raw.status.slice(0, 128);
  const state = { rank: phase === 'completed' || TERMINAL.has(raw.status) ? 2 : phase === 'started' ? 1 : 0 };
  if (phase === 'started' && !item.status) item.status = 'inProgress';
  if (phase === 'completed' && !item.status) item.status = 'completed';
  switch (type) {
    case 'userMessage': {
      item.role = 'user';
      if (validId(raw.clientId)) item.clientId = raw.clientId;
      bounded(item, 'text', array(raw.content).filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n'), EXECUTION_LIMITS.text);
      const images = messageImages(raw.content);
      if (images.length) item.images = images;
      break;
    }
    case 'agentMessage':
    case 'plan':
      item.role = 'assistant';
      bounded(item, 'text', raw.text, EXECUTION_LIMITS.text);
      if (typeof raw.phase === 'string') item.phase = raw.phase;
      break;
    case 'reasoning':
      state.summary = array(raw.summary).slice(0, EXECUTION_LIMITS.plan).map(label);
      summaryText(item, state.summary);
      break;
    case 'commandExecution':
      bounded(item, 'command', raw.command, EXECUTION_LIMITS.label);
      item.text = item.command ?? '';
      bounded(item, 'cwd', raw.cwd, EXECUTION_LIMITS.label);
      if (typeof raw.processId === 'string' || raw.processId === null) item.processId = raw.processId === null ? null : label(raw.processId);
      if (Number.isFinite(raw.exitCode) || raw.exitCode === null) item.exitCode = raw.exitCode;
      if (Number.isFinite(raw.durationMs) || raw.durationMs === null) item.durationMs = raw.durationMs;
      bounded(item, 'output', raw.aggregatedOutput, EXECUTION_LIMITS.output, true);
      break;
    case 'fileChange':
      changes(item, raw.changes);
      bounded(item, 'text', (item.changes ?? []).map(c => c.path).join('\n'), EXECUTION_LIMITS.text);
      break;
    default: {
      // Never dump arguments, arbitrary JSON, or unknown output into the UI.
      const names = [raw.server, raw.tool, raw.name].filter(v => typeof v === 'string').map(v => v.slice(0, 256));
      item.text = names.length ? `${type} · ${names.join(' / ')}` : `执行记录：${type}`;
      if (Number.isFinite(raw.durationMs)) item.durationMs = raw.durationMs;
    }
  }
  return mark(item, state);
}

function mergeItem(previous, incoming, phase) {
  if (!previous) return incoming;
  const before = meta(previous), after = meta(incoming);
  // A delayed start or delta must never reopen or overwrite a completed item.
  if (before.rank === 2 && after.rank < 2) return previous;
  const result = { ...previous, ...incoming };
  const nextMeta = { ...before, ...after, rank: Math.max(before.rank, after.rank) };
  result.truncated = { ...previous.truncated, ...incoming.truncated };
  if (!Object.keys(result.truncated).length) delete result.truncated;
  if (phase === 'started') {
    for (const field of ['text', 'output']) {
      if (!previous[field]) continue;
      const next = incoming[field];
      // Snapshot starts commonly contain empty strings or the prefix already
      // followed by an early delta. Keep the observed stream in either case.
      if (!next || previous[field].startsWith(next)) result[field] = previous[field];
      else if (!next.startsWith(previous[field])) {
        // With an early delta, a non-overlapping start snapshot is its prefix.
        bounded(result, field, mergeStreamPrefix(next, previous[field]), EXECUTION_LIMITS[field] ?? EXECUTION_LIMITS.text, field === 'output');
      }
    }
    if (previous.changes?.length && !incoming.changes?.length) { result.changes = previous.changes; result.text = previous.text; }
    if (before.summary?.length) { nextMeta.summary = before.summary; summaryText(result, nextMeta.summary); }
  }
  // Null aggregate output means unavailable, not an instruction to erase the
  // streamed output. Missing completed fields likewise retain known metadata.
  if (incoming.type === 'commandExecution' && !own(incoming, 'output') && own(previous, 'output')) result.output = previous.output;
  if (incoming.type === 'commandExecution') {
    if (!incoming.command && previous.command) result.text = previous.command;
    for (const field of ['processId', 'exitCode', 'durationMs']) if (incoming[field] === null && previous[field] != null) result[field] = previous[field];
  }
  return mark(result, nextMeta);
}

export function upsertExecutionItem(items, item, phase = 'snapshot') {
  if (!item) return items;
  const next = [...items];
  let index = itemIndex(next, item);
  if (index < 0 && !validId(item.turnId) && next.filter(value => value.id === item.id).length > 1) return items;
  if (item.type === 'userMessage' && item.clientId) {
    const local = next.findIndex(value => value.type === 'userMessage' && value.id === `local-${item.clientId}`
      && (!validId(value.turnId) || !validId(item.turnId) || value.turnId === item.turnId));
    if (local >= 0 && index < 0) index = local;
    else if (local >= 0 && local !== index) { next.splice(local, 1); if (local < index) index--; }
  }
  if (index < 0) next.push(item); else next[index] = mergeItem(next[index], item, phase);
  return next.slice(-EXECUTION_LIMITS.items);
}

export function reduceExecutionNotification(items, method, p) {
  if (method === 'item/started' || method === 'item/completed') {
    const phase = method.endsWith('/completed') ? 'completed' : 'started';
    const item = projectExecutionItem(p.item, { turnId: p.turnId, phase });
    return item ? upsertExecutionItem(items, item, phase) : items;
  }
  if (method === 'item/fileChange/patchUpdated') {
    if (!validId(p.itemId) || !Array.isArray(p.changes)) return items;
    const previous = items[itemIndex(items, { id: p.itemId, turnId: p.turnId })];
    if (meta(previous).rank === 2) return items;
    const item = projectExecutionItem({ id: p.itemId, type: 'fileChange', changes: p.changes, status: previous?.status ?? 'inProgress' }, { turnId: p.turnId });
    return upsertExecutionItem(items, item);
  }
  const delta = DELTAS.get(method);
  if (delta) {
    if (!validId(p.itemId) || typeof p.delta !== 'string') return items;
    const previous = items[itemIndex(items, { id: p.itemId, turnId: p.turnId })];
    if (meta(previous).rank === 2) return items;
    const [type, role, field] = delta;
    if (previous && previous.type !== type) return items;
    const item = { ...previous, id: p.itemId, type, role, text: previous?.text ?? '', status: previous?.status ?? 'inProgress' };
    if (validId(p.turnId)) item.turnId = p.turnId;
    const state = { ...meta(previous) };
    if (type === 'reasoning') {
      const index = p.summaryIndex;
      if (!Number.isInteger(index) || index < 0 || index >= EXECUTION_LIMITS.plan) return items;
      state.summary = [...(state.summary ?? [])];
      const part = (state.summary[index] ?? '') + p.delta;
      state.summary[index] = part.slice(0, EXECUTION_LIMITS.text);
      if (part.length > EXECUTION_LIMITS.text) truncated(item, 'text');
      summaryText(item, state.summary);
    } else if (field === 'output') {
      item.output = appendOutput(item.output ?? '', p.delta, EXECUTION_LIMITS.output);
      if (item.output.includes(TRUNCATED)) truncated(item, field);
    } else bounded(item, field, (item[field] ?? '') + p.delta, EXECUTION_LIMITS[field]);
    return upsertExecutionItem(items, mark(item, state));
  }
  if (method === 'turn/diff/updated' || method === 'turn/plan/updated') {
    if (!validId(p.turnId)) return items;
    const isDiff = method === 'turn/diff/updated';
    if (isDiff ? typeof p.diff !== 'string' : !Array.isArray(p.plan)) return items;
    const id = `turn:${p.turnId}:${isDiff ? 'diff' : 'plan'}`;
    const previous = items[itemIndex(items, { id, turnId: p.turnId })];
    const item = { id, turnId: p.turnId, type: isDiff ? 'turnDiff' : 'turnPlan', role: 'activity', text: isDiff ? '本轮文件差异' : '任务计划', status: previous?.status ?? 'inProgress' };
    if (isDiff) bounded(item, 'output', p.diff, EXECUTION_LIMITS.diff);
    else { plan(item, p.plan); if (p.explanation === null) item.explanation = null; else bounded(item, 'explanation', p.explanation, EXECUTION_LIMITS.text); }
    return upsertExecutionItem(items, mark(item, meta(previous)));
  }
  return null;
}

function terminalTurnItem(item, turn) {
  if (item.turnId !== turn.id) return item;
  const summary = ['turnPlan', 'turnDiff'].includes(item.type);
  const stopped = turn.status === 'interrupted' && ['commandExecution', 'fileChange'].includes(item.type) && !TERMINAL.has(item.status);
  if (!summary && !stopped) return item;
  return mark({ ...item, status: turn.status ?? 'completed' }, { ...meta(item), rank: 2 });
}

export function finishExecutionTurn(items, turn) {
  if (!validId(turn?.id)) return items;
  let next = items;
  for (const raw of array(turn.items)) next = upsertExecutionItem(next, projectExecutionItem(raw, { turnId: turn.id, phase: 'completed' }), 'completed');
  return next.map(item => terminalTurnItem(item, turn));
}

export function hydrateExecutionItems(thread, previous = [], liveIds = new Set()) {
  let items = [];
  const turns = array(thread.turns);
  const turnIds = new Set(turns.map(turn => turn.id));
  for (const turn of turns) {
    for (const raw of array(turn.items)) {
      const phase = TERMINAL.has(turn.status) ? 'completed' : 'snapshot';
      const source = projectExecutionItem(raw, { turnId: turn.id, phase });
      const projected = source ? terminalTurnItem(source, turn) : null;
      if (!projected) continue;
      const existing = previous[itemIndex(previous, projected)];
      // Deltas received while resume was pending are newer than its snapshot.
      // For completed snapshots the server is authoritative; otherwise keep a
      // longer observed prefix stream and metadata unavailable in snapshots.
      const live = existing && liveIds.has(executionItemKey(existing));
      const merged = existing && live && meta(existing).rank === 2 ? existing
        : existing ? mergeItem(existing, projected, live && phase !== 'completed' ? 'started' : phase) : projected;
      items = upsertExecutionItem(items, merged, phase);
    }
  }
  for (const item of previous) {
    if (itemIndex(items, item) >= 0) continue;
    if (liveIds.has(executionItemKey(item)) || (turnIds.has(item.turnId) && ['turnDiff', 'turnPlan'].includes(item.type))) {
      const turn = turns.find(value => value.id === item.turnId);
      const retained = turn && TERMINAL.has(turn.status) && ['turnDiff', 'turnPlan'].includes(item.type)
        ? mark({ ...item, status: turn.status }, { ...meta(item), rank: 2 }) : item;
      items = upsertExecutionItem(items, retained);
    }
  }
  return items.slice(-EXECUTION_LIMITS.items);
}
