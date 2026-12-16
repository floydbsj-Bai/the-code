// Offer a reversible preference only for a complete, literal data change.
// Identical key chords are evidence of an overlap, not proof that two
// commands run in the same context. Never interpret code or run a project.
const chord = /^(?:(?:Ctrl|Control|Cmd|Command|Meta|Alt|Option|Shift|Super|CmdOrCtrl|CommandOrControl)\+){1,4}(?:[A-Z0-9]|F(?:[1-9]|1\d|2[0-4])|Enter|Tab|Space|Backspace|Escape|Delete|Home|End|Left|Right|Up|Down|[,./;-])$/i;
const isKey = value => typeof value === 'string' && value.length <= 64 && chord.test(value);

function readBinding(file, text) {
  const value = text.trim();
  if (/\.(txt|shortcut|hotkey)$/i.test(file)) return isKey(value) ? value : null;
  if (!file.toLowerCase().endsWith('.json')) return null;
  let data;
  try { data = JSON.parse(value); } catch { return null; }
  if (isKey(data)) return data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const keys = Object.keys(data).filter(key => /^(shortcut|accelerator|hotkey|keybinding)$/i.test(key));
  if (keys.length !== 1 || !isKey(data[keys[0]])) return null;
  return data[keys[0]];
}

// A user opting to restore a previous key must never revert another edit.
// Check the complete blobs, even if Git hides a change in its text diff.
export function shortcutEdit(file, before, after) {
  const previous = readBinding(file, before);
  const key = readBinding(file, after);
  if (!previous || !key || previous.toLowerCase() === key.toLowerCase()) return null;
  if (before.split(previous).length !== 2 || after.split(key).length !== 2 ||
      before.replace(previous, key) !== after) return null;
  return { file, previous, key };
}

export async function shortcutPair({ tasks, diff, truncated }, readBlob) {
  if (tasks.length !== 2 || !diff || truncated) return null;
  const candidates = [];
  for (const patch of diff.split(/^diff --git /m).slice(1)) {
    const match = /^index ([a-f0-9]{40}|[a-f0-9]{64})\.\.([a-f0-9]{40}|[a-f0-9]{64}) 100644\n--- a\/([^\n]+)\n\+\+\+ b\/\3\n/m.exec(patch);
    if (!match || !/\n\+.*(?:ctrl|control|cmd|command|meta|alt|option|shift|super)\+/i.test(patch)) continue;
    const [, oldBlob, newBlob, file] = match;
    if (!/\.(txt|shortcut|hotkey|json)$/i.test(file)) continue;
    const owners = tasks.filter(task => task.files.includes(file));
    if (owners.length !== 1) continue;
    candidates.push({ file, oldBlob, newBlob, projectId: owners[0].projectId });
  }
  if (candidates.length !== 2 || candidates[0].projectId === candidates[1].projectId) return null;
  const edits = [];
  for (const task of tasks) {
    const { file, oldBlob, newBlob } = candidates.find(entry => entry.projectId === task.projectId);
    const before = await readBlob(oldBlob);
    const after = await readBlob(newBlob);
    if (before === null || after === null) return null;
    const edit = shortcutEdit(file, before, after);
    if (!edit) return null;
    edits.push({ ...edit, projectId: task.projectId });
  }
  return edits[0].key.toLowerCase() === edits[1].key.toLowerCase() ? edits : null;
}
