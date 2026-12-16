// 旧 Codex 会话的“第一条用户消息”往往不是用户写的：客户端会先注入 AGENTS.md 规则、
// <environment_context>、<user_instructions> 等前言。直接拿它当标题，最近记录会清一色
// 以“# AGENTS.md instructions for …”开头，认不出原任务。
// 这里只做纯文本判断：从会话里找第一条真正的用户请求做标题与摘要；找不到就如实回退。

const AGENTS_HEADING = /^#\s*AGENTS\.md\b[^\n]*/i;
// 已知的注入标签，以及“含下划线或空格的小写标签”（HTML 标签名不会含这些字符，
// 用户正文以 <img>、<div> 开头时不会被误删）。
const KNOWN_TAGS = new Set(['instructions', 'environment_context', 'user_instructions', 'permissions instructions',
  'developer_instructions', 'turn_aborted', 'user_shell_command', 'subagent_notification', 'collaboration_mode',
  'system-reminder', 'system_reminder', 'model_switch', 'personality_spec', 'apps_instructions', 'skills_instructions']);
const OPENING_TAG = /^<([A-Za-z][\w-]*(?: [\w-]+)*)>/;
const IDE_REQUEST = /^#{1,3}\s*My request for Codex:?[^\S\n]*\n?/im;

function injectedTag(name) {
  const lower = name.toLowerCase();
  return KNOWN_TAGS.has(lower) || /^[a-z]+(?:[_ ][a-z]+)+$/.test(name);
}

/**
 * 去掉消息开头连续的注入前言，返回剩下的用户正文（可能为空串）。
 * 前言没有闭合（档案截断）时，整条视为前言，不把半截规则当成请求。
 */
export function stripInjectedPreamble(value) {
  let text = typeof value === 'string' ? value : '';
  for (let guard = 0; guard < 32; guard++) {
    text = text.replace(/^\s+/, '');
    if (!text) return '';
    // IDE 扩展把“当前打开的文件”等上下文放在前面，真正的请求在固定小标题之后。
    if (/^#\s*Context from my IDE setup/i.test(text)) {
      const request = IDE_REQUEST.exec(text);
      if (!request) return '';
      text = text.slice(request.index + request[0].length);
      continue;
    }
    const agents = AGENTS_HEADING.exec(text);
    if (agents) {
      const close = text.search(/<\/INSTRUCTIONS>/i);
      if (close < 0) return '';
      text = text.slice(close + '</INSTRUCTIONS>'.length);
      continue;
    }
    const tag = OPENING_TAG.exec(text);
    if (tag && injectedTag(tag[1])) {
      const closing = `</${tag[1]}>`;
      const close = text.toLowerCase().indexOf(closing.toLowerCase(), tag[0].length);
      if (close < 0) return '';
      text = text.slice(close + closing.length);
      continue;
    }
    return text.trim();
  }
  return text.trim();
}

/** 整条消息都是注入前言（阅读时可折叠，并标明不是用户写的）。 */
export function isInjectedPreamble(value) {
  return typeof value === 'string' && value.trim().length > 0 && stripInjectedPreamble(value) === '';
}

const collapse = value => value.replace(/\s+/g, ' ').trim();
function clip(value, limit) {
  const characters = [...value];
  return characters.length > limit ? characters.slice(0, limit - 1).join('').trimEnd() + '…' : value;
}
// 去掉 Markdown 标题、引用、列表符号和代码围栏，只留可读的句子。
const plainLine = raw => collapse(raw.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+|```\w*)/, ''));
function firstLine(text) {
  for (const raw of text.split('\n')) {
    const line = plainLine(raw);
    if (line) return line;
  }
  return '';
}
function afterFirstLine(text) {
  const lines = text.split('\n');
  const index = lines.findIndex(raw => plainLine(raw));
  return index < 0 ? '' : collapse(lines.slice(index + 1).map(plainLine).filter(Boolean).join(' '));
}

/**
 * 由会话的用户消息（按顺序）推导标题与摘要。
 * 返回 { title, summary, derived }：derived=false 表示没找到真正的用户请求，标题是回退值。
 */
export function deriveHistoryTitle(userTexts = [], { fallback = '' } = {}) {
  for (const value of Array.isArray(userTexts) ? userTexts : []) {
    const body = stripInjectedPreamble(value);
    if (!body) continue;
    const line = firstLine(body);
    if (!line) continue;
    const title = clip(line, 80);
    // 摘要只在比标题多出信息时给出，避免同一句话出现两遍。
    const rest = afterFirstLine(body);
    const summary = title !== line ? clip([line, rest].filter(Boolean).join(' '), 160) : rest ? clip(rest, 160) : '';
    return { title, summary, derived: true };
  }
  const fallbackText = typeof fallback === 'string' ? fallback : '';
  const usable = fallbackText && !isInjectedPreamble(fallbackText) ? firstLine(stripInjectedPreamble(fallbackText) || '') : '';
  return { title: usable ? clip(usable, 80) : '', summary: '', derived: false };
}

/**
 * 在消息正文里截取命中关键词附近的一段，分成 before / hit / after 三段返回，
 * 界面只把 hit 包进 <mark>；三段都是纯文本，脱敏替换也不会错位。
 */
export function historySnippet(text, query, radius = 60) {
  if (typeof text !== 'string' || typeof query !== 'string' || !query.trim()) return null;
  const needle = query.trim().toLowerCase();
  // toLowerCase 可能改变个别字符的长度；只在长度不变时按下标切片，否则不给片段。
  const lower = text.toLowerCase();
  if (lower.length !== text.length) return null;
  const index = lower.indexOf(needle);
  if (index < 0) return null;
  const start = Math.max(0, index - radius), end = Math.min(text.length, index + needle.length + radius);
  const clean = value => value.replace(/\s+/g, ' ');
  return {
    before: (start > 0 ? '…' : '') + clean(text.slice(start, index)).trimStart(),
    hit: clean(text.slice(index, index + needle.length)),
    after: clean(text.slice(index + needle.length, end)).trimEnd() + (end < text.length ? '…' : ''),
  };
}
