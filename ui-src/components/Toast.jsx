import { dismissToast, toastSignal } from '../store/app-store.js';

export function Toast() {
  const current = toastSignal.value;
  const items = current.actions ?? [];
  const cls = ['toast', items.length ? 'has-action' : '', current.tone === 'error' ? 'error' : '']
    .filter(Boolean)
    .join(' ');

  return (
    <div id="toast" class={cls} role="status" hidden={!current.open}>
      {current.open ? <span>{current.text}</span> : null}
      {current.open
        ? items.map((item, idx) => (
            <button
              key={`${item.label}-${idx}`}
              type="button"
              class="toast-action"
              onClick={() => {
                dismissToast();
                item.onClick();
              }}
            >
              {item.label}
            </button>
          ))
        : null}
    </div>
  );
}
