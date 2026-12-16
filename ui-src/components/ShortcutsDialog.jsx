import { useEffect, useRef } from 'preact/hooks';
import { KEY_ACTIONS, displayCombo } from '@ui/keymap.mjs';
import { Icon } from './Icons.jsx';
import {
  getShortcutReturnFocus,
  keyBindingsSignal,
  setShortcutReturnFocus,
  shortcutsDialogSignal,
} from '../store/app-store.js';

const FIXED_SHORTCUTS = [
  ['发送消息', 'Enter'],
  ['输入换行', 'Shift+Enter'],
  ['关闭弹层 / 退出子页', 'Esc'],
  ['缩放界面', 'Ctrl+滚轮 / Ctrl+加号 / Ctrl+减号'],
  ['还原缩放', 'Ctrl+0'],
];

export function ShortcutsDialog() {
  const dialogRef = useRef(null);
  const closeBtnRef = useRef(null);
  const state = shortcutsDialogSignal.value;
  const bindings = keyBindingsSignal.value;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (state.open) {
      if (!dialog.open) dialog.showModal();
      requestAnimationFrame(() => closeBtnRef.current?.focus());
    } else if (dialog.open) {
      dialog.close();
    }
  }, [state.open, state.version]);

  const handleBackdropClick = event => {
    const dialog = dialogRef.current;
    if (!dialog || event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) {
      dialog.close();
    }
  };

  const handleClose = () => {
    if (shortcutsDialogSignal.value.open) {
      shortcutsDialogSignal.value = { ...shortcutsDialogSignal.value, open: false };
    }
    const target = getShortcutReturnFocus();
    setShortcutReturnFocus(null);
    if (target?.isConnected && target.getClientRects().length) {
      target.focus({ preventScroll: true });
    }
  };

  return (
    <dialog
      ref={dialogRef}
      id="shortcuts-dialog"
      aria-labelledby="shortcuts-title"
      onClick={handleBackdropClick}
      onClose={handleClose}
    >
      <div class="command-heading">
        <h2 id="shortcuts-title">快捷键速查</h2>
        <button
          ref={closeBtnRef}
          id="close-shortcuts"
          type="button"
          class="icon-button"
          aria-label="关闭快捷键速查"
          title="关闭快捷键速查 Esc"
          onClick={() => dialogRef.current?.close()}
        >
          <Icon id="i-close" />
        </button>
      </div>
      <dl id="shortcuts-list" class="shortcut-reference">
        {KEY_ACTIONS.map(({ id, label }) => (
          <div key={id}>
            <dt>{label}</dt>
            <dd><kbd>{displayCombo(bindings[id]) || '未设置'}</kbd></dd>
          </div>
        ))}
        {FIXED_SHORTCUTS.map(([label, keys]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{keys}</dd>
          </div>
        ))}
      </dl>
    </dialog>
  );
}
