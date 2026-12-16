import { externalUrl } from '@ui/markdown.mjs';

export function parseSseBlock(block) {
  let eventName = 'message';
  const dataLines = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    if (rawLine.startsWith('event:')) {
      eventName = rawLine.slice(6).trim() || 'message';
    } else if (rawLine.startsWith('data:')) {
      dataLines.push(rawLine.slice(5).replace(/^ /, ''));
    }
  }
  if (!dataLines.length) return null;
  return { event: eventName, data: dataLines.join('\n') };
}

export async function browserBridge({ onOnlineChange = () => {} } = {}) {
  let token = location.hash.slice(1) || sessionStorage.getItem('independent-agent-access');
  if (location.hash) {
    sessionStorage.setItem('independent-agent-access', token);
    history.replaceState(null, '', location.pathname);
  }
  if (!token) throw new Error('请从终端显示的完整本地预览地址打开。');
  const headers = { 'Content-Type': 'application/json', 'X-Agent-Token': token };
  let online = false;
  const setOnline = next => {
    if (online === next) return;
    online = next;
    onOnlineChange(next);
  };

  return {
    openExternal(value) {
      const url = externalUrl(value);
      if (!url) throw new Error('此链接无法打开。');
      window.open(url, '_blank', 'noopener,noreferrer');
    },
    async chooseChecksumsFile() {
      return null;
    },
    async choosePreferenceFile() {
      return null;
    },
    async exportDiagnosticBundle() {
      return null;
    },
    async invoke(method, params = {}) {
      const response = await fetch('/api/invoke', {
        method: 'POST',
        headers,
        body: JSON.stringify({ method, params }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '本地连接失败。');
      return data.result;
    },
    subscribe(onState, { onDelta } = {}) {
      const controller = new AbortController();
      setOnline(false);
      (async () => {
        while (!controller.signal.aborted) {
          const attempt = new AbortController();
          let watchdog;
          try {
            const resetWatchdog = () => {
              clearTimeout(watchdog);
              watchdog = setTimeout(() => attempt.abort(), 45000);
            };
            resetWatchdog();
            const response = await fetch('/api/events', {
              headers: { 'X-Agent-Token': token },
              signal: AbortSignal.any([controller.signal, attempt.signal]),
            });
            if (!response.ok) throw new Error('本地预览访问凭证无效。');
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            while (true) {
              const { done, value } = await reader.read();
              if (done) throw new Error('界面事件连接已结束。');
              resetWatchdog();
              buffer += decoder.decode(value, { stream: true });
              let end;
              while ((end = buffer.indexOf('\n\n')) >= 0) {
                const block = buffer.slice(0, end);
                buffer = buffer.slice(end + 2);
                const parsed = parseSseBlock(block);
                if (!parsed) continue;
                const payload = JSON.parse(parsed.data);
                if (parsed.event === 'delta') {
                  if (online) onDelta?.(payload);
                } else {
                  // A fresh event connection begins with an authoritative snapshot;
                  // its sequence may restart if the local host was restarted.
                  const reconnect = !online;
                  setOnline(true);
                  onState(payload, { reconnect });
                }
              }
            }
          } catch {
            if (controller.signal.aborted) return;
            setOnline(false);
          } finally {
            clearTimeout(watchdog);
          }
          await new Promise(resolve => setTimeout(resolve, 1500));
        }
      })();
      return () => controller.abort();
    },
  };
}

/**
 * Open the native file dialog to pick a component checksums JSON manifest when running in Electron.
 * Returns `null` in browser preview mode.
 * @returns {Promise<string | null>}
 */
export async function chooseChecksumsFile() {
  if (typeof window !== 'undefined' && typeof window.independentAgent?.chooseChecksumsFile === 'function') {
    return window.independentAgent.chooseChecksumsFile();
  }
  return null;
}

export async function choosePreferenceFile() {
  if (typeof window !== 'undefined' && typeof window.independentAgent?.choosePreferenceFile === 'function') {
    return window.independentAgent.choosePreferenceFile();
  }
  return null;
}

export async function exportDiagnosticBundle() {
  if (typeof window !== 'undefined' && typeof window.independentAgent?.exportDiagnosticBundle === 'function') {
    return window.independentAgent.exportDiagnosticBundle();
  }
  return null;
}

export async function resolveBridge({ onOnlineChange = () => {} } = {}) {
  if (window.independentAgent) {
    return {
      ...window.independentAgent,
      chooseChecksumsFile: window.independentAgent.chooseChecksumsFile ?? chooseChecksumsFile,
      choosePreferenceFile: window.independentAgent.choosePreferenceFile ?? choosePreferenceFile,
      exportDiagnosticBundle: window.independentAgent.exportDiagnosticBundle ?? exportDiagnosticBundle,
    };
  }
  return browserBridge({ onOnlineChange });
}
