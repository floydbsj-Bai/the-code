export const RUNTIME_FORMAT_FILE = 'bai-runtime.json';
// Bump these constants before an incompatible host-data or engine DB migration.
// Older releases with this guard must refuse to open the upgraded data root.
export const RUNTIME_FORMAT = Object.freeze({
  schema: 1,
  product: 'bai-independent-agent-runtime',
  dataVersion: 1,
  minReaderVersion: 1,
  minWriterVersion: 1,
  engineGeneration: 'codex-0.162.1',
});

export function validateRuntimeFormat(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== Object.keys(RUNTIME_FORMAT).sort().join(',')
      || Object.entries(RUNTIME_FORMAT).some(([key, expected]) => value[key] !== expected)) {
    throw new Error('此数据目录的版本或归属不兼容。请保留现场，使用兼容版本，或将升级前快照恢复到新目录；程序不会覆盖或降级数据。');
  }
  return value;
}
