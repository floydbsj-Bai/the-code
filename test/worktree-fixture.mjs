import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { testHost } from './helpers.mjs';

export function git(cwd, ...args) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  };
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export async function fixture(t, options = {}) {
  const data = await testHost(t, options);
  const { host, settings } = data;
  const main = settings.workspacePath;
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.name', 'Fixture');
  git(main, 'config', 'user.email', 'fixture@example.invalid');
  await fs.writeFile(path.join(main, 'tracked.txt'), 'original\n');
  git(main, 'add', 'tracked.txt');
  git(main, 'commit', '-qm', 'initial');
  await host.invoke('configure', settings);
  return { ...data, main };
}

export async function change(root, file, contents, commit = false) {
  await fs.writeFile(path.join(root, file), contents + '\n');
  if (commit) {
    git(root, 'add', '--', file);
    git(root, 'commit', '-qm', contents);
  }
}
