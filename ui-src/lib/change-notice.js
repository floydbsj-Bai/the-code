// Pure key-change detector for pre-send transparency notice (batch 2.19).
// Detects material shifts in permission, reasoning effort downgrade, or model switch
// within an active conversation before a turn is dispatched.

const EFFORT_RANK = Object.freeze({
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 5,
  ultra: 5,
  persistent: 5,
});

const EFFORT_LABELS = Object.freeze({
  none: '关闭思考',
  minimal: '极低思考',
  low: '低思考',
  medium: '标准思考',
  high: '高思考',
  xhigh: '极高思考',
  max: '最高思考',
  ultra: '超高思考',
  persistent: '持久思考',
});

const PERMISSION_RANK = Object.freeze({
  'read-only': 1,
  project: 2,
  full: 3,
});

const PERMISSION_LABELS = Object.freeze({
  'read-only': '只读审批',
  project: '项目内自动',
  full: '完全访问',
});

function norm(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function detectKeyChanges({ profileId, threadId, baseline, next } = {}) {
  if (!baseline || !next || !threadId) return null;
  const changes = [];
  let tone = 'neutral';

  const prevPerm = norm(baseline.permission);
  const nextPerm = norm(next.permission);
  if (prevPerm && nextPerm && prevPerm !== nextPerm
      && (PERMISSION_RANK[nextPerm] ?? 0) > (PERMISSION_RANK[prevPerm] ?? 0)) {
    tone = 'warning';
    const fromLabel = PERMISSION_LABELS[prevPerm] ?? prevPerm;
    const toLabel = PERMISSION_LABELS[nextPerm] ?? nextPerm;
    const impact = nextPerm === 'full' ? '（允许修改项目外文件与执行系统命令）' : '（将允许自动修改项目内文件）';
    changes.push({
      kind: 'permission',
      from: prevPerm,
      to: nextPerm,
      text: `执行权限将由 ${fromLabel} 提级为 ${toLabel}${impact}`,
    });
  }

  const prevEffort = norm(baseline.effort);
  const nextEffort = norm(next.effort);
  if (prevEffort && nextEffort && prevEffort !== nextEffort
      && Object.hasOwn(EFFORT_RANK, nextEffort) && Object.hasOwn(EFFORT_RANK, prevEffort)
      && EFFORT_RANK[nextEffort] < EFFORT_RANK[prevEffort]) {
    tone = 'warning';
    const fromLabel = EFFORT_LABELS[prevEffort] ?? prevEffort;
    const toLabel = EFFORT_LABELS[nextEffort] ?? nextEffort;
    changes.push({
      kind: 'effort',
      from: prevEffort,
      to: nextEffort,
      text: `思考档位将由 ${fromLabel} 降至 ${toLabel}`,
    });
  }

  const prevModel = norm(baseline.model);
  const nextModel = norm(next.model);
  if (prevModel && nextModel && prevModel !== nextModel) {
    changes.push({
      kind: 'model',
      from: prevModel,
      to: nextModel,
      text: `模型将由 ${prevModel} 切换为 ${nextModel}`,
    });
  }

  if (!changes.length) return null;
  const fingerprint = JSON.stringify([profileId ?? '', threadId, nextModel ?? '', nextEffort ?? '', nextPerm ?? '']);
  return {
    fingerprint,
    tone,
    changes,
    summaryText: changes.map(item => item.text).join('；') + '。',
  };
}
