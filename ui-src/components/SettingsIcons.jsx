// Batch 2.7/2.9: Qoder-style 15px / 16px 1.45px rounded stroke icons for Settings sidebar and grouped cards.
// 核心冻结图标（规则与记忆 / 插件扩展 / 搜索 / 设置）严格委托至唯一正本 FrozenIcon。
import { FrozenIcon } from './Icons.jsx';

const FROZEN_MAP = {
  brain: 'memory',
  grid: 'plugins',
  search: 'search',
  settings: 'settings',
};

const ICON_PATHS = {
  sliders: (
    <>
      <path d="M2.5 4.5h3.5m3 0h4.5M2.5 8h7m3 0h1M2.5 11.5h2m3 0h6" stroke-linecap="round" />
      <circle cx="7.5" cy="4.5" r="1.4" />
      <circle cx="11" cy="8" r="1.4" />
      <circle cx="6" cy="11.5" r="1.4" />
    </>
  ),
  palette: (
    <>
      <path d="M8 2.2a5.8 5.8 0 1 0 0 11.6h.9a1.4 1.4 0 0 0 1-2.4 1.35 1.35 0 0 1 1-2.3h1.1a1.7 1.7 0 0 0 1.7-1.7A5.4 5.4 0 0 0 8 2.2Z" />
      <circle cx="5.6" cy="6.6" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="8.2" cy="5.2" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="10.6" cy="6.7" r="0.7" fill="currentColor" stroke="none" />
    </>
  ),
  pulse: (
    <path d="M2 8h2.6l1.7-4 2.4 8 1.9-4H14" stroke-linecap="round" stroke-linejoin="round" />
  ),
  bridge: (
    <>
      <rect x="2.2" y="3.5" width="4.2" height="9" rx="1.2" />
      <rect x="9.6" y="3.5" width="4.2" height="9" rx="1.2" />
      <path d="M6.4 6.6h3.2M6.4 9.4h3.2" stroke-linecap="round" />
    </>
  ),
  database: (
    <>
      <ellipse cx="8" cy="4" rx="5" ry="1.8" />
      <path d="M3 4v4c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V4M3 8v4c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V8" />
    </>
  ),
  info: (
    <>
      <circle cx="8" cy="8" r="5.6" />
      <path d="M8 7.3v3.5" stroke-linecap="round" />
      <circle cx="8" cy="5.1" r="0.75" fill="currentColor" stroke="none" />
    </>
  ),
  spark: (
    <path d="M8 2.4l1.3 4.3 4.3 1.3-4.3 1.3L8 13.6l-1.3-4.3L2.4 8l4.3-1.3L8 2.4Z" stroke-linejoin="round" />
  ),
  shield: (
    <path d="M8 2.2l4.8 1.8v3.7c0 3-2 5-4.8 6.1-2.8-1.1-4.8-3.1-4.8-6.1V4L8 2.2Z" stroke-linejoin="round" />
  ),
  window: (
    <>
      <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2" />
      <path d="M2.2 6h11.6" />
    </>
  ),
  bell: (
    <>
      <path d="M4.2 6.8a3.8 3.8 0 0 1 7.6 0c0 2.5.9 3.6 1.4 4.1H2.8c.5-.5 1.4-1.6 1.4-4.1Z" stroke-linejoin="round" />
      <path d="M6.6 12.6a1.5 1.5 0 0 0 2.8 0" stroke-linecap="round" />
    </>
  ),
  type: (
    <path d="M3.2 4.2V3h9.6v1.2M8 3v10M5.8 13h4.4" stroke-linecap="round" stroke-linejoin="round" />
  ),
  folder: (
    <path d="M2.2 4.5A1.2 1.2 0 0 1 3.4 3.3h3l1.2 1.3h5a1.2 1.2 0 0 1 1.2 1.2v5.7a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2V4.5Z" />
  ),
  archive: (
    <>
      <rect x="2.2" y="2.8" width="11.6" height="3" rx="0.8" />
      <path d="M3.2 5.8v6.2a1.2 1.2 0 0 0 1.2 1.2h7.2a1.2 1.2 0 0 0 1.2-1.2V5.8M6.4 8.5h3.2" stroke-linecap="round" />
    </>
  ),
};

export function SettingsIcon({ name, size = 15, className = '' }) {
  if (Object.hasOwn(FROZEN_MAP, name)) {
    return (
      <FrozenIcon
        name={FROZEN_MAP[name]}
        size={size}
        className={`settings-svg-icon${className ? ` ${className}` : ''}`}
      />
    );
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.45"
      class={`settings-svg-icon${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    >
      {ICON_PATHS[name] || ICON_PATHS.info}
    </svg>
  );
}
