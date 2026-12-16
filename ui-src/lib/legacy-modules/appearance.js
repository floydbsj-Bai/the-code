/**
 * Bundled ES module migrated from legacy ui/appearance.mjs.
 * @module ui-src/lib/legacy-modules/appearance
 */
// Appearance preferences never contain connection, credential, or conversation data.
export const APPEARANCE_KEY = 'independent-agent.appearance.v1';
export const READING_FONT_SIZE_KEY = 'independent-agent.reading-font-size.v1';
export const DESIGNS = Object.freeze({
  familiar: { name: '极简柔和', en: 'FAMILIAR', theme: 'light', description: '极简柔和，清爽的导航与圆角卡片。' },
  dusk: { name: '锋利暗夜', en: 'DUSK', theme: 'dark', description: '低饱和墨色与暖灰，适合长时间专注阅读。' },
});
export const THEME_MODES = Object.freeze(['light', 'dark', 'system']);
export const FONT_SIZES = Object.freeze({
  normal: { label: '标准', px: 14 },
  comfort: { label: '舒展', px: 15 },
});

export function normalizeAppearance(value) {
  const design = Object.hasOwn(DESIGNS, value?.design) ? value.design : 'familiar';
  return {
    design,
    themes: Object.fromEntries(Object.entries(DESIGNS).map(([key, item]) => [key,
      THEME_MODES.includes(value?.themes?.[key]) ? value.themes[key] : item.theme])),
  };
}
export function readAppearance(storage) {
  try { return normalizeAppearance(JSON.parse(storage.getItem(APPEARANCE_KEY))); }
  catch { return normalizeAppearance(null); }
}
export function writeAppearance(storage, value) {
  try { storage.setItem(APPEARANCE_KEY, JSON.stringify(normalizeAppearance(value))); return true; }
  catch { return false; }
}

export function normalizeFontSize(value) {
  return value === 'comfort' ? 'comfort' : 'normal';
}
export function readFontSize(storage) {
  try { return normalizeFontSize(storage?.getItem(READING_FONT_SIZE_KEY)); }
  catch { return 'normal'; }
}
export function writeFontSize(storage, value) {
  try { storage?.setItem(READING_FONT_SIZE_KEY, normalizeFontSize(value)); return true; }
  catch { return false; }
}

export function resolveEffectiveTheme(mode, mediaQuery) {
  if (mode === 'dark' || mode === 'light') return mode;
  return mediaQuery?.matches ? 'dark' : 'light';
}

export function mountAppearance({ onChange = () => {} } = {}) {
  let storage;
  try { storage = window.localStorage; } catch { /* Preferences are optional. */ }
  const preference = readAppearance(storage);
  let fontSize = readFontSize(storage);
  const mediaQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

  function currentThemeMode() {
    return preference.themes[preference.design] ?? 'light';
  }

  function currentEffectiveTheme() {
    return resolveEffectiveTheme(currentThemeMode(), mediaQuery);
  }

  function apply() {
    const mode = currentThemeMode();
    const effectiveTheme = resolveEffectiveTheme(mode, mediaQuery);
    document.documentElement.dataset.design = preference.design;
    document.documentElement.dataset.themeMode = mode;
    document.documentElement.dataset.theme = effectiveTheme;
    document.documentElement.dataset.fontSize = fontSize;
  }

  const handleSystemThemeChange = () => {
    if (currentThemeMode() !== 'system') return;
    apply();
    onChange({
      design: preference.design,
      theme: currentEffectiveTheme(),
      themeMode: 'system',
      fontSize,
      saved: true,
    });
  };
  if (mediaQuery) {
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', handleSystemThemeChange);
    } else if (typeof mediaQuery.addListener === 'function') {
      mediaQuery.addListener(handleSystemThemeChange);
    }
  }

  function change({ design = preference.design, theme, fontSize: nextFontSize } = {}) {
    if (!Object.hasOwn(DESIGNS, design)) return;
    if (theme !== undefined && !THEME_MODES.includes(theme)) return;
    if (nextFontSize !== undefined && !Object.hasOwn(FONT_SIZES, nextFontSize)) return;
    const scroll = document.getElementById('conversation-scroll');
    const visible = Boolean(scroll?.getClientRects().length);
    const bottom = visible && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 40;
    const anchor = visible && [...document.querySelectorAll('#messages [data-id]')].find(el => el.getBoundingClientRect().bottom > scroll.getBoundingClientRect().top + 2);
    const offset = anchor ? anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top : 0;
    const positions = [...document.querySelectorAll('.page-scroll,.sidebar,textarea')].map(el => [el, el.scrollTop]);
    const oldTop = scroll?.scrollTop ?? 0;

    let saved = true;
    preference.design = design;
    if (theme !== undefined) {
      preference.themes[design] = theme;
      // Keep familiar/dusk theme slot aligned so legacy stored design never diverges from chosen theme mode.
      for (const key of Object.keys(DESIGNS)) preference.themes[key] = theme;
      saved = writeAppearance(storage, preference) && saved;
    } else {
      saved = writeAppearance(storage, preference) && saved;
    }
    if (nextFontSize !== undefined) {
      fontSize = normalizeFontSize(nextFontSize);
      saved = writeFontSize(storage, fontSize) && saved;
    }
    apply();
    const mode = currentThemeMode();
    onChange({
      design,
      theme: currentEffectiveTheme(),
      themeMode: mode,
      fontSize,
      saved,
    });
    requestAnimationFrame(() => {
      for (const [el, top] of positions) el.scrollTop = top;
      if (!visible || !scroll) return;
      if (bottom) scroll.scrollTop = scroll.scrollHeight;
      else if (anchor?.isConnected) scroll.scrollTop += anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - offset;
      else scroll.scrollTop = oldTop;
    });
  }

  function dispose() {
    if (!mediaQuery) return;
    if (typeof mediaQuery.removeEventListener === 'function') {
      mediaQuery.removeEventListener('change', handleSystemThemeChange);
    } else if (typeof mediaQuery.removeListener === 'function') {
      mediaQuery.removeListener(handleSystemThemeChange);
    }
  }

  apply();
  return {
    change,
    dispose,
    get design() { return preference.design; },
    get theme() { return currentEffectiveTheme(); },
    get themeMode() { return currentThemeMode(); },
    get fontSize() { return fontSize; },
  };
}
