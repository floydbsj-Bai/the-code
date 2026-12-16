export const PROJECT_ICON_IDS = Object.freeze([
  'folder',
  'code',
  'term',
  'book',
  'spark',
  'wrench',
  'flask',
  'globe',
  'palette',
  'inbox',
]);

export const PROJECT_COLOR_HEXES = Object.freeze([
  '#44403c',
  '#d97706',
  '#2563eb',
  '#0d9488',
  '#16a34a',
  '#e11d48',
  '#7c3aed',
  '#db2777',
]);

export const DEFAULT_PROJECT_ICON = 'folder';
export const DEFAULT_PROJECT_COLOR = '#44403c';

const ICON_SET = new Set(PROJECT_ICON_IDS);
const COLOR_SET = new Set(PROJECT_COLOR_HEXES);

export function validateProjectIcon(icon) {
  if (icon === undefined || icon === null || icon === '') return undefined;
  if (typeof icon !== 'string' || !ICON_SET.has(icon)) {
    throw new Error('项目图标选择无效。');
  }
  return icon;
}

export function validateProjectColor(color) {
  if (color === undefined || color === null || color === '') return undefined;
  const normalized = typeof color === 'string' ? color.trim().toLowerCase() : '';
  if (!normalized || !COLOR_SET.has(normalized)) {
    throw new Error('项目颜色选择无效。');
  }
  return normalized;
}

export function normalizeProjectIcon(icon) {
  return typeof icon === 'string' && ICON_SET.has(icon) ? icon : DEFAULT_PROJECT_ICON;
}

export function normalizeProjectColor(color) {
  const normalized = typeof color === 'string' ? color.trim().toLowerCase() : '';
  return COLOR_SET.has(normalized) ? normalized : DEFAULT_PROJECT_COLOR;
}
