// The page's own logic that needs no browser: spreadsheet rows, words and undo steps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import YAML from 'yaml';
import { sameThings } from '../src/core/patch.mjs';
import { rowsOf, rowsToPatch, parseCells, readColumns, toRegister, countryCode } from '../web/js/rows.mjs';
import { factsOf } from '../web/js/facts.mjs';
import { parsePct, equalShares } from '../web/js/words.mjs';

const sample = async (name) => YAML.parse(await readFile(new URL(`../samples/${name}`, import.meta.url), 'utf8'));
const model = {
  diagram: { title: 'T', target: { template: 'a.potx' } },
  entities: [{ id: 'top', name: 'Top Limited', jurisdiction: 'GB' }, { id: 'mid', name: 'Mid Limited', tags: ['Borrower'] }, { id: 'op', name: 'Op GmbH', jurisdiction: 'DE' }],
  holdings: [{ parent: 'top', child: 'mid', pct: 100 }, { parent: 'mid', child: 'op', pct: 100 }],
};

test('only changes to the same thing share an undo step', () => {
  const h = (child, pct) => ({ holdings: [{ parent: 'a', child, pct }] });
  assert.ok(sameThings(h('b', 1), h('b', 2)));
  assert.ok(!sameThings(h('b', 1), h('c', 1)));
  assert.ok(sameThings({ collapse: null }, { collapse: null }) && !sameThings({ collapse: null }, { diagram: {} }));
  assert.ok(!sameThings({ entities: [{ id: 'x' }], ...h('x', 1) }, { entities: [{ id: 'y' }], ...h('y', 1) }));
  assert.ok(!sameThings({ diagram: { title: 'A' } }, { diagram: { source: 'A' } }));
  assert.ok(!sameThings({ move_entities: [{ id: 'a', before: 'b' }] }, { move_entities: [{ id: 'a', before: 'c' }] }));
});

test('rows turn back into the same chart', async () => {
  for (const f of (await readdir(new URL('../samples/', import.meta.url))).filter((x) => x.endsWith('.yaml'))) {
    const m = await sample(f), rows = rowsOf(m);
    assert.deepEqual(rowsToPatch(m, rows, rows.map((r) => ({ ...r }))), { patch: {}, problems: [] }, f);
  }
});

test('table edits', () => {
  const before = rowsOf(model), edit = (fn) => { const after = before.map((r) => ({ ...r })); fn(after); return rowsToPatch(model, before, after); };
  assert.deepEqual(edit((r) => { r[1].pct = '80%'; }).patch, { holdings: [{ parent: 'top', child: 'mid', pct: 80 }] });
  assert.deepEqual(edit((r) => { r[2].owner = 'top limited'; }).patch, { holdings: [{ parent: 'top', child: 'op', pct: 100 }], remove_holdings: [{ parent: 'mid', child: 'op' }] });
  assert.deepEqual(edit((r) => { r[2].owner = ''; r[2].pct = ''; }).patch, { remove_holdings: [{ parent: 'mid', child: 'op' }] });
  const added = edit((r) => { r.push({ name: 'New SA', country: 'Luxembourg', role: 'guarantor', owner: 'Investor LP', pct: '60' }); }).patch;
  assert.deepEqual(added.entities.map((e) => e.name).sort(), ['Investor LP', 'New SA']);
  assert.equal(added.entities.find((e) => e.name === 'New SA').jurisdiction, 'LU');
  assert.equal(added.holdings[0].pct, 60);
  assert.equal(edit((r) => { r[1].pct = 'lots'; }).problems.length, 1);
  assert.equal(edit((r) => { r[1].owner = 'Mid Limited'; }).problems.length, 1);
  assert.deepEqual(edit((r) => { r[1].owner = 'Mid Limited'; }).patch, {});
});

test('pasted cells, with and without headings', () => {
  assert.deepEqual(parseCells('a\tb\r\n"x ""y"""\t\r\n\r\n'), [['a', 'b'], ['x "y"', '']]);
  assert.deepEqual(readColumns([['Entity', 'Shareholder', 'Stake'], ['A', 'B', '1']]), { map: { name: 0, owner: 1, pct: 2 }, heading: true });
  assert.deepEqual(readColumns([['A Ltd', 'GB', 'B Ltd', '50%'], ['C Ltd', 'DE', 'B Ltd', '50%']]).map, { name: 0, country: 1, owner: 2, pct: 3 });
  assert.equal(toRegister([['A, Ltd', 'B Ltd', '50%']]), 'Company,Owned by,%\n"A, Ltd",B Ltd,50%');
});

test('percentages, shares and countries', () => {
  for (const [t, n] of [['50', 50], ['50%', 50], [' 33.3 % ', 33.3], ['0', 0], ['', null], ['101', undefined], ['-1', undefined], ['abc', undefined]]) assert.equal(parsePct(t), n, `"${t}"`);
  for (const n of [1, 2, 3, 6, 7]) assert.equal(Math.round(equalShares(n).reduce((a, b) => a + b, 0) * 1e6) / 1e6, 100);
  assert.equal(countryCode('germany'), 'DE'); assert.equal(countryCode('uk'), 'GB'); assert.equal(countryCode('Atlantis'), 'Atlantis');
});

test('nothing on the page loads from elsewhere or writes data as markup', async () => {
  const dir = new URL('../web/', import.meta.url);
  const files = ['index.html', 'style.css', 'app.mjs', ...(await readdir(new URL('js/', dir))).map((f) => `js/${f}`)];
  for (const f of files) {
    const text = await readFile(new URL(f, dir), 'utf8');
    assert.doesNotMatch(text.replace(/https?:\/\/www\.w3\.org\S*/g, ''), /https?:\/\//, f);
    assert.doesNotMatch(text, /innerHTML\s*=[^=]|insertAdjacentHTML|outerHTML|\beval\(|new Function/, f);
  }
});

test('what is in a chart is counted, even one that owns itself in a circle', () => {
  const co = (id, jurisdiction, role) => ({ id, name: id, ...(jurisdiction && { jurisdiction }), ...(role && { tags: [role] }) }), own = (parent, child) => ({ parent, child, pct: 100 });
  const f = factsOf({ entities: [co('a', 'GB'), co('b', 'LU', 'Borrower'), co('c', 'GB', 'Guarantor'), co('d', null, 'Guarantor')], holdings: [own('a', 'b'), own('b', 'c'), own('a', 'd')] });
  assert.deepEqual([f.companies, f.levels, f.borrowers, f.guarantors], [4, 3, 1, 2]);
  assert.deepEqual(f.countries, [['GB', ['a', 'c']], ['LU', ['b']]]);
  assert.deepEqual(f.roles, [['Borrower', ['b']], ['Guarantor', ['c', 'd']]]);
  assert.equal(factsOf({ entities: [co('a'), co('b')], holdings: [own('a', 'b'), own('b', 'a')] }).levels, 2);
  assert.equal(factsOf({ entities: [co('a')] }).levels, 1);
});
