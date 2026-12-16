import { localFileDestination } from '@ui/markdown.mjs';

const VISUAL_EXTENSIONS = new Set(['.html', '.htm', '.svg', '.md', '.markdown', '.txt', '.json', '.css', '.js', '.jsx', '.mjs', '.ts', '.tsx', '.py', '.yaml', '.yml', '.xml']);
const PRIMARY_VISUAL_EXTENSIONS = new Set(['.html', '.htm', '.svg']);

function extOf(filePath) {
  const clean = String(filePath ?? '').replace(/\\/g, '/');
  const base = clean.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

function baseNameOf(filePath) {
  return String(filePath ?? '').replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? String(filePath ?? '');
}

function normSlash(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function toRelative(filePath, root) {
  const full = normSlash(filePath);
  const base = normSlash(root);
  if (!base) return full;
  if (full.toLowerCase() === base.toLowerCase()) return '.';
  const prefix = `${base}/`;
  return full.toLowerCase().startsWith(prefix.toLowerCase()) ? full.slice(prefix.length) : full;
}

export function isVisualArtifactExt(ext) {
  return VISUAL_EXTENSIONS.has(String(ext ?? '').toLowerCase());
}

export function isPrimaryVisualDeliverable(ext) {
  return PRIMARY_VISUAL_EXTENSIONS.has(String(ext ?? '').toLowerCase());
}

// Formats minimal bottom-right build badge: `v0.2.0 · 1209` + full hover title.
export function formatBuildBadge(state) {
  if (!state) return { shortLabel: '', fullTitle: '' };
  const version = state.build?.version ?? state.version ?? '0.2.0';
  let mmdd = '';
  const buildId = state.build?.buildId ?? '';
  const idDate = /\.(\d{4})(\d{2})(\d{2})(?:-\d+)?$/.exec(buildId);
  if (idDate) {
    mmdd = `${idDate[2]}${idDate[3]}`;
  } else if (state.build?.builtAt) {
    const dt = new Date(state.build.builtAt);
    if (!Number.isNaN(dt.getTime())) {
      mmdd = String(dt.getMonth() + 1).padStart(2, '0') + String(dt.getDate()).padStart(2, '0');
    }
  }
  if (!mmdd) {
    const now = new Date();
    mmdd = String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0');
  }
  const shortLabel = `v${version} · ${mmdd}`;
  const commit = state.build?.git?.shortCommit || (state.build?.git?.commit ? state.build.git.commit.slice(0, 7) : '');
  const idPart = buildId || (state.build?.source === 'development' ? 'dev' : '');
  const fullTitle = [version, idPart, commit ? `(${commit})` : ''].filter(Boolean).join(' · ');
  return { shortLabel, fullTitle };
}

// Extracts current stage summary directly from real engine items (ZERO extra model calls).
export function extractThreadSummary(items = [], activeTurn = null, observedAt = null) {
  const list = Array.isArray(items) ? items : [];
  const timeDate = observedAt ? new Date(observedAt) : new Date();
  const timeLabel = !Number.isNaN(timeDate.getTime())
    ? `${String(timeDate.getHours()).padStart(2, '0')}:${String(timeDate.getMinutes()).padStart(2, '0')}`
    : '';

  if (activeTurn) {
    const activeItems = list.filter(item => item.role === 'activity' && item.turnId === activeTurn && item.status === 'inProgress');
    const latest = activeItems.at(-1);
    if (latest?.type === 'commandExecution') {
      const cmd = String(latest.command || latest.text || '').trim().split('\n')[0].slice(0, 72);
      return { text: cmd ? `正在执行命令：${cmd}` : '正在执行终端命令…', timeLabel, running: true };
    }
    if (latest?.type === 'fileChange') {
      const count = latest.changes?.length ?? 0;
      return { text: count ? `正在修改 ${count} 个项目文件…` : '正在写入文件改动…', timeLabel, running: true };
    }
    if (latest?.type === 'turnPlan') {
      const currentStep = (latest.plan ?? []).find(step => step.status === 'inProgress');
      return { text: currentStep?.step ? `正在推进：${currentStep.step.slice(0, 80)}` : '正在规划执行步骤…', timeLabel, running: true };
    }
    return { text: '正在思考与整理上下文…', timeLabel, running: true };
  }

  const lastAssistant = [...list].reverse().find(item => item.role === 'assistant' && typeof item.text === 'string' && item.text.trim());
  if (lastAssistant) {
    const clean = lastAssistant.text
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[#>*_`]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const summary = clean.length > 110 ? `${clean.slice(0, 110)}…` : clean;
    return { text: summary || '本轮已完成，等待下一步指令。', timeLabel, running: false };
  }

  const lastUser = [...list].reverse().find(item => item.role === 'user' && typeof item.text === 'string' && item.text.trim());
  if (lastUser) {
    const clean = lastUser.text.replace(/\s+/g, ' ').trim();
    return { text: `待处理任务：${clean.slice(0, 80)}${clean.length > 80 ? '…' : ''}`, timeLabel, running: false };
  }

  return { text: '等待开始新任务。', timeLabel: '', running: false };
}

// Extracts real file deliverables from fileChange, turnDiff, and local file links in assistant messages.
export function extractThreadArtifacts(items = [], root = '') {
  const seen = new Map();
  const addFile = (rawPath, source) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return;
    const clean = normSlash(rawPath.trim());
    const rel = toRelative(clean, root);
    const key = rel.toLowerCase();
    const ext = extOf(clean);
    const name = baseNameOf(clean);
    const existing = seen.get(key);
    const entry = {
      path: clean,
      relativePath: rel,
      name,
      ext,
      badge: ext ? ext.slice(1).toUpperCase().slice(0, 4) : 'FILE',
      previewable: isVisualArtifactExt(ext),
      primaryVisual: isPrimaryVisualDeliverable(ext),
      source: existing?.source ?? source,
    };
    seen.set(key, entry);
  };

  for (const item of items ?? []) {
    if (item.type === 'fileChange' && Array.isArray(item.changes)) {
      for (const change of item.changes) {
        if (change?.path) addFile(change.path, 'fileChange');
      }
    }
    if (item.role === 'assistant' && typeof item.text === 'string') {
      const linkRe = /\[[^\]]+\]\((<[^>]+>|[^)\s]+)\)/g;
      let match;
      while ((match = linkRe.exec(item.text))) {
        const local = localFileDestination(match[1]);
        if (local?.path) addFile(local.path, 'link');
      }
    }
  }

  // Put primary visual deliverables (.html/.svg) first, then other previewable files.
  return [...seen.values()].sort((a, b) => Number(b.primaryVisual) - Number(a.primaryVisual) || Number(b.previewable) - Number(a.previewable));
}

// Extracts real subtask & tool activity counts from items; returns empty array when none.
export function extractThreadSubtasks(items = []) {
  let commands = 0, failedCommands = 0, runningCommands = 0;
  let mcpCalls = 0, webCalls = 0;
  let planTotal = 0, planDone = 0;

  for (const item of items ?? []) {
    if (item.type === 'commandExecution') {
      commands += 1;
      if (item.status === 'inProgress') runningCommands += 1;
      else if (item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0)) failedCommands += 1;
    } else if (item.type === 'mcpToolCall' || /mcp|tool/i.test(item.type || '')) {
      const text = `${item.text || ''} ${item.command || ''}`.toLowerCase();
      if (/search|fetch|browser|web|url/.test(text)) webCalls += 1;
      else mcpCalls += 1;
    } else if (item.type === 'turnPlan' && Array.isArray(item.plan) && item.plan.length) {
      planTotal = item.plan.length;
      planDone = item.plan.filter(s => s.status === 'completed').length;
    }
  }

  const rows = [];
  if (planTotal > 0) {
    rows.push({ label: '执行计划', value: `${planDone}/${planTotal} 完成`, tone: planDone === planTotal ? 'success' : 'muted' });
  }
  if (commands > 0) {
    const status = runningCommands ? `${runningCommands} 运行中` : failedCommands ? `${failedCommands} 失败` : `${commands} 完成`;
    rows.push({ label: '命令执行', value: status, tone: failedCommands ? 'danger' : runningCommands ? 'info' : 'success' });
  }
  if (mcpCalls > 0) {
    rows.push({ label: '扩展工具', value: `${mcpCalls} 次`, tone: 'muted' });
  }
  if (webCalls > 0) {
    rows.push({ label: '网页与检索', value: `${webCalls} 项`, tone: 'muted' });
  }
  return rows;
}
