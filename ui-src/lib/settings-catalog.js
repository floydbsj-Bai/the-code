// Batch 2.7: Settings navigation catalog, legacy section mapping, and local real-time search index.

export const SETTINGS_NAV_GROUPS = Object.freeze([
  {
    id: 'preferences',
    label: '偏好',
    items: [
      { id: 'general', label: '常规', icon: 'sliders' },
      { id: 'appearance', label: '外观', icon: 'palette' },
    ],
  },
  {
    id: 'model-capability',
    label: '模型与能力',
    items: [
      { id: 'connection', label: '模型与连接', icon: 'pulse' },
      { id: 'bridge', label: '本地接口', icon: 'bridge', showBridgeDot: true },
      { id: 'knowledge', label: '规则与记忆', icon: 'brain', domId: 'open-knowledge', requireTrustedClick: true },
      { id: 'extensions', label: '插件中心', icon: 'grid', domId: 'open-extensions' },
    ],
  },
  {
    id: 'data-system',
    label: '数据与系统',
    items: [
      { id: 'data', label: '数据与归档', icon: 'database' },
      { id: 'about', label: '关于', icon: 'info' },
    ],
  },
]);

export const SETTINGS_TAB_IDS = Object.freeze(
  SETTINGS_NAV_GROUPS.flatMap(g => g.items.map(it => it.id))
);

export const SETTINGS_TAB_LABELS = Object.freeze(
  Object.fromEntries(SETTINGS_NAV_GROUPS.flatMap(g => g.items.map(it => [it.id, it.label])))
);

const LEGACY_TAB_MAP = Object.freeze({
  general: 'general',
  'general-settings': 'general',
  appearance: 'appearance',
  connection: 'connection',
  'settings-connection': 'connection',
  bridge: 'bridge',
  'local-bridge-section': 'bridge',
  knowledge: 'knowledge',
  extensions: 'extensions',
  data: 'data',
  'data-settings': 'data',
  'archive-settings': 'data',
  about: 'about',
  'about-settings': 'about',
});

export function normalizeSettingsTab(raw, fallback = 'general') {
  if (typeof raw !== 'string') return fallback;
  const key = raw.trim().toLowerCase();
  return LEGACY_TAB_MAP[key] ?? fallback;
}

export const SETTINGS_SEARCH_INDEX = Object.freeze([
  {
    id: 'effort',
    page: 'general',
    title: '默认推理强度',
    desc: '标准 / 高 / 极高',
    keys: '推理 强度 档位 effort medium high xhigh 常规 偏好',
  },
  {
    id: 'write-concurrency',
    page: 'general',
    title: '同时写入的任务数',
    desc: '自动估算或自定并行上限，只读会话不占用写入名额',
    keys: '多个任务 并行 并发 同时 独立工作区 内存 上限 资源 只读 写入 常规 concurrency',
  },
  {
    id: 'auto-snapshot',
    page: 'general',
    title: '写改动前自动建恢复点',
    desc: '仅写入权限时自动保存，随时可回滚',
    keys: '恢复点 快照 snapshot 备份 自动 回滚 改动 常规',
  },
  {
    id: 'close-action',
    page: 'general',
    title: '关闭主窗口时',
    desc: '收进托盘或直接退出',
    keys: '关闭 窗口 托盘 退出 tray quit 常规',
  },
  {
    id: 'notify',
    page: 'general',
    title: '系统通知',
    desc: '任务完成或等待审批时提醒',
    keys: '通知 提醒 windows notification 审批 常规',
  },
  {
    id: 'theme',
    page: 'appearance',
    title: '界面主题',
    desc: '浅色 · 极微暖 / 深色 · 温润炭灰 / 跟随系统',
    keys: '主题 浅色 深色 暗色 黑夜 暖色 跟随系统 light dark system 外观',
  },
  {
    id: 'font-size',
    page: 'appearance',
    title: '会话正文阅读字号',
    desc: '标准（14px）/ 舒展（15px）',
    keys: '字体 字号 大小 阅读 舒展 标准 排版 font 外观',
  },
  {
    id: 'relay-connection',
    page: 'connection',
    title: '中转 API 地址、默认模型与 API 密钥',
    desc: '配置中转地址、拉取模型列表与本机加密密钥',
    keys: 'api 中转 地址 密钥 key 模型 model 连接 重连 多连接 多中转站 工作目录',
  },
  {
    id: 'multi-engines',
    page: 'connection',
    title: '多引擎直连与 ACP 代理',
    desc: 'Codex 编程 / 轻聊天直连（Ollama · Anthropic · Gemini）/ ACP 代理',
    keys: '轻聊天 Ollama Anthropic Gemini OpenAI ACP agy Claude Code OpenCode 引擎 直连 本地 模型 多中转站 provider',
  },
  {
    id: 'exec-mode',
    page: 'connection',
    title: '默认执行权限',
    desc: '只读审批 / 项目内自动 / 整机自由',
    keys: '权限 执行 只读 自动 沙箱 自由 permission 连接',
  },
  {
    id: 'local-bridge',
    page: 'bridge',
    title: '本地接口与访问令牌',
    desc: '127.0.0.1:47891 本机只读调用、访问令牌与调用记录',
    keys: '本地接口 端口 mcp 令牌 token 47891 127.0.0.1 吊销 调用记录 日志',
  },
  {
    id: 'remote-node',
    page: 'bridge',
    title: '手机轻遥控（外连网关）',
    desc: '主动出站连接个人 VPS 网关，支持手机查看状态、派单与随时断开',
    keys: '手机 远程 遥控 网关 vps wss remote node 外连 令牌 配对',
  },
  {
    id: 'rules',
    page: 'knowledge',
    title: '全局规则与项目规则',
    desc: '定制 AI 行为准则与项目约定',
    keys: '规则 提示词 prompt 偏好 全局 项目 规则与记忆',
  },
  {
    id: 'memory',
    page: 'knowledge',
    title: '手动记忆与自动记忆',
    desc: '管理已保存记忆或开关任务结束后自动提炼',
    keys: '记忆 memory 自动 提炼 规则与记忆',
  },
  {
    id: 'extensions',
    page: 'extensions',
    title: '插件中心（技能与 MCP 服务）',
    desc: '管理已安装插件、本地导入、隔离试装与插件市场',
    keys: '插件 扩展 mcp 技能 skill 市场 导入 试装 插件中心',
  },
  {
    id: 'plugin-runtime',
    page: 'extensions',
    title: '插件懒启动与故障隔离',
    desc: '查看按需启动状态、隔离级别与故障插件恢复',
    keys: '插件 隔离 懒启动 沙箱 故障 运行时 plugin runtime isolation',
  },
  {
    id: 'data-root',
    page: 'data',
    title: '本地数据位置',
    desc: '打开或复制本机数据存储目录',
    keys: '数据 目录 路径 存储 位置 runtimeRoot 数据与归档',
  },
  {
    id: 'runtime-components',
    page: 'data',
    title: '按需运行组件',
    desc: '管理 Codex 引擎与隔离浏览器的按需下载、SHA-256 校验与缓存',
    keys: '组件 下载 codex chromium playwright 浏览器 校验 sha256 checksum 缓存 自举',
  },
  {
    id: 'archived-threads',
    page: 'data',
    title: '已归档会话',
    desc: '查看并一键恢复已归档的历史会话',
    keys: '归档 会话 历史 恢复 取消归档 数据与归档',
  },
  {
    id: 'about-version',
    page: 'about',
    title: '版本、检查更新与诊断信息',
    desc: '查看版本号、构建详情、检查更新或复制诊断信息',
    keys: '关于 版本 更新 诊断 commit 构建号 程序目录',
  },
]);

export function filterSettingsSearch(query) {
  const normalized = String(query ?? '').trim().normalize('NFKC').toLowerCase();
  if (!normalized) return [];
  const terms = normalized.split(/\s+/).filter(Boolean);
  return SETTINGS_SEARCH_INDEX.filter(item => {
    const haystack = `${item.title} ${item.desc} ${item.keys} ${SETTINGS_TAB_LABELS[item.page] ?? ''}`
      .normalize('NFKC')
      .toLowerCase();
    return terms.every(term => haystack.includes(term));
  });
}
