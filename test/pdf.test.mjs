// The PDF: well-formed, one page for each drawing at its own size, and its words as text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unzlibSync } from 'fflate';
import { exportPdf, split } from '../src/engine.mjs';
import { loadFont } from '../src/export/font.mjs';
import { measure } from '../src/core/metrics.mjs';
import { group } from './corpus.mjs';

const src = (m) => ({ name: 'm.json', model: m });
/** Objects by number, read through the file's own index, with streams inflated. */
function read(bytes) {
  const s = Buffer.from(bytes).toString('latin1'), xref = Number(/startxref\n(\d+)/.exec(s)[1]), out = [];
  const rows = s.slice(xref).split('\n').slice(3).filter((l) => / 00000 n /.test(l));
  rows.forEach((row, i) => {
    const at = Number(row.slice(0, 10));
    assert.ok(s.startsWith(`${i + 1} 0 obj\n`, at), `object ${i + 1} is where the index says`);
    const body = s.slice(at, s.indexOf('\nendobj', at)), k = body.indexOf('stream\n');
    out[i + 1] = { dict: k < 0 ? body : body.slice(0, k) };
    if (k >= 0) out[i + 1].data = Buffer.from(unzlibSync(Buffer.from(body.slice(k + 7, k + 7 + Number(/\/Length (\d+)/.exec(body)[1])), 'latin1')));
  });
  return out;
}
/** The words of a page, through the fonts' own maps back to letters. */
function words(objects) {
  const maps = {};
  const res = objects.find((o) => o?.dict.includes('/Font <<')).dict;
  for (const [, key, ref] of res.matchAll(/\/(F\d) (\d+) 0 R/g)) {
    const map = objects[Number(/\/ToUnicode (\d+)/.exec(objects[ref].dict)[1])].data.toString();
    maps[key] = Object.fromEntries([...map.matchAll(/^<(\w{4})> <(\w+)>$/gm)].map((m) => [m[1], String.fromCodePoint(parseInt(m[2], 16))]));
  }
  return objects.filter((o) => o?.data?.includes(' Tj ET')).map((o) => [...o.data.toString().matchAll(/\/(F\d) .*?<(\w+)> Tj/g)].map(([, f, hex]) => hex.match(/.{4}/g).map((g) => maps[f][g]).join('')));
}

test('one page at the size of the sheet, with every name as text', async () => {
  const m = group(200);
  const { bytes, payload } = await exportPdf(src(m), { sheet: 'a2' });
  assert.ok(payload.ok, payload.reason);
  const objects = read(bytes), [page] = words(objects), said = page.join(' ').replace(/[\s-]+/g, '');
  assert.match(objects.map((o) => o?.dict).join(), /\/MediaBox \[0 0 1684 1191\]/);
  for (const e of m.entities) assert.ok(said.includes(e.name.replace(/[\s-]+/g, '')), e.name);
  assert.ok(bytes.length < 120_000, `${bytes.length} bytes`);
  assert.deepEqual(Buffer.from(bytes), Buffer.from((await exportPdf(src(m), { sheet: 'a2' })).bytes), 'the same chart gives the same file');
});

test('a split chart has a page for each part', async () => {
  const m = group(90), { bytes, payload } = await exportPdf(src(m), { split: true });
  assert.ok(payload.ok, payload.reason);
  const { pages } = await split(src(m));
  assert.equal(words(read(bytes)).length, pages.length);
});

test('letters the font lacks are reported', async () => {
  const m = { diagram: { title: 'T' }, entities: [{ id: 'a', name: '株式会社 Holdings' }], holdings: [] };
  assert.match((await exportPdf(src(m))).payload.findings.at(-1).message, /cannot show some letters/);
});

test('letters are as wide in the PDF as the layout took them to be', () => {
  for (const [name, bold] of [['Regular', false], ['Bold', true]]) {
    const f = loadFont(name);
    for (const c of 'Holdings S.à r.l. 75% £') assert.ok(Math.abs(f.width(f.glyph(c.codePointAt(0))) / 1000 - measure(c, 1, bold)) < 0.02, `${name} ${c}`);
    // Other alphabets are estimated, letter by letter, so whole words are compared.
    for (const w of ['Общество Жилстрой', 'Ελληνική Εταιρεία']) { const wide = [...w].reduce((a, c) => a + f.width(f.glyph(c.codePointAt(0))) / 1000, 0); assert.ok(wide <= measure(w, 1, bold) * 1.03, `${name} ${w}: ${wide} ${measure(w, 1, bold)}`); }
  }
});
