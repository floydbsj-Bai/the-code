import { randomUUID } from 'node:crypto';
import { buildHistoryArchive } from '../src/history-import.mjs';

// No default source, no auth migration, no model calls.
const args = process.argv.slice(2), options = {};
try {
  for (let index = 0; index < args.length; index += 2) {
    const key = { '--source': 'sourceRoot', '--destination': 'destination', '--label': 'label' }[args[index]];
    if (!key || options[key] !== undefined || !args[index + 1]) throw new Error('用法：node scripts/history-archive.mjs --source <旧资料根> --destination <不存在的档案目录> [--label <名称>]');
    options[key] = args[index + 1];
  }
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  const result = await buildHistoryArchive({ ...options, id: 'ha-' + randomUUID().replaceAll('-', ''), signal: controller.signal,
    onProgress: value => process.stderr.write(`\r已归档 ${value.files}/${value.totalFiles} 个来源文件`) });
  process.stdout.write('\n' + JSON.stringify(result, null, 2) + '\n');
} catch (error) { process.stderr.write('\n' + error.message + '\n'); process.exitCode = 1; }
