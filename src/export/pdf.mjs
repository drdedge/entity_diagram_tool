// PDF from the drawing. It is made from the engine's own SVG, so the two cannot differ, and
// it understands the few elements renderSVG writes and nothing else. Lines and boxes stay
// lines and boxes, and text stays text that can be searched, in an embedded font.
import { zlibSync } from 'fflate';
import { loadFont } from './font.mjs';

const num = (v) => { const r = Math.round(v * 1000) / 1000; return Object.is(r, -0) ? '0' : String(r); };
const attrs = (s) => Object.fromEntries([...s.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
const plain = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const rgb = (hex) => [1, 3, 5].map((i) => num(parseInt(hex.slice(i, i + 2), 16) / 255)).join(' ');
const K = 0.5523; // handles of a quarter circle

/** `pages` are SVG drawings; the result has one page for each, at its own size. */
export function toPDF(pages, { title = '' } = {}) {
  const objects = [];
  const add = (body) => objects.push(body); // returns the object's number
  const stream = (data, extra = '') => { const z = Buffer.from(zlibSync(data, { level: 9 })); return Buffer.concat([Buffer.from(`<< /Length ${z.length} /Filter /FlateDecode${extra} >>\nstream\n`), z, Buffer.from('\nendstream')]); };
  const fonts = { F1: { font: loadFont('Regular'), used: new Map() }, F2: { font: loadFont('Bold'), used: new Map() } };
  add('<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /DisplayDocTitle true >> >>');
  add(''); // pages, written last
  const res = add(''); // resources
  const list = pages.map((svg) => {
    const { w, h, ops } = draw(svg, fonts);
    const content = add(stream(Buffer.from(ops, 'latin1')));
    return add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(w)} ${num(h)}] /Resources ${res} 0 R /Contents ${content} 0 R >>`);
  });
  const refs = [];
  for (const [key, { font, used }] of Object.entries(fonts)) {
    if (!used.size) continue;
    const name = `${key === 'F1' ? 'AAAAAA' : 'BBBBBB'}+LiberationSans${key === 'F2' ? '-Bold' : ''}`, m = font.metrics;
    const glyphs = [...used.keys()].sort((a, b) => a - b), data = font.subset(glyphs);
    const file = add(stream(data, ` /Length1 ${data.length}`));
    const about = add(`<< /Type /FontDescriptor /FontName /${name} /Flags 32 /FontBBox [${m.box.join(' ')}] /ItalicAngle 0 /Ascent ${m.ascent} /Descent ${m.descent} /CapHeight 729 /StemV ${key === 'F2' ? 140 : 80} /FontFile2 ${file} 0 R >>`);
    const cid = add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${about} 0 R /CIDToGIDMap /Identity /W [${glyphs.map((g) => `${g} [${num(font.width(g))}]`).join(' ')}] >>`);
    const hex = (v) => v.toString(16).padStart(4, '0'), utf16 = (c) => Buffer.from(c, 'utf16le').swap16().toString('hex');
    const runs = [];
    for (let i = 0; i < glyphs.length; i += 100) { const part = glyphs.slice(i, i + 100); runs.push(`${part.length} beginbfchar\n${part.map((g) => `<${hex(g)}> <${utf16(used.get(g))}>`).join('\n')}\nendbfchar`); }
    const words = add(stream(Buffer.from(`/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapType 2 def\n1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n${runs.join('\n')}\nendcmap\nend\nend`)));
    refs.push(`/${key} ${add(`<< /Type /Font /Subtype /Type0 /BaseFont /${name} /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${words} 0 R >>`)} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Kids [${list.map((n) => `${n} 0 R`).join(' ')}] /Count ${list.length} >>`;
  objects[2] = `<< /Font << ${refs.join(' ')} >> /ExtGState << /Faint << /ca 0.14 >> >> >>`;
  const info = add(`<< /Title <feff${Buffer.from(title, 'utf16le').swap16().toString('hex')}> /Producer (structchart) >>`);

  const out = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')], at = [];
  let size = out[0].length;
  objects.forEach((body, i) => {
    const whole = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), Buffer.from(body), Buffer.from('\nendobj\n')]);
    at.push(size); out.push(whole); size += whole.length;
  });
  out.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${size}\n%%EOF\n`));
  return Buffer.concat(out);
}

function draw(svg, fonts) {
  const O = [];
  let w = 0, h = 0;
  const curve = (...v) => `${v.map(num).join(' ')} c`;
  const corner = (x, y, rw, rh, r) => (r
    ? [`${num(x + r)} ${num(y)} m`, `${num(x + rw - r)} ${num(y)} l`, curve(x + rw - r + r * K, y, x + rw, y + r - r * K, x + rw, y + r), `${num(x + rw)} ${num(y + rh - r)} l`,
      curve(x + rw, y + rh - r + r * K, x + rw - r + r * K, y + rh, x + rw - r, y + rh), `${num(x + r)} ${num(y + rh)} l`, curve(x + r - r * K, y + rh, x, y + rh - r + r * K, x, y + rh - r),
      `${num(x)} ${num(y + r)} l`, curve(x, y + r - r * K, x + r - r * K, y, x + r, y), 'h'].join('\n')
    : `${num(x)} ${num(y)} ${num(rw)} ${num(rh)} re`);
  /** Set the pen, draw the shape, and fill, stroke or both. */
  const paint = (a, shape) => {
    const fill = a.fill && a.fill !== 'none', line = a.stroke && a.stroke !== 'none';
    if (!fill && !line) return;
    if (fill) O.push(`${rgb(a.fill)} rg`);
    if (line) O.push(`${rgb(a.stroke)} RG ${num(+(a['stroke-width'] ?? 1))} w ${a['stroke-linecap'] === 'square' ? 2 : 0} J [${a['stroke-dasharray'] ?? ''}] 0 d`);
    O.push(shape, fill && line ? 'B' : fill ? 'f' : 'S');
  };
  const path = (d) => {
    const out = [];
    let x = 0, y = 0;
    for (const [, c, rest] of d.matchAll(/([MLHaZ])([^MLHaZ]*)/g)) {
      const v = (rest.match(/-?[\d.]+/g) ?? []).map(Number);
      if (c === 'Z') out.push('h');
      else if (c === 'H') { [x] = v; out.push(`${num(x)} ${num(y)} l`); } else if (c === 'a') { // the half circle where lines cross
        const r = v[0];
        out.push(curve(x, y - r * K, x + r - r * K, y - r, x + r, y - r), curve(x + r + r * K, y - r, x + 2 * r, y - r * K, x + 2 * r, y));
        x += v[5];
      } else { [x, y] = v; out.push(`${num(x)} ${num(y)} ${c === 'M' ? 'm' : 'l'}`); }
    }
    return out.join('\n');
  };
  for (const [, close, tag, inner, , words] of svg.matchAll(/<(\/?)([a-z]+)([^>]*?)(\/?)>([^<]*)/g)) {
    const a = attrs(inner), v = (k) => Number(a[k] ?? 0);
    if (close) { if (tag === 'g') O.push('Q'); continue; }
    if (tag === 'svg') { [, , w, h] = a.viewBox.split(' ').map(Number); O.push(`1 0 0 -1 0 ${num(h)} cm`); }
    if (tag === 'g') { const m = /translate\((\S+) (\S+)\) scale\((\S+)\)/.exec(a.transform); O.push(`q ${m[3]} 0 0 ${m[3]} ${m[1]} ${m[2]} cm`); }
    if (tag === 'rect') paint(a, corner(v('x'), v('y'), v('width'), v('height'), Math.min(v('rx'), v('width') / 2, v('height') / 2)));
    if (tag === 'line') paint(a, `${num(v('x1'))} ${num(v('y1'))} m ${num(v('x2'))} ${num(v('y2'))} l`);
    if (tag === 'path') paint(a, path(a.d));
    if (tag === 'circle') { const r = v('r'); paint(a, corner(v('cx') - r, v('cy') - r, 2 * r, 2 * r, r)); }
    if (tag === 'text') {
      const key = a['font-weight'] === 'bold' ? 'F2' : 'F1', { font, used } = fonts[key], size = v('font-size');
      let wide = 0, code = '';
      for (const c of plain(words)) { const g = font.glyph(c.codePointAt(0)); if (!used.has(g)) used.set(g, c); wide += font.width(g); code += g.toString(16).padStart(4, '0'); }
      if (!code) continue;
      const shift = (wide * size / 1000) * (a['text-anchor'] === 'middle' ? 0.5 : a['text-anchor'] === 'end' ? 1 : 0);
      const turn = /rotate\((\S+)/.exec(a.transform ?? '');
      const t = turn ? (Number(turn[1]) * Math.PI) / 180 : 0, [c, s] = [Math.cos(t), Math.sin(t)];
      const x = v('x') - shift * c, y = v('y') - shift * s;
      O.push(`${a['fill-opacity'] ? 'q /Faint gs ' : ''}${rgb(a.fill)} rg BT /${key} ${num(size)} Tf ${num(c)} ${num(s)} ${num(s)} ${num(-c)} ${num(x)} ${num(y)} Tm <${code}> Tj ET${a['fill-opacity'] ? ' Q' : ''}`);
    }
  }
  return { w, h, ops: O.join('\n') };
}
