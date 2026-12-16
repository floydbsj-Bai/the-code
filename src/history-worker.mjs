import { parentPort, workerData } from 'node:worker_threads';
import { buildHistoryArchive } from './history-import.mjs';
import { inspectHistoryArchive } from './history-reader.mjs';

const controller = new AbortController();
parentPort.on('message', message => { if (message === 'cancel') controller.abort(); });
try {
  const { operation, options, params } = workerData;
  const result = operation === 'build'
    ? await buildHistoryArchive({ ...options, signal: controller.signal, onProgress: progress => parentPort.postMessage({ progress }) })
    : await inspectHistoryArchive(options, operation, params);
  parentPort.postMessage({ result });
} catch (error) {
  parentPort.postMessage({ error: controller.signal.aborted ? '已取消建立档案，来源文件未修改。' : error.message });
} finally { parentPort.close(); }
