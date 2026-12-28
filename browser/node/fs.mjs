// A small file system in memory, with what the charts store asks of node:fs. Paths are
// absolute, with forward slashes. `/app` holds what comes with the program and `/data` what
// people make; storage.mjs keeps `/data` in the browser.
import { Buffer } from 'buffer/index.js';
import { dirname } from './path.mjs';

/** path -> { data, mtimeMs } for a file, { dir: true, mtimeMs } for a folder */
export const nodes = new Map([['/', { dir: true, mtimeMs: 0 }]]);
/** Paths changed since they were last stored. */
export const changed = new Set();
/** Files fetched when they are first read: path -> address. */
export const remote = new Map();

const pathOf = (p) => (p instanceof URL ? decodeURIComponent(p.pathname) : /^file:/.test(p) ? decodeURIComponent(new URL(p).pathname) : String(p)).replace(/(.)\/+$/, '$1');
const fail = (code, path) => { throw Object.assign(new Error(`${code}: ${path}`), { code, path }); };
const bytesOf = (data) => (typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data));
const set = (path, node) => { nodes.set(path, node); changed.add(path); };
const drop = (path) => { nodes.delete(path); changed.add(path); };
const under = (path) => { const at = path === '/' ? '/' : `${path}/`; return [...nodes.keys()].filter((p) => p !== '/' && p.startsWith(at)); };

function need(path) {
  const n = nodes.get(path);
  if (n) return n;
  for (let up = dirname(path); up !== '/'; up = dirname(up)) if (nodes.has(up)) { if (!nodes.get(up).dir) fail('ENOTDIR', path); break; }
  return fail('ENOENT', path);
}
function fetched(path) {
  const ask = new XMLHttpRequest();
  ask.open('GET', remote.get(path), false); // allowed in a worker, and the caller cannot wait
  ask.responseType = 'arraybuffer';
  try { ask.send(); } catch { /* reported below */ }
  if (ask.status !== 200) throw new Error('part of the program could not be fetched; check the connection and try again');
  const node = { data: new Uint8Array(ask.response), mtimeMs: 0 };
  nodes.set(path, node);
  return node;
}

export const constants = { O_RDONLY: 0 };
export const existsSync = (p) => nodes.has(pathOf(p));
export function statSync(p) {
  const path = pathOf(p), n = need(path);
  return { size: n.data?.length ?? 0, mtimeMs: n.mtimeMs, mtime: new Date(n.mtimeMs), isFile: () => !n.dir, isDirectory: () => !!n.dir, isSymbolicLink: () => false };
}
export function readFileSync(p, as) {
  const path = pathOf(p), n = remote.has(path) && !nodes.has(path) ? fetched(path) : need(path);
  if (n.dir) fail('EISDIR', path);
  const b = Buffer.from(n.data);
  return (as?.encoding ?? (typeof as === 'string' && as)) ? b.toString('utf8') : b;
}
export function writeFileSync(p, data, { flag } = {}) {
  const path = pathOf(p), was = nodes.get(path);
  if (!need(dirname(path)).dir) fail('ENOTDIR', path);
  if (was?.dir) fail('EISDIR', path);
  if (was && flag === 'wx') fail('EEXIST', path);
  set(path, { data: bytesOf(data), mtimeMs: Date.now() });
}
export function appendFileSync(p, data) {
  const was = nodes.has(pathOf(p)) ? readFileSync(p) : new Uint8Array();
  writeFileSync(p, Buffer.concat([was, bytesOf(data)]));
}
export function mkdirSync(p, { recursive } = {}) {
  const path = pathOf(p), was = nodes.get(path);
  if (was) { if (recursive && was.dir) return; fail('EEXIST', path); }
  if (recursive) mkdirSync(dirname(path), { recursive });
  if (!need(dirname(path)).dir) fail('ENOTDIR', path);
  set(path, { dir: true, mtimeMs: Date.now() });
}
export function readdirSync(p, { withFileTypes } = {}) {
  const path = pathOf(p);
  if (!need(path).dir) fail('ENOTDIR', path);
  const from = path === '/' ? 1 : path.length + 1, names = under(path).filter((x) => !x.includes('/', from)).map((x) => x.slice(from)).sort();
  return withFileTypes ? names.map((name) => ({ name, isDirectory: () => !!nodes.get(`${path}/${name}`).dir, isFile: () => !nodes.get(`${path}/${name}`).dir })) : names;
}
export function unlinkSync(p) { const path = pathOf(p); if (need(path).dir) fail('EPERM', path); drop(path); }
export function rmdirSync(p) { const path = pathOf(p); if (!need(path).dir) fail('ENOTDIR', path); if (under(path).length) fail('ENOTEMPTY', path); drop(path); }
export function rmSync(p, { recursive, force } = {}) {
  const path = pathOf(p);
  if (!nodes.has(path)) { if (force) return; fail('ENOENT', path); }
  if (nodes.get(path).dir && !recursive) fail('EISDIR', path);
  for (const x of [...under(path), path]) drop(x);
}
export function renameSync(a, b) {
  const from = pathOf(a), to = pathOf(b), n = need(from), was = nodes.get(to);
  if (!need(dirname(to)).dir) fail('ENOTDIR', to);
  if (from === to) return;
  if (was?.dir && (!n.dir || under(to).length)) fail(n.dir ? 'ENOTEMPTY' : 'EISDIR', to);
  if (was && !was.dir && n.dir) fail('ENOTDIR', to);
  for (const x of [from, ...under(from)]) { set(to + x.slice(from.length), nodes.get(x)); drop(x); }
}
export function linkSync(a, b) { const n = need(pathOf(a)), to = pathOf(b); if (nodes.has(to)) fail('EEXIST', to); need(dirname(to)); set(to, { ...n }); }
export const utimesSync = (p, _, when) => { const path = pathOf(p); set(path, { ...need(path), mtimeMs: Number(new Date(when)) }); };
