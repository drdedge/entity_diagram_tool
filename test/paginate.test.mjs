import test from 'node:test';
import assert from 'node:assert/strict';
import { paginate } from '../src/core/paginate.mjs';

const E = (id, x) => ({ id, name: `${id} Limited`, ...x });
const M = (entities, holdings, x) => ({ diagram: { title: 'Group' }, entities, holdings, ...x });

/** A repeatable random group: mostly a tree, with some second owners and outside investors. */
function group(n, seed) {
  let s = seed;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const entities = [E('e0')], holdings = [];
  for (let i = 1; i < n; i++) {
    entities.push(E(`e${i}`));
    const p = Math.floor(rnd() * rnd() * i);
    const shared = i > 3 && rnd() < 0.15, q = Math.floor(rnd() * i);
    holdings.push({ parent: `e${p}`, child: `e${i}`, pct: shared && q !== p ? 60 : 100 });
    if (shared && q !== p) holdings.push({ parent: `e${q}`, child: `e${i}`, pct: 40 });
    if (rnd() < 0.05) { entities.push(E(`x${i}`, { external: true })); holdings.push({ parent: `x${i}`, child: `e${i}`, pct: 10 }); }
  }
  return M(entities, holdings, { groups: [{ id: 'g', label: 'G', members: entities.slice(2, 20).map((e) => e.id) }] });
}
const upTo = (max) => { const f = async (m) => { f.calls++; return m.entities.length <= max; }; f.calls = 0; return f; };

function assertComplete(model, pages) {
  const original = new Map(model.entities.map((e) => [e.id, e.name]));
  const drawnInFull = new Set(), drawn = new Set();
  for (const { model: p } of pages) {
    const here = new Set(p.entities.map((e) => e.id));
    assert.equal(here.size, p.entities.length, 'no box twice on a page');
    for (const e of p.entities) if (original.get(e.id) === e.name && !/see page/.test(e.jurisdiction ?? '')) drawnInFull.add(e.id);
    for (const h of p.holdings) {
      assert.ok(here.has(h.parent) && here.has(h.child), 'holdings join boxes on the page');
      const real = model.holdings.find((x) => x.parent === h.parent && x.child === h.child);
      if (real) { assert.equal(h.pct, real.pct); drawn.add(`${h.parent}->${h.child}`); }
    }
    for (const g of [...(p.groups ?? []), ...(p.overlays ?? [])]) for (const m of g.members) assert.ok(here.has(m), 'group members are on the page');
    const notes = new Set((p.footnotes ?? []).map((f) => f.id));
    for (const e of p.entities) for (const f of e.footnotes ?? []) assert.ok(notes.has(f));
  }
  for (const id of original.keys()) assert.ok(drawnInFull.has(id), `${id} is drawn in full somewhere`);
  for (const h of model.holdings) assert.ok(drawn.has(`${h.parent}->${h.child}`), `${h.parent}->${h.child} is drawn somewhere`);
}

test('a chart that fits is one page, unchanged', async () => {
  const m = group(12, 1);
  const pages = await paginate(m, async () => true);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].model, m);
  assert.equal(pages[0].title, 'Group');
});

test('every company and every holding appears, whatever the shape', async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const m = group(20 + seed * 4, seed), fits = upTo(8 + (seed % 14));
    const pages = await paginate(m, fits);
    assertComplete(m, pages);
    assert.ok(fits.calls <= 41, `${fits.calls} layouts`);
    for (const p of pages) assert.ok(p.model.entities.length <= 30, `page of ${p.model.entities.length}`);
  }
});

test('nothing is lost even when no page ever fits', async () => {
  const m = group(60, 5);
  const pages = await paginate(m, async () => false);
  assertComplete(m, pages);
});

test('page numbers are right and pages are balanced', async () => {
  const m = group(100, 7);
  const pages = await paginate(m, upTo(20));
  pages.forEach((p, i) => assert.ok(p.title.endsWith(`(page ${i + 1} of ${pages.length})`), p.title));
  assert.match(pages[0].title, /overview/);
  const homes = new Map();
  pages.forEach((p, i) => p.model.entities.forEach((e) => { if (!/see page/.test(e.jurisdiction ?? '')) homes.set(e.id, i + 1); }));
  for (const p of pages) {
    for (const e of p.model.entities) {
      const at = /see page (\d+)/.exec(e.jurisdiction ?? '');
      if (at && homes.has(e.id)) assert.equal(Number(at[1]), homes.get(e.id));
    }
  }
  const sizes = pages.map((p) => p.model.entities.length);
  assert.ok(sizes.reduce((a, b) => a + b) / sizes.length >= 7, sizes.join());
});

test('divisions become boxes on the overview, with their owner repeated above them', async () => {
  const entities = [E('top'), E('bid')], holdings = [{ parent: 'top', child: 'bid', pct: 100 }];
  for (const d of ['Asia', 'Europe', 'America']) {
    entities.push(E(d, { name: `Falcon ${d} Holdings Limited` }));
    holdings.push({ parent: 'bid', child: d, pct: 100 });
    for (let i = 0; i < 12; i++) { entities.push(E(`${d}${i}`)); holdings.push({ parent: d, child: `${d}${i}`, pct: 100 }); }
  }
  entities.push(E('jv'), E('partner', { external: true }));
  holdings.push({ parent: 'Asia0', child: 'jv', pct: 50 }, { parent: 'Europe0', child: 'jv', pct: 30 }, { parent: 'partner', child: 'jv', pct: 20 });
  const m = M(entities, holdings, { groups: [{ id: 'all', label: 'Asia only', members: ['Asia', ...Array.from({ length: 12 }, (_, i) => `Asia${i}`)] }] });
  const pages = await paginate(m, upTo(20));
  assertComplete(m, pages);
  assert.equal(pages.length, 4);
  const box = pages[0].model.entities.find((e) => e.id === 'Asia');
  assert.deepEqual([box.name, box.jurisdiction], ['Falcon Asia group', '14 companies, see page 2']);
  assert.equal(pages[1].title, 'Group — Falcon Asia group (page 2 of 4)');
  assert.equal(pages[1].model.entities.find((e) => e.id === 'bid').jurisdiction, 'see page 1');
  assert.equal(pages[1].model.entities.find((e) => e.id === 'Europe0').jurisdiction, 'see page 3');
  assert.ok(!pages[0].model.groups, 'a group that covers part of a summary box is not drawn round it');
  assert.equal(pages[0].notes[0].code, 'group-not-on-page');
  assert.equal(pages[1].model.groups[0].members.length, 13);
});

test('a wide row continues on further pages', async () => {
  const m = M([E('top'), ...Array.from({ length: 45 }, (_, i) => E(`s${i}`))], Array.from({ length: 45 }, (_, i) => ({ parent: 'top', child: `s${i}`, pct: i ? 100 : 90 })));
  const pages = await paginate(m, upTo(20));
  assertComplete(m, pages);
  assert.equal(pages.length, 3);
  const more = pages[0].model.entities.at(-1);
  assert.match(more.name, /^\d+ more companies$/);
  assert.equal(more.jurisdiction, 'see pages 2 and 3');
  assert.ok(pages.every((p) => p.model.entities.length >= 8));
});

test('a very deep, bushy group leaves no overfull page of summary boxes', async () => {
  const n = 950;
  const m = M(Array.from({ length: n }, (_, i) => E(`n${i}`)), Array.from({ length: n - 1 }, (_, i) => ({ parent: `n${Math.floor(i / 6)}`, child: `n${i + 1}`, pct: 100 })));
  const pages = await paginate(m, upTo(20));
  assertComplete(m, pages);
  assert.ok(Math.max(...pages.map((p) => p.model.entities.length)) <= 37);
});

test('long chains, loops, separate groups and loose companies', async () => {
  const chain = M(Array.from({ length: 24 }, (_, i) => E(`c${i}`)), Array.from({ length: 23 }, (_, i) => ({ parent: `c${i}`, child: `c${i + 1}`, pct: 100 })));
  const loop = group(45, 3);
  loop.holdings.push({ parent: 'e44', child: 'e1', pct: 5 }, { parent: 'e30', child: 'e0', pct: 5 });
  const forest = M(Array.from({ length: 60 }, (_, i) => E(`r${i}`)), Array.from({ length: 40 }, (_, i) => ({ parent: `r${i % 20}`, child: `r${i + 20}`, pct: 50 })));
  const loose = M(Array.from({ length: 50 }, (_, i) => E(`l${i}`)), []);
  for (const m of [chain, loop, forest, loose]) assertComplete(m, await paginate(m, upTo(15)));
});

test('the same model gives the same pages', async () => {
  const run = async () => JSON.stringify(await paginate(group(80, 11), upTo(16)));
  assert.equal(await run(), await run());
});
