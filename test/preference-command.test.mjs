import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePreferenceCommand } from '../ui/preference-command.mjs';

test('parsePreferenceCommand supports explicit slash preference commands only', () => {
  assert.deepEqual(parsePreferenceCommand('/记住全局 回答尽量简短'), { scope: 'global', text: '回答尽量简短' });
  assert.deepEqual(parsePreferenceCommand('/记住项目 本项目使用 UTF-8'), { scope: 'project', text: '本项目使用 UTF-8' });
  assert.deepEqual(parsePreferenceCommand('/记住 改代码前先查连锁影响'), { scope: 'global', text: '改代码前先查连锁影响' });
  assert.deepEqual(parsePreferenceCommand('/记住全局'), { scope: 'global', text: '' });
});

test('parsePreferenceCommand does not hijack ordinary chat sentences', () => {
  assert.equal(parsePreferenceCommand('请记住：这次不要改公共样式，帮我修一下按钮'), null);
  assert.equal(parsePreferenceCommand('帮我记住：直接说结论'), null);
  assert.equal(parsePreferenceCommand('保存为全局偏好：交付时先报告实际验证结果。'), null);
  assert.equal(parsePreferenceCommand('你记住上次那个报错在哪行了吗？'), null);
  assert.equal(parsePreferenceCommand('帮我看看为什么上次保存偏好失败了'), null);
  assert.equal(parsePreferenceCommand('记住上次那个按钮样式然后帮我改一下'), null);
  assert.equal(parsePreferenceCommand('把这个函数改简洁一点'), null);
});
