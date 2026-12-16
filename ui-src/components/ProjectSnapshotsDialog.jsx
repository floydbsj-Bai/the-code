import { useEffect, useRef, useState } from 'preact/hooks';
import { Icon } from './Icons.jsx';
import {
  $,
  action,
  getBridge,
  getDraftPersistence,
  hooks,
  snapshotsDialogSignal,
} from '../store/app-store.js';

export const SNAPSHOT_REASSURANCE_TEXT = '回滚只恢复文件，对话记录不丢失；恢复前自动另存当前状态为安全点。';

export function describeSnapshotCheckpoint(checkpoint) {
  const created = checkpoint?.createdAt ? new Date(checkpoint.createdAt) : null;
  const validDate = created && !Number.isNaN(created.getTime());
  const timeText = validDate
    ? created.toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
    : String(checkpoint?.createdAt || '');
  const fullTimeText = validDate ? created.toLocaleString('zh-CN') : timeText;
  const isBeforeRestore = checkpoint?.kind === 'before-restore' || checkpoint?.kind === 'safety';
  const rawLabel = typeof checkpoint?.task?.label === 'string' ? checkpoint.task.label.trim() : '';
  const title = rawLabel || (isBeforeRestore ? '恢复前的当前状态' : '任务前自动备份');
  const badge = isBeforeRestore ? '自动安全点 · 恢复前' : '自动安全点';
  const fileStats = Number.isSafeInteger(checkpoint?.files)
    ? `记录 ${checkpoint.files} 个文件`
    : '记录项目文件';
  return { timeText, fullTimeText, isBeforeRestore, title, badge, fileStats };
}

export function isSnapshotPreviewFresh({
  seq,
  latestSeq,
  open,
  currentProjectId,
  reqProjectId,
  selectedId,
  reqCheckpointId,
}) {
  return Boolean(
    seq === latestSeq
    && open
    && currentProjectId
    && currentProjectId === reqProjectId
    && selectedId === reqCheckpointId
  );
}

export function ProjectSnapshotsDialog({ invokePreview } = {}) {
  const dialogRef = useRef(null);
  const filesRef = useRef(null);
  const previewReqSeqRef = useRef(0);
  const selectedIdRef = useRef(null);
  const snap = snapshotsDialogSignal.value;
  const [selectedId, setSelectedId] = useState(null);

  const updateSelectedId = nextId => {
    selectedIdRef.current = nextId;
    setSelectedId(nextId);
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (snap.open && !dialog.open) dialog.showModal();
    else if (!snap.open && dialog.open) dialog.close();
    if (!snap.open) {
      previewReqSeqRef.current += 1;
      updateSelectedId(null);
    }
  }, [snap.open]);

  useEffect(() => {
    previewReqSeqRef.current += 1;
    updateSelectedId(snap.open && snap.preview?.projectId === snap.projectId ? (snap.preview?.id ?? null) : null);
  }, [snap.projectId]);

  useEffect(() => {
    if (snap.open && snap.preview?.id && snap.preview.projectId === snap.projectId && selectedIdRef.current === null) {
      updateSelectedId(snap.preview.id);
    }
  }, [snap.open, snap.preview?.id, snap.preview?.projectId, snap.projectId]);

  const closeDialog = () => {
    if (snapshotsDialogSignal.value.pending) return;
    dialogRef.current?.close();
  };

  const handleBackdropClick = event => {
    const dialog = dialogRef.current;
    if (!dialog || event.target !== dialog || snapshotsDialogSignal.value.pending) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) {
      dialog.close();
    }
  };

  const handleSelectSnapshot = async checkpoint => {
    const current = snapshotsDialogSignal.value;
    if (!current.open || !current.projectId || current.pending) return;
    if (selectedIdRef.current === checkpoint.id && current.preview?.id === checkpoint.id) {
      previewReqSeqRef.current += 1;
      updateSelectedId(null);
      snapshotsDialogSignal.value = { ...current, preview: null, status: '' };
      return;
    }
    const seq = ++previewReqSeqRef.current;
    const reqProjectId = current.projectId;
    const reqCheckpointId = checkpoint.id;
    updateSelectedId(reqCheckpointId);
    snapshotsDialogSignal.value = { ...current, preview: null, status: '正在核对当前文件和恢复点…' };
    try {
      const fetchPreview = invokePreview ?? (params => getBridge().invoke('projectSnapshotPreview', params));
      const preview = await fetchPreview({
        projectId: reqProjectId,
        id: reqCheckpointId,
      });
      const latest = snapshotsDialogSignal.value;
      if (!isSnapshotPreviewFresh({
        seq,
        latestSeq: previewReqSeqRef.current,
        open: latest.open,
        currentProjectId: latest.projectId,
        reqProjectId,
        selectedId: selectedIdRef.current,
        reqCheckpointId,
      })) {
        return;
      }
      snapshotsDialogSignal.value = {
        ...latest,
        preview: { ...preview, projectId: reqProjectId, id: reqCheckpointId },
        status: '',
      };
    } catch (error) {
      const latest = snapshotsDialogSignal.value;
      if (!isSnapshotPreviewFresh({
        seq,
        latestSeq: previewReqSeqRef.current,
        open: latest.open,
        currentProjectId: latest.projectId,
        reqProjectId,
        selectedId: selectedIdRef.current,
        reqCheckpointId,
      })) {
        return;
      }
      snapshotsDialogSignal.value = { ...latest, status: error.message };
    }
  };

  const executeProjectRestore = async (paths = null) => {
    const current = snapshotsDialogSignal.value;
    if (!current.preview || current.pending) return;
    if (current.preview.id !== selectedIdRef.current || current.preview.projectId !== current.projectId) {
      snapshotsDialogSignal.value = {
        ...current,
        status: '当前选中的恢复点已变化，请重新预览后再恢复。',
      };
      return;
    }
    if (hooks.workspaceUI?.hasUnsavedChanges()) {
      snapshotsDialogSignal.value = {
        ...current,
        status: '文件面板有未保存草稿，请先保存或处理草稿，再恢复项目。',
      };
      return;
    }
    if (Array.isArray(paths) && !paths.length) {
      snapshotsDialogSignal.value = { ...current, status: '请至少勾选一个要恢复的文件。' };
      return;
    }
    const preview = current.preview;
    previewReqSeqRef.current += 1;
    snapshotsDialogSignal.value = {
      ...current,
      pending: true,
      status: Array.isArray(paths)
        ? `正在另存当前安全点并精准恢复 ${paths.length} 个文件…`
        : '正在另存当前安全点并恢复文件，请保持窗口打开。',
    };
    try {
      await getDraftPersistence()?.flush();
      let restoreErr = '';
      const result = await action('projectSnapshotRestore', {
        projectId: preview.projectId,
        id: preview.id,
        token: preview.token,
        ...(Array.isArray(paths) ? { paths } : {}),
      }, { onError: msg => { restoreErr = msg; } });
      if (!result) {
        snapshotsDialogSignal.value = {
          ...snapshotsDialogSignal.value,
          pending: false,
          status: restoreErr || '恢复未完成，请重新预览后重试。',
        };
        return;
      }
      hooks.workspaceUI?.refreshAfterRestore(result.root);
      updateSelectedId(null);
      snapshotsDialogSignal.value = {
        ...snapshotsDialogSignal.value,
        pending: false,
        preview: null,
        status: result.warning || (result.partial
          ? `已精准恢复 ${result.restoredPaths.length} 个文件，对话记录不受影响；恢复前的状态已另存为安全恢复点。`
          : '项目文件已恢复，对话记录保持完整；恢复前的当前状态已另存为安全恢复点，重新打开本面板即可查看。'),
      };
    } catch (error) {
      snapshotsDialogSignal.value = { ...snapshotsDialogSignal.value, pending: false, status: error.message };
    }
  };

  const handleRestoreSelected = () => {
    const container = filesRef.current ?? $('project-snapshots-files');
    const checked = [...(container?.querySelectorAll('input[data-restore-path]:checked') ?? [])]
      .map(el => el.dataset.restorePath);
    void executeProjectRestore(checked);
  };

  const preview = snap.preview && snap.preview.projectId === snap.projectId ? snap.preview : null;
  const activePreviewId = selectedId ?? preview?.id ?? null;
  const totalChanged = preview
    ? preview.overwrite.length + preview.recreate.length + preview.remove.length
    : 0;

  return (
    <dialog
      ref={dialogRef}
      id="project-snapshots-dialog"
      aria-labelledby="project-snapshots-title"
      onClick={handleBackdropClick}
      onCancel={event => { if (snapshotsDialogSignal.value.pending) event.preventDefault(); }}
      onClose={() => {
        previewReqSeqRef.current += 1;
        updateSelectedId(null);
        if (snapshotsDialogSignal.value.open) {
          snapshotsDialogSignal.value = { ...snapshotsDialogSignal.value, open: false, preview: null };
        }
      }}
    >
      <div class="command-heading">
        <h2 id="project-snapshots-title">项目恢复点时间轴</h2>
        <button
          id="project-snapshots-close"
          type="button"
          class="icon-button"
          aria-label="关闭恢复点"
          title="关闭恢复点"
          onClick={closeDialog}
        >
          <Icon id="i-close" />
        </button>
      </div>
      <div class="snapshot-reassurance" role="note">
        <span class="snapshot-reassurance-dot" aria-hidden="true" />
        <span>{SNAPSHOT_REASSURANCE_TEXT}</span>
      </div>
      <p id="project-snapshots-context" class="field-note" hidden={!snap.context}>{snap.context}</p>
      <p id="project-snapshots-status" class="snapshot-status-line" role="status" hidden={!snap.status}>{snap.status}</p>

      <ol id="project-snapshots-list" class="snapshot-timeline" aria-label="恢复点时间轴">
        <li class="snapshot-tl-item is-current">
          <span class="snapshot-tl-rail" aria-hidden="true">
            <span class="snapshot-tl-dot is-current" />
          </span>
          <div class="snapshot-tl-card is-current">
            <div class="snapshot-tl-head">
              <strong class="snapshot-tl-title">当前工作区状态 · 最新</strong>
              <span class="snapshot-tl-badge is-current">最新</span>
            </div>
            <p class="snapshot-tl-meta">执行恢复前会自动将此刻工作区另存为安全恢复点</p>
          </div>
        </li>

        {snap.snapshots.length === 0 ? (
          <li class="snapshot-tl-item is-empty">
            <span class="snapshot-tl-rail" aria-hidden="true">
              <span class="snapshot-tl-dot" />
            </span>
            <div class="snapshot-tl-empty">暂无历史恢复点，下次执行修改任务前会自动保存一份安全点。</div>
          </li>
        ) : snap.snapshots.map(checkpoint => {
          const info = describeSnapshotCheckpoint(checkpoint);
          const isSelected = activePreviewId === checkpoint.id;
          const hasPreview = Boolean(preview && preview.id === checkpoint.id);
          return (
            <li
              key={checkpoint.id}
              class={`snapshot-tl-item${isSelected ? ' is-selected' : ''}`}
            >
              <span class="snapshot-tl-rail" aria-hidden="true">
                <span class={`snapshot-tl-dot${isSelected ? ' is-selected' : ''}`} />
              </span>
              <div class={`snapshot-tl-card${isSelected ? ' is-selected' : ''}`}>
                <button
                  type="button"
                  class="snapshot-tl-trigger"
                  data-snapshot-id={checkpoint.id}
                  aria-expanded={String(isSelected)}
                  disabled={snap.pending}
                  onClick={() => void handleSelectSnapshot(checkpoint)}
                >
                  <span class="snapshot-tl-head">
                    <strong class="snapshot-tl-title">{info.title}</strong>
                    <span class="snapshot-tl-badge">{info.badge}</span>
                  </span>
                  <span class="snapshot-tl-meta">
                    <span title={info.fullTimeText}>{info.timeText}</span>
                    <span class="snapshot-tl-sep" aria-hidden="true">·</span>
                    <span>{info.fileStats}</span>
                  </span>
                </button>

                {isSelected ? (
                  <section id="project-snapshots-preview" class="snapshot-tl-preview" aria-label="恢复预览">
                    {hasPreview ? (
                      <>
                        <div id="project-snapshots-impact" class="snapshot-impact-stats">
                          {totalChanged === 0 ? (
                            <span>当前工作区与该恢复点内容一致，无需恢复。</span>
                          ) : (
                            <>
                              <span class="snapshot-stat-chip">覆盖 {preview.overwrite.length}</span>
                              <span class="snapshot-stat-chip">补回 {preview.recreate.length}</span>
                              <span class="snapshot-stat-chip">移除 {preview.remove.length}</span>
                            </>
                          )}
                        </div>
                        <div ref={filesRef} id="project-snapshots-files" class="snapshot-files-list">
                          {[['覆盖', preview.overwrite], ['补回', preview.recreate], ['移除', preview.remove]]
                            .filter(([, paths]) => paths.length > 0)
                            .map(([label, paths]) => (
                              <div key={label} class="snapshot-file-group">
                                <h4>{`${label}（${paths.length}）`}</h4>
                                <ul>
                                  {paths.map(filePath => (
                                    <li key={filePath}>
                                      <label>
                                        <input type="checkbox" defaultChecked data-restore-path={filePath} />
                                        <span class="snapshot-file-path mono">{filePath}</span>
                                      </label>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            ))}
                        </div>
                        <div class="snapshot-preview-foot">
                          <span class="snapshot-preview-hint">回滚只恢复文件，对话记录不丢失</span>
                          <button
                            id="project-snapshots-restore-selected"
                            type="button"
                            class="button primary"
                            hidden={totalChanged === 0}
                            disabled={snap.pending}
                            onClick={handleRestoreSelected}
                          >
                            恢复所选文件
                          </button>
                        </div>
                      </>
                    ) : (
                      <p class="snapshot-tl-loading" role="status">正在核对当前文件和恢复点…</p>
                    )}
                  </section>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </dialog>
  );
}
