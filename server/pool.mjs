// A small pool of engine workers. Layout is CPU work: running it off the main thread
// keeps the server answering, and a chart that takes too long costs one worker
// restart rather than the whole service.
//
// One worker is always ready. The others are started when requests overlap, and stopped
// again when they have had nothing to do for a while: each holds tens of megabytes.
import { Worker } from 'node:worker_threads';

// Laying out makes many short-lived objects. In a container of 512 MB or less V8 gives
// them 1 MB at a time, and the constant collecting makes a layout take almost half as
// long again. This gives them 8 MB, whatever the machine; past that there is little to gain.
const LIMITS = { maxYoungGenerationSizeMb: 24 };

export function createPool({ size, timeoutMs, workerData, restMs = 60_000 }) {
  const idle = [];  // ready for a job, the most recently used last
  const queue = [];
  const all = new Set();
  let closed = false;

  function spawn() {
    const w = new Worker(new URL('./worker.mjs', import.meta.url), { workerData, resourceLimits: LIMITS });
    w.job = null;
    w.ready = false;
    all.add(w);
    w.on('message', (msg) => {
      if (msg.ready) { w.ready = true; rest(w); pump(); } else settle(w, msg.error ? { reject: Object.assign(new Error(msg.error), { code: msg.code, fromJob: true }) } : { resolve: msg.result });
    });
    w.on('error', (e) => replace(w, e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? Object.assign(new Error('this file is too large to work with'), { code: 'too-large' }) : e));
    w.on('exit', () => replace(w, new Error('the layout worker stopped')));
  }

  function rest(w) {
    idle.push(w);
    w.resting = setTimeout(() => {
      if (all.size === 1) return;
      all.delete(w);
      idle.splice(idle.indexOf(w), 1);
      w.terminate();
    }, restMs).unref();
  }

  function settle(w, { resolve, reject }) {
    const job = w.job;
    if (!job) return;
    clearTimeout(job.timer);
    w.job = null;
    if (reject) job.reject(reject); else job.resolve(resolve);
    if (all.has(w)) { rest(w); pump(); }
  }

  function replace(w, error) {
    if (!all.delete(w)) return;
    clearTimeout(w.resting);
    const i = idle.indexOf(w);
    if (i !== -1) idle.splice(i, 1);
    settle(w, { reject: error });
    if (!w.ready) queue.shift()?.reject(error); // a worker that cannot start must not leave its job waiting
    w.terminate();
    if (!closed) { spawn(); pump(); }
  }

  function pump() {
    while (idle.length && queue.length) {
      const w = idle.pop();
      clearTimeout(w.resting);
      const job = queue.shift();
      w.job = job;
      job.timer = setTimeout(() => {
        const e = new Error(`this chart took longer than ${timeoutMs / 1000}s to lay out`);
        e.code = 'timeout';
        replace(w, e);
      }, timeoutMs);
      w.postMessage({ fn: job.fn, args: job.args });
    }
    const starting = [...all].filter((w) => !w.ready).length;
    if (queue.length > starting && all.size < size) spawn();
  }

  spawn();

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
