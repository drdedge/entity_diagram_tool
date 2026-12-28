// The exported deck is read back from its XML here, not through the exporter, so that a
// mistake in writing cannot hide itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { zipSync } from 'fflate';
import YAML from 'yaml';
import { render } from '../src/engine.mjs';
import { contrast, loadTheme } from '../src/core/theme.mjs';
import { exportPptx } from '../src/export/pptx.mjs';
import { extractTheme } from '../src/export/theme-extract.mjs';
import { readPackage, writePackage, readRels, related } from '../src/export/package.mjs';
import { parseXml, serializeXml, stripIllegal } from '../src/export/xml.mjs';

const root = new URL('..', import.meta.url);
const template = new Uint8Array(readFileSync(new URL('templates/house-deck.potx', root)));
const text = (b) => new TextDecoder().decode(b);
const utf8 = (s) => new TextEncoder().encode(s);
const PT = 12700;

const chart = async (model) => (await render({ name: 'm.yaml', text: typeof model === 'string' ? model : YAML.stringify(model) }, { draft: true })).geometry;
const sample = (name) => chart(readFileSync(new URL(`samples/${name}`, root), 'utf8'));
const MIXED = {
  diagram: { title: 'Mixed & <odd>', as_at: '2026-06-30', source: 'Register', pct_position: 'box' },
  entities: [
    { id: 'top', name: 'Top Fund', tags: ['Sponsor'], jurisdiction: 'LU' }, { id: 'hold', name: 'Hold Limited', tags: ['Borrower'], footnotes: [1] },
    { id: 'a', name: 'Alpha Limited', tags: ['Guarantor'] }, { id: 'b', name: 'Beta Limited' }, { id: 'c', name: 'Gamma GmbH' }],
  holdings: [{ parent: 'top', child: 'hold', pct: 100 }, { parent: 'hold', child: 'a', pct: 100 },
    { parent: 'hold', child: 'b', pct: 51, style: 'dashed' }, { parent: 'hold', child: 'c', pct: 25, style: 'dotted' }],
  footnotes: [{ id: 1, text: 'First note' }],
};

/** Read a slide back into plain records, independently of how it was written. */
function readSlide(bytes, n = 1) {
  const parts = readPackage(bytes);
  const main = related(parts, '', 'officeDocument');
  const pres = parseXml(parts.get(main)).root;
  const size = [...pres.descendants()].find((e) => e.local === 'sldSz');
  const rels = new Map(readRels(parts, main).map((r) => [r.id, r.target]));
  const slides = [...pres.descendants()].filter((e) => e.local === 'sldId').map((e) => rels.get(e.attr('r:id')));
  const part = slides[n - 1];
  const doc = parseXml(parts.get(part));
  const find = (e, local) => [...e.descendants()].find((x) => x.local === local);
  const read = (e) => {
    const c = find(e, 'cNvPr');
    const off = find(e, 'off');
    const ext = find(e, 'ext');
    const ln = [...e.descendants()].find((x) => x.local === 'ln');
    return {
      el: e, kind: e.local, id: c.attr('id'), name: c.attr('name'), descr: c.attr('descr'), ph: find(e, 'ph'),
      x: Number(off?.attr('x')), y: Number(off?.attr('y')), cx: Number(ext?.attr('cx')), cy: Number(ext?.attr('cy')),
      flipH: find(e, 'xfrm')?.attr('flipH') === '1', flipV: find(e, 'xfrm')?.attr('flipV') === '1', rot: find(e, 'xfrm')?.attr('rot'),
      prst: find(e, 'prstGeom')?.attr('prst'), adj: find(e, 'gd')?.attr('fmla'), text: [...e.descendants()].filter((x) => x.local === 'p').map((p) => p.text).join('\n'),
      dash: ln && find(ln, 'prstDash')?.attr('val'), noLine: !!ln && !!find(ln, 'noFill'), lineColour: ln && find(ln, 'srgbClr')?.attr('val'),
      from: find(e, 'stCxn'), to: find(e, 'endCxn'),
    };
  };
  const tree = find(doc.root, 'spTree');
  const top = tree.children.filter((e) => ['sp', 'grpSp', 'cxnSp', 'pic'].includes(e.local)).map(read);
  const groups = top.filter((s) => s.name.startsWith('structchart:chart:'));
  const shapes = groups.flatMap((g) => g.el.children.filter((e) => ['sp', 'cxnSp'].includes(e.local)).map(read));
  return { parts, part, slides, size: { cx: Number(size.attr('cx')), cy: Number(size.attr('cy')) }, xml: text(parts.get(part)), doc, top, groups, shapes,
    named: (p) => shapes.filter((s) => s.name.startsWith(`structchart:${p}`)), ph: (name) => top.find((s) => s.ph && s.name === name) };
}
const sites = (s) => [[s.x + Math.floor(s.cx / 2), s.y], [s.x, s.y + Math.floor(s.cy / 2)], [s.x + Math.floor(s.cx / 2), s.y + s.cy], [s.x + s.cx, s.y + Math.floor(s.cy / 2)]];
const ends = (s) => [[s.flipH ? s.x + s.cx : s.x, s.flipV ? s.y + s.cy : s.y], [s.flipH ? s.x : s.x + s.cx, s.flipV ? s.y : s.y + s.cy]];

/** Every invariant a chart must keep, whatever is in it. */
function checkChart(s, geo) {
  assert.equal(s.groups.length, 1, 'one tagged group');
  const all = [...s.doc.root.descendants()].filter((e) => e.local === 'cNvPr').map((e) => e.attr('id'));
  assert.equal(new Set(all).size, all.length, 'shape ids are unique');
  const byId = new Map(s.shapes.map((x) => [x.id, x]));
  for (const c of s.shapes.filter((x) => x.kind === 'cxnSp' && !x.name.startsWith('structchart:rule:'))) {
    ends(c).forEach((pt, i) => {
      const glue = i ? c.to : c.from;
      assert.ok(glue, `${c.name} is glued at both ends`);
      const site = sites(byId.get(glue.attr('id')))[Number(glue.attr('idx'))];
      assert.ok(Math.abs(site[0] - pt[0]) <= 2 && Math.abs(site[1] - pt[1]) <= 2, `${c.name} touches the site it is glued to`);
    });
    if (!c.name.includes(':tie:')) assert.ok(c.cx === 0 || c.cy === 0, `${c.name} is straight`);
  }
  const t = geo.canvas.transform;
  for (const n of geo.nodes) {
    const card = s.named(`node:${n.id}`).find((x) => x.name === `structchart:node:${n.id}`);
    assert.equal(card.prst, 'roundRect');
    assert.ok(Math.abs(card.x - (n.x * t.scale + t.dx) * PT) <= 1 && Math.abs(card.cx - n.w * t.scale * PT) <= 1, `${n.id} is where the layout put it`);
    const want = [...n.text.lines.map((l, i) => l + (i === n.text.lines.length - 1 ? n.text.footnote_marker ?? '' : '')), ...n.text.small.map((x) => x.text)];
    assert.equal(card.text, want.map(stripIllegal).join('\n'));
  }
  // Every connected pair can still be walked through the glue.
  const near = new Map();
  for (const c of s.shapes.filter((x) => x.from && !x.name.includes('callout'))) {
    for (const [a, b] of [[c.from, c.to], [c.to, c.from]]) near.set(a.attr('id'), [...(near.get(a.attr('id')) ?? []), b.attr('id')]);
  }
  const idOf = (id) => s.shapes.find((x) => x.name === `structchart:node:${id}`).id;
  for (const e of geo.edges) {
    const seen = new Set([idOf(e.parent)]);
    for (const x of seen) for (const y of near.get(x) ?? []) seen.add(y);
    assert.ok(seen.has(idOf(e.child)), `${e.id} is one connected chain`);
  }
}

test('every sample exports with native, glued, connected shapes', async () => {
  for (const name of ['holdco-stack.yaml', 'guarantors-and-jv.yaml', 'wide-group.yaml']) {
    const geometry = await sample(name);
    const { bytes, report } = exportPptx({ geometry, template });
    const s = readSlide(bytes);
    checkChart(s, geometry);
    assert.equal(report.mode, 'create');
    assert.equal(report.nodes, geometry.nodes.length);
    assert.equal(report.shapes, s.shapes.length);
    assert.equal(report.group_name, s.groups[0].name);
    assert.equal(report.slides, 1);
  }
});

test('shared trunk and bar are drawn once and stay solid when one child is dashed', async () => {
  const s = readSlide(exportPptx({ geometry: await chart(MIXED), template }).bytes);
  const lines = s.shapes.filter((x) => /:(edge|bus):/.test(x.name));
  for (const [i, a] of lines.entries()) {
    for (const b of lines.slice(i + 1)) {
      const vertical = a.cx === 0 && b.cx === 0 && Math.abs(a.x - b.x) < 100;
      const level = a.cy === 0 && b.cy === 0 && Math.abs(a.y - b.y) < 100;
      const [p, q] = vertical ? ['y', 'cy'] : ['x', 'cx'];
      if (vertical || level) assert.ok(Math.min(a[p] + a[q], b[p] + b[q]) - Math.max(a[p], b[p]) <= 2, `${a.name} and ${b.name} overlap`);
    }
  }
  assert.ok(s.named('bus:').length >= 1);
  assert.ok(s.named('bus:').every((x) => !x.dash), 'the trunk is solid');
  // Only the drop into the child carries its style, not its half of the bar.
  const drops = (id) => s.named(`edge:hold->${id}`).filter((x) => x.cx === 0).map((x) => x.dash);
  const bars = lines.filter((x) => x.cy === 0);
  assert.ok(bars.length >= 2 && bars.every((x) => !x.dash), 'the bar is solid');
  assert.deepEqual([drops('a'), drops('b'), drops('c')], [[undefined], ['dash'], ['sysDot']]);
});

test('perimeters, braces and rules are drawn like the vector master', async () => {
  const model = structuredClone(MIXED);
  model.entities.push({ id: 'x', name: 'Outside Partner', external: true });
  model.holdings.push({ parent: 'x', child: 'c', pct: 75 });
  model.groups = [{ id: 'box', label: 'Restricted Group', members: ['hold', 'a', 'b'] },
    { id: 'side', label: 'Lenders', members: ['a', 'b'], device: 'brace', side: 'left' }];
  model.overlays = [{ id: 'line', label: 'Guarantor Group', members: ['hold', 'a'] }];
  const geometry = await chart(model);
  assert.ok(geometry.groups.length && geometry.overlays.length && geometry.braces.length);
  const s = readSlide(exportPptx({ geometry, template }).bytes);
  for (const kind of ['overlay:', 'brace:']) assert.ok(s.named(kind)[0].el.path(s.groups[0].el.ns, 'spPr').text === '' && !s.named(kind)[0].prst, `${kind} is a freeform`);
  const t = geometry.canvas.transform;
  for (const [kind, list] of [['grouplabel', geometry.groups], ['bracelabel', geometry.braces]]) {
    for (const g of list) {
      const box = s.named(`${kind}:${g.id}`)[0];
      assert.ok(Math.abs(box.x - (g.label_box.x * t.scale + t.dx) * PT) <= 1, `${kind} sits where the master puts it`);
      assert.match(serializeXml(s.doc), new RegExp(`${kind}:${g.id}"[^]*?<a:bodyPr wrap="none" lIns="0" tIns="\\d+" rIns="0"`));
    }
  }
  const third = geometry.nodes.find((n) => n.style.dash === '2 2');
  assert.equal(s.named(`node:${third.id}`)[0].dash, 'sysDash');

  const ruled = await chart({ ...MIXED, groups: [{ id: 'r', label: 'Ring fence', members: ['hold', 'a', 'b', 'c'], device: 'rule' },
    { id: 'l', label: 'Left note', members: ['a', 'b'], device: 'brace', side: 'left' }] });
  const r = readSlide(exportPptx({ geometry: ruled, template }).bytes);
  assert.equal(r.named('rulelabel:r')[0].text, 'Ring fence');
  assert.equal(r.named('rule:r')[0].dash, 'dash');
  assert.match(serializeXml(r.doc), /bracelabel:l"[^]*?algn="r"/);
});

test('callout leaders stay level and tied to both shapes', async () => {
  const geometry = await chart({ ...MIXED, callouts: [{ target: 'hold', text: 'Tested quarterly against the covenant', side: 'right' }] });
  // Move the leader off the middle of both boxes, where no connection site is.
  for (const q of geometry.callouts[0].leader) q.y += 5;
  const s = readSlide(exportPptx({ geometry, template }).bytes);
  checkChart(s, geometry);
  const [leader] = s.named('calloutleader:');
  assert.equal(leader.cy, 0);
  assert.equal(s.named('tie:hold').length, 1);
  assert.equal(s.named(`tie:${geometry.callouts[0].id}`).length, 1);
});

test('footnote markers are full-size superscript and percentage chips are not pills', async () => {
  const geometry = await chart(MIXED);
  const s = readSlide(exportPptx({ geometry, template }).bytes);
  const card = s.named('node:hold')[0].el;
  const rPr = [...card.descendants()].filter((e) => e.local === 'rPr');
  const marker = rPr.find((e) => e.attr('baseline') === '30000');
  assert.equal(marker.attr('sz'), rPr[0].attr('sz'));
  const chips = s.named('badge:');
  assert.ok(chips.length);
  for (const c of chips) assert.ok(Number(c.adj.split(' ')[1]) < 25000);
});

test('names with special characters survive; characters XML cannot hold are dropped', async () => {
  const names = ['Smith & Sons <Holdings> "X" \'Y\'', '日本持株会社 🏦', 'חברת אחזקות בע"מ', 'شركة الاستثمار'];
  const geometry = await chart({ diagram: { title: 'A & <B>' }, entities: names.map((name, i) => ({ id: `n${i}`, name })),
    holdings: [1, 2, 3].map((i) => ({ parent: 'n0', child: `n${i}`, pct: 100 })) });
  geometry.nodes[0].text.lines[0] = 'Bad\u0000\u0001\u000b\ud800 & \uffff<name>';
  const s = readSlide(exportPptx({ geometry, template }).bytes);
  checkChart(s, geometry);
  assert.match(s.named('node:n0')[0].text, /^Bad & <name>/);
  assert.equal(s.named('node:n1')[0].text.replace(/\n/g, ' '), names[1]);
  assert.match(s.xml, /algn="ctr" rtl="1"/);
  assert.equal(s.ph('Title').text, 'A & <B>');
});

test('a large chart exports, once per line and per entity', async () => {
  const n = 70;
  const geometry = await chart({ diagram: { title: 'Large' }, entities: Array.from({ length: n }, (_, i) => ({ id: `e${i}`, name: `Company ${i}` })),
    holdings: Array.from({ length: n - 1 }, (_, i) => ({ parent: `e${Math.floor(i / 5)}`, child: `e${i + 1}`, pct: 100 })) });
  const { bytes, report } = exportPptx({ geometry, template, draft: true });
  checkChart(readSlide(bytes), geometry);
  assert.equal(report.nodes, n);
  assert.ok(report.connectors < 3 * n);
});

test('output is reproducible in any time zone and says nothing about its origins', async () => {
  const geometry = await chart(MIXED);
  const a = exportPptx({ geometry, template }).bytes;
  const zone = process.env.TZ;
  process.env.TZ = 'Pacific/Auckland';
  const b = exportPptx({ geometry: structuredClone(geometry), template }).bytes;
  if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  assert.deepEqual(Buffer.from(a), Buffer.from(b));
  const parts = readPackage(a);
  assert.ok(![...parts.keys()].some((n) => /thumbnail|printerSettings/i.test(n)));
  assert.doesNotMatch(['[Content_Types].xml', '_rels/.rels', 'ppt/_rels/presentation.xml.rels'].map((n) => text(parts.get(n))).join(), /thumbnail|printerSettings/i);
  assert.doesNotMatch(text(parts.get('docProps/core.xml')), /creator|lastModifiedBy|description|keywords|revision/);
  assert.match(text(parts.get('docProps/app.xml')), /<Application>structchart<\/Application><\/Properties>$/);
  assert.match(text(parts.get('docProps/core.xml')), /<dc:title>Mixed &amp; &lt;odd&gt;<.*2026-06-30T00:00:00Z/);
  const undated = structuredClone(geometry);
  delete undated.manifest.as_at;
  assert.doesNotMatch(text(readPackage(exportPptx({ geometry: undated, template }).bytes).get('docProps/core.xml')), /dcterms:created/);
  const sz = parseXml(parts.get('ppt/presentation.xml')).root;
  assert.equal([...sz.descendants()].find((e) => e.local === 'sldSz').attr('type'), null);
});

test('placeholders are filled from the layout, and no prompt text is left', async () => {
  const geometry = await sample('guarantors-and-jv.yaml');
  const { bytes, report } = exportPptx({ geometry, template });
  const s = readSlide(bytes);
  assert.deepEqual(report.placeholders_filled, ['title', 'As At', 'Footnotes', 'Source']);
  assert.deepEqual(s.top.filter((x) => x.ph).map((x) => x.name), ['Title', 'As At', 'Footnotes', 'Source']);
  assert.equal(s.ph('Footnotes').text.split('\n').length, geometry.furniture.footnotes.items.length);
});

/** The house template with something changed in it. */
function variant(edit) {
  const parts = readPackage(template);
  const change = (name, f) => parts.set(name, utf8(f(text(parts.get(name)))));
  edit(change, parts);
  return writePackage(parts);
}

test('a layout without placeholders still shows title, date, footnotes and source', async () => {
  const geometry = await chart(MIXED);
  for (const [tpl, layout] of [[template, 'Blank'], [variant((c) => c('ppt/slideLayouts/slideLayout6.xml', (x) => x.replace(/<p:sp>.*<\/p:sp>/s, ''))), undefined]]) {
    const { bytes, report } = exportPptx({ geometry, template: tpl, layout, draft: true });
    const s = readSlide(bytes);
    assert.deepEqual(report.placeholders_filled, []);
    assert.equal(s.named('title')[0].text, 'Mixed & <odd> [DRAFT]');
    assert.match(s.named('as-at')[0].text, /30 June 2026/);
    assert.match(s.named('footnotes')[0].text, /First note/);
    assert.match(s.named('source')[0].text, /Register/);
    assert.ok(Math.abs(s.named('source')[0].y - geometry.furniture.source.y * PT) <= 1);
  }
  const { report } = exportPptx({ geometry, template, layout: 'No Such Layout' });
  assert.match(report.warnings[0], /no layout named "No Such Layout"/);
});

test('a real .potx becomes a presentation and loses its macros', async () => {
  const tpl = variant((c, parts) => {
    c('[Content_Types].xml', (x) => x.replace('presentationml.presentation.main+xml', 'presentationml.template.main+xml'));
    parts.set('ppt/vbaProject.bin', utf8('macro'));
    c('ppt/_rels/presentation.xml.rels', (x) => x.replace('</Relationships>', '<Relationship Id="rId99" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/></Relationships>'));
  });
  const { parts } = readSlide(exportPptx({ geometry: await chart(MIXED), template: tpl }).bytes);
  assert.match(text(parts.get('[Content_Types].xml')), /presentation\.main\+xml/);
  assert.ok(!parts.has('ppt/vbaProject.bin'));
});

test('drafts carry a diagonal watermark inside the chart group', async () => {
  const geometry = await chart(MIXED);
  const s = readSlide(exportPptx({ geometry, template, draft: true }).bytes);
  const [mark] = s.named('draft');
  assert.equal(mark.text, 'DRAFT');
  assert.equal(Number(mark.rot), 336 * 60000);
  assert.match(s.ph('Title').text, / \[DRAFT\]$/);
  assert.equal(readSlide(exportPptx({ geometry, template }).bytes).named('draft').length, 0);
});

test('pages become one slide each', async () => {
  const pages = [await sample('holdco-stack.yaml'), await chart(MIXED), await sample('guarantors-and-jv.yaml')];
  const { bytes, report } = exportPptx({ pages, template });
  assert.equal(report.slides, 3);
  assert.deepEqual(report.pages.map((p) => p.slide), [1, 2, 3]);
  assert.equal(report.nodes, pages.reduce((a, p) => a + p.nodes.length, 0));
  pages.forEach((geo, i) => checkChart(readSlide(bytes, i + 1), geo));
  assert.throws(() => exportPptx({ pages, into: bytes }), { code: 'pages-into-deck' });

  // Without a slide number a deck of several charts is ambiguous.
  assert.throws(() => exportPptx({ geometry: pages[1], into: bytes }), { code: 'slide-ambiguous' });
  const next = exportPptx({ geometry: await chart({ ...MIXED, diagram: { ...MIXED.diagram, title: 'Changed' } }), into: bytes, slide: 2 });
  assert.equal(next.report.replaced_tagged_groups, 1);
  const [before, after] = [readPackage(bytes), readPackage(next.bytes)];
  const changed = [...after].filter(([n, b]) => !before.has(n) || !Buffer.from(b).equals(Buffer.from(before.get(n)))).map(([n]) => n);
  assert.deepEqual(changed.sort(), ['customXml/structchart2.xml', 'ppt/slides/slide2.xml']);
});

test('refresh replaces the tagged group alone, however often it runs', async () => {
  const one = await chart(MIXED);
  const more = structuredClone(MIXED);
  more.entities.push({ id: 'd', name: 'Delta Limited' });
  more.holdings.push({ parent: 'hold', child: 'd', pct: 80 });
  const two = await chart(more);
  let deck = exportPptx({ geometry: one, template }).bytes;

  // Someone adds a shape above the chart, a comment, and a footer placeholder.
  const parts = readPackage(deck);
  const theirs = '<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="900" name="Mine"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr/></p:cxnSp><!-- keep   me -->'
    + '<p:sp><p:nvSpPr><p:cNvPr id="901" name="Footer"/><p:cNvSpPr/><p:nvPr><p:ph type="ftr" idx="11"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>';
  parts.set('ppt/slides/slide1.xml', utf8(text(parts.get('ppt/slides/slide1.xml')).replace('</p:spTree>', `${theirs}</p:spTree>`)));
  deck = writePackage(parts);
  const cardId = readSlide(deck).named('node:hold')[0].id;

  const before = readPackage(deck);
  for (const geometry of [two, one, two, two]) {
    const { bytes, report } = exportPptx({ geometry, into: deck, slide: 1 });
    assert.equal(report.mode, 'refresh');
    assert.equal(report.replaced_tagged_groups, 1);
    const s = readSlide(bytes);
    checkChart(s, geometry);
    assert.ok(s.xml.includes(theirs), 'other shapes are untouched');
    assert.ok(s.xml.indexOf('structchart:chart:') < s.xml.indexOf('name="Mine"'), 'and still sit above the chart');
    assert.equal(s.named('node:hold')[0].id, cardId, 'shapes keep their ids');
    const after = readPackage(bytes);
    assert.deepEqual([...after.keys()], [...before.keys()]);
    for (const [n, b] of after) {
      if (!/slide1\.xml$|structchart/.test(n)) assert.ok(Buffer.from(b).equals(Buffer.from(before.get(n))), `${n} is byte-identical`);
    }
    assert.ok(text(after.get('customXml/structchart1.xml')).includes(geometry.manifest.model_hash));
    deck = bytes;
  }
  assert.deepEqual(Buffer.from(exportPptx({ geometry: two, into: deck }).bytes), Buffer.from(deck), 'nothing changed, nothing written');
});

test('footnotes come back after a refresh without any', async () => {
  const notes = await chart(MIXED);
  const none = structuredClone(MIXED);
  delete none.footnotes;
  delete none.entities[1].footnotes;
  const bare = await chart(none);
  const start = exportPptx({ geometry: notes, template }).bytes;
  const cleared = exportPptx({ geometry: bare, into: start }).bytes;
  assert.equal(readSlide(cleared).ph('Footnotes').text, '');
  for (const deck of [cleared, exportPptx({ geometry: bare, template }).bytes]) {
    const s = readSlide(exportPptx({ geometry: notes, into: deck }).bytes);
    assert.match(s.ph('Footnotes').text, /First note/);
    assert.equal(s.top.filter((x) => x.ph).length, 4);
  }
  assert.ok(!readSlide(exportPptx({ geometry: bare, template }).bytes).ph('Footnotes'));
});

test('a deck of another shape gets the chart scaled and centred', async () => {
  const geometry = await sample('holdco-stack.yaml');
  const tpl = variant((c) => c('ppt/presentation.xml', (x) => x.replace('cx="12192000" cy="6858000"', 'cx="9144000" cy="6858000"')));
  const { bytes, report } = exportPptx({ geometry, template: tpl });
  const s = readSlide(bytes);
  assert.deepEqual(s.size, { cx: 9144000, cy: 6858000 });
  assert.match(report.warnings[0], /scaled to 75%/);
  const t = geometry.canvas.transform;
  for (const n of geometry.nodes) {
    const card = s.shapes.find((x) => x.name === `structchart:node:${n.id}`);
    assert.ok(Math.abs(card.cx - n.w * t.scale * PT * 0.75) <= 1);
    assert.ok(Math.abs(card.y - ((n.y * t.scale + t.dy) * PT * 0.75 + 857250)) <= 1);
    assert.ok(card.x >= 0 && card.x + card.cx <= 9144000);
  }
  assert.equal(readSlide(exportPptx({ geometry, into: bytes }).bytes).xml, s.xml);
});

test('refusals name their reason', async () => {
  const geometry = await chart(MIXED);
  const deck = exportPptx({ geometry, template }).bytes;
  const refuse = (args, code) => assert.throws(() => exportPptx({ geometry, ...args }), { code });
  for (const slide of [0, -1, 2, 1.5, 'x']) refuse({ into: deck, slide }, 'slide-out-of-range');
  refuse({}, 'template-required');
  refuse({ template: utf8('hello') }, 'not-a-package');
  refuse({ template: Uint8Array.of(0xD0, 0xCF, 0x11, 0xE0, ...new Array(600).fill(0)) }, 'encrypted-or-legacy');
  refuse({ template: zipSync({ '[Content_Types].xml': utf8('<Types/>') }) }, 'not-a-presentation');
  refuse({ geometry: { nodes: [] }, template }, 'bad-geometry');
  refuse({ template: variant((c) => c('ppt/presentation.xml', (x) => x.replace('<p:presentation', '<!DOCTYPE x [<!ENTITY a "b">]><p:presentation'))) }, 'xml-dtd');
  const plain = readPackage(deck);
  plain.set('ppt/slides/slide1.xml', utf8(text(plain.get('ppt/slides/slide1.xml')).replace(/<p:grpSp>.*<\/p:grpSp>/s, '')));
  refuse({ into: writePackage(plain) }, 'no-chart-in-deck');
  assert.equal(exportPptx({ geometry, into: writePackage(plain), slide: 1 }).report.replaced_tagged_groups, 0);
});

test('archives are bounded before and while they are unpacked', () => {
  const files = { '[Content_Types].xml': utf8('<Types/>'), big: new Uint8Array(5_000_000) };
  const bomb = zipSync(files);
  assert.throws(() => readPackage(bomb, { maxBytes: 1_000_000 }), { code: 'zip-too-large' });
  assert.throws(() => readPackage(zipSync(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}`, utf8('x')]))), { maxEntries: 10 }), { code: 'zip-too-many-entries' });
  // An entry that understates its size in the directory is caught as it unpacks.
  const liar = bomb.slice();
  const v = new DataView(liar.buffer);
  for (let i = 0; i < liar.length - 4; i++) if (v.getUint32(i, true) === 0x02014B50 && v.getUint32(i + 24, true) === 5_000_000) v.setUint32(i + 24, 10, true);
  assert.throws(() => readPackage(liar), { code: 'zip-corrupt' });
  const bad = bomb.slice(0, bomb.length - 40);
  assert.throws(() => readPackage(bad), /not an Office document|damaged/);
});

test('xml: untouched markup survives edits character for character', () => {
  const src = '\uFEFF<?xml version=\'1.0\' encoding="UTF-8"?>\r\n<!-- c --><a:r xmlns:a = "u"  x=\'1 &#38; "2"\'>\n <a:b  q="&#x41;"\t/><![CDATA[<x>&]]>t&amp;&#10;<c xmlns="v"><d/></c ></a:r>\n';
  assert.equal(serializeXml(parseXml(src)), src);
  const doc = parseXml(src);
  doc.root.child('v', 'c').setAttr('n', '<&"\n');
  assert.equal(serializeXml(doc), src.replace('<c xmlns="v">', '<c xmlns="v" n="&lt;&amp;&quot;&#10;">').replace('</c >', '</c>'));
  assert.equal(doc.root.child('u', 'b').attr('q'), 'A');
  assert.equal(doc.root.text, '\n <x>&t&\n');
  const parts = readPackage(template);
  for (const [n, b] of parts) if (/\.(xml|rels)$/.test(n)) assert.equal(serializeXml(parseXml(b)), text(b), n);
});

test('xml: malformed input is refused', () => {
  const bad = ['', 'x', '<a>', '<a></b>', '<a/><b/>', '<a x=1/>', '<a x="1" x="2"/>', '<a x="<"/>', '<a>&nbsp;</a>', '<a>&#0;</a>', '<a>& b</a>',
    '<p:a/>', '<a p:x="1"/>', '<a>\u0001</a>', '<a>]]></a>', '<a><!-- -- --></a>', '<a x="1"y="2"/>', ' <?xml version="1.0"?><a/>', '<a', '<a>'.repeat(300) + '</a>'.repeat(300)];
  for (const s of bad) assert.throws(() => parseXml(s), { name: 'XmlError' }, s.slice(0, 40));
  assert.throws(() => parseXml('<!DOCTYPE a><a/>'), { code: 'xml-dtd' });
  assert.throws(() => parseXml(Uint8Array.of(0x3C, 0x61, 0xFF, 0x3E)), { code: 'xml-encoding' });
});

test('a theme extracted from a template loads and inherits the geometry', () => {
  const base = loadTheme('house-default@1.0');
  const { yaml, theme } = extractTheme(template, { id: 'acme', version: '2.1', source: 'acme.potx' });
  assert.equal(yaml, extractTheme(template, { id: 'acme', version: '2.1', source: 'acme.potx' }).yaml);
  assert.equal(theme.id, 'acme');
  assert.equal(theme.version, '2.1');
  assert.deepEqual(theme.slide, { width: 960, height: 540, region: { x: 40, y: 74, w: 880, h: 424 } });
  for (const k of ['grid', 'box', 'gaps', 'bus', 'group_box', 'label', 'furniture']) assert.deepEqual(theme[k], base[k]);
  assert.match(theme.colour.role_stroke.borrower, /^#[0-9A-F]{6}$/);
  for (const fill of Object.values(theme.colour.role)) assert.ok(contrast(theme.colour.ink_soft, fill) >= 4.5);
  assert.doesNotMatch(yaml.split('\n').slice(0, 7).join(''), /FR-|DL-/);
  assert.throws(() => extractTheme(template, { id: 'Bad Name' }), { code: 'bad-theme-id' });
  const brand = extractTheme(variant((c) => c('ppt/theme/theme1.xml', (x) => x.replace(/(<a:minorFont><a:latin typeface=")[^"]*/, "$1It's: A Font"))));
  assert.equal(brand.theme.type.font, "It's: A Font");
});

test('an independent engine opens and draws the deck', async (t) => {
  let engine;
  try { engine = await import('@betteroffice/pptx-native'); } catch { t.skip('@betteroffice/pptx-native is not installed'); return; }
  await engine.initWasm?.();
  const geometry = await sample('guarantors-and-jv.yaml');
  const doc = await engine.openPresentation(exportPptx({ geometry, template }).bytes);
  const png = await doc.renderPng({ slide: 0 }, { scale: 1 });
  const bytes = png?.data ?? png;
  assert.deepEqual([...bytes.slice(0, 4)], [0x89, 0x50, 0x4E, 0x47]);
  assert.ok(bytes.length > 10000);
});
