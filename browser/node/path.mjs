// The parts of node:path that are used, for addresses with forward slashes.
export const sep = '/';
export function join(...parts) {
  const out = [];
  for (const p of parts.join('/').split('/')) if (p === '..') out.pop(); else if (p && p !== '.') out.push(p);
  return `${parts.find(Boolean)?.startsWith('/') ? '/' : ''}${out.join('/')}` || '.';
}
export const resolve = (...parts) => join('/', ...parts.slice(Math.max(0, parts.findLastIndex((p) => p.startsWith('/')))));
export const dirname = (p) => p.replace(/\/[^/]*$/, '') || '/';
export const basename = (p) => p.slice(p.lastIndexOf('/') + 1);
export const extname = (p) => /[^/](\.[^./]*)$/.exec(p)?.[1] ?? '';
