export const MAX_NAV_HISTORY = 50;

export function normalizeNavEntry(input = {}) {
  const page = typeof input.page === 'string' && input.page ? input.page : 'conversation';
  if (page === 'conversation') {
    const composingNew = Boolean(input.composingNew || !input.threadId);
    const threadId = composingNew ? null : String(input.threadId);
    const profileId = !composingNew && input.profileId ? String(input.profileId) : null;
    const key = composingNew ? 'conversation:new' : `conversation:thread:${profileId ?? ''}/${threadId}`;
    return { key, page: 'conversation', composingNew, threadId, profileId, reading: null };
  }
  if (page === 'settings') {
    const settingsTab = typeof input.settingsTab === 'string' && input.settingsTab ? input.settingsTab : null;
    const key = settingsTab ? `page:settings:${settingsTab}` : 'page:settings';
    return { key, page: 'settings', settingsTab, composingNew: false, threadId: null, profileId: null, reading: null };
  }
  const reading = page === 'reading' && input.reading ? { ...input.reading } : null;
  const key = page === 'reading' && reading
    ? `reading:${reading.profileId ?? ''}/${reading.threadId ?? ''}`
    : `page:${page}`;
  return { key, page, composingNew: false, threadId: null, profileId: null, reading };
}

export function createNavHistory(initialEntry = null) {
  if (!initialEntry) return { entries: [], index: -1 };
  const entry = normalizeNavEntry(initialEntry);
  return { entries: [entry], index: 0 };
}

export function pushNavHistory(history, rawEntry, maxSize = MAX_NAV_HISTORY) {
  const entry = normalizeNavEntry(rawEntry);
  const current = history.entries[history.index];
  if (current && current.key === entry.key) {
    return history;
  }
  const kept = history.index >= 0 ? history.entries.slice(0, history.index + 1) : [];
  kept.push(entry);
  while (kept.length > maxSize) kept.shift();
  return { entries: kept, index: kept.length - 1 };
}

export function canGoBack(history) {
  return Boolean(history && history.index > 0);
}

export function canGoForward(history) {
  return Boolean(history && history.index >= 0 && history.index < history.entries.length - 1);
}

export function goBackHistory(history) {
  if (!canGoBack(history)) return { history, entry: null };
  const index = history.index - 1;
  return { history: { entries: history.entries, index }, entry: history.entries[index] };
}

export function goForwardHistory(history) {
  if (!canGoForward(history)) return { history, entry: null };
  const index = history.index + 1;
  return { history: { entries: history.entries, index }, entry: history.entries[index] };
}

export function currentNavEntry(history) {
  return history && history.index >= 0 ? history.entries[history.index] ?? null : null;
}

export function peekBackEntry(history) {
  return canGoBack(history) ? history.entries[history.index - 1] : null;
}

export function peekForwardEntry(history) {
  return canGoForward(history) ? history.entries[history.index + 1] : null;
}

function compactWithoutIndices(entries, removeSet, targetOriginalIndex) {
  const nextEntries = [];
  let nextIndex = -1;
  for (let i = 0; i < entries.length; i++) {
    if (removeSet.has(i)) continue;
    const item = entries[i];
    if (nextEntries.length && nextEntries[nextEntries.length - 1].key === item.key) {
      if (i === targetOriginalIndex) nextIndex = nextEntries.length - 1;
      continue;
    }
    if (i === targetOriginalIndex) nextIndex = nextEntries.length;
    nextEntries.push(item);
  }
  if (!nextEntries.length) return { entries: [], index: -1 };
  if (nextIndex < 0) nextIndex = Math.max(0, Math.min(nextEntries.length - 1, targetOriginalIndex));
  return { entries: nextEntries, index: nextIndex };
}

export function stepHistorySkippingInvalid(history, direction, isValid) {
  if (!history || !history.entries.length || (direction !== -1 && direction !== 1)) {
    return { history, entry: null };
  }
  const removeSet = new Set();
  let cursor = history.index + direction;
  while (cursor >= 0 && cursor < history.entries.length) {
    const candidate = history.entries[cursor];
    if (isValid(candidate)) {
      const nextHistory = compactWithoutIndices(history.entries, removeSet, cursor);
      return { history: nextHistory, entry: nextHistory.entries[nextHistory.index] ?? null };
    }
    removeSet.add(cursor);
    cursor += direction;
  }
  if (removeSet.size > 0) {
    const cleaned = compactWithoutIndices(history.entries, removeSet, history.index);
    return { history: cleaned, entry: null };
  }
  return { history, entry: null };
}

export function pruneHistoryThread(history, threadId, profileId = null) {
  if (!history || !threadId || !history.entries.length) return history;
  const nextEntries = [];
  let nextIndex = history.index;
  for (let i = 0; i < history.entries.length; i++) {
    const item = history.entries[i];
    const matchesConv = item.threadId === threadId && (!profileId || !item.profileId || item.profileId === profileId);
    const matchesReading = item.reading?.threadId === threadId && (!profileId || !item.reading?.profileId || item.reading.profileId === profileId);
    if (matchesConv || matchesReading) {
      if (i <= history.index) nextIndex -= 1;
      continue;
    }
    if (nextEntries.length && nextEntries[nextEntries.length - 1].key === item.key) {
      if (i <= history.index) nextIndex -= 1;
      continue;
    }
    nextEntries.push(item);
  }
  if (!nextEntries.length) return { entries: [], index: -1 };
  nextIndex = Math.max(0, Math.min(nextEntries.length - 1, nextIndex));
  return { entries: nextEntries, index: nextIndex };
}
