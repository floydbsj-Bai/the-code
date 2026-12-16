import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const validArea = area => area && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(area[key])) && area.width > 0 && area.height > 0;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

// All coordinates are Electron device-independent pixels, including negative monitors.
export function restoreWindowState(saved, workAreas) {
  const areas = workAreas.filter(validArea);
  if (!areas.length) throw new Error('没有可用的显示器工作区。');
  const bounds = validArea(saved?.bounds) ? saved.bounds : null;
  const overlap = area => bounds ? Math.max(0, Math.min(area.x + area.width, bounds.x + bounds.width) - Math.max(area.x, bounds.x)) * Math.max(0, Math.min(area.y + area.height, bounds.y + bounds.height) - Math.max(area.y, bounds.y)) : 0;
  const area = areas.reduce((best, candidate) => overlap(candidate) > overlap(best) ? candidate : best, areas[0]);
  const width = Math.round(clamp(bounds?.width ?? 1280, Math.min(860, area.width), area.width));
  const height = Math.round(clamp(bounds?.height ?? 850, Math.min(640, area.height), area.height));
  const visible = bounds && overlap(area) > 0;
  const x = Math.round(clamp(visible ? bounds.x : area.x + (area.width - width) / 2, area.x, area.x + area.width - width));
  const y = Math.round(clamp(visible ? bounds.y : area.y + (area.height - height) / 2, area.y, area.y + area.height - height));
  return { bounds: { x, y, width, height }, maximized: saved?.maximized === true };
}

export async function readWindowState(file, workAreas) {
  let saved;
  try {
    if ((await fs.stat(file)).size < 16384) saved = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch { /* Missing/corrupt preferences do not prevent startup. */ }
  return restoreWindowState(saved, workAreas);
}

// Windows 上两个 rename 同时落到同一目标文件，或杀毒/索引短暂占用目标时，会报 EPERM/EACCES/EBUSY。
// 同一文件的写入排队执行，改名遇到这几种瞬时错误再短暂重试几次。
const writeQueues = new Map();
const TRANSIENT_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY']);
async function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { return await fs.rename(from, to); } catch (error) {
      if (!TRANSIENT_RENAME.has(error?.code) || attempt >= 5) {
        await fs.rm(from, { force: true }).catch(() => {});
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}
async function writeJsonAtomicNow(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // 临时文件名各不相同：两次保存并发时不会互相把对方的临时文件改名走。
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', 'utf8');
  await renameWithRetry(temporary, file);
}
function writeJsonAtomic(file, value) {
  const previous = writeQueues.get(file) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => writeJsonAtomicNow(file, value));
  writeQueues.set(file, next);
  next.finally(() => { if (writeQueues.get(file) === next) writeQueues.delete(file); }).catch(() => {});
  return next;
}

export async function saveWindowState(file, value) {
  if (!validArea(value.bounds)) return;
  const bounds = Object.fromEntries(['x', 'y', 'width', 'height'].map(key => [key, Math.round(value.bounds[key])]));
  await writeJsonAtomic(file, { bounds, maximized: value.maximized === true });
}

// 运行中显示器被拔掉或分辨率/缩放改变时：窗口若已不在任何工作区内，
// 按与启动恢复相同的规则拉回可见区域；仍然可见则返回 null（不动它）。
export function relocateIfHidden(bounds, workAreas) {
  const areas = workAreas.filter(validArea);
  if (!areas.length || !validArea(bounds)) return null;
  const visibleEnough = areas.some(area => {
    const width = Math.min(area.x + area.width, bounds.x + bounds.width) - Math.max(area.x, bounds.x);
    const height = Math.min(area.y + area.height, bounds.y + bounds.height) - Math.max(area.y, bounds.y);
    // 至少露出一块能抓住的标题栏区域，才算“还在屏幕上”。
    return width >= Math.min(120, bounds.width) && height >= Math.min(40, bounds.height) && bounds.y >= area.y - 8 && bounds.y < area.y + area.height - 24;
  });
  if (visibleEnough) return null;
  return restoreWindowState({ bounds }, areas).bounds;
}

// --- 桌面偏好：缩放与启动底色（不含任何连接、凭据或会话内容） ---

// 与常见浏览器一致的缩放档位；100/125/150% 都是精确档位。
export const ZOOM_STEPS = Object.freeze([0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]);
export function normalizeZoom(value) {
  if (!Number.isFinite(value)) return 1;
  return ZOOM_STEPS.reduce((best, step) => Math.abs(step - value) < Math.abs(best - value) ? step : best, 1);
}
export function stepZoom(current, direction) {
  const index = ZOOM_STEPS.indexOf(normalizeZoom(current));
  if (direction === 0) return 1;
  return ZOOM_STEPS[clamp(index + (direction > 0 ? 1 : -1), 0, ZOOM_STEPS.length - 1)];
}

// 渲染进程给出的 getComputedStyle 颜色（rgb/rgba）转成 #rrggbb；不透明才采用。
export function cssColorToHex(value) {
  const match = typeof value === 'string' && value.trim().match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]+)\s*)?\)$/i);
  if (!match) {
    const hex = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (/^#[0-9a-f]{6}$/.test(hex)) return hex;
    if (/^#[0-9a-f]{3}$/.test(hex)) return '#' + [...hex.slice(1)].map(digit => digit + digit).join('');
    return null;
  }
  if (match[4] !== undefined && Number(match[4]) < 1) return null;
  const channels = match.slice(1, 4).map(Number);
  if (channels.some(channel => channel > 255)) return null;
  return '#' + channels.map(channel => channel.toString(16).padStart(2, '0')).join('');
}

export const DEFAULT_BACKGROUND = Object.freeze({ light: '#ffffff', dark: '#202123' });
export const MICA_FALLBACK_BACKGROUND = Object.freeze({ light: '#f9f9fa', dark: '#131312' });

export function isWindows11MicaSupported(platform = process.platform, release = os.release()) {
  if (platform !== 'win32' || typeof release !== 'string') return false;
  const parts = release.split('.').map(part => Number.parseInt(part, 10));
  if (!Number.isFinite(parts[0])) return false;
  if (parts[0] > 10) return true;
  return parts[0] === 10 && Number.isFinite(parts[2]) && parts[2] >= 22621;
}

export function resolveLaunchWindowOptions({ platform = process.platform, release = os.release(), theme = 'light', shouldUseDarkColors = false, savedBackground = null } = {}) {
  const effectiveTheme = theme === 'system' ? (shouldUseDarkColors ? 'dark' : 'light') : (theme === 'dark' ? 'dark' : 'light');
  const fallbackBackground = MICA_FALLBACK_BACKGROUND[effectiveTheme];
  const mica = isWindows11MicaSupported(platform, release);
  // Win11 原生 Mica 需要透明底色通道（#00000000）让 DWM Mica 材质透出（且绝不启用无边框透明窗口）；
  // 非 Win11 或回退场景则保留极净中性微白 #f9f9fa / 深色 #131312 兜底色。
  const backgroundColor = mica
    ? '#00000000'
    : (theme === 'system' ? fallbackBackground : (cssColorToHex(savedBackground) ?? fallbackBackground));
  return {
    mica,
    effectiveTheme,
    fallbackBackground,
    backgroundColor,
    ...(mica ? { backgroundMaterial: 'mica' } : {}),
  };
}
export function normalizeDesktopPrefs(value) {
  const theme = ['light', 'dark', 'system'].includes(value?.theme) ? value.theme : 'light';
  const closeAction = value?.closeAction === 'quit' ? 'quit' : 'tray';
  const fallbackBg = theme === 'dark' ? MICA_FALLBACK_BACKGROUND.dark : MICA_FALLBACK_BACKGROUND.light;
  return {
    zoomFactor: normalizeZoom(value?.zoomFactor),
    theme,
    background: cssColorToHex(value?.background) ?? fallbackBg,
    closeAction,
  };
}

export async function readDesktopPrefs(file) {
  let saved = null;
  try {
    if ((await fs.stat(file)).size < 4096) saved = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch { /* 偏好缺失或损坏时用默认值，不阻止启动。 */ }
  return normalizeDesktopPrefs(saved);
}

export async function saveDesktopPrefs(file, value) {
  await writeJsonAtomic(file, normalizeDesktopPrefs(value));
}
