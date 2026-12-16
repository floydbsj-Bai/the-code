import { useEffect, useRef } from 'preact/hooks';

export function Switch({
  id,
  checked = false,
  disabled = false,
  labelledBy,
  describedBy,
  onChange,
}) {
  const ref = useRef(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // Preserve .checked property on the switch button for DOM/test compatibility.
  useEffect(() => {
    const button = ref.current;
    if (!button || Object.getOwnPropertyDescriptor(button, 'checked')) return;
    Object.defineProperty(button, 'checked', {
      configurable: true,
      get() {
        return button.dataset.value === 'true';
      },
      set(val) {
        const next = Boolean(val);
        button.dataset.value = String(next);
        button.setAttribute('aria-checked', String(next));
        onChangeRef.current?.(next, { programmatic: true });
      },
    });
  }, []);

  const handleClick = () => {
    if (disabled) return;
    const next = !checked;
    const button = ref.current;
    if (button) {
      button.dataset.value = String(next);
      button.setAttribute('aria-checked', String(next));
    }
    onChange?.(next, { programmatic: false });
    button?.dispatchEvent(new Event('input', { bubbles: true }));
    button?.dispatchEvent(new Event('change', { bubbles: true }));
  };

  return (
    <button
      ref={ref}
      id={id}
      type="button"
      class="settings-switch"
      role="switch"
      aria-checked={String(Boolean(checked))}
      aria-labelledby={labelledBy || undefined}
      aria-describedby={describedBy || undefined}
      data-value={String(Boolean(checked))}
      disabled={disabled}
      onClick={handleClick}
    />
  );
}
