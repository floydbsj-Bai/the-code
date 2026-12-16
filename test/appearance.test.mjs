import test from 'node:test';
import assert from 'node:assert/strict';
import { APPEARANCE_KEY, DESIGNS, normalizeAppearance, readAppearance, writeAppearance } from '../ui/appearance.mjs';

test('appearance persistence accepts only known designs/themes and never saves task or credential fields', () => {
  let saved;
  const storage = { setItem(key, value) { assert.equal(key, APPEARANCE_KEY); saved = value; }, getItem: () => saved };
  assert.equal(writeAppearance(storage, { design: 'dusk', themes: { dusk: 'light', familiar: 'javascript:bad', orbit: 'dark', other: 'light' }, apiKey: 'must-not-save', threadId: 'must-not-save' }), true);
  const value = JSON.parse(saved);
  assert.deepEqual(Object.keys(value).sort(), ['design', 'themes']);
  assert.deepEqual(Object.keys(value.themes).sort(), Object.keys(DESIGNS).sort());
  assert.equal(value.themes.familiar, 'light');
  assert.equal(value.themes.dusk, 'light');
  assert.deepEqual(readAppearance(storage), value);
  assert.equal(normalizeAppearance({ design: '__proto__' }).design, 'familiar');
  for (const legacy of ['paper', 'signal', 'orbit', 'quiet']) assert.equal(normalizeAppearance({ design: legacy }).design, 'familiar');
});

test('missing, corrupt or unavailable preference storage does not prevent the UI default', () => {
  for (const storage of [undefined, { getItem() { throw Error('denied'); } }, { getItem: () => '{broken' }, { getItem: () => 'null' }]) {
    assert.equal(readAppearance(storage).design, 'familiar');
  }
  assert.equal(writeAppearance({ setItem() { throw Error('full'); } }, {}), false);
});
