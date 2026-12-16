// The Code 唯一冻结核心图标正本（Design Freeze · 2026-12-09 锁定）
// 精确 1:1 提取自定稿样板 thecode-icon-selection-matrix.html（统一 24x24 光学网格）。
// 严禁在各组件手写重复 SVG；如需新增图标，须先核对不覆盖以下 12 枚冻结资产。

export const FROZEN_ICON_IDS = Object.freeze([
  'home',
  'bot',
  'memory',
  'plugins',
  'settings',
  'sidebar',
  'search',
  'menu',
  'terminal',
  'rightpane',
  'git',
  'dots',
]);

export const FROZEN_ICONS = Object.freeze({
  // 1. 主页（对话）→ E（Phosphor 柔润大圆角小屋）
  home: Object.freeze({
    id: 'home',
    recipe: 'E',
    name: '主页（对话）',
    viewBox: '0 0 24 24',
    elements: Object.freeze([
      Object.freeze({
        tag: 'path',
        d: 'M4 10.2L11.1 4.1a1.4 1.4 0 0 1 1.8 0L20 10.2c.32.28.5.68.5 1.1V18a2.5 2.5 0 0 1-2.5 2.5H6A2.5 2.5 0 0 1 3.5 18v-6.7c0-.42.18-.82.5-1.1Z',
        fill: 'currentColor',
        'fill-opacity': '0.12',
        stroke: 'currentColor',
        'stroke-width': '1.75',
        'stroke-linejoin': 'round',
      }),
      Object.freeze({
        tag: 'path',
        d: 'M9.5 15.5h5',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.9',
        'stroke-linecap': 'round',
      }),
    ]),
  }),

  // 2. 自主助手 Bot → C（原创温润切角耳机小机器人）
  bot: Object.freeze({
    id: 'bot',
    recipe: 'C',
    name: '自主助手 Bot',
    viewBox: '0 0 24 24',
    elements: Object.freeze([
      Object.freeze({
        tag: 'path',
        d: 'M5 10a7 7 0 0 1 14 0v4.5a5 5 0 0 1-5 5h-4a5 5 0 0 1-5-5V10Z',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.75',
      }),
      Object.freeze({
        tag: 'path',
        d: 'M2.5 12v2M21.5 12v2',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.75',
        'stroke-linecap': 'round',
      }),
      Object.freeze({
        tag: 'rect',
        x: '8',
        y: '10.5',
        width: '8',
        height: '4.5',
        rx: '2.2',
        fill: 'currentColor',
        'fill-opacity': '0.12',
        stroke: 'currentColor',
        'stroke-width': '1.4',
      }),
      Object.freeze({
        tag: 'circle',
        cx: '10.3',
        cy: '12.75',
        r: '0.9',
        fill: 'currentColor',
        stroke: 'none',
      }),
      Object.freeze({
        tag: 'circle',
        cx: '13.7',
        cy: '12.75',
        r: '0.9',
        fill: 'currentColor',
        stroke: 'none',
      }),
    ]),
  }),

  // 3. 规则与记忆 → C（原创极简对称脑花）
  memory: Object.freeze({
    id: 'memory',
    recipe: 'C',
    name: '规则与记忆',
    viewBox: '0 0 24 24',
    elements: Object.freeze([
      Object.freeze({
        tag: 'path',
        d: 'M12 4.5v15',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.7',
        'stroke-linecap': 'round',
      }),
      Object.freeze({
        tag: 'path',
        d: 'M12 5.5C9.5 3.8 6 4.5 4.8 7a3.6 3.6 0 0 0-.3 5.2A3.7 3.7 0 0 0 7.5 18.5c1.8 0 3.3-.6 4.5-1.5',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.7',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }),
      Object.freeze({
        tag: 'path',
        d: 'M12 5.5c2.5-1.7 6-1 7.2 1.5a3.6 3.6 0 0 1 .3 5.2 3.7 3.7 0 0 1-3 6.3c-1.8 0-3.3-.6-4.5-1.5',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.7',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }),
    ]),
  }),

  // 4. 插件扩展 → B（原创三方格 + 右上青绿 #0d9488 + 点睛）
  plugins: Object.freeze({
    id: 'plugins',
    recipe: 'B',
    name: '插件扩展',
    viewBox: '0 0 24 24',
    elements: Object.freeze([
      Object.freeze({
        tag: 'rect',
        x: '4',
        y: '4',
        width: '6.5',
        height: '6.5',
        rx: '2',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.75',
      }),
      Object.freeze({
        tag: 'rect',
        x: '4',
        y: '13.5',
        width: '6.5',
        height: '6.5',
        rx: '2',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.75',
      }),
      Object.freeze({
        tag: 'rect',
        x: '13.5',
        y: '13.5',
        width: '6.5',
        height: '6.5',
        rx: '2',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.75',
      }),
      Object.freeze({
        tag: 'path',
        d: 'M16.75 4.5v5.5M14 7.25h5.5',
        fill: 'none',
        stroke: '#0d9488',
        'stroke-width': '1.9',
        'stroke-linecap': 'round',
      }),
    ]),
  }),

  // 5. 设置 → C-柔角（微圆角柔和六边形螺母真设置图标，6 顶点采用连续贝塞尔倒角）
  settings: Object.freeze({
    id: 'settings',
    recipe: 'C-柔角',
    name: '设置',
    viewBox: '0 0 24 24',
    elements: Object.freeze([
      Object.freeze({
        tag: 'path',
        d: 'M10.4 4.25a3.2 3.2 0 0 1 3.2 0l4.35 2.52a3.2 3.2 0 0 1 1.6 2.77v5.02a3.2 3.2 0 0 1-1.6 2.77l-4.35 2.52a3.2 3.2 0 0 1-3.2 0l-4.35-2.52a3.2 3.2 0 0 1-1.6-2.77V9.54a3.2 3.2 0 0 1 1.6-2.77l4.35-2.52Z',
        fill: 'currentColor',
        'fill-opacity': '0.11',
        stroke: 'currentColor',
        'stroke-width': '1.7',
      }),
      Object.freeze({
        tag: 'circle',
        cx: '12',
        cy: '12',
        r: '2.9',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.7',
      }),
    ]),
  }),

  // 6. 收起/展开侧栏 → C（原创大圆角框 + 左侧柔和内块）
  sidebar: Object.freeze({
    id: 'sidebar',
    recipe: 'C',
    name: '收起/展开侧栏',
    viewBox: '0 0 24 24',
    elements: Object.freeze([
      Object.freeze({
        tag: 'rect',
        x: '3',
        y: '4.5',
        width: '18',
        height: '15',
        rx: '3.5',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.75',
      }),
      Object.freeze({
        tag: 'rect',
        x: '5.5',
        y: '7',
        width: '3.5',
        height: '10',
        rx: '1.2',
        fill: 'currentColor',
        'fill-opacity': '0.22',
        stroke: 'none',
      }),
    ]),
  }),

  // 7. 全局搜索 → C（原创匀称放大镜）
  search: Object.freeze({
    id: 'search',
    recipe: 'C',
    name: '全局搜索',
    viewBox: '0 0 24 24',
    elements: Object.freeze([
      Object.freeze({
        tag: 'circle',
        cx: '11',
        cy: '11',
        r: '6.8',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.75',
      }),
      Object.freeze({
        tag: 'path',
        d: 'M16 16l4 4',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linecap': 'round',
      }),
    ]),
  }),

  // 8. 应用菜单 → A（原创 The Code 长-中-短三横杠 + 末杠青绿 #0d9488 点睛）
  menu: Object.freeze({
    id: 'menu',
    recipe: 'A',
    name: '应用菜单',
    viewBox: '0 0 24 24',
    elements: Object.freeze([
      Object.freeze({
        tag: 'path',
        d: 'M4.5 7h15M4.5 12h11.5',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.85',
        'stroke-linecap': 'round',
      }),
      Object.freeze({
        tag: 'path',
        d: 'M4.5 17h8',
        fill: 'none',
        stroke: '#0d9488',
        'stroke-width': '1.95',
        'stroke-linecap': 'round',
      }),
    ]),
  }),

  // 9. 底部终端 → C（原创大圆角框 + 底部柔和内块）
  terminal: Object.freeze({
    id: 'terminal',
    recipe: 'C',
    name: '底部终端',
    viewBox: '0 0 24 24',
    elements: Object.freeze([
      Object.freeze({
        tag: 'rect',
        x: '3',
        y: '4.5',
        width: '18',
        height: '15',
        rx: '3.2',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.75',
      }),
      Object.freeze({
        tag: 'rect',
        x: '5.5',
        y: '13.5',
        width: '13',
        height: '3.5',
        rx: '1.2',
        fill: 'currentColor',
        'fill-opacity': '0.28',
        stroke: 'none',
      }),
    ]),
  }),

  // 10. 右侧面板 → C（原创大圆角框 + 右侧柔和内块）
  rightpane: Object.freeze({
    id: 'rightpane',
    recipe: 'C',
    name: '右侧面板',
    viewBox: '0 0 24 24',
    elements: Object.freeze([
      Object.freeze({
        tag: 'rect',
        x: '3',
        y: '4.5',
        width: '18',
        height: '15',
        rx: '3.2',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.75',
      }),
      Object.freeze({
        tag: 'rect',
        x: '14.5',
        y: '7',
        width: '4',
        height: '10',
        rx: '1.2',
        fill: 'currentColor',
        'fill-opacity': '0.28',
        stroke: 'none',
      }),
    ]),
  }),

  // 11. Git 分支 → A（原创三点细线 + 分支点青绿 #0d9488 点睛）
  git: Object.freeze({
    id: 'git',
    recipe: 'A',
    name: 'Git 分支',
    viewBox: '0 0 24 24',
    elements: Object.freeze([
      Object.freeze({
        tag: 'circle',
        cx: '7',
        cy: '6',
        r: '2.3',
        fill: 'currentColor',
        'fill-opacity': '0.15',
        stroke: 'currentColor',
        'stroke-width': '1.75',
      }),
      Object.freeze({
        tag: 'circle',
        cx: '17',
        cy: '8.5',
        r: '2.3',
        fill: '#0d9488',
        'fill-opacity': '0.22',
        stroke: '#0d9488',
        'stroke-width': '1.75',
      }),
      Object.freeze({
        tag: 'circle',
        cx: '7',
        cy: '18',
        r: '2.3',
        fill: 'currentColor',
        'fill-opacity': '0.15',
        stroke: 'currentColor',
        'stroke-width': '1.75',
      }),
      Object.freeze({
        tag: 'path',
        d: 'M7 8.3v7.4M17 10.8c0 3.6-2.8 5.2-7.7 5.8',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.75',
        'stroke-linecap': 'round',
      }),
    ]),
  }),

  // 12. 更多（···）→ C（原创清透宽距 1.35px 纯三点）
  dots: Object.freeze({
    id: 'dots',
    recipe: 'C',
    name: '更多',
    viewBox: '0 0 24 24',
    elements: Object.freeze([
      Object.freeze({ tag: 'circle', cx: '5.5', cy: '12', r: '1.35', fill: 'currentColor', stroke: 'none' }),
      Object.freeze({ tag: 'circle', cx: '12', cy: '12', r: '1.35', fill: 'currentColor', stroke: 'none' }),
      Object.freeze({ tag: 'circle', cx: '18.5', cy: '12', r: '1.35', fill: 'currentColor', stroke: 'none' }),
    ]),
  }),
});

export const LEGACY_SYMBOL_TO_FROZEN = Object.freeze({
  'i-home': 'home',
  'i-bot': 'bot',
  'i-memory': 'memory',
  'i-extensions': 'plugins',
  'i-settings': 'settings',
  'i-panel': 'sidebar',
  'i-search': 'search',
  'i-menu': 'menu',
  'i-bottom-panel': 'terminal',
  'i-right-panel': 'rightpane',
  'i-git-branch': 'git',
  'i-more': 'dots',
});

export function resolveFrozenIconId(idOrName) {
  if (typeof idOrName !== 'string') return null;
  if (Object.hasOwn(FROZEN_ICONS, idOrName)) return idOrName;
  if (Object.hasOwn(LEGACY_SYMBOL_TO_FROZEN, idOrName)) return LEGACY_SYMBOL_TO_FROZEN[idOrName];
  return null;
}

export function getFrozenIconSpec(idOrName) {
  const key = resolveFrozenIconId(idOrName);
  return key ? FROZEN_ICONS[key] : null;
}

export function renderFrozenIconSvgString(idOrName, size = 16) {
  const spec = getFrozenIconSpec(idOrName);
  if (!spec) return '';
  const inner = spec.elements.map(({ tag, ...attrs }) => {
    const serialized = Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(' ');
    return `<${tag} ${serialized}/>`;
  }).join('');
  return `<svg width="${size}" height="${size}" viewBox="${spec.viewBox}" fill="none" stroke="none" data-frozen-icon="${spec.id}" aria-hidden="true">${inner}</svg>`;
}
