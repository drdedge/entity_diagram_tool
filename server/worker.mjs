// Runs engine functions off the main thread. Arguments and results are plain data.
import { parentPort, workerData } from 'node:worker_threads';
import { createJobs } from './jobs.mjs';

const jobs = createJobs(workerData);

parentPort.on('message', async ({ fn, args }) => {
  try {
    const result = await jobs[fn](...args), whole = result?.bytes?.byteLength === result?.bytes?.buffer.byteLength;
    parentPort.postMessage({ result }, result?.bytes && whole ? [result.bytes.buffer] : []);
  } catch (e) {
    parentPort.postMessage({ error: String(e?.message || e), code: e?.code });
  }
});
parentPort.postMessage({ ready: true });
