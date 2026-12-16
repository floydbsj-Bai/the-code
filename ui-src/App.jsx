import { useEffect } from 'preact/hooks';
import { Titlebar } from './components/Titlebar.jsx';
import { IconRail } from './components/IconRail.jsx';
import { Sidebar } from './components/Sidebar.jsx';
import { SettingsSidebar } from './components/SettingsSidebar.jsx';
import { Topbar } from './components/Topbar.jsx';
import { TaskMonitor } from './components/TaskMonitor.jsx';
import { RightPane } from './components/RightPane.jsx';
import { BottomTerminal } from './components/BottomTerminal.jsx';
import { ProjectSnapshotsDialog } from './components/ProjectSnapshotsDialog.jsx';
import { ProjectModal } from './components/ProjectModal.jsx';
import { CommandDialog } from './components/CommandDialog.jsx';
import { ShortcutsDialog } from './components/ShortcutsDialog.jsx';
import { DirectoryGrantModal } from './components/DirectoryGrantModal.jsx';
import { Toast } from './components/Toast.jsx';
import { ConversationPage } from './pages/ConversationPage.jsx';
import { AutomationsPage } from './pages/AutomationsPage.jsx';
import { BotPage } from './pages/BotPage.jsx';
import { SettingsPage } from './pages/SettingsPage.jsx';
import { KnowledgePage } from './pages/KnowledgePage.jsx';
import { MountPages } from './pages/MountPages.jsx';
import { formatBuildBadge } from './lib/thread-monitor.js';
import {
  closeOverlay,
  disposeApp,
  hostStateSignal,
  initApp,
  pageSignal,
  rightPaneExpandedSignal,
  rightPaneOpenSignal,
  terminalOpenSignal,
} from './store/app-store.js';

export function App() {
  const state = hostStateSignal.value;
  const page = pageSignal.value;
  const rightVisible = page === 'conversation' && rightPaneOpenSignal.value;
  const terminalVisible = page === 'conversation' && terminalOpenSignal.value;
  const rightExpanded = rightVisible && rightPaneExpandedSignal.value;

  useEffect(() => {
    void initApp();
    return () => disposeApp();
  }, []);

  const { shortLabel, fullTitle } = formatBuildBadge(state);

  return (
    <>
      <div class="app-shell" id="app-shell">
        <Titlebar />
        <div class="app-body">
          <IconRail />
          <Sidebar />
          <SettingsSidebar />
          <main
            class="main-panel"
            data-dock="full"
            data-right-open={rightVisible ? 'true' : 'false'}
            data-terminal-open={terminalVisible ? 'true' : 'false'}
          >
            <Topbar />
            {/* 悬浮任务监控卡（默认浮在正文右上，不挤占排版） */}
            <TaskMonitor pinnedMode={false} />
            {/* 上半主区：[左：对话正文 + 提示条 + 输入框 | 子页] | [右：钉住任务监控 OR 右侧产物/改动面板] */}
            <div class={`workspace-split${rightExpanded ? ' is-right-expanded' : ''}`}>
              <div class="workspace-primary" hidden={rightExpanded}>
                <ConversationPage />
                {page === 'automations' && <AutomationsPage />}
                <BotPage />
                <MountPages />
                <SettingsPage />
                <KnowledgePage />
              </div>
              <TaskMonitor pinnedMode={true} />
              <RightPane />
            </div>
            {/* 底部终端面板：严格位于主工作区最底沿（输入框正下方） */}
            <BottomTerminal />
          </main>
        </div>
        <small
          id="window-build"
          class="window-build mono"
          aria-label="当前窗口版本"
          title={fullTitle ? `The Code ${fullTitle}` : undefined}
          hidden={!state}
        >
          {shortLabel}
        </small>
      </div>
      <div id="panel-backdrop" hidden onClick={() => closeOverlay()} />
      <ProjectSnapshotsDialog />
      <ProjectModal />
      <CommandDialog />
      <ShortcutsDialog />
      <DirectoryGrantModal />
      <Toast />
    </>
  );
}
