import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { testDirectory } from './helpers.mjs';
import { codeModeHostPath, requireEngineSupport } from '../src/engine-support.mjs';

test('missing private code-mode component fails before a model request, even with a component in another directory', async t => {
  const root = await testDirectory(t);
  const engine = path.join(root, 'private', 'bai-agent.exe');
  await fs.mkdir(path.dirname(engine));
  await fs.writeFile(engine, 'engine fixture');
  await fs.writeFile(codeModeHostPath(path.join(root, 'unrelated.exe')), 'unrelated installation');
  await assert.rejects(requireEngineSupport(engine), /尚未发送模型请求/);
  const expected = codeModeHostPath(engine);
  await fs.mkdir(expected);
  await assert.rejects(requireEngineSupport(engine), /缺少工具运行组件/);
  await fs.rmdir(expected);
  await fs.writeFile(expected, 'private component fixture');
  assert.equal(await requireEngineSupport(engine), expected);
});
