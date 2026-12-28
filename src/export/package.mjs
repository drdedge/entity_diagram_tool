// Office files are zip archives of parts joined by relationships. This reads one
// defensively, resolves its relationships, and writes one back reproducibly.
import { Inflate, zipSync } from 'fflate';
import { parseXml, escapeAttr } from './xml.mjs';

export const LIMITS = { maxEntries: 5000, maxBytes: 200 * 1024 * 1024 };
export const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';

export class PackageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PackageError';
    this.code = code;
  }
}

const CRC = new Uint32Array(256).map((_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1;
  return n;
});
function crc32(b) {
  let c = -1;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// The archive's own size field decides the buffer, and the stream is fed in small
// pieces so an entry that lies about its size is stopped within one piece.
function inflate(data, size, name) {
  const lie = () => new PackageError('zip-corrupt', `the archive is damaged: "${name}" does not unpack to its declared size`);
  const out = new Uint8Array(size);
  let at = 0;
  const z = new Inflate((chunk) => {
    if (at + chunk.length > size) throw lie();
    out.set(chunk, at);
    at += chunk.length;
  });
  const STEP = 16384;
  try {
    for (let i = 0; i < data.length; i += STEP) z.push(data.subarray(i, i + STEP), i + STEP >= data.length);
  } catch (e) {
    throw e instanceof PackageError ? e
      : new PackageError('zip-corrupt', `the archive is damaged: "${name}" cannot be unpacked (${e.message})`);
  }
  if (at !== size) throw lie();
  return out;
}

/**
 * Unpack an archive into a Map of part name to bytes, in archive order.
 * All limits are checked against the directory before anything is inflated, and
 * enforced again on the bytes actually produced.
 */
export function readPackage(bytes, limits = {}) {
  const { maxEntries, maxBytes } = { ...LIMITS, ...limits };
  if (!(bytes instanceof Uint8Array)) throw new PackageError('not-a-package', 'expected the file as a Uint8Array');
  if (bytes[0] === 0xD0 && bytes[1] === 0xCF && bytes[2] === 0x11 && bytes[3] === 0xE0) {
    throw new PackageError('encrypted-or-legacy',
      'the file is password-protected or in the pre-2007 format; save it unprotected as .pptx, .potx or .xlsx');
  }
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const corrupt = (why) => new PackageError('zip-corrupt', `the archive is damaged: ${why}`);
  const lowest = Math.max(0, bytes.length - 65557);
  let eocd = bytes.length - 22;
  while (eocd >= lowest && v.getUint32(eocd, true) !== 0x06054B50) eocd--;
  if (eocd < lowest) throw new PackageError('not-a-package', 'the file is not an Office document (no zip directory found)');
  const count = v.getUint16(eocd + 10, true);
  let at = v.getUint32(eocd + 16, true);
  if (count > maxEntries) throw new PackageError('zip-too-many-entries', `the archive has ${count} entries; the limit is ${maxEntries}`);

  const utf8 = new TextDecoder();
  const entries = [];
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (at + 46 > bytes.length || v.getUint32(at, true) !== 0x02014B50) throw corrupt('its directory is cut short');
    const e = {
      flags: v.getUint16(at + 8, true), method: v.getUint16(at + 10, true), crc: v.getUint32(at + 16, true),
      packed: v.getUint32(at + 20, true), size: v.getUint32(at + 24, true), offset: v.getUint32(at + 42, true),
    };
    const nameLen = v.getUint16(at + 28, true);
    e.name = utf8.decode(bytes.subarray(at + 46, at + 46 + nameLen)).replace(/^\/+/, '');
    at += 46 + nameLen + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
    if (!e.name || e.name.endsWith('/')) continue;
    if (e.flags & 1) throw new PackageError('encrypted-or-legacy', `"${e.name}" is encrypted`);
    if (e.method !== 0 && e.method !== 8) throw corrupt(`"${e.name}" uses an unsupported compression method`);
    if (e.name.includes('\\') || e.name.split('/').includes('..')) throw corrupt(`unsafe entry name "${e.name}"`);
    total += e.size;
    if (total > maxBytes) throw new PackageError('zip-too-large', `the archive unpacks to more than ${Math.floor(maxBytes / 1048576)} MB`);
    // Deflate cannot do better than about 1032:1, so a larger claim is false.
    if (e.size > e.packed * 1040 + 64) throw corrupt(`"${e.name}" declares an impossible size`);
    entries.push(e);
  }

  const parts = new Map();
  for (const e of entries) {
    if (e.offset + 30 > bytes.length || v.getUint32(e.offset, true) !== 0x04034B50) throw corrupt(`"${e.name}" is missing`);
    const start = e.offset + 30 + v.getUint16(e.offset + 26, true) + v.getUint16(e.offset + 28, true);
    if (start + e.packed > bytes.length) throw corrupt(`"${e.name}" is cut short`);
    if (e.method === 0 && e.packed !== e.size) throw corrupt(`"${e.name}" has inconsistent sizes`);
    const data = bytes.subarray(start, start + e.packed);
    const body = e.method === 0 ? Uint8Array.from(data) : inflate(data, e.size, e.name);
    if (crc32(body) !== e.crc) throw corrupt(`"${e.name}" fails its checksum`);
    // A sloppy writer can store one name twice; readers use the last.
    parts.set(e.name, body);
  }
  if (!parts.has('[Content_Types].xml')) throw new PackageError('not-a-package', 'the zip is not an Office document');
  return parts;
}

/** Zip parts with fixed timestamps, so equal input gives equal bytes. */
export function writePackage(parts) {
  // The zip format stores local clock fields, so build the date from local fields.
  const mtime = new Date(1980, 0, 1, 0, 0, 0);
  const files = Object.create(null);
  for (const [name, bytes] of parts) {
    files[name] = [bytes, { mtime, level: /\.(png|jpe?g|gif|mp4|m4a|mp3|wmv|zip)$/i.test(name) ? 0 : 6 }];
  }
  return zipSync(files);
}

const dirOf = (name) => name.slice(0, name.lastIndexOf('/') + 1);
export const relsName = (part) => `${dirOf(part)}_rels/${part.slice(dirOf(part).length)}.rels`;

/** Resolve a relationship target against the part that declares it. */
export function resolveTarget(part, target) {
  const out = [];
  for (const s of (target.startsWith('/') ? target : dirOf(part) + target).split('/')) {
    if (s === '..') out.pop();
    else if (s && s !== '.') out.push(s);
  }
  return out.join('/');
}

/** The way one part refers to another: relative, as Office writes it. */
export function relativeTarget(from, to) {
  const a = dirOf(from).split('/').slice(0, -1);
  const b = to.split('/');
  while (a.length && a[0] === b[0]) { a.shift(); b.shift(); }
  return '../'.repeat(a.length) + b.join('/');
}

/** Relationships declared by a part ('' for the package itself). */
export function readRels(parts, part) {
  const bytes = parts.get(relsName(part));
  if (!bytes) return [];
  return parseXml(bytes).root.childrenNamed(REL_NS, 'Relationship').map((r) => {
    const external = r.attr('TargetMode') === 'External';
    let target = r.attr('Target') || '';
    if (!external) {
      target = resolveTarget(part, target);
      // Some writers escape the reference but not the entry it points to.
      if (!parts.has(target)) try { target = decodeURIComponent(target); } catch { /* keep as written */ }
    }
    // Only the last segment of the type matters; Strict files use another base address.
    return { id: r.attr('Id'), type: (r.attr('Type') || '').split('/').pop(), external, target };
  });
}

/** The target part of the first relationship of a type, or null. */
export function related(parts, part, type) {
  return readRels(parts, part).find((r) => r.type === type && !r.external && parts.has(r.target))?.target ?? null;
}

export const relXml = (id, type, target) => `<Relationship Id="${escapeAttr(id)}" Type="${escapeAttr(type)}" Target="${escapeAttr(target)}"/>`;
