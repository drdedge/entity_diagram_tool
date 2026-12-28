import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPatch } from '../src/core/patch.mjs';
import { update } from '../src/engine.mjs';

const base = () => ({
  diagram: { title: 'T', density: 'dense', target: { layout: 'L', slide: 2 } },
  entities: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B', jurisdiction: 'GB', footnotes: [1] }, { id: 'c', name: 'C', footnotes: [2] }],
  holdings: [{ parent: 'a', child: 'b', pct: 100 }, { parent: 'b', child: 'c', pct: 60 }, { parent: 'a', child: 'c', pct: 40 }],
  groups: [{ id: 'g', label: 'G', members: ['b', 'c'] }, { id: 'h', label: 'H', members: ['c'], parent: 'g' }, { id: 'i', label: 'I', members: ['a'], parent: 'h' }],
  overlays: [{ id: 'o', label: 'O', members: ['c'] }],
  footnotes: [{ id: 1, text: 'one' }, { id: 2, text: 'two' }],
  callouts: [{ target: 'c', text: 'x' }], annotations: [{ target: 'c', text: 'y' }],
  pins: [{ id: 'c', dx: 4 }, { id: 'a', dx: 4 }], routes: [{ parent: 'b', bar_shift: 1 }, { parent: 'a', bar_shift: 1 }],
});

test('adding, merging and clearing keep the order', () => {
  const before = base();
  const { model } = applyPatch(before, { entities: [{ id: 'b', jurisdiction: null, short: 'Bee' }, { id: 'd', name: 'D', short: null }],
    holdings: [{ parent: 'a', child: 'b', pct: 90 }], diagram: { density: null, target: { slide: null } } });
  assert.deepEqual(model.entities.map((e) => e.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(model.entities[1], { id: 'b', name: 'B', footnotes: [1], short: 'Bee' });
  assert.deepEqual(model.entities[3], { id: 'd', name: 'D' });
  assert.equal(model.holdings[0].pct, 90);
  assert.deepEqual(model.diagram, { title: 'T', target: { layout: 'L' } });
  assert.deepEqual(before, base(), 'the original is untouched');
  assert.equal(applyPatch(before, { diagram: { target: null } }).model.diagram.target, undefined);
});

test('removing a company leaves nothing pointing at it', () => {
  const { model, notes } = applyPatch(base(), { remove_entities: ['c'] });
  assert.doesNotMatch(JSON.stringify(model), /"c"/);
  assert.deepEqual(model.holdings, [{ parent: 'a', child: 'b', pct: 100 }]);
  assert.deepEqual(model.groups, [{ id: 'g', label: 'G', members: ['b'] }, { id: 'i', label: 'I', members: ['a'], parent: 'g' }]);
  for (const key of ['overlays', 'callouts', 'annotations']) assert.equal(model[key], undefined, key);
  assert.deepEqual(model.pins, [{ id: 'a', dx: 4 }]);
  assert.deepEqual(model.routes, [{ parent: 'a', bar_shift: 1 }]);
  assert.deepEqual(model.footnotes, [{ id: 1, text: 'one' }]);
  assert.ok(notes.length > 3);
});

test('removing groups and footnotes tidies what refers to them', () => {
  const m = applyPatch(base(), { remove_groups: ['g'], remove_footnotes: [1] }).model;
  assert.deepEqual(m.groups.map((g) => [g.id, g.parent]), [['h', undefined], ['i', 'h']]);
  assert.equal(m.entities[1].footnotes, undefined);
  assert.equal(applyPatch(base(), { remove_routes: ['a'] }).model.routes.length, 1);
});

test('renaming changes an id everywhere, and ids can be swapped', () => {
  const m = applyPatch(base(), { rename_entities: [{ from: 'c', to: 'opco' }], entities: [{ id: 'opco', name: 'Opco' }] }).model;
  assert.doesNotMatch(JSON.stringify(m), /"c"/);
  assert.equal(m.entities.length, 3);
  assert.equal(m.entities[2].name, 'Opco');
  assert.deepEqual([m.pins[0].id, m.callouts[0].target, m.overlays[0].members[0], m.holdings[1].child], ['opco', 'opco', 'opco', 'opco']);
  const swapped = applyPatch(base(), { rename_entities: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] }).model;
  assert.deepEqual(swapped.entities.map((e) => [e.id, e.name]), [['b', 'A'], ['a', 'B'], ['c', 'C']]);
});

test('moving companies changes the order and nothing else', () => {
  const order = (patch) => applyPatch(base(), patch).model.entities.map((e) => e.id).join('');
  assert.equal(order({ move_entities: [{ id: 'c', before: 'a' }] }), 'cab');
  assert.equal(order({ move_entities: [{ id: 'a', after: 'b' }] }), 'bac');
  assert.equal(order({ move_entities: [{ id: 'b', after: 'c' }, { id: 'a', after: 'b' }] }), 'cba', 'one after another');
  assert.equal(order({ entities: [{ id: 'd', name: 'D' }], move_entities: [{ id: 'd', before: 'a' }], remove_entities: ['b'] }), 'dac', 'after adding, before removing');
  const { model, notes } = applyPatch(base(), { move_entities: [{ id: 'c', before: 'a' }] });
  assert.deepEqual({ ...model, entities: null }, { ...base(), entities: null });
  assert.deepEqual(model.entities[0], base().entities[2]);
  assert.deepEqual(notes, ['entities: moved c before a']);
});

test('a patch that makes no sense is refused with a reason', async () => {
  const src = { name: 'm.json', text: JSON.stringify(base()) };
  for (const [patch, reason] of [[{ rename_entities: [{ from: 'a', to: 'b' }] }, /already has that id/], [{ rename_entities: [{ from: 'q', to: 'r' }] }, /no company has that id/],
    [{ move_entities: [{ id: 'a', before: 'q' }] }, /no company has the id "q"/], [{ move_entities: [{ id: 'a', after: 'a' }] }, /itself/], [{ move_entities: [{ id: 'a' }] }, /needs "id"/],
    [{ move_entities: [{ id: 'a', before: 'b', after: 'c' }] }, /either/], [{ entity: [] }, /"entity"/], [{ entities: {} }, /must be a list/], [{ entities: null }, /must be a list/]]) {
    const { payload } = await update(src, patch);
    assert.equal(payload.code, 'bad-patch');
    assert.match(payload.reason, reason);
  }
  assert.equal((await update(src, {})).payload.code, 'empty-patch');
  assert.equal((await update(src, { entities: [{ id: 'z' }] })).payload.code, 'schema-invalid');
});

test('the same patch gives the same bytes', async () => {
  const src = { name: 'm.json', text: JSON.stringify(base()) }, patch = { entities: [{ id: 'z', name: 'Z' }], remove_entities: ['c'] };
  assert.equal((await update(src, patch)).yaml, (await update(src, patch)).yaml);
});
