import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import Ajv from 'ajv';
import { computeLayout } from '../src/core/layout.mjs';
import { modelHash } from '../src/core/model.mjs';
import { loadTheme } from '../src/core/theme.mjs';
import { runAssertions } from '../src/core/assertions.mjs';
import { strokes } from '../src/core/layout/route.mjs';
import { renderSVG } from '../src/render/svg.mjs';
import { parseXml } from '../src/export/xml.mjs';

const dir = new URL('./fixtures/layout/', import.meta.url);
const load = (kind) => readdirSync(new URL(`${kind}/`, dir)).sort().map((f) => [f.replace('.json', ''), JSON.parse(readFileSync(new URL(`${kind}/${f}`, dir), 'utf8'))]);
const draws = load('draws'), tooFull = load('too-full');
const fixture = (name) => structuredClone(draws.find(([n]) => n === name)[1]);
const theme = loadTheme('house-default@1.0');
const draw = (m, opts = {}) => computeLayout(m, theme, { modelHash: modelHash(m), ...opts });
const errors = (g, m) => [...g.diagnostics.findings, ...runAssertions(g, theme, m)].filter((f) => f.severity === 'error');
const nameSize = (g) => g.diagnostics.compaction.rendered_font_floor;
const group = (n, extra = {}) => ({
  diagram: { title: 'Group', theme: 'house-default@1.0' },
  entities: [...Array(n)].map((_, i) => ({ id: `e${i}`, name: `Company ${i} Limited`, jurisdiction: 'GB' })),
  holdings: [...Array(n - 1)].map((_, i) => ({ parent: 'e0', child: `e${i + 1}`, pct: 100 })), ...extra,
});
const over = (a, b, m) => a.x < b.x + b.w - m && a.x + a.w > b.x + m && a.y < b.y + b.h - m && a.y + a.h > b.y + m;

test('every fixture draws with nothing wrong in it', async (t) => {
  for (const [name, m] of draws) {
    await t.test(name, async () => {
      const g = await draw(m);
      assert.deepEqual(errors(g, m), []);
      assert.equal(g.nodes.length, m.entities.length);
      assert.equal(g.edges.length, m.holdings.length);
    });
  }
});

// Written out again here rather than taken from the assertions, so that a mistake there
// cannot hide one in the drawing.
test('no card covers another, and no line or percentage runs through a card', async () => {
  for (const [name, m] of [...draws, ...tooFull]) {
    const g = await draw(m), cards = new Map(g.nodes.map((n) => [n.id, n]));
    g.nodes.forEach((a, i) => g.nodes.slice(i + 1).forEach((b) => assert.ok(!over(a, b, 0.1), `${name}: ${a.id} covers ${b.id}`)));
    for (const e of g.edges) {
      const ends = [cards.get(e.parent), cards.get(e.child)], from = e.points[0], to = e.points.at(-1);
      for (const [p, n] of [[from, ends[0]], [to, ends[1]]]) {
        assert.ok(p.x >= n.x - 0.1 && p.x <= n.x + n.w + 0.1 && p.y >= n.y - 0.1 && p.y <= n.y + n.h + 0.1, `${name}: ${e.id} does not reach ${n.id}`);
      }
      e.points.slice(1).forEach((p, i) => {
        const q = e.points[i], line = { x: Math.min(p.x, q.x), y: Math.min(p.y, q.y), w: Math.abs(p.x - q.x), h: Math.abs(p.y - q.y) };
        assert.ok(line.w < 0.01 || line.h < 0.01, `${name}: ${e.id} is slanted`);
        for (const n of g.nodes) assert.ok(!over(line, n, 0.5), `${name}: ${e.id} runs through ${n.id}`);
      });
    }
    for (const l of g.labels) for (const n of g.nodes) assert.ok(!over(l, n, 0.1), `${name}: ${l.id} covers ${n.id}`);
  }
});

test('the same model gives the same bytes, whatever was drawn in between', async () => {
  const first = new Map();
  for (const [name, m] of draws) first.set(name, renderSVG(await draw(m)));
  for (const [name, m] of [...draws].reverse()) assert.equal(renderSVG(await draw(structuredClone(m))), first.get(name), name);
});

test('drawings follow the published schema and are well-formed XML', async () => {
  const check = new Ajv({ strict: false, allErrors: true }).compile(JSON.parse(readFileSync(new URL('../schemas/geometry.schema.json', import.meta.url), 'utf8')));
  for (const [name, m] of [...draws, ...tooFull]) {
    const g = await draw(m);
    assert.ok(check(JSON.parse(JSON.stringify(g))), `${name}: ${JSON.stringify(check.errors?.[0])}`);
    parseXml(renderSVG(g));
  }
});

test('names print at a readable size, or the chart is refused as too full', async () => {
  for (const [name, m] of draws) assert.ok(nameSize(await draw(m)) >= 6.95, name);
  for (const [name, m] of tooFull) {
    const g = await draw(m), codes = errors(g, m).map((f) => f.code);
    assert.ok(codes.length && codes.every((c) => /^R5\.1/.test(c)), `${name}: ${codes}`);
    assert.ok(g.diagnostics.findings.some((f) => f.code === 'page-split-proposal'), name);
  }
});

test('small charts are not blown up', async () => {
  for (const name of ['single', 'fund-topco-bidco', 'chain04', 'jv', 'two-by-two']) assert.ok(nameSize(await draw(fixture(name))) <= 14.01, name);
});

test('fan-outs of any size stack in rows, up to six', async () => {
  for (const n of [4, 9, 16, 26, 36, 45]) {
    const m = group(n), g = await draw(m), rows = new Set(g.nodes.filter((x) => x.id !== 'e0').map((x) => x.y)).size;
    assert.deepEqual(errors(g, m), [], `${n} companies`);
    assert.ok(rows <= 6, `${n} companies in ${rows} rows`);
  }
});

test('a dashed holding stays dashed when the company has several owners', async () => {
  const g = await draw(fixture('dashed-merge'));
  const dashed = g.edges.filter((e) => e.style.dash && e.style.dash !== 'none');
  assert.equal(dashed.length, 1);
  assert.ok(g.buses.some((b) => b.drops.some((d) => d.style === 'dashed')));
  assert.match(renderSVG(g), /stroke-dasharray/);
});

test('cross-holdings keep every company and are drawn as a separate dashed link', async () => {
  const m = fixture('cycle'), g = await draw(m), back = g.edges.filter((e) => e.cross_holding);
  assert.equal(g.nodes.length, m.entities.length);
  assert.equal(back.length, 1);
  assert.ok(g.labels.some((l) => l.edge === back[0].id));
  const pair = group(2, { holdings: [{ parent: 'e0', child: 'e1', pct: 60 }, { parent: 'e1', child: 'e0', pct: 5 }] });
  assert.deepEqual(errors(await draw(pair), pair), []);
});

test('a perimeter never runs along a connector', async () => {
  for (const [name, m] of draws.filter(([, x]) => x.overlays?.length)) {
    const g = await draw(m), lines = strokes(g.buses);
    for (const o of g.overlays) {
      o.points.forEach((p, i) => {
        const q = o.points[(i + 1) % o.points.length];
        for (const s of lines) {
          for (const [a, b] of [['x', 'y'], ['y', 'x']]) {
            if (Math.abs(p[a] - q[a]) > 0.01 || Math.abs(s[`${a}1`] - s[`${a}2`]) > 0.01 || Math.abs(p[a] - s[`${a}1`]) > 1.5) continue;
            const shared = Math.min(Math.max(p[b], q[b]), Math.max(s[`${b}1`], s[`${b}2`])) - Math.max(Math.min(p[b], q[b]), Math.min(s[`${b}1`], s[`${b}2`]));
            assert.ok(shared <= 1, `${name}: ${o.label} shares ${shared}pt with a connector`);
          }
        }
      });
    }
  }
});

test('the assertions catch a drawing that has been spoiled', async () => {
  const m = fixture('g3-jv-overlay'), fresh = () => draw(m);
  const spoil = async (change) => { const g = await fresh(); change(g); return new Set(runAssertions(g, theme, m).filter((f) => f.severity === 'error').map((f) => f.code)); };
  assert.ok((await spoil((g) => { const [a, b] = g.nodes; a.x = b.x; a.y = b.y; })).has('R2.8'));
  assert.ok((await spoil((g) => { g.labels.pop(); })).has('R6.5'));
  assert.ok((await spoil((g) => { const bus = g.buses.find((b) => b.children.length > 2), o = g.overlays[0]; o.points = [[bus.bar.x0, bus.bar.y], [bus.bar.x1, bus.bar.y], [bus.bar.x1, 900], [bus.bar.x0, 900]].map(([x, y]) => ({ x, y })); })).has('R7.3'));
});

test('findings name companies, and carry no codes', async () => {
  for (const [, m] of [...draws, ...tooFull]) {
    const g = await draw(m);
    for (const f of [...g.diagnostics.findings, ...runAssertions(g, theme, m)]) assert.doesNotMatch(f.message, /\bR\d\.\d|->|\b(rank|bus|bbox|comb|undefined|null|NaN)\b/, f.message);
  }
});

test('alternatives look different from each other, and each can be asked for', async () => {
  const snake = (cfg) => Object.fromEntries(Object.entries(cfg).map(([k, v]) => [k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), v]));
  for (const name of ['g2-comb', 'typical8', 'fan40', 'cousin-jv']) {
    const m = fixture(name), top = (await draw(m)).diagnostics.search.top, seen = new Set();
    assert.ok(top.length >= 1 && top.length <= 6, name);
    for (const t of top) {
      const g = await draw(m, { layoutHint: snake(t.cfg) }), k = g.canvas.transform;
      assert.deepEqual(errors(g, m), []);
      assert.ok(Math.abs(k.scale - t.scale) < 0.001, `${name}: the alternative draws as promised`);
      seen.add(g.nodes.map((n) => [n.x, n.y, n.w].map((v) => Math.round(v * k.scale / 5))).join());
    }
    assert.equal(seen.size, top.length, name);
  }
});

test('awkward input neither hangs nor crashes', async () => {
  const loop = group(3, { groups: [{ id: 'a', label: 'A', parent: 'b', members: ['e1'] }, { id: 'b', label: 'B', parent: 'a', members: ['e2'] }] });
  assert.equal((await draw(loop)).nodes.length, 3);
  const far = group(3); far.entities[2].rank_hint = 3000000;
  const start = performance.now();
  assert.ok((await draw(far)).ranks.length < 10);
  assert.ok(performance.now() - start < 1000);
  const all = group(4, { holdings: [0, 1, 2, 3].map((i) => ({ parent: `e${i}`, child: `e${(i + 1) % 4}`, pct: 50 })) });
  assert.equal((await draw(all)).nodes.length, 4);
});

test('ownership tangles of every shape stay legible', async () => {
  // A small fixed generator: the shapes are arbitrary, and the same on every run.
  for (let k = 0; k < 150; k++) {
    let s = k * 7919 + 13;
    const pick = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); };
    for (let i = 0; i < 5; i++) pick(2);
    const n = 3 + pick(14), seen = new Set(), holdings = [];
    const add = (p, c, pct) => { if (p !== c && !seen.has(`${p}>${c}`)) { seen.add(`${p}>${c}`); holdings.push({ parent: `e${p}`, child: `e${c}`, pct }); } };
    for (let i = 1; i < n; i++) add(pick(i), i, [100, 60, 75.5][pick(3)]);
    for (let i = pick(Math.ceil(n / 3) + 1); i > 0; i--) { const a = pick(n - 1); add(a, a + 1 + pick(n - a - 1), 10); }
    if (k % 3 === 0) { const a = 1 + pick(n - 1); add(a, pick(a), 5); }
    const m = group(n, { holdings });
    assert.deepEqual(errors(await draw(m), m).filter((f) => !/^R5\.1/.test(f.code)), [], `shape ${k}`);
  }
});
