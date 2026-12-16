import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { WORKSPACE_METHODS } from '../src/workspace.mjs';
import { HISTORY_METHODS } from '../src/history-archives.mjs';
import { LOCAL_CONVERSATION_METHODS } from '../src/local-conversations.mjs';
import { PROJECT_SNAPSHOT_METHODS } from '../src/project-snapshots.mjs';
import { AUTOMATION_METHODS } from '../src/automations.mjs';
import { WORKTREE_METHODS } from '../src/worktree-manager.mjs';

test('renderer operations, including automatic memory and restore, are admitted by the desktop bridge', async () => {
  const main = await fs.readFile(new URL('../desktop/main.mjs', import.meta.url), 'utf8');
  const initial = main.match(/const methods = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(initial);
  const strings = text => [...text.matchAll(/'([^']+)'/g)].map(match => match[1]);
  const explicit = strings(initial[1]);
  for (const match of main.matchAll(/for \(const method of \[([^\]]+)\]\)/g)) explicit.push(...strings(match[1]));
  assert.match(main, /for \(const method of hostModule\.AUTOMATION_METHODS\) methods\.add\(method\)/);
  assert.match(main, /for \(const method of \[\.\.\.PROJECT_SNAPSHOT_METHODS, \.\.\.WORKTREE_METHODS,/);
  const methods = new Set([...explicit, ...WORKSPACE_METHODS, ...HISTORY_METHODS, ...LOCAL_CONVERSATION_METHODS, ...PROJECT_SNAPSHOT_METHODS, ...AUTOMATION_METHODS, ...WORKTREE_METHODS]);
  const missing = [];
  const scanFile = async (label, fileUrl) => {
    const code = await fs.readFile(fileUrl, 'utf8');
    for (const call of code.matchAll(/\b(?:invoke|action)\(\s*['"]([^'"]+)['"]/g)) {
      if (!methods.has(call[1])) missing.push(label + ' ' + call[1]);
    }
  };
  for (const file of (await fs.readdir(new URL('../ui', import.meta.url))).filter(file => file.endsWith('.mjs') && file !== 'app.mjs')) {
    await scanFile('ui/' + file, new URL('../ui/' + file, import.meta.url));
  }
  const walkUiSrc = async rel => {
    const dirUrl = new URL(`../ui-src/${rel}`, import.meta.url);
    for (const entry of await fs.readdir(dirUrl, { withFileTypes: true })) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walkUiSrc(nextRel);
      else if (/\.(?:js|jsx|mjs)$/.test(entry.name)) await scanFile('ui-src/' + nextRel, new URL(`../ui-src/${nextRel}`, import.meta.url));
    }
  };
  await walkUiSrc('');
  assert.deepEqual(missing, []);
  assert.ok(methods.has('autoMemorySetEnabled') && methods.has('autoMemoryUndoBatch'));
});
