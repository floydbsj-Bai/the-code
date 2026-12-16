import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverStyleFiles, lintCssContent } from '../scripts/check-spacing-ladder.mjs';

test('discoverStyleFiles scans real source CSS and excludes Vite bundle ui/style.css', () => {
  const files = discoverStyleFiles();
  assert.ok(files.includes('ui-src/styles/tokens.css'), 'should include ui-src/styles/tokens.css');
  assert.ok(files.includes('ui-src/styles/components.css'), 'should include ui-src/styles/components.css');
  assert.ok(files.includes('ui/quick-connect.css'), 'should include standalone ui/quick-connect.css');
  assert.ok(!files.includes('ui/style.css'), 'should exclude compiled bundle ui/style.css');
});

test('lintCssContent catches raw colors, <12px fonts, raw font sizes, thick borders, and off-ladder spacing', () => {
  const css = [
    '.bad-card {',
    '  color: #7c3aed;',
    '  background: rgba(124, 58, 237, 0.2);',
    '  font-size: 10px;',
    '  border: 3px solid var(--line);',
    '  padding: 13px 16px;',
    '}',
    '.bad-raw-fs {',
    '  font-size: 15px;',
    '}',
  ].join('\n');

  const { violations } = lintCssContent('ui-src/styles/components.css', css);
  const rules = violations.map(v => v.rule);
  assert.equal(rules.filter(r => r === 'raw-color').length, 2);
  assert.ok(rules.includes('font-size-floor'));
  assert.ok(rules.includes('thick-border'));
  assert.ok(rules.includes('spacing-ladder'));
  assert.ok(rules.includes('raw-font-size'));

  // Exact line numbers preserved
  assert.equal(violations.find(v => v.rule === 'font-size-floor').line, 4);
  assert.equal(violations.find(v => v.rule === 'thick-border').line, 5);
  assert.equal(violations.find(v => v.rule === 'spacing-ladder').line, 6);
});

test('lintCssContent respects documented exemptions and token files', () => {
  const businessCss = [
    '.good-button {',
    '  color: #fff;',
    '  background: var(--danger-solid);',
    '  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.12);',
    '  border: 1px solid var(--line);',
    '  padding: var(--sp-2) var(--sp-3);',
    '  font-size: var(--fs-body);',
    '}',
    '.good-button:focus-visible {',
    '  border: 2px solid var(--focus-ring);',
    '}',
    '.tabs > [aria-selected=true] {',
    '  border-bottom: 2px solid var(--accent);',
    '}',
    '.icon-button {',
    '  font-size: 18px;',
    '}',
    '.layout-calc {',
    '  margin-right: max(0px, calc(16px - var(--reading, 780px)));',
    '}',
    '.win-close:hover {',
    '  background: #e81123;',
    '}',
  ].join('\n');

  const bizRes = lintCssContent('ui-src/styles/components.css', businessCss);
  assert.deepEqual(bizRes.violations, []);

  // tokens.css allows defining colors and >=12px font-size, but still blocks <12px floor
  const tokenCss = [
    ':root { --brand: #0d9488; --fs-body: 14px; }',
    'body { font-size: 14px; }',
    '.tiny { font-size: 10px; }',
  ].join('\n');
  const tokRes = lintCssContent('ui-src/styles/tokens.css', tokenCss);
  assert.equal(tokRes.violations.length, 1);
  assert.equal(tokRes.violations[0].rule, 'font-size-floor');
});

test('lintCssContent changedLines filters strictly to edited lines', () => {
  const css = [
    '.legacy-line { padding: 13px; color: #123456; }',
    '.new-clean-line { padding: var(--sp-2); color: var(--text); }',
    '.new-bad-line { color: #7c3aed; }',
  ].join('\n');

  const onlyClean = lintCssContent('ui-src/styles/components.css', css, new Set([2]));
  assert.equal(onlyClean.violations.length, 0);

  const onlyBad = lintCssContent('ui-src/styles/components.css', css, new Set([2, 3]));
  assert.equal(onlyBad.violations.length, 1);
  assert.equal(onlyBad.violations[0].line, 3);
  assert.equal(onlyBad.violations[0].rule, 'raw-color');
});
