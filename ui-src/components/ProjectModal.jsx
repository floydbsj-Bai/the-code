import { useEffect, useRef, useState } from 'preact/hooks';
import { projectFocusAfterRepoint } from '@ui/workflow.mjs';
import { ProjectIcon } from './ProjectIcon.jsx';
import { useModalFocus } from '../lib/modal-focus.js';
import {
  DEFAULT_PROJECT_COLOR,
  DEFAULT_PROJECT_ICON,
  normalizeColorHex,
  normalizeIconId,
  PROJECT_COLORS,
  PROJECT_ICONS,
} from '../lib/project-appearance.js';
import {
  action,
  closeProjectModal,
  getBridge,
  getState,
  projectModalSignal,
  projectNameOf,
  refreshConversationCatalog,
  refreshGitMeta,
  refreshSnapshotsSummary,
  render,
  toast,
  ui,
} from '../store/app-store.js';

// 风格 B：Qoder 一步平铺（零二级浮盘）「新建项目 / 编辑外观」弹窗
export function ProjectModal() {
  const modal = projectModalSignal.value;
  const isEdit = modal.mode === 'edit' && Boolean(modal.project);

  const [dirPath, setDirPath] = useState('');
  const [name, setName] = useState('');
  const [icon, setIcon] = useState(DEFAULT_PROJECT_ICON);
  const [color, setColor] = useState(DEFAULT_PROJECT_COLOR);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [autoFilledName, setAutoFilledName] = useState('');

  const modalCardRef = useRef(null);
  const nameInputRef = useRef(null);
  const canChooseFolder = typeof getBridge()?.chooseWorkspace === 'function';

  useModalFocus(modalCardRef, modal.open, {
    initialFocusRef: modal.mode === 'edit' ? nameInputRef : null,
    initialSelector: modal.mode === 'edit' ? '#project-modal-name-input' : '#project-modal-pick-folder, #project-modal-path-input',
    deps: [modal.mode, modal.project?.id],
  });

  useEffect(() => {
    if (!modal.open) return;
    setErrorText('');
    setSubmitting(false);
    if (modal.mode === 'edit' && modal.project) {
      setDirPath(modal.project.path || '');
      setName(modal.project.name || '');
      setIcon(normalizeIconId(modal.project.icon));
      setColor(normalizeColorHex(modal.project.color));
      setAutoFilledName('');
    } else {
      setDirPath('');
      setName('');
      setIcon(DEFAULT_PROJECT_ICON);
      setColor(DEFAULT_PROJECT_COLOR);
      setAutoFilledName('');
    }
  }, [modal.open, modal.mode, modal.project?.id]);

  useEffect(() => {
    if (!modal.open) return;
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!submitting) closeProjectModal();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [modal.open, submitting]);

  if (!modal.open) return null;

  const applyPickedDir = picked => {
    if (!picked) return;
    setDirPath(picked);
    setErrorText('');
    const base = projectNameOf(picked) || '';
    if (!name.trim() || name.trim() === autoFilledName) {
      setName(base);
      setAutoFilledName(base);
    }
  };

  const handleChooseFolder = async () => {
    const bridge = getBridge();
    if (typeof bridge?.chooseWorkspace !== 'function') return;
    try {
      const picked = await bridge.chooseWorkspace();
      if (picked) applyPickedDir(picked);
    } catch (err) {
      setErrorText(err?.message || '无法打开文件夹选择器');
    }
  };

  const handleSubmit = async event => {
    event.preventDefault();
    if (submitting) return;
    const trimmedName = name.trim();
    const trimmedPath = dirPath.trim();

    if (!trimmedPath) {
      setErrorText('请先选择源文件夹');
      return;
    }
    const finalName = trimmedName || projectNameOf(trimmedPath) || '';
    if (!finalName) {
      setErrorText('请填写项目名称');
      nameInputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setErrorText('');
    try {
      if (isEdit) {
        const pathChanged = trimmedPath !== (modal.project.path || '').trim();
        const result = await action('projectUpdate', {
          projectId: modal.project.id,
          name: finalName,
          icon,
          color,
          ...(pathChanged ? { path: trimmedPath } : {}),
        }, {
          onError: msg => setErrorText(msg),
        });
        if (result) {
          const updatedProj = result.projects?.find(p => p.id === modal.project.id);
          if (pathChanged) {
            ui.projectFocus = projectFocusAfterRepoint({
              focusPath: ui.projectFocus,
              oldPath: modal.project.path,
              newPath: updatedProj?.path ?? trimmedPath,
            });
          }
          render(getState());
          if (pathChanged) {
            void refreshConversationCatalog();
            void refreshGitMeta();
            if (result.currentProject?.id === modal.project.id) {
              void refreshSnapshotsSummary(modal.project.id);
            }
          }
          closeProjectModal();
          toast(`已更新项目「${finalName}」`);
        }
      } else {
        const result = await action('projectCreate', {
          path: trimmedPath,
          name: finalName,
          icon,
          color,
        }, {
          onError: msg => setErrorText(msg),
        });
        if (result) {
          ui.projectFocus = result.currentProject?.path ?? trimmedPath;
          render(getState());
          void refreshConversationCatalog();
          void refreshGitMeta(ui.projectFocus);
          void refreshSnapshotsSummary(result.currentProject?.id);
          closeProjectModal();
          toast(`已添加项目「${result.currentProject?.name || finalName}」`);
        }
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      id="project-modal-backdrop"
      class="project-modal-backdrop"
      onPointerDown={e => { if (e.target === e.currentTarget && !submitting) closeProjectModal(); }}
    >
      <form
        ref={modalCardRef}
        id="project-modal"
        class="project-modal-card floating-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-modal-title"
        onSubmit={handleSubmit}
      >
        <div class="project-modal-head">
          <h2 id="project-modal-title" class="project-modal-title">
            {isEdit ? '编辑项目' : '新建项目'}
          </h2>
          <button
            type="button"
            class="ghost-icon-btn"
            aria-label="关闭弹窗"
            title="关闭"
            onClick={() => closeProjectModal()}
          >
            ✕
          </button>
        </div>

        {/* 1. 源文件夹（风格 B 虚线大框；新建与编辑均可更换源文件夹） */}
        <div class="project-modal-field">
          <span class="project-modal-label">源文件夹</span>
          {canChooseFolder ? (
            <button
              id="project-modal-pick-folder"
              type="button"
              class="project-folder-dropzone"
              disabled={submitting}
              onClick={() => void handleChooseFolder()}
            >
              <span class="project-folder-dropzone-title">
                {dirPath ? '点击更换电脑文件夹' : '点击选择电脑文件夹'}
              </span>
              <span class="project-folder-dropzone-path mono truncate">
                {dirPath || '选择本机项目目录，名称将自动回填'}
              </span>
            </button>
          ) : (
            <div class="project-folder-fallback">
              <input
                id="project-modal-path-input"
                type="text"
                class="project-modal-input mono"
                placeholder="输入本机文件夹绝对路径…"
                value={dirPath}
                disabled={submitting}
                onInput={e => applyPickedDir(e.currentTarget.value)}
              />
            </div>
          )}
        </div>

        {/* 2. 项目名称 */}
        <div class="project-modal-field">
          <label class="project-modal-label" for="project-modal-name-input">项目名称</label>
          <input
            ref={nameInputRef}
            id="project-modal-name-input"
            type="text"
            class="project-modal-input"
            placeholder="输入名称…"
            maxLength={80}
            value={name}
            disabled={submitting}
            onInput={e => {
              setName(e.currentTarget.value);
              setErrorText('');
            }}
          />
        </div>

        {/* 3. 项目图标（10 枚线性 SVG 单排平铺点选） */}
        <div class="project-modal-field">
          <span class="project-modal-label">项目图标</span>
          <div class="project-icon-grid" role="radiogroup" aria-label="项目图标">
            {PROJECT_ICONS.map(item => {
              const selected = icon === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={String(selected)}
                  data-project-icon={item.id}
                  class={`project-icon-choice${selected ? ' is-selected' : ''}`}
                  style={selected ? { borderColor: color === '#44403c' ? 'var(--text)' : color } : undefined}
                  title={item.label}
                  aria-label={item.label}
                  disabled={submitting}
                  onClick={() => setIcon(item.id)}
                >
                  <ProjectIcon
                    icon={item.id}
                    color={color}
                    size={15}
                    useCurrentColor={!selected}
                  />
                </button>
              );
            })}
          </div>
        </div>

        {/* 4. 项目颜色（8 枚柔和低饱和色点单排平铺点选） */}
        <div class="project-modal-field">
          <span class="project-modal-label">项目颜色</span>
          <div class="project-color-row" role="radiogroup" aria-label="项目颜色">
            {PROJECT_COLORS.map(c => {
              const selected = color === c.hex;
              return (
                <button
                  key={c.id}
                  type="button"
                  role="radio"
                  aria-checked={String(selected)}
                  data-project-color={c.hex}
                  class={`project-color-dot${selected ? ' is-selected' : ''}`}
                  style={{ background: c.hex }}
                  title={c.label}
                  aria-label={c.label}
                  disabled={submitting}
                  onClick={() => setColor(c.hex)}
                />
              );
            })}
          </div>
        </div>

        {errorText ? (
          <p class="project-modal-error" role="alert">{errorText}</p>
        ) : null}

        <div class="project-modal-actions">
          <button
            type="button"
            class="button ghost"
            disabled={submitting}
            onClick={() => closeProjectModal()}
          >
            取消
          </button>
          <button
            id="project-modal-submit"
            type="submit"
            class="button primary"
            disabled={submitting}
          >
            {submitting ? '保存中…' : (isEdit ? '保存修改' : '创建项目')}
          </button>
        </div>
      </form>
    </div>
  );
}
