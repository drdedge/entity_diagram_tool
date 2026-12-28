// A small pool of engine workers. Layout is CPU work: running it off the main thread
// keeps the server answering, and a chart that takes too long costs one worker
// restart rather than the whole service.
import { Worker } from 'node:worker_threads';

export function createPool({ size, timeoutMs, workerData }) {
  const idle = [];
  const queue = [];
  const all = new Set();
  let closed = false;

  function spawn() {
    const w = new Worker(new URL('./worker.mjs', import.meta.url), { workerData });
    w.job = null;
    all.add(w);
    w.on('message', (msg) => settle(w, msg.error ? { reject: new Error(msg.error) } : { resolve: msg.result }));
    w.on('error', (e) => replace(w, e));
    w.on('exit', () => replace(w, new Error('the layout worker stopped')));
    idle.push(w);
  }

  function settle(w, { resolve, reject }) {
    const job = w.job;
    if (!job) return;
    clearTimeout(job.timer);
    w.job = null;
    if (reject) job.reject(reject); else job.resolve(resolve);
    if (all.has(w)) { idle.push(w); pump(); }
  }

  function replace(w, error) {
    if (!all.delete(w)) return;
    const i = idle.indexOf(w);
    if (i !== -1) idle.splice(i, 1);
    settle(w, { reject: error });
    w.terminate();
    if (!closed) { spawn(); pump(); }
  }

  function pump() {
    while (idle.length && queue.length) {
      const w = idle.pop();
      const job = queue.shift();
      w.job = job;
      job.timer = setTimeout(() => {
        const e = new Error(`this chart took longer than ${timeoutMs / 1000}s to lay out`);
        e.code = 'timeout';
        replace(w, e);
      }, timeoutMs);
      w.postMessage({ fn: job.fn, args: job.args });
    }
  }

  for (let i = 0; i < size; i++) spawn();

  return {
    run(fn, ...args) {
      if (closed) return Promise.reject(new Error('shutting down'));
      if (queue.length >= 64) {
        return Promise.reject(Object.assign(new Error('the server is busy; try again in a moment'), { code: 'busy' }));
      }
      return new Promise((resolve, reject) => { queue.push({ fn, args, resolve, reject, timer: null }); pump(); });
    },
    async close() {
      closed = true;
      await Promise.all([...all].map((w) => { all.delete(w); return w.terminate(); }));
    },
  };
}
