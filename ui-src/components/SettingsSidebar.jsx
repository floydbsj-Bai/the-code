import { SETTINGS_NAV_GROUPS } from '../lib/settings-catalog.js';
import { SettingsIcon } from './SettingsIcons.jsx';
import {
  hostStateSignal,
  isSettingsShellPage,
  pageSignal,
  settingsSearchSignal,
  settingsTabSignal,
  showKnowledge,
  showSettings,
} from '../store/app-store.js';

// 第二列原地接管：设置专属侧栏（直接长在极微暖外壳底色中，彻底消灭四列套娃）
export function SettingsSidebar() {
  const page = pageSignal.value;
  const activeTab = settingsTabSignal.value;
  const search = settingsSearchSignal.value;
  const state = hostStateSignal.value;

  const inSettingsShell = isSettingsShellPage(page);
  const hasSearch = Boolean(search.trim());
  const bridgeActive = Boolean(state?.localBridge?.enabled && state?.localBridge?.listening !== false);

  const effectiveTab = page === 'knowledge'
    ? 'knowledge'
    : page === 'extensions'
      ? 'extensions'
      : activeTab;

  const handleSelectItem = (item, event) => {
    if (item.requireTrustedClick && !event.isTrusted) return;
    settingsSearchSignal.value = '';
    if (item.id === 'knowledge') {
      showKnowledge();
      return;
    }
    showSettings(item.id);
  };

  return (
    <aside
      id="settings-sidebar"
      class="settings-sidebar"
      aria-label="设置导航"
      hidden={!inSettingsShell}
    >
      <div class="settings-sidebar-head">
        <h1 id="settings-title" class="settings-sidebar-title" tabIndex={-1}>设置</h1>
        <span class="settings-esc-hint t-mono" title="按 Esc 返回会话">Esc</span>
      </div>

      <div class="settings-search-wrap">
        <SettingsIcon name="search" size={13} className="settings-search-icon" />
        <input
          id="settings-search"
          type="search"
          class="settings-search-input"
          placeholder="搜索设置…"
          aria-label="搜索设置"
          autocomplete="off"
          value={search}
          onInput={e => { settingsSearchSignal.value = e.currentTarget.value; }}
        />
        {search ? (
          <button
            type="button"
            class="settings-search-clear"
            aria-label="清空搜索"
            title="清空"
            onClick={() => {
              settingsSearchSignal.value = '';
              requestAnimationFrame(() => document.getElementById('settings-search')?.focus({ preventScroll: true }));
            }}
          >
            ×
          </button>
        ) : null}
      </div>

      <nav id="settings-nav" class="settings-sidebar-nav" aria-label="设置分区">
        {SETTINGS_NAV_GROUPS.map(group => (
          <div key={group.id} class="settings-nav-group">
            <div class="settings-nav-group-label">{group.label}</div>
            <div class="settings-nav-group-items">
              {group.items.map(item => {
                const isActive = !hasSearch && effectiveTab === item.id;
                return (
                  <button
                    key={item.id}
                    id={item.domId || undefined}
                    type="button"
                    class={`s-nav-item${isActive ? ' is-active' : ''}`}
                    data-settings-nav={item.id}
                    data-page-link={item.id === 'knowledge' || item.id === 'extensions' ? item.id : undefined}
                    aria-current={isActive ? 'true' : undefined}
                    onClick={e => handleSelectItem(item, e)}
                  >
                    <span class="s-nav-item-left">
                      <span class="s-nav-item-icon">
                        <SettingsIcon name={item.icon} size={15} />
                      </span>
                      <span class="s-nav-item-label truncate">{item.label}</span>
                    </span>
                    {item.showBridgeDot && bridgeActive ? (
                      <span
                        id="settings-bridge-dot"
                        class="settings-nav-dot"
                        title="本机监听中"
                        aria-label="本机监听中"
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>
    </aside>
  );
}
