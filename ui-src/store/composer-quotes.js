/**
 * Composer inline reference chips (quotes) domain store.
 * Decouples RightPane (preview element picker, code/diff line quotes) from
 * Composer (chip strip rendering, prompt assembly, focus handoff).
 */
import { signal } from '@preact/signals';

/**
 * @typedef {'element' | 'code' | 'diff' | 'file'} ComposerQuoteKind
 */

/**
 * @typedef {object} ComposerQuote
 * @property {string} id
 * @property {ComposerQuoteKind} kind
 * @property {string} label
 * @property {string} summary
 * @property {string} [file]
 * @property {number} [startLine]
 * @property {number} [endLine]
 * @property {'old' | 'new' | 'mixed'} [side]
 * @property {string} [selector]
 * @property {string} [snippet]
 * @property {string} [styles]
 * @property {string} [url]
 * @property {number} createdAt
 */

const MAX_QUOTES = 12;
const MAX_SNIPPET_CHARS = 600;
const MAX_SUMMARY_CHARS = 120;

let nextQuoteSeq = 1;

/** @type {import('@preact/signals').Signal<ComposerQuote[]>} */
export const composerQuotesSignal = signal([]);

/** @type {import('@preact/signals').Signal<number>} */
export const composerFocusRequestSignal = signal(0);

/**
 * Clean single-line display string with length cap.
 * @param {unknown} value
 * @param {number} maxLen
 * @returns {string}
 */
function clipInline(value, maxLen) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * Clean multi-line snippet with length cap.
 * @param {unknown} value
 * @returns {string}
 */
function clipSnippet(value) {
  const raw = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (raw.length <= MAX_SNIPPET_CHARS) return raw;
  return `${raw.slice(0, MAX_SNIPPET_CHARS)}\n…`;
}

/**
 * Deduplication key so clicking the same line/element updates rather than duplicates.
 * @param {Partial<ComposerQuote>} input
 * @returns {string}
 */
function dedupeKeyOf(input) {
  if (input.kind === 'element') {
    return `element:${input.url || ''}:${input.selector || input.summary || ''}`;
  }
  const file = String(input.file || '');
  const s = Number.isInteger(input.startLine) ? input.startLine : '';
  const e = Number.isInteger(input.endLine) ? input.endLine : s;
  const side = input.kind === 'diff' && input.side ? `:${input.side}` : '';
  return `${input.kind || 'code'}:${file}:${s}-${e}${side}`;
}

/**
 * Human-readable short badge text for a quote kind.
 * @param {ComposerQuoteKind} kind
 * @returns {string}
 */
export function quoteKindLabel(kind) {
  switch (kind) {
    case 'element': return '页面元素';
    case 'diff': return '改动行';
    case 'file': return '改动文件';
    default: return '代码行';
  }
}

/**
 * Add or update a reference chip in the composer strip and request composer focus.
 * @param {Partial<ComposerQuote>} input
 * @param {{ focus?: boolean }} [options]
 * @returns {ComposerQuote}
 */
export function addComposerQuote(input, { focus = true } = {}) {
  const kind = (input?.kind === 'element' || input?.kind === 'diff' || input?.kind === 'file')
    ? input.kind
    : 'code';
  const startLine = Number.isInteger(input?.startLine) && input.startLine > 0 ? input.startLine : undefined;
  const rawEnd = Number.isInteger(input?.endLine) && input.endLine > 0 ? input.endLine : startLine;
  const endLine = startLine && rawEnd ? Math.max(startLine, rawEnd) : startLine;
  const side = kind === 'diff' && (input?.side === 'old' || input?.side === 'new' || input?.side === 'mixed')
    ? input.side
    : undefined;

  const file = typeof input?.file === 'string' ? input.file.trim() : '';
  let defaultSummary = '';
  if (kind === 'element') {
    defaultSummary = clipInline(input?.selector || input?.summary || '选中元素', MAX_SUMMARY_CHARS);
  } else if (kind === 'file') {
    defaultSummary = clipInline(file || input?.summary || '改动文件', MAX_SUMMARY_CHARS);
  } else if (file && startLine) {
    const baseLoc = endLine && endLine !== startLine
      ? `${file}:${startLine}-${endLine}`
      : `${file}:${startLine}`;
    defaultSummary = side === 'old' ? `${baseLoc}（原行）` : baseLoc;
  } else {
    defaultSummary = clipInline(input?.summary || file || '代码片段', MAX_SUMMARY_CHARS);
  }

  /** @type {ComposerQuote} */
  const quote = {
    id: `q-${Date.now().toString(36)}-${nextQuoteSeq++}`,
    kind,
    label: clipInline(input?.label || quoteKindLabel(kind), 24),
    summary: clipInline(input?.summary || defaultSummary, MAX_SUMMARY_CHARS),
    ...(file ? { file } : {}),
    ...(startLine ? { startLine, endLine } : {}),
    ...(side ? { side } : {}),
    ...(input?.selector ? { selector: clipInline(input.selector, 160) } : {}),
    ...(input?.snippet ? { snippet: clipSnippet(input.snippet) } : {}),
    ...(input?.styles ? { styles: clipInline(input.styles, 240) } : {}),
    ...(input?.url ? { url: clipInline(input.url, 200) } : {}),
    createdAt: Date.now(),
  };

  const targetKey = dedupeKeyOf(quote);
  const current = composerQuotesSignal.value;
  // When Shift+Click expands the just-clicked anchor line into a multi-line range on the same file,
  // upgrade that single-line anchor chip in place instead of leaving a redundant duplicate chip.
  const isRangeUpgrade = (quote.kind === 'code' || quote.kind === 'diff')
    && Boolean(quote.file)
    && Number.isInteger(quote.startLine)
    && Number.isInteger(quote.endLine)
    && quote.endLine > quote.startLine;
  const filtered = current.filter((item, idx) => {
    if (dedupeKeyOf(item) === targetKey) return false;
    if (isRangeUpgrade && idx === current.length - 1
      && item.kind === quote.kind
      && item.file === quote.file
      && (item.side || '') === (quote.side || '')
      && item.startLine === item.endLine
      && (item.startLine === quote.startLine || item.startLine === quote.endLine)) {
      return false;
    }
    return true;
  });
  const next = [...filtered, quote].slice(-MAX_QUOTES);
  composerQuotesSignal.value = next;

  if (focus) {
    composerFocusRequestSignal.value += 1;
  }
  return quote;
}

/**
 * Remove a single reference chip by id.
 * @param {string} id
 */
export function removeComposerQuote(id) {
  const current = composerQuotesSignal.value;
  const next = current.filter(item => item.id !== id);
  if (next.length !== current.length) {
    composerQuotesSignal.value = next;
  }
}

/**
 * Remove a specific set of reference chips by IDs (used after a send succeeds
 * so newly added or cross-thread chips created mid-flight are never wiped).
 * @param {Iterable<string>} ids
 */
export function removeComposerQuotesByIds(ids) {
  const idSet = new Set(ids || []);
  if (!idSet.size) return;
  const current = composerQuotesSignal.value;
  const next = current.filter(item => !idSet.has(item.id));
  if (next.length !== current.length) {
    composerQuotesSignal.value = next;
  }
}

/**
 * Restore a snapshot of previously captured quotes without duplicating existing ones
 * and without ever evicting quotes added while a send was in flight.
 * Existing quotes in `composerQuotesSignal` are preserved in full; non-duplicate
 * restored quotes fill only the remaining capacity `Math.max(0, MAX_QUOTES - current.length)`.
 * Returns any non-duplicate restored quotes that did not fit in the remaining capacity.
 *
 * @param {ComposerQuote[]} quotes
 * @returns {ComposerQuote[]}
 */
export function restoreComposerQuotes(quotes) {
  if (!Array.isArray(quotes) || !quotes.length) return [];
  const current = composerQuotesSignal.value;
  const existingKeys = new Set(current.map(dedupeKeyOf));
  const remainingSlots = Math.max(0, MAX_QUOTES - current.length);
  const toRestore = [];
  const overflow = [];

  for (const item of quotes) {
    if (!item || typeof item !== 'object') continue;
    const key = dedupeKeyOf(item);
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    if (toRestore.length < remainingSlots) {
      toRestore.push(item);
    } else {
      overflow.push(item);
    }
  }

  if (toRestore.length) {
    composerQuotesSignal.value = [...toRestore, ...current];
  }
  return overflow;
}

/**
 * Clear all reference chips.
 */
export function clearComposerQuotes() {
  if (composerQuotesSignal.value.length) {
    composerQuotesSignal.value = [];
  }
}

/**
 * Format active reference chips into a clean structured prefix for the outgoing prompt.
 * @param {ComposerQuote[]} quotes
 * @param {string} userText
 * @returns {string}
 */
export function composePromptWithQuotes(quotes, userText) {
  const list = Array.isArray(quotes) ? quotes : [];
  const trimmed = String(userText ?? '').trim();
  if (!list.length) return trimmed;

  const lines = ['[界面与代码引用]'];
  for (const item of list) {
    if (item.kind === 'element') {
      const parts = [`- 页面元素：${item.summary}`];
      if (item.selector && !item.summary.includes(item.selector)) parts.push(`选择器：${item.selector}`);
      if (item.styles) parts.push(`样式：${item.styles}`);
      if (item.url) parts.push(`页面：${item.url}`);
      lines.push(parts.join(' | '));
      if (item.snippet) lines.push(`  片段：${clipInline(item.snippet, 220)}`);
    } else if (item.kind === 'file') {
      lines.push(`- 改动文件：${item.file || item.summary}`);
    } else {
      const loc = item.file && item.startLine
        ? (item.endLine && item.endLine !== item.startLine ? `${item.file}:${item.startLine}-${item.endLine}` : `${item.file}:${item.startLine}`)
        : item.summary;
      const sideTag = item.kind === 'diff' && item.side === 'old' && !loc.includes('原行') ? '（原行）' : '';
      lines.push(`- ${item.kind === 'diff' ? '改动行' : '代码行'}：${loc}${sideTag}`);
      if (item.snippet) {
        lines.push('```');
        lines.push(item.snippet);
        lines.push('```');
      }
    }
  }
  if (!trimmed) return lines.join('\n');
  return `${lines.join('\n')}\n\n${trimmed}`;
}
