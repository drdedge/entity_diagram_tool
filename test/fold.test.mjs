// Drawing several companies as one box, and the advice on what to do with a large group.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fold, suggestFolds } from '../src/core/fold.mjs';
import { advise, render, update } from '../src/engine.mjs';
import { group as big } from './corpus.mjs';

const E = (id, more) => ({ id, name: `${id.toUpperCase()} Limited`, jurisdiction: 'GB', ...more });
const H = (parent, child, pct = 100) => ({ parent, child, pct });
const model = (entities, holdings, more) => ({ diagram: { title: 'T' }, entities: entities.map((e) => (typeof e === 'string' ? E(e) : e)), holdings, ...more });
const src = (m) => ({ name: 'm.json', model: m });
const three = () => model(['top', 'a', 'b', 'c', 'd'], [H('top', 'a'), H('top', 'b', 60), H('top', 'c'), H('a', 'd')]);

test('a box that stands for several says how many, where they are and what is held', () => {
  const { model: m, findings } = fold({ ...three(), collapse: [{ label: '2 companies', members: ['b', 'c'] }] });
  assert.deepEqual(findings, []);
  assert.deepEqual(m.entities.map((e) => e.name), ['TOP Limited', 'A Limited', '2 companies', 'D Limited']);
  assert.equal(m.entities[2].jurisdiction, 'GB');
  assert.equal(m.holdings.find((h) => h.child === m.entities[2].id).label, '60% to 100%');
});

test('a company with a branch hidden says how many are below it', () => {
  const { model: m } = fold({ ...three(), collapse: [{ below: 'a' }] });
  assert.deepEqual(m.entities.map((e) => [e.id, e.hides]), [['top', undefined], ['a', 1], ['b', undefined], ['c', undefined]]);
});

test('nothing with an owner or a holding elsewhere on the chart is hidden', () => {
  const m = model(['top', 'a', 'b', 'x', 'y', 'z'], [H('top', 'a'), H('top', 'b'), H('a', 'x', 50), H('b', 'x', 50), H('a', 'y'), H('y', 'z')]);
  assert.deepEqual(fold({ ...m, collapse: [{ below: 'a' }] }).model.entities.map((e) => e.id), ['top', 'a', 'b', 'x']);
  const only = fold({ ...model(['a', 'b', 'x', 'y'], [H('a', 'x', 50), H('b', 'x', 50), H('b', 'y')]), collapse: [{ below: 'a' }] });
  assert.equal(only.findings[0].code, 'nothing-to-group');
});

test('companies that do not belong together are refused, by name', () => {
  for (const [members, why] of [[['a', 'b'], /A Limited .*owns other companies/], [['b', 'd'], /D Limited .*owners are not those of B Limited/], [['b', 'q'], /no company has that id/]]) {
    const { findings } = fold({ ...three(), collapse: [{ label: 'Box', members }] });
    assert.equal(findings[0].severity, 'error');
    assert.match(findings[0].message, why);
  }
});

test('notes, groups and loans follow the companies into their box', () => {
  const m = { ...three(), groups: [{ id: 'g', label: 'G', members: ['b', 'c'] }], callouts: [{ target: 'b', text: 'x' }], links: [{ from: 'top', to: 'c', type: 'loan' }, { from: 'b', to: 'c', type: 'loan' }], collapse: [{ label: 'Box', members: ['b', 'c'] }] };
  const { model: f, findings } = fold(m), box = f.entities[2].id;
  assert.deepEqual(f.groups[0].members, [box]);
  assert.deepEqual(f.links, [{ from: 'top', to: box, type: 'loan' }]);
  assert.deepEqual(findings.map((x) => x.code).sort(), ['link-hidden', 'note-hidden']);
});

test('suggestions never hide a company with a role, a note or a third party', () => {
  const kids = Array.from({ length: 8 }, (_, i) => E(`k${i}`, i === 0 ? { tags: ['Borrower'] } : i === 1 ? { external: true } : {}));
  const m = model(['top', ...kids], kids.map((k) => H('top', k.id)), { callouts: [{ target: 'k2', text: 'Sold' }] });
  const { collapse, boxes } = suggestFolds(m, 0);
  assert.deepEqual(collapse.map((c) => c.members), [['k3', 'k4', 'k5', 'k6', 'k7']]);
  assert.equal(boxes, 5);
});

test('advice is a list of options that have been tried, each with the change that makes it', async () => {
  assert.equal((await advise(src(big(12)))).payload.fits, true);
  for (const n of [90, 400, 2000]) {
    const m = big(n), { payload } = await advise(src(m));
    assert.equal(payload.fits, false);
    assert.ok(payload.options.some((o) => o.id === payload.recommend), `${n}: ${payload.recommend}`);
    for (const o of payload.options.filter((x) => x.patch)) {
      const { model: changed } = await update(src(m), o.patch);
      const { payload: drawn } = await render(src(changed));
      assert.ok(drawn.ok, `${n} ${o.id}: ${drawn.reason}`);
    }
  }
});
