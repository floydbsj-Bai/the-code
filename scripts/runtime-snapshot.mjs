import { createRuntimeSnapshot, inspectRuntimeSnapshot, restoreRuntimeSnapshot } from '../src/runtime-snapshot.mjs';

const [command, ...args] = process.argv.slice(2);
const usage = '用法（路径必须绝对且显式提供）：\n  node scripts/runtime-snapshot.mjs create --runtime <应用runtime> --destination <不存在的快照目录>\n  node scripts/runtime-snapshot.mjs inspect --snapshot <快照目录>\n  node scripts/runtime-snapshot.mjs restore --snapshot <快照目录> --destination <不存在的新runtime>\n业务项目文件不包含；仅离线操作，宿主运行时拒绝。';
try {
  const options = {};
  if (!['create', 'inspect', 'restore'].includes(command) || args.length % 2) throw new Error(usage);
  for (let i = 0; i < args.length; i += 2) {
    const key = { '--runtime': 'runtimeRoot', '--snapshot': 'snapshotRoot', '--destination': 'destination' }[args[i]];
    if (!key || Object.hasOwn(options, key) || !args[i + 1]) throw new Error(usage);
    options[key] = args[i + 1];
  }
  const required = command === 'create' ? ['destination', 'runtimeRoot'] : command === 'restore' ? ['destination', 'snapshotRoot'] : ['snapshotRoot'];
  if (Object.keys(options).sort().join(',') !== required.sort().join(',')) throw new Error(usage);
  const result = await ({ create: createRuntimeSnapshot, inspect: inspectRuntimeSnapshot, restore: restoreRuntimeSnapshot }[command])(options);
  const { inventory, ...report } = result;
  process.stdout.write(JSON.stringify({ result: 'passed', ...report }, null, 2) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ result: 'failed', error: error.message, ...(error.entries ? { entries: error.entries } : {}) }, null, 2) + '\n');
  process.exitCode = 1;
}
