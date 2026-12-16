// 旧资料检索的标题提取：跳过系统注入前言，找第一条真正的用户请求。
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveHistoryTitle, historySnippet, isInjectedPreamble, stripInjectedPreamble } from '../src/history-title.mjs';

const AGENTS = '# AGENTS.md instructions for C:\\Users\\示例\\项目\n\n<INSTRUCTIONS>\n全程中文。\n不要推送远程仓库。\n</INSTRUCTIONS>';
const ENVIRONMENT = '<environment_context>\n  <cwd>C:\\Users\\示例\\项目</cwd>\n  <shell>powershell</shell>\n</environment_context>';
const USER_RULES = '<user_instructions>\n\n始终先读 README。\n\n</user_instructions>';

test('AGENTS.md 与环境上下文前言整条被识别为注入内容', () => {
  assert.equal(stripInjectedPreamble(AGENTS), '');
  assert.equal(stripInjectedPreamble(ENVIRONMENT), '');
  assert.equal(stripInjectedPreamble(USER_RULES), '');
  assert.equal(isInjectedPreamble(`${AGENTS}\n\n${ENVIRONMENT}`), true);
  assert.equal(isInjectedPreamble('<permissions instructions>\n只读沙箱\n</permissions instructions>'), true);
  assert.equal(isInjectedPreamble('<turn_aborted>\n用户中断\n</turn_aborted>'), true);
  assert.equal(isInjectedPreamble(''), false, '空消息不算前言');
});

test('前言之后同一条消息里的请求会被保留', () => {
  assert.equal(stripInjectedPreamble(`${AGENTS}\n${ENVIRONMENT}\n\n帮我修复登录页的报错`), '帮我修复登录页的报错');
  assert.equal(isInjectedPreamble(`${ENVIRONMENT}\n修复登录页`), false);
});

test('前言被截断（没有闭合标签）时整条视为前言，不把半截规则当成标题', () => {
  assert.equal(stripInjectedPreamble('# AGENTS.md instructions for C:\\x\n\n<INSTRUCTIONS>\n很长的规则……'), '');
  assert.equal(stripInjectedPreamble('<environment_context>\n  <cwd>C:\\x'), '');
  // 建档时标题被压成一行并截到 120 字，同样要识别。
  assert.equal(isInjectedPreamble('# AGENTS.md instructions for C:\\x <INSTRUCTIONS> 全程中文。 不要推送'), true);
});

test('用户正文以普通 HTML 标签开头时不会被误删', () => {
  const text = '<img src="https://bad.example" onerror="alert(1)">中文归档接续';
  assert.equal(stripInjectedPreamble(text), text);
  assert.equal(stripInjectedPreamble('<div>布局问题</div> 帮我看看'), '<div>布局问题</div> 帮我看看');
});

test('IDE 上下文只取“My request for Codex”之后的请求', () => {
  const text = '# Context from my IDE setup:\n\n## Active file: src/app.ts\n\n## Open tabs:\n- app.ts\n\n## My request for Codex:\n把侧栏改成可折叠';
  assert.equal(stripInjectedPreamble(text), '把侧栏改成可折叠');
  assert.equal(stripInjectedPreamble('# Context from my IDE setup:\n\n## Active file: a.ts'), '');
});

test('标题取第一条真正的用户请求，摘要补充后续内容', () => {
  const result = deriveHistoryTitle([AGENTS, ENVIRONMENT, '## 修复设备页的开关\n\n现在还是原生复选框，和设置页不一致。\n顺便检查深色模式。']);
  assert.deepEqual(result, {
    title: '修复设备页的开关',
    summary: '现在还是原生复选框，和设置页不一致。 顺便检查深色模式。',
    derived: true,
  });
});

test('长请求截到 80 字并在摘要里保留更多上下文', () => {
  const request = '请'.repeat(200);
  const result = deriveHistoryTitle([request]);
  assert.equal([...result.title].length, 80);
  assert.ok(result.title.endsWith('…'));
  assert.equal([...result.summary].length, 160);
});

test('只有前言的会话如实回退，不把规则当标题', () => {
  assert.deepEqual(deriveHistoryTitle([AGENTS, ENVIRONMENT], { fallback: AGENTS.replace(/\s+/g, ' ') }), { title: '', summary: '', derived: false });
  assert.deepEqual(deriveHistoryTitle([], { fallback: '旧标题' }), { title: '旧标题', summary: '', derived: false });
  assert.deepEqual(deriveHistoryTitle(null), { title: '', summary: '', derived: false });
});

test('搜索片段分三段返回命中位置，大小写不敏感', () => {
  const text = `${'前文'.repeat(40)}这里提到 Login 页面的问题${'后文'.repeat(40)}`;
  const snippet = historySnippet(text, 'login');
  assert.equal(snippet.hit, 'Login');
  assert.ok(snippet.before.startsWith('…'));
  assert.ok(snippet.after.endsWith('…'));
  assert.equal(historySnippet('短句 login', 'LOGIN').before, '短句 ');
  assert.equal(historySnippet('没有命中', '关键词'), null);
  assert.equal(historySnippet('任意', '  '), null);
});
