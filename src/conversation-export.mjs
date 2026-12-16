// Pure formatter: turns a LocalConversations conversationRead result into a
// Markdown document. Status is kept visible per item (audit: 状态区分) and
// commands / diffs / outputs stay in fenced code blocks (代码块保留).
function fence(text, lang = '') {
  const body = String(text ?? '');
  const ticks = body.includes('```') ? '````' : '```';
  return `${ticks}${lang}\n${body}\n${ticks}`;
}

const statusLabels = {
  inProgress: '执行中',
  completed: '已完成',
  failed: '执行失败',
  declined: '已拒绝',
  interrupted: '已停止',
  stopped: '已停止',
  disconnected: '连接中断',
  unconfirmed: '执行出错',
  cancelled: '已取消',
};
const changeLabels = { add: '新增', delete: '删除', update: '修改' };

function itemToMarkdown(item) {
  const lines = [];
  const statusLabel = item.status === 'completed' && typeof item.exitCode === 'number' && item.exitCode !== 0
    ? '执行失败'
    : statusLabels[item.status] ?? '状态未确认';
  const status = item.status ? `（状态：${statusLabel}）` : '';
  if (item.role === 'user' || item.type === 'userMessage') {
    lines.push('## 你', '', item.text ?? '');
  } else if (item.role === 'assistant' || item.type === 'agentMessage') {
    lines.push(item.phase === 'commentary' ? '## The Code（说明）' : '## The Code', '', item.text ?? '');
  } else if (item.type === 'commandExecution') {
    lines.push(`### 命令${status}`);
    if (item.cwd) lines.push('', `目录：\`${item.cwd}\``);
    if (item.command) lines.push('', fence(item.command, 'bash'));
    if (item.output) lines.push('', fence(item.output, 'text'));
    const meta = [item.exitCode !== null && item.exitCode !== undefined ? `退出码 ${item.exitCode}` : '', item.durationMs ? `耗时 ${item.durationMs} ms` : ''].filter(Boolean).join(' · ');
    if (meta) lines.push('', meta);
  } else if (item.type === 'fileChange') {
    lines.push(`### 文件变更${status}`);
    for (const change of item.changes ?? []) {
      const kind = typeof change.kind === 'string' ? change.kind : change.kind?.type;
      lines.push('', `- \`${change.path}\`${kind ? `（${changeLabels[kind] ?? kind}）` : ''}`);
      if (change.diff) lines.push('', fence(change.diff, 'diff'));
    }
    if (item.output) lines.push('', fence(item.output, 'text'));
  } else if (item.type === 'turnDiff') {
    lines.push(`### 本轮累计差异${status}`);
    lines.push('', item.output ? fence(item.output, 'diff') : '（本轮累计差异未记录）');
    if (item.text) lines.push('', item.text);
  } else if (item.type === 'turnPlan' || item.type === 'plan') {
    lines.push(`### 计划${status}`);
    if (Array.isArray(item.plan)) for (const step of item.plan) lines.push(`- ${typeof step === 'string' ? step : step?.step ?? JSON.stringify(step)}`);
    if (item.text) lines.push('', item.text);
    if (item.explanation) lines.push('', item.explanation);
  } else if (item.type === 'reasoning') {
    lines.push(`### 过程摘要${status}`, '', item.text ?? '');
  } else if (item.type === 'contextCompaction') {
    lines.push(`### 上下文压缩${status}`, '', item.text ?? '上下文已压缩。');
  } else {
    lines.push(`### ${item.type}${status}`);
    if (item.explanation) lines.push('', item.explanation);
    if (item.text) lines.push('', item.text);
    if (item.output) lines.push('', fence(item.output, 'text'));
  }
  return lines.join('\n');
}

export function conversationToMarkdown(conversation) {
  const lines = [
    `# ${conversation.title ?? '会话'}`,
    '',
    `- 项目：${conversation.workspacePath ?? '—'}`,
    `- 模型：${conversation.model ?? '—'} · ${conversation.host ?? ''}`,
    `- 导出时间：${new Date().toISOString()}`,
  ];
  if (conversation.truncated) lines.push('- 注：本机阅读副本已截断，内容可能不完整。');
  lines.push('');
  for (const item of conversation.items ?? []) lines.push(itemToMarkdown(item), '');
  return lines.join('\n');
}
