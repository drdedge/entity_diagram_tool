import { Inflate } from 'fflate';

/** Stops as soon as there is more than `maxOutputLength`, as Node does. */
export function inflateRawSync(data, { maxOutputLength = Infinity } = {}) {
  const parts = [];
  let size = 0;
  const z = new Inflate((part) => {
    size += part.length;
    if (size > maxOutputLength) throw Object.assign(new RangeError('too much'), { code: 'ERR_BUFFER_TOO_LARGE' });
    parts.push(part);
  });
  for (let at = 0; at === 0 || at < data.length; at += 8192) z.push(data.subarray(at, at + 8192), at + 8192 >= data.length);
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
export const brotliDecompressSync = () => { throw new Error('nothing is packed here'); };
