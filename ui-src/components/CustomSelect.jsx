import { useEffect, useRef, useState } from 'preact/hooks';

const openClosers = new Set();

export function closeAllCustomSelects({ restore = false } = {}) {
  for (const close of [...openClosers]) close({ restore });
}

let globalBound = false;
function ensureGlobalCloseListeners() {
  if (globalBound) return;
  globalBound = true;
  document.addEventListener('pointerdown', event => {
    if (!event.target.closest?.('.settings-select')) closeAllCustomSelects();
  });
  document.addEventListener('focusin', event => {
    if (!event.target.closest?.('.settings-select')) closeAllCustomSelects();
  });
}

export function CustomSelect({
  id,
  listboxLabel,
  describedBy,
  value = '',
  options = [],
  disabled = false,
  placeholder = '请选择',
  onChange,
  onInput,
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef(null);
  const listRef = useRef(null);
  const stateRef = useRef({ value, options, open });
  stateRef.current = { value, options, open };

  useEffect(() => {
    ensureGlobalCloseListeners();
  }, []);

  useEffect(() => {
    const close = ({ restore = false } = {}) => {
      if (!stateRef.current.open) return;
      setOpen(false);
      if (restore) buttonRef.current?.focus({ preventScroll: true });
    };
    openClosers.add(close);
    return () => openClosers.delete(close);
  }, []);

  // Preserve the form-facing .value DOM API on the trigger button so external
  // helpers and tests reading/writing button.value stay 100% compatible.
  useEffect(() => {
    const button = buttonRef.current;
    if (!button || Object.getOwnPropertyDescriptor(button, 'value')) return;
    Object.defineProperty(button, 'value', {
      configurable: true,
      get() {
        return button.dataset.value ?? '';
      },
      set(next) {
        const str = String(next ?? '');
        button.dataset.value = str;
        const found = stateRef.current.options.find(opt => opt.value === str);
        button.textContent = found?.label ?? placeholder;
        const list = listRef.current;
        if (list) {
          for (const option of list.children) {
            option.setAttribute('aria-selected', String(option.dataset.value === str));
          }
        }
        onChange?.(str, { programmatic: true });
      },
    });
  }, [placeholder]);

  useEffect(() => {
    if (!open) return;
    const list = listRef.current;
    if (!list) return;
    const target = list.querySelector('[aria-selected="true"]:not(:disabled)')
      ?? list.querySelector('button:not(:disabled)');
    target?.focus();
  }, [open]);

  const openMenu = () => {
    if (disabled) return;
    closeAllCustomSelects();
    setOpen(true);
  };

  const selected = options.find(option => option.value === String(value ?? ''));

  const handleTriggerClick = () => {
    if (open) setOpen(false);
    else openMenu();
  };

  const handleTriggerKeyDown = event => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    openMenu();
  };

  const handleListKeyDown = event => {
    const list = listRef.current;
    if (!list) return;
    const items = [...list.children].filter(el => !el.disabled);
    const index = items.indexOf(document.activeElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus({ preventScroll: true });
    } else if (event.key === 'Tab') {
      setOpen(false);
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && items.length) {
      event.preventDefault();
      const next = event.key === 'Home' ? 0
        : event.key === 'End' ? items.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    }
  };

  const handleSelectOption = optionValue => {
    if (disabled) return;
    setOpen(false);
    const button = buttonRef.current;
    if (button) button.dataset.value = optionValue;
    onInput?.(optionValue);
    onChange?.(optionValue, { programmatic: false });
    button?.focus({ preventScroll: true });
    button?.dispatchEvent(new Event('input', { bubbles: true }));
    button?.dispatchEvent(new Event('change', { bubbles: true }));
  };

  return (
    <div class="custom-select settings-select">
      <button
        ref={buttonRef}
        id={id}
        type="button"
        class="custom-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={String(open)}
        aria-controls={`${id}-listbox`}
        aria-describedby={describedBy || undefined}
        data-value={String(value ?? '')}
        disabled={disabled}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
      >
        {selected?.label ?? placeholder}
      </button>
      <div
        ref={listRef}
        id={`${id}-listbox`}
        class="custom-select-menu settings-select-listbox"
        role="listbox"
        aria-label={listboxLabel}
        hidden={!open}
        onKeyDown={handleListKeyDown}
      >
        {options.map(option => (
          <button
            key={option.value}
            type="button"
            class="custom-select-option"
            role="option"
            data-value={option.value}
            aria-selected={String(option.value === String(value ?? ''))}
            disabled={Boolean(option.disabled)}
            onClick={() => handleSelectOption(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}
