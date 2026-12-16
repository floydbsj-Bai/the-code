import { useEffect, useRef, useState } from 'preact/hooks';
import { getBridge, hostStateSignal, toast } from '../store/app-store.js';
import { useModalFocus } from '../lib/modal-focus.js';

const PERMISSION_LABELS = {
  'read-only': '只读审批',
  project: '项目内自动',
  full: '完全访问',
};

export function DirectoryGrantModal() {
  const grants = hostStateSignal.value?.directoryGrants ?? [];
  const current = grants[0] ?? null;
  const [busy, setBusy] = useState(false);
  const modalRef = useRef(null);

  useModalFocus(modalRef, Boolean(current), {
    initialSelector: '#directory-grant-deny',
    deps: [current?.id],
  });

  const decide = async decision => {
    if (!current || busy) return;
    setBusy(true);
    try {
      await getBridge().invoke('resolveDirectoryGrant', { grantId: current.id, decision });
      if (decision === 'allow_and_add') toast(`已授权并加入项目「${current.projectName}」`);
      else if (decision === 'allow_once') toast(`已仅本次授权访问「${current.projectName}」`);
      else toast('已拒绝该目录访问请求');
    } catch (error) {
      toast(error?.message || '处理目录授权失败');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!current) return undefined;
    const onKey = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        void decide('deny');
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [current?.id, busy]);

  if (!current) return null;

  return (
    <div id="directory-grant-modal" class="settings-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="directory-grant-title">
      <div ref={modalRef} class="settings-modal-card" tabIndex={-1}>
        <div class="settings-modal-head">
          <h2 id="directory-grant-title" class="settings-modal-title">外部工具请求访问目录</h2>
        </div>
        <div class="settings-modal-body">
          <div class="s-row-desc" style="margin-bottom: 10px;">
            {`来源：${current.caller} · 权限：${PERMISSION_LABELS[current.permission] || current.permission}`}
          </div>
          <div id="directory-grant-path" class="t-mono" style="padding: 10px 12px; border-radius: 8px; background: var(--surface-subtle, rgba(127,127,127,0.08)); word-break: break-all; font-size: 13px;">
            {current.projectPath}
          </div>
          {grants.length > 1 ? (
            <div class="s-row-desc" style="margin-top: 8px;">{`另有 ${grants.length - 1} 条待处理授权请求`}</div>
          ) : null}
        </div>
        <div class="settings-modal-foot" style="display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap;">
          <button
            id="directory-grant-deny"
            type="button"
            class="s-outline-btn"
            disabled={busy}
            onClick={() => void decide('deny')}
          >
            拒绝
          </button>
          <button
            id="directory-grant-allow-once"
            type="button"
            class="s-outline-btn"
            disabled={busy}
            onClick={() => void decide('allow_once')}
          >
            仅本次允许
          </button>
          <button
            id="directory-grant-allow-add"
            type="button"
            class="s-primary-btn s-primary-btn-sm"
            disabled={busy}
            onClick={() => void decide('allow_and_add')}
          >
            允许并加入项目
          </button>
        </div>
      </div>
    </div>
  );
}
