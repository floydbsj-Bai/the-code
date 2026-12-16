import { normalizeColorHex, normalizeIconId } from '../lib/project-appearance.js';

function IconGlyph({ id }) {
  switch (id) {
    case 'code':
      return <path d="M5.5 4.2L2.2 8l3.3 3.8M10.5 4.2L13.8 8l-3.3 3.8M9 3.2L7 12.8" stroke-linecap="round" stroke-linejoin="round" />;
    case 'term':
      return (
        <>
          <rect x="2" y="2.8" width="12" height="10.4" rx="2" />
          <path d="M4.8 6.4L7 8.2 4.8 10M8.4 10h2.8" stroke-linecap="round" stroke-linejoin="round" />
        </>
      );
    case 'book':
      return (
        <>
          <path d="M3 3.2A1.2 1.2 0 0 1 4.2 2h7.6A1.2 1.2 0 0 1 13 3.2v9.6a1.2 1.2 0 0 1-1.2 1.2H4.2A1.2 1.2 0 0 1 3 12.8V3.2Z" />
          <path d="M5.5 5.5h5M5.5 8.2h5M5.5 10.8h3" stroke-linecap="round" />
        </>
      );
    case 'spark':
      return <path d="M8 2.2l1.4 4.4 4.4 1.4-4.4 1.4L8 13.8l-1.4-4.4L2.2 8l4.4-1.4L8 2.2Z" stroke-linejoin="round" />;
    case 'wrench':
      return <path d="M10.8 2.6a3.2 3.2 0 0 0-3.9 4.3L3.1 10.7a1.5 1.5 0 0 0 2.2 2.2l3.8-3.8a3.2 3.2 0 0 0 4.3-3.9l-1.8 1.8-1.6-1.6 1.8-1.8Z" stroke-linejoin="round" />;
    case 'flask':
      return <path d="M6 2.5h4M7 2.5v3.4L3.6 12a1.3 1.3 0 0 0 1.1 2h6.6a1.3 1.3 0 0 0 1.1-2L9 5.9V2.5" stroke-linecap="round" stroke-linejoin="round" />;
    case 'globe':
      return (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M2.6 8h10.8M8 2.5c1.8 1.5 1.8 9.5 0 11M8 2.5c-1.8 1.5-1.8 9.5 0 11" />
        </>
      );
    case 'palette':
      return <path d="M8 2.5a5.5 5.5 0 1 0 0 11h.8a1.4 1.4 0 0 0 1-2.4 1.3 1.3 0 0 1 .9-2.2h1.2A1.6 1.6 0 0 0 13.5 7.3 5.2 5.2 0 0 0 8 2.5Z" />;
    case 'inbox':
      return (
        <>
          <path d="M2.5 8.5l1.6-5h7.8l1.6 5v3.3a1.2 1.2 0 0 1-1.2 1.2H3.7a1.2 1.2 0 0 1-1.2-1.2V8.5Z" />
          <path d="M2.5 8.5h3.2l1 1.6h2.6l1-1.6h3.2" stroke-linejoin="round" />
        </>
      );
    case 'folder':
    default:
      return <path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.4h5.3A1.2 1.2 0 0 1 14 5.6v6.2a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8V4.2z" />;
  }
}

export function ProjectIcon({ icon, color, size = 14, className = '', useCurrentColor = false }) {
  const iconId = normalizeIconId(icon);
  const colorHex = normalizeColorHex(color);
  const isInkDefault = !useCurrentColor && colorHex === '#44403c';
  const stroke = useCurrentColor ? 'currentColor' : (isInkDefault ? 'var(--proj-ink, #44403c)' : colorHex);

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke={stroke}
      stroke-width="1.45"
      class={`project-icon-svg${className ? ` ${className}` : ''}`}
      style={{ width: `${size}px`, height: `${size}px`, stroke, color: stroke }}
      aria-hidden="true"
    >
      <IconGlyph id={iconId} />
    </svg>
  );
}
