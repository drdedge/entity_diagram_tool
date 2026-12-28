// Keeps the files under /data in the browser (IndexedDB), so that charts are there next time.
// Several tabs can be open: whichever holds the lock first reads what the others have stored.
import { nodes, changed } from './node/fs.mjs';

const HOME = '/data', FILES = 'files', STAMP = 'stamp';
const done = (request) => new Promise((ok, no) => { request.onsuccess = () => ok(request.result); request.onerror = () => no(request.error); });
const finished = (tx) => new Promise((ok, no) => { tx.oncomplete = ok; tx.onabort = tx.onerror = () => no(tx.error ?? new Error('nothing was stored')); });
const ours = (path) => path === HOME || path.startsWith(`${HOME}/`);

let db, seen;
/** Open the store. False where the browser does not allow one: charts then last as long as the page. */
export async function openStorage() {
  try {
    const ask = indexedDB.open('structchart', 1);
    ask.onupgradeneeded = () => { ask.result.createObjectStore(FILES); ask.result.createObjectStore(STAMP); };
    db = await done(ask);
    db.onversionchange = () => db.close();
    return true;
  } catch { return false; }
}
async function load() {
  const tx = db.transaction([FILES, STAMP]), stamp = await done(tx.objectStore(STAMP).get(STAMP));
  if (seen !== undefined && stamp === seen) return;
  const files = tx.objectStore(FILES), [paths, held] = await Promise.all([done(files.getAllKeys()), done(files.getAll())]);
  for (const path of [...nodes.keys()]) if (ours(path)) nodes.delete(path);
  paths.forEach((path, i) => nodes.set(path, held[i]));
  seen = stamp ?? '';
}
async function store() {
  const paths = [...changed].filter(ours);
  changed.clear();
  if (!paths.length) return;
  const tx = db.transaction([FILES, STAMP], 'readwrite'), files = tx.objectStore(FILES), stamp = crypto.randomUUID();
  for (const path of paths) if (nodes.has(path)) files.put(nodes.get(path), path); else files.delete(path);
  tx.objectStore(STAMP).put(stamp, STAMP);
  await finished(tx);
  seen = stamp;
}
const alone = (fn) => (navigator.locks ? navigator.locks.request('structchart', fn) : fn());

/** Do something with the files, and keep what it changed. */
export const withFiles = (fn) => alone(async () => {
  if (!db) return fn();
  await load();
  try { return await fn(); } finally {
    try { await store(); } catch (e) {
      seen = undefined; // what is in memory was not kept, so it is read again
      throw Object.assign(new Error(e?.message ?? 'nothing was stored'), { code: 'ENOSPC' });
    }
  }
});
