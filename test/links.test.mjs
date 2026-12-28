// Loans, security and guarantees; people, trusts and branches; effective ownership.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveFrom } from '../src/core/tree.mjs';
import { buildGraph } from '../src/core/model.mjs';
import { applyPatch } from '../src/core/patch.mjs';
import { render, lint as check } from '../src/engine.mjs';
import { structure, random } from './corpus.mjs';

const E = (id, more) => ({ id, name: `${id.toUpperCase()} Limited`, jurisdiction: 'GB', ...more }), H = (parent, child, pct) => ({ parent, child, ...(pct !== undefined && { pct }) });
const src = (m) => ({ name: 'm.json', model: m });
const base = { diagram: { title: 'T' }, entities: ['top', 'a', 'b', 'c'].map((id) => E(id)), holdings: [H('top', 'a', 100), H('top', 'b', 80), H('a', 'c', 50), H('b', 'c', 50)] };

test('a loan is a line of its own, from lender to borrower, with an entry in the key', async () => {
  const { geometry: g, payload } = await render(src({ ...base, links: [{ from: 'top', to: 'c', type: 'loan', label: '£5m loan' }] }));
  assert.ok(payload.ok, payload.reason);
  const [l] = g.links, at = (id) => g.nodes.find((n) => n.id === id);
  const on = (p, n) => p.x >= n.x - 0.02 && p.x <= n.x + n.w + 0.02 && p.y >= n.y - 0.02 && p.y <= n.y + n.h + 0.02;
  assert.ok(on(l.points[0], at('top')) && on(l.points.at(-1), at('c')));
  assert.equal(l.label_box.text, '£5m loan');
  assert.ok(g.furniture.legend.items.some((i) => i.label === 'Loan' && i.shape === 'line'));
});

test('links are drawn on generated groups without touching anything', async () => {
  let drawn = 0, asked = 0;
  for (let seed = 0; seed < 60; seed++) {
    const m = structure(seed), rnd = random(seed + 999), ids = m.entities.map((e) => e.id), one = () => ids[Math.floor(rnd() * ids.length)];
    m.links = [];
    for (let i = 0; i < 3; i++) { const from = one(), to = one(), type = ['loan', 'security', 'guarantee'][i]; if (from !== to) m.links.push({ from, to, type, ...(i < 2 && { label: i ? 'Share pledge' : '£10m' }) }); }
    const { geometry: g, payload } = await render(src(m), { draft: true });
    asked += m.links.length; drawn += g?.links.length ?? 0;
    const bad = payload.assertions.filter((a) => a.code === 'R9.1');
    assert.deepEqual(bad, [], `seed ${seed}`);
    for (const l of g?.links ?? []) for (let i = 1; i < l.points.length; i++) assert.ok(l.points[i].x === l.points[i - 1].x || l.points[i].y === l.points[i - 1].y, `seed ${seed}: slanted`);
  }
  assert.ok(drawn >= asked * 0.98, `${drawn} of ${asked} drawn`);
});

test('a link to a company that is not there is refused, and goes when the company goes', async () => {
  const m = { ...base, links: [{ from: 'top', to: 'zed', type: 'security' }] };
  assert.match((await check(src(m))).payload.findings.find((f) => f.severity === 'error').message, /grant of security refers to "zed"/);
  assert.equal(applyPatch({ ...base, links: [{ from: 'top', to: 'b', type: 'loan' }] }, { remove_entities: ['b'] }).model.links, undefined);
});

test('effective ownership multiplies down each chain and adds the chains up', () => {
  const share = (m, top) => Object.fromEntries(effectiveFrom(top, buildGraph(m)));
  assert.deepEqual(share(base, 'top'), { a: 100, b: 80, c: 90 });
  assert.deepEqual(share({ ...base, holdings: [H('top', 'a'), H('a', 'c', 50)] }, 'top'), { a: null, c: null });
  assert.deepEqual(share({ entities: [E('a'), E('b', { kind: 'branch' })], holdings: [H('a', 'b')] }, 'a'), { b: 100 });
  // a owns 60% of b, which owns 10% of c, which owns 20% of b
  const ring = share({ entities: ['a', 'b', 'c'].map((id) => E(id)), holdings: [H('a', 'b', 60), H('b', 'c', 10), H('c', 'b', 20)] }, 'a');
  assert.ok(Math.abs(ring.b - 60 / 0.98) < 1e-6);
  // Nearly everything goes round, so adding up the rounds would take thousands of them.
  const near = share({ entities: ['t', 'a', 'b'].map((id) => E(id)), holdings: [H('t', 'a', 1), H('b', 'a', 99), H('a', 'b', 100)] }, 't');
  assert.ok(Math.abs(near.a - 100) < 1e-6 && Math.abs(near.b - 100) < 1e-6);
  assert.deepEqual(share({ entities: ['t', 'a', 'b'].map((id) => E(id)), holdings: [H('t', 'a', 10), H('b', 'a', 100), H('a', 'b', 100)] }, 't'), { a: null, b: null });
});

test('numbers, status and effective ownership are written on the cards', async () => {
  const m = structuredClone(base);
  Object.assign(m.diagram, { show_numbers: true, effective: 'top' });
  Object.assign(m.entities[3], { number: '01234567', status: 'dormant' });
  const { geometry: g } = await render(src(m));
  assert.deepEqual(g.nodes.find((n) => n.id === 'c').text.small.map((s) => s.text), ['GB · Dormant', 'No. 01234567', 'Effective 90%']);
});
