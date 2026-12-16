export const PROJECT_ICONS = Object.freeze([
  { id: 'folder', label: '文件夹' },
  { id: 'code', label: '代码' },
  { id: 'term', label: '终端' },
  { id: 'book', label: '文档' },
  { id: 'spark', label: '智能体' },
  { id: 'wrench', label: '工具' },
  { id: 'flask', label: '实验' },
  { id: 'globe', label: '网络' },
  { id: 'palette', label: '设计' },
  { id: 'inbox', label: '日常' },
]);

export const PROJECT_COLORS = Object.freeze([
  { id: 'ink', hex: '#44403c', label: '炭灰' },
  { id: 'amber', hex: '#d97706', label: '暖橙' },
  { id: 'blue', hex: '#2563eb', label: '清蓝' },
  { id: 'teal', hex: '#0d9488', label: '青绿' },
  { id: 'green', hex: '#16a34a', label: '森绿' },
  { id: 'rose', hex: '#e11d48', label: '柔红' },
  { id: 'violet', hex: '#7c3aed', label: '柔和紫' },
  { id: 'pink', hex: '#db2777', label: '樱粉' },
]);

export const DEFAULT_PROJECT_ICON = 'folder';
export const DEFAULT_PROJECT_COLOR = '#44403c';

const VALID_ICONS = new Set(PROJECT_ICONS.map(item => item.id));
const VALID_COLORS = new Set(PROJECT_COLORS.map(item => item.hex));

export function normalizeIconId(icon) {
  return typeof icon === 'string' && VALID_ICONS.has(icon) ? icon : DEFAULT_PROJECT_ICON;
}

export function normalizeColorHex(color) {
  const normalized = typeof color === 'string' ? color.trim().toLowerCase() : '';
  return VALID_COLORS.has(normalized) ? normalized : DEFAULT_PROJECT_COLOR;
}
