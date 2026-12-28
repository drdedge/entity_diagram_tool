// Moving companies along a row: which place in the list it means, and what an outline allows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { siblings, reading, placed, movesFor, landed, keptBy, stepSpot, ownerInCommon } from '../web/js/order.mjs';
import { applyPatch } from '../src/core/patch.mjs';
import { geometry } from '../src/engine.mjs';

const model = (extra = {}) => ({ diagram: { title: 'T' }, entities: ['top', 'a', 'b', 'c', 'd', 'x'].map((id) => ({ id, name: `${id.toUpperCase()} Limited` })),
  holdings: [...['a', 'b', 'c', 'd'].map((child) => ({ parent: 'top', child, pct: 100 })), { parent: 'a', child: 'x', pct: 100 }], ...extra });
const draw = async (m) => (await geometry({ name: 'm.json', text: JSON.stringify(m) })).geometry;
const ring = { overlays: [{ id: 'o', label: 'O', members: ['b', 'c'] }] };

test('siblings are the companies under the same owner, in reading order', async () => {
  const m = model(), geo = await draw(m);
  assert.deepEqual(siblings(m, geo, 'b'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(siblings(m, geo, 'x'), ['x']);
  assert.equal(ownerInCommon(m, geo, 'a', 'd'), 'top');
  const pinned = { ...m, pins: [{ id: 'a', dx: 400 }] };
  assert.deepEqual(reading(pinned, { nodes: geo.nodes.map((n) => (n.id === 'a' ? { ...n, x: n.x + 400, pinned: true } : n)) }, ['a', 'b', 'c', 'd']), ['a', 'b', 'c', 'd'], 'moved by hand, but still first');
});

test('a place between two neighbours is where the engine then draws it', async () => {
  for (const extra of [{}, ring]) {
    const m = model(extra), list = siblings(m, await draw(m), 'a');
    for (const ids of [['a'], ['b'], ['d'], ['b', 'c']]) {
      const rest = list.filter((x) => !ids.includes(x));
      for (let i = 0; i <= rest.length; i++) {
        const spot = { left: rest[i - 1], right: rest[i] };
        if (keptBy(m, list, ids, spot)) continue;
        const next = applyPatch(m, { move_entities: movesFor(m, ids, spot) }).model;
        const now = reading(next, await draw(next), list);
        assert.deepEqual(now, placed(list, ids, spot), `${ids} between ${spot.left} and ${spot.right}`);
        assert.ok(landed(now, ids, spot));
      }
    }
  }
});

test('an outline is stepped over, not split', () => {
  const m = model(ring), list = ['a', 'b', 'c', 'd'];
  assert.equal(keptBy(m, list, ['a'], { left: 'b', right: 'c' }).leaving, false);
  assert.deepEqual(keptBy(m, list, ['b'], { left: 'd' }).together, ['b', 'c']);
  assert.equal(keptBy(m, list, ['b'], { left: 'c', right: 'd' }), null);
  assert.deepEqual(stepSpot(m, list, ['a'], 1).spot, { left: 'c', right: 'd' });
  assert.equal(stepSpot(m, list, ['c'], 1).blocked.leaving, true);
  assert.deepEqual(stepSpot(m, list, ['b', 'c'], 1).spot, { left: 'd', right: undefined });
  assert.deepEqual(stepSpot(model(), list, ['a'], -1), { blocked: null });
});
