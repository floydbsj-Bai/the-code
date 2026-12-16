const { contextBridge, ipcRenderer } = require('electron');

// 暴露面保持最小：只有固定的几个通道，参数原样交给主进程，由主进程按白名单、
// 来源页面和取值范围复核。这里不暴露 ipcRenderer 本身，也不暴露任意通道名。
const listen = (channel, callback) => {
  if (typeof callback !== 'function') throw new TypeError('需要回调函数。');
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('independentAgent', {
  invoke: (method, params = {}) => ipcRenderer.invoke('agent:invoke', method, params),
  setTheme: theme => ipcRenderer.invoke('agent:set-theme', theme),
  getDesktopPrefs: () => ipcRenderer.invoke('agent:get-desktop-prefs'),
  setCloseAction: closeAction => ipcRenderer.invoke('agent:set-close-action', closeAction),
  chooseWorkspace: () => ipcRenderer.invoke('agent:choose-workspace'),
  chooseExtensionSource: () => ipcRenderer.invoke('agent:choose-extension-source'),
  chooseHistorySource: () => ipcRenderer.invoke('agent:choose-history-source'),
  chooseAttachments: () => ipcRenderer.invoke('agent:choose-attachments'),
  chooseChecksumsFile: () => ipcRenderer.invoke('agent:choose-checksums-file'),
  choosePreferenceFile: () => ipcRenderer.invoke('agent:choose-preference-file'),
  exportDiagnosticBundle: () => ipcRenderer.invoke('agent:export-diagnostic-bundle'),
  pasteComposerText: () => ipcRenderer.invoke('agent:paste-composer-text'),
  checkUpdate: () => ipcRenderer.invoke('agent:check-update'),
  openPath: value => ipcRenderer.invoke('agent:open-path', value),
  openInApp: (target, filePath) => ipcRenderer.invoke('agent:open-in-app', { target, path: filePath }),
  openLocalFile: filePath => ipcRenderer.invoke('agent:open-local-file', filePath),
  exportConversation: (profileId, threadId) => ipcRenderer.invoke('agent:export-conversation', { profileId, threadId }),
  openExternal: url => ipcRenderer.invoke('agent:open-external', url),
  registerHtmlPreview: (tabId, html) => ipcRenderer.invoke('agent:preview-register-html', { tabId, html }),
  unregisterHtmlPreview: (params = {}) => ipcRenderer.invoke('agent:preview-unregister-html', params),
  setWebPreviewOrigins: origins => ipcRenderer.invoke('agent:preview-set-web-origins', { origins }),
  windowControls: {
    openMenu: (index, x, y) => ipcRenderer.invoke('agent:window-menu', index, x, y),
    menuAction: action => ipcRenderer.invoke('agent:menu-action', action),
    minimize: () => ipcRenderer.invoke('agent:window-minimize'),
    toggleMaximize: () => ipcRenderer.invoke('agent:window-toggle-maximize'),
    close: () => ipcRenderer.invoke('agent:window-close'),
    state: () => ipcRenderer.invoke('agent:window-state'),
    onMaximizedChange: callback => listen('agent:window-maximized', maximized => callback(maximized)),
  },
  subscribe: callback => listen('agent:state', callback),
  subscribeDelta: callback => listen('agent:delta', callback),
  getProjectResumeSummary: projectId => ipcRenderer.invoke('agent:invoke', 'projectResumeSummary', { projectId }),
});
