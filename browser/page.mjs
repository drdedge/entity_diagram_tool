// The page of the browser edition. What it would ask a server is answered by a worker of its
// own, so nothing leaves the browser; the rest of the page does not know the difference.
import { WORKER } from 'structchart:files';

const LONGEST = 60_000, waiting = new Map(), fromNet = globalThis.fetch.bind(globalThis);
let worker, next = 0, watch;

const reply = ({ status, json, file, type, name }) => new Response(json ?? file, { status, headers: file
  ? { 'content-type': type, 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` } : { 'content-type': 'application/json' } });
/** Everything still waiting gets this answer, and the next request a new worker. */
function giveUp(settle) {
  worker.terminate(); worker = undefined;
  clearTimeout(watch);
  for (const w of waiting.values()) settle(w);
  waiting.clear();
}
function rewatch() {
  clearTimeout(watch);
  if (waiting.size) watch = setTimeout(() => giveUp((w) => w.ok(reply({ status: 500, json: JSON.stringify({ ok: false, code: 'timeout', reason: `this chart took longer than ${LONGEST / 1000}s to lay out` }) }))), LONGEST);
}
function start() {
  worker = new Worker(new URL(WORKER, document.baseURI));
  worker.onmessage = ({ data }) => { const w = waiting.get(data.id); waiting.delete(data.id); rewatch(); w?.ok(reply(data)); };
  worker.onerror = (e) => { console.error(`${e.message} (${e.filename}:${e.lineno}:${e.colno})`); giveUp((w) => w.no(new TypeError('the worker stopped'))); };
}
start();

globalThis.fetch = (to, init) => {
  if (typeof to !== 'string' || !to.startsWith('/api/')) return fromNet(to, init);
  return new Promise((ok, no) => {
    if (!worker) start();
    waiting.set(++next, { ok, no });
    if (waiting.size === 1) rewatch();
    worker.postMessage({ id: next, address: to, body: init?.body });
  });
};
