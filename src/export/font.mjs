// The two bundled fonts, cut down to the characters a document uses, for embedding. Glyph
// numbers stay as they are and unused outlines are emptied, so nothing needs renumbering.
import { readFileSync } from 'node:fs';

const KEEP = ['cvt ', 'fpgm', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'prep'];
const cache = new Map();

/** { glyph(char), width(glyph), subset(glyphs), metrics } for Regular or Bold. */
export function loadFont(name) {
  if (!cache.has(name)) cache.set(name, readFont(readFileSync(new URL(`../render/fonts/LiberationSans-${name}.ttf`, import.meta.url))));
  return cache.get(name);
}

function readFont(file) {
  const tables = new Map();
  for (let i = 0; i < file.readUInt16BE(4); i++) {
    const at = 12 + i * 16, start = file.readUInt32BE(at + 8);
    tables.set(file.toString('latin1', at, at + 4), file.subarray(start, start + file.readUInt32BE(at + 12)));
  }
  const T = (n) => tables.get(n), glyphs = T('maxp').readUInt16BE(4), long = T('head').readInt16BE(50) === 1, em = T('head').readUInt16BE(18);
  const loca = (g) => (long ? T('loca').readUInt32BE(g * 4) : T('loca').readUInt16BE(g * 2) * 2);
  const measured = T('hhea').readUInt16BE(34);
  const width = (g) => (T('hmtx').readUInt16BE(Math.min(g, measured - 1) * 4) * 1000) / em;

  // The character map: format 4, which every font for Windows has.
  const cmap = T('cmap');
  let map;
  for (let i = 0; i < cmap.readUInt16BE(2); i++) {
    const at = cmap.readUInt32BE(4 + i * 8 + 4);
    if (cmap.readUInt16BE(at) === 4) map = cmap.subarray(at);
  }
  const segs = map.readUInt16BE(6) / 2;
  const glyph = (code) => {
    for (let s = 0; s < segs; s++) {
      if (map.readUInt16BE(14 + s * 2) < code) continue;
      const from = map.readUInt16BE(16 + (segs + s) * 2);
      if (from > code) return 0;
      const delta = map.readUInt16BE(16 + (2 * segs + s) * 2), at = 16 + (3 * segs + s) * 2, offset = map.readUInt16BE(at);
      if (!offset) return (code + delta) & 0xffff;
      const g = map.readUInt16BE(at + offset + (code - from) * 2);
      return g ? (g + delta) & 0xffff : 0;
    }
    return 0;
  };

  function subset(used) {
    const want = new Set([0, ...used]);
    for (const g of want) { // accented letters are made of other glyphs
      const at = loca(g);
      if (loca(g + 1) === at || T('glyf').readInt16BE(at) >= 0) continue;
      for (let p = at + 10, more = true; more;) {
        const flags = T('glyf').readUInt16BE(p);
        want.add(T('glyf').readUInt16BE(p + 2));
        p += 4 + (flags & 1 ? 4 : 2) + (flags & 8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0);
        more = !!(flags & 0x20);
      }
    }
    const parts = [], where = Buffer.alloc((glyphs + 1) * 4);
    let size = 0;
    for (let g = 0; g < glyphs; g++) {
      where.writeUInt32BE(size, g * 4);
      if (!want.has(g)) continue;
      const outline = T('glyf').subarray(loca(g), loca(g + 1)), pad = -outline.length & 3;
      parts.push(outline, Buffer.alloc(pad));
      size += outline.length + pad;
    }
    where.writeUInt32BE(size, glyphs * 4);
    const head = Buffer.from(T('head'));
    head.writeInt16BE(1, 50);
    head.writeUInt32BE(0, 8);
    const out = new Map(KEEP.filter((k) => tables.has(k)).map((k) => [k, T(k)]));
    out.set('glyf', Buffer.concat(parts)).set('loca', where).set('head', head);
    const dir = Buffer.alloc(12 + out.size * 16), body = [];
    const power = Math.floor(Math.log2(out.size));
    dir.writeUInt32BE(0x00010000, 0); dir.writeUInt16BE(out.size, 4); dir.writeUInt16BE(16 << power, 6); dir.writeUInt16BE(power, 8); dir.writeUInt16BE(out.size * 16 - (16 << power), 10);
    let at = dir.length;
    [...out].forEach(([k, data], i) => {
      const whole = Buffer.concat([data, Buffer.alloc(-data.length & 3)]);
      let sum = 0;
      for (let p = 0; p < whole.length; p += 4) sum = (sum + whole.readUInt32BE(p)) >>> 0;
      dir.write(k, 12 + i * 16, 'latin1'); dir.writeUInt32BE(sum, 16 + i * 16); dir.writeUInt32BE(at, 20 + i * 16); dir.writeUInt32BE(data.length, 24 + i * 16);
      body.push(whole); at += whole.length;
    });
    return Buffer.concat([dir, ...body]);
  }
  const signed = (t, at) => Math.round((T(t).readInt16BE(at) * 1000) / em);
  return { glyph, width, subset, metrics: { box: [36, 38, 40, 42].map((at) => signed('head', at)), ascent: signed('hhea', 4), descent: signed('hhea', 6) } };
}
