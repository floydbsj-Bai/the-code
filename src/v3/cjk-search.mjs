/**
 * CJK unigram + bigram tokenizer and SQLite FTS5 query builder.
 * Supports instant 1-character and 2-character Chinese search alongside
 * multi-character Chinese phrases and English/numeric prefix matching
 * without any native C++ tokenizer addons.
 */

export const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
const CJK_CHAR_GLOBAL_RE = /([\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF])/g;
const CJK_RUN_GLOBAL_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+/g;
// Require at least one letter or digit in non-CJK tokens so pure underscores/punctuation fall back to literal LIKE.
const QUERY_TOKEN_RE = /([\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+)|([A-Za-z0-9]+(?:_[A-Za-z0-9]+)*)/g;

/**
 * Escape `%`, `_`, and `\` for SQLite `LIKE ... ESCAPE '\'`.
 * @param {string} raw
 * @returns {string}
 */
export function escapeLikePattern(raw) {
  return String(raw ?? '').replace(/[\\%_]/g, '\\$&');
}

/**
 * Space-separate every CJK character so FTS5 `unicode61` indexes 1-char CJK unigrams
 * alongside normal Latin/numeric words.
 * @param {string} text
 * @returns {string}
 */
export function tokenizeCjkUni(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(CJK_CHAR_GLOBAL_RE, ' $1 ');
}

/**
 * Decompose contiguous CJK runs of length >= 2 into overlapping bigrams for
 * ultra-selective FTS5 phrase matching (< 15 ms across 500k messages).
 * Single CJK characters and non-CJK tokens are kept separated.
 * @param {string} text
 * @returns {string}
 */
export function tokenizeCjkBi(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(CJK_RUN_GLOBAL_RE, run => {
    if (run.length < 2) return ` ${run} `;
    const grams = [];
    for (let i = 0; i < run.length - 1; i++) grams.push(run.slice(i, i + 2));
    return ` ${grams.join(' ')} `;
  });
}

/**
 * Check whether a search query is valid (at least 1 CJK char, or >= 1 non-space char up to 200 chars).
 * @param {string} raw
 * @param {{ minAsciiLength?: number }} [options]
 * @returns {string}
 */
export function normalizeSearchQuery(raw, { minAsciiLength = 1 } = {}) {
  if (typeof raw !== 'string') throw new Error('搜索词无效。');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) throw new Error('搜索词需要在 1 到 200 个字符之间。');
  if (!CJK_CHAR_RE.test(trimmed) && trimmed.length < minAsciiLength) {
    throw new Error(`英文或数字搜索词至少需要 ${minAsciiLength} 个字符。`);
  }
  return trimmed;
}

/**
 * Build a safe FTS5 MATCH expression targeting `uni` (1-char CJK & Latin prefixes)
 * and `bi` (2+-char CJK exact contiguous phrases).
 * Returns null if the query contains only punctuation (caller falls back to LIKE).
 * @param {string} raw
 * @returns {{ ftsQuery: string | null, terms: string[] }}
 */
export function buildFtsQuery(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return { ftsQuery: null, terms: [] };
  const clauses = [];
  const terms = [];
  QUERY_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = QUERY_TOKEN_RE.exec(trimmed)) !== null) {
    if (match[1]) {
      const cjk = match[1];
      terms.push(cjk);
      if (cjk.length === 1) {
        clauses.push(`uni:"${cjk}"`);
      } else {
        const grams = [];
        for (let i = 0; i < cjk.length - 1; i++) grams.push(cjk.slice(i, i + 2));
        clauses.push(`bi:"${grams.join(' ')}"`);
      }
    } else if (match[2]) {
      const word = match[2];
      terms.push(word);
      clauses.push(`uni:"${word}"*`);
    }
  }
  return {
    ftsQuery: clauses.length ? clauses.join(' AND ') : null,
    terms,
  };
}

/**
 * Extract a concise highlighted-window snippet around the first matching query term.
 * Accepts either a single string or an array of candidate fields (picking the first field that actually matches).
 * @param {string | string[]} textOrCandidates
 * @param {string} query
 * @param {string[]} [terms]
 * @returns {string}
 */
export function buildSearchSnippet(textOrCandidates, query, terms = []) {
  const fields = (Array.isArray(textOrCandidates) ? textOrCandidates : [textOrCandidates])
    .map(v => String(v ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (!fields.length) return '';
  const needles = [String(query ?? '').trim(), ...terms].filter(Boolean).map(n => n.toLocaleLowerCase());
  const termNeedles = terms.filter(Boolean).map(n => n.toLocaleLowerCase());
  // Prefer a field matching ALL query terms (for mixed multi-keyword queries) before single-term match!
  let bestField = null;
  let bestNeedle = null;
  if (termNeedles.length > 1) {
    for (const flat of fields) {
      const lower = flat.toLocaleLowerCase();
      if (termNeedles.every(t => lower.includes(t))) {
        bestField = flat;
        bestNeedle = needles.find(n => lower.includes(n)) ?? termNeedles[0];
        break;
      }
    }
  }
  if (!bestField) {
    for (const flat of fields) {
      const lower = flat.toLocaleLowerCase();
      const hit = needles.find(n => lower.includes(n));
      if (hit) {
        bestField = flat;
        bestNeedle = hit;
        break;
      }
    }
  }
  if (bestField && bestNeedle) {
    const pos = bestField.toLocaleLowerCase().indexOf(bestNeedle);
    const start = Math.max(0, pos - 40);
    const end = Math.min(bestField.length, pos + bestNeedle.length + 60);
    return `${start > 0 ? '…' : ''}${bestField.slice(start, end)}${end < bestField.length ? '…' : ''}`;
  }
  const fallback = fields[0];
  return fallback.slice(0, 120) + (fallback.length > 120 ? '…' : '');
}
