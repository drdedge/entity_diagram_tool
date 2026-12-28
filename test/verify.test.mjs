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
  assert.equal(through(model([['a', 'b', 60], ['c', 'b', 40], ['b', 'c', 10]]), 'b'), null);
});
