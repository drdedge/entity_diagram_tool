import { sha256 } from '@noble/hashes/sha2';
import { Buffer } from 'buffer/index.js';

export function createHash(kind) {
  if (kind !== 'sha256') throw new Error(`${kind} is not available here`);
  const hash = sha256.create();
  return { update(data) { hash.update(typeof data === 'string' ? new TextEncoder().encode(data) : data); return this; }, digest: (as) => Buffer.from(hash.digest()).toString(as) };
}
export const randomBytes = (n) => Buffer.from(crypto.getRandomValues(new Uint8Array(n)));
export const timingSafeEqual = () => { throw new Error('there are no keys here'); };
