// The slide is read back from the saved file; these change the file and expect to be told.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as engine from '../src/engine.mjs';
import { createAssets } from '../server/assets.mjs';
import { readPackage, writePackage } from '../src/export/package.mjs';
import { facts, verifyDeck } from '../src/verify.mjs';
import { structure } from './corpus.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const assets = createAssets({ root, dataDir: root });
const deck = (src, opts) => engine.exportDeck(src, { draft: true, loadTheme: assets.theme, template: assets.template, ...opts });
const sample = (name) => ({ name, bytes: readFileSync(`${root}/samples/${name}`) });
const codes = (model, bytes) => verifyDeck(model, bytes).differences.map((d) => d.code);

test('decks we write agree with their data, on one slide or several', async () => {
  const sources = [...readdirSync(`${root}/samples`).map(sample), ...Array.from({ length: 24 }, (_, i) => ({ name: `${i}.json`, model: structure(i * 7) }))];
  let read = 0;
  for (const src of sources) for (const split of [false, true]) {
    const r = await deck(src, { split });
    if (!r.bytes) continue;
    read++;
    assert.deepEqual(verifyDeck(r.model, r.bytes).differences, [], `${src.name} split=${split}`);
  }
  assert.ok(read > 40, `${read} decks`);
});

test('charts with shared owners, long names, columns and links agree with their data', async () => {
  const fixture = (name) => JSON.parse(readFileSync(`${root}/test/fixtures/layout/draws/${name}.json`));
  const links = fixture('two-by-two'), [a, b] = links.entities;
  links.links = [{ from: a.id, to: b.id, type: 'loan', label: '€20m term loan' }];
  links.diagram.effective = a.id; b.number = '0123'; links.diagram.show_numbers = true;
  for (const model of [links, ...['nominee', 's1-shared-coowner', 'longnames', 'longwords', 'nospace', 'skip-level', 'treasury', 'group040'].map(fixture)]) {
    for (const arrangement of ['tree', 'columns']) {
      const m = { ...model, diagram: { ...model.diagram, arrangement } }, r = await deck({ name: 'x.json', model: m }, { split: model.entities.length > 30 });
      // Columns have no room for loans, and the chart says so; the check has to say so too.
      assert.deepEqual(codes(m, r.bytes), m.links && arrangement === 'columns' ? ['link-missing'] : [], `${model.diagram.title} ${arrangement}`);
    }
  }
  const { bytes } = await deck({ name: 'x.json', model: links }), later = structuredClone(links);
  later.links[0].label = '€25m term loan'; later.entities[1].number = '99';
  assert.deepEqual(codes(later, bytes).sort(), ['detail-missing', 'link-differs']);
  delete later.links; later.entities[1].number = '0123';
  assert.deepEqual(codes(later, bytes), ['link-not-in-data']);
  // In columns a second owner is written on the card; a wrong share there is found too.
  const cols = fixture('skip-level'); cols.diagram.arrangement = 'columns';
  const said = await deck({ name: 'x.json', model: cols }), many = new Set(cols.holdings.filter((h) => cols.holdings.filter((x) => x.child === h.child).length > 1).map((h) => h.child));
  for (const h of cols.holdings) if (many.has(h.child)) h.pct = 1.5;
  assert.ok(codes(cols, said.bytes).filter((c) => c === 'percentage-differs').length >= 2);
});

test('whatever is changed on the slide or in the data is found', async () => {
  const { model, bytes } = await deck(sample('guarantors-and-jv.yaml'));
  const changed = (from, to) => {
    const parts = readPackage(bytes), name = [...parts.keys()].find((k) => /slides\/slide\d+\.xml$/.test(k));
    const xml = Buffer.from(parts.get(name)).toString(), now = xml.replace(from, to);
    assert.notEqual(now, xml);
    parts.set(name, new Uint8Array(Buffer.from(now)));
    return codes(model, writePackage(parts));
  };
  assert.deepEqual(changed('<a:t>75%</a:t>', '<a:t>57%</a:t>'), ['percentage-differs']);
  assert.deepEqual(changed('<a:t>Heron Polska</a:t>', '<a:t>Heron Poland</a:t>'), ['name-differs']);
  assert.deepEqual(changed(/<p:sp><p:nvSpPr><p:cNvPr id="\d+" name="structchart:node:es"\/>.*?<\/p:sp>/s, ''), ['company-missing']);
  assert.deepEqual(changed(/<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="\d+" name="structchart:edge:parent-&gt;bidco".*?<\/p:cxnSp>/s, ''), ['line-missing']);
  const later = structuredClone(model);
  later.holdings.find((h) => h.pct === 75).pct = 80;
  later.entities.push({ id: 'new', name: 'New Limited' });
  assert.deepEqual(codes(later, bytes), ['percentage-differs', 'company-missing']);
});

test('ownership is followed through every route, and never guessed', () => {
  const model = (holdings) => ({ entities: [...new Set(holdings.flatMap((h) => h.slice(0, 2)))].map((id) => ({ id, name: id })), holdings: holdings.map(([parent, child, pct]) => ({ parent, child, pct })) });
  const through = (m, id) => facts(m).find((c) => c.id === id).through;
  assert.deepEqual(through(model([['a', 'b', 60], ['a', 'c', 40], ['b', 'd', 50], ['c', 'd', 50], ['x', 'b', 40], ['x', 'c', 60]]), 'd'), [{ name: 'a', pct: 50 }, { name: 'x', pct: 50 }]);
  assert.equal(through(model([['a', 'b', 60], ['b', 'c'], ['c', 'd', 100]]), 'd'), null);
  assert.deepEqual(through(model([['a', 'b', 60], ['c', 'b', 40], ['b', 'c', 10]]), 'b'), [{ name: 'a', pct: 62.5 }]);
  assert.equal(through(model([['a', 'b', 100], ['b', 'a', 100]]), 'b'), null);
});
