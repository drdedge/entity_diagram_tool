import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import * as engine from '../src/engine.mjs';

const src = (model) => ({ name: 'm.json', text: JSON.stringify(model) });
const sample = (f) => ({ name: f, bytes: readFileSync(new URL(`../samples/${f}`, import.meta.url)) });
const divisions = (n, each) => {
  const entities = [{ id: 'top', name: 'Top Limited' }], holdings = [];
  for (let d = 0; d < n; d++) {
    entities.push({ id: `d${d}`, name: `Division ${d} Limited`, jurisdiction: 'GB' });
    holdings.push({ parent: 'top', child: `d${d}`, pct: 100 });
    for (let i = 0; i < each; i++) {
      entities.push({ id: `d${d}-${i}`, name: `Company ${d}.${i} Limited`, jurisdiction: 'GB' });
      holdings.push({ parent: `d${d}`, child: `d${d}-${i}`, pct: 100 });
    }
  }
  return { diagram: { title: 'Big group' }, entities, holdings };
};
const template = () => readFileSync(new URL('../templates/house-deck.potx', import.meta.url));

test('one-slide samples can be issued, and the large one by splitting it', async () => {
  for (const f of readdirSync(new URL('../samples/', import.meta.url))) {
    const r = await (/^large/.test(f) ? engine.split : engine.render)(sample(f));
    assert.equal(r.payload.ok, true, `${f}: ${r.payload.reason}`);
  }
});

test('too much for one slide is one finding, and offers a split', async () => {
  const big = src(divisions(8, 15));
  const { payload, geometry } = await engine.geometry(big);
  assert.ok(geometry);
  assert.equal(payload.ok, false);
  assert.deepEqual(payload.split, { available: true, reason: 'This group has 129 companies, which is too many for one readable slide.' });
  const dense = payload.findings.filter((f) => f.code === 'too-dense');
  assert.equal(dense.length, 1);
  assert.equal(dense[0].subject, '(chart)');
  assert.ok(dense[0].details.length > 1);
  assert.ok(![...payload.findings, ...payload.assertions].some((f) => /^R5\.1/.test(f.code)));
  for (const fn of [engine.render, engine.exportDeck]) {
    const refused = await fn(big, { template });
    assert.equal(refused.payload.code, 'gate-failed');
    assert.equal(refused.payload.split.available, true);
  }
  assert.equal((await engine.geometry(src(divisions(1, 3)))).payload.split, undefined);
});

test('split gives pages that can each be drawn', async () => {
  const { payload, pages } = await engine.split(src(divisions(8, 15)));
  assert.equal(payload.ok, true, payload.reason);
  assert.equal(pages.length, payload.pages.length);
  assert.ok(pages.length > 1 && pages.length < 14);
  for (const p of pages) {
    assert.match(p.svg, /^<(\?xml|svg)/);
    assert.equal(p.geometry.nodes.length, p.model.entities.length);
    assert.match(p.title, /\(page \d+ of \d+\)$/);
  }
  assert.equal((await engine.split(sample('holdco-stack.yaml'))).pages.length, 1);
});

test('a split chart exports as one deck', async () => {
  const r = await engine.exportDeck(src(divisions(4, 9)), { split: true, template });
  assert.equal(r.payload.ok, true, r.payload.reason);
  assert.ok(r.payload.pages.length > 1);
  assert.equal(Buffer.from(r.bytes.slice(0, 2)).toString(), 'PK');
});

test('unreadable input is a refusal in words, not an exception', async () => {
  const cases = [[{ name: 'a.yaml', text: 'a: [1' }, 'malformed-model'], [{ name: 'a.yaml', text: '- 1' }, 'malformed-model'], [{ name: 'a.json', text: '{}' }, 'schema-invalid'],
    [{ name: 'a.csv', text: '' }, 'register-invalid'], [{ name: 'a.xlsx', bytes: Buffer.from('nope') }, 'register-unreadable']];
  for (const [input, code] of cases) {
    const { payload } = await engine.lint(input);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, code);
    assert.ok(payload.reason.length > 10);
  }
});

test('findings carry no internal vocabulary', async () => {
  const { payload } = await engine.lint(src({ diagram: { title: 'T', subtitle: 's', pct_position: 'box', target: { region: 'x' } },
    entities: [{ id: 'a', name: 'A', tags: ['Borrower'] }, { id: 'b', name: 'B', tags: ['Odd', 'Borrower'] }, { id: 'c', name: 'C' }],
    holdings: [{ parent: 'a', child: 'b', pct: 40, voting_pct: 60, note: 'n' }, { parent: 'c', child: 'b' }], pins: [{ id: 'a', model_hash: 'x' }], footnotes: [{ id: 1, text: 't' }] }));
  assert.ok(payload.findings.length >= 8);
  for (const f of payload.findings) assert.doesNotMatch(f.message, /\b(FR|DL|NFR|R\d+\.\d|spec|lint|v1|schema|sha256)\b|_/, f.message);
});
