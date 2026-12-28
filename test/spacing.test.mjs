import test from 'node:test';
import assert from 'node:assert/strict';
import { computeLayout } from '../src/core/layout.mjs';
import { loadTheme } from '../src/core/theme.mjs';
import { runAssertions } from '../src/core/assertions.mjs';
import { RULES, inventory, clashes, distance, alongside } from '../src/core/layout/clearance.mjs';
import { charts, examine } from './audit.mjs';
import { structure } from './corpus.mjs';
import { wrapRows } from '../src/core/order.mjs';

const theme = loadTheme('house-default@1.0');
const draw = (m) => computeLayout(m, theme, {});
const TOO_FULL = /^R5\.1/;

for (const [name, list] of [['fixtures and samples', charts(0)], ...[0, 1, 2].map((k) => [`generated groups ${k * 60} to ${k * 60 + 59}`, charts(60, k * 60 || 1)])]) {
  test(`nothing touches anything it should not: ${name}`, async () => {
    for (const [id, m] of list) {
      const r = await examine(id, m);
      assert.deepEqual(r.clashes.filter((c) => c.level === 'touch').map((c) => `${c.rule} ${c.a.id} ${c.b.id}`), [], id);
      assert.deepEqual(r.errors.filter((e) => !TOO_FULL.test(e.code)).map((e) => e.message), [], id);
      assert.equal(r.arr.outside, 0, `${id} stays inside its space on the slide`);
    }
  });
}

test('every pair of things that can be drawn has a rule, or is allowed to meet on purpose', () => {
  const kinds = [...new Set(RULES.flatMap(([a, b]) => [a, b]))].filter((k) => k !== 'name'), // a name is inside its card
     ruled = new Set(RULES.map(([a, b]) => [a, b].sort().join('/')));
  // Strokes may cross each other at right angles; a chip sits on the edge of its card,
  // which containers, outlines and leaders keep clear of anyway.
  const meets = new Set(['border/divider', 'border/leader', 'divider/leader', 'divider/outline', 'leader/outline', 'leader/leader', 'divider/divider', 'border/bracket', 'bracket/divider',
    'bracket/dividerText', 'bracket/heading', 'bracket/leader', 'bracket/outline', 'bracket/tag', 'border/chip', 'bracket/chip', 'bracketText/chip', 'chip/divider', 'chip/dividerText', 'chip/heading', 'chip/leader',
    'dividerText/leader', 'bracketText/divider', 'card/leader'].map((k) => k.split('/').sort().join('/')));
  const missing = [];
  kinds.forEach((a, i) => kinds.slice(i).forEach((b) => { const k = [a, b].sort().join('/'); if (!ruled.has(k) && !meets.has(k)) missing.push(k); }));
  assert.deepEqual(missing, []);
});

test('distances are measured the way a reader sees them', () => {
  const at = (x, y, w, h) => ({ x, y, w, h });
  assert.equal(distance(at(0, 0, 10, 10), at(13, 14, 5, 5)), 5);
  assert.equal(distance(at(0, 0, 10, 10), at(12, 0, 5, 5)), 2);
  assert.equal(distance(at(0, 0, 10, 10), at(7, 2, 5, 5)), -3);
  assert.equal(alongside(at(0, 0, 50, 0), at(20, 3, 50, 0)), 3);
  assert.equal(alongside(at(0, 0, 50, 0), at(60, 0, 50, 0)), Infinity);
  assert.equal(alongside(at(0, 0, 50, 0), at(20, 3, 0, 50)), Infinity);
});

const company = (id, extra) => ({ id, name: `Company ${id.toUpperCase()} Limited`, jurisdiction: 'GB', ...extra });
const tree = (links, extra = {}) => ({ diagram: { title: 'T' }, entities: [...new Set(links.flat())].map((id) => company(id)), holdings: links.map(([parent, child]) => ({ parent, child, pct: 100 })), ...extra });

test('one group is one outline, even where it branches', async () => {
  const m = tree([['a', 'b'], ['a', 'c'], ['b', 'd'], ['b', 'e'], ['c', 'f'], ['c', 'g'], ['a', 'x']], { overlays: [{ id: 'o', label: 'Guarantors', members: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }] });
  const g = await draw(m);
  assert.equal(g.overlays.length, 1);
  assert.deepEqual([...g.overlays[0].members].sort(), ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
});

test('outlines that share members nest, and never look alike', async () => {
  const m = tree([['a', 'b'], ['b', 'c'], ['b', 'd']], { overlays: [{ id: 'o', label: 'Guarantors', members: ['b', 'c'] }, { id: 'p', label: 'Security', members: ['b', 'c', 'd'] }] });
  const g = await draw(m), looks = new Set(g.overlays.map((o) => `${o.style.stroke}|${o.style.dash}`));
  assert.equal(looks.size, 2);
  assert.deepEqual(clashes(g).filter((c) => c.rule.startsWith('outline/')), []);
  assert.deepEqual(g.furniture.legend.items.slice(-2).map((i) => i.label), ['Guarantors', 'Security']);
});

test('a company left out of an outline is never closed in by it', async () => {
  for (let i = 0; i < 80; i++) {
    const m = structure(500 + i);
    if (!m.overlays) continue;
    const g = await draw(m);
    assert.deepEqual(runAssertions(g, theme, m).filter((f) => /but is not part of it/.test(f.message)).map((f) => f.message), [], `group ${500 + i}`);
  }
});

test('a container is wide enough for its heading', async () => {
  const m = tree([['a', 'b'], ['b', 'c']], { groups: [{ id: 'g', label: 'Restricted Group and Subsidiaries', members: ['b', 'c'] }] });
  const g = await draw(m);
  assert.deepEqual(clashes(g).filter((c) => c.rule.startsWith('heading/')), []);
  assert.ok(inventory(g).some((i) => i.kind === 'heading'));
});

test('small edits do not rearrange a chart', async () => {
  const where = (g) => new Map(g.nodes.map((n) => [n.id, n]));
  let restacked = 0, count = 0;
  for (let i = 0; i < 60; i++) {
    const m = structure(900 + i);
    m.entities.at(-1).name += ' (UK)';
    const before = where(await draw(structure(900 + i))), after = where(await draw(m));
    count++;
    if ([...before].some(([id, n]) => after.get(id).row !== n.row)) restacked++;
    for (const [a, p] of before) for (const [b, q] of before) {
      const [r, s] = [after.get(a), after.get(b)];
      if (p.y === q.y && r.y === s.y) assert.ok((p.x - q.x) * (r.x - s.x) >= 0, `group ${900 + i}: ${a} and ${b} changed places`);
    }
  }
  assert.ok(restacked <= count * 0.05, `${restacked} of ${count} charts were stacked differently`);
});

test('stacked rows are as even as a line down the middle allows, widest first', () => {
  const sizes = (n, rows) => wrapRows(Array.from({ length: n }, (_, i) => i), rows, 6).map((r) => r.length).join('/');
  assert.deepEqual([[8, 2], [11, 2], [14, 3], [20, 4], [24, 4]].map(([n, r]) => sizes(n, r)), ['4/4', '6/5', '6/4/4', '6/6/4/4', '6/6/6/6']);
  assert.deepEqual(wrapRows(['a', 'b', 'c', 'd', 'e'], 2, 4).flat(), ['a', 'b', 'c', 'd', 'e']);
});
