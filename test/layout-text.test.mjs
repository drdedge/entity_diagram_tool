import test from 'node:test';
import assert from 'node:assert/strict';
import { computeLayout, fmtPct, labelTextFor } from '../src/core/layout.mjs';
import { loadTheme, checkTheme } from '../src/core/theme.mjs';
import { runAssertions } from '../src/core/assertions.mjs';
import { measure, wrap } from '../src/core/metrics.mjs';
import { renderSVG } from '../src/render/svg.mjs';
import { diffGeometry } from '../src/render/diff.mjs';
import { parseXml } from '../src/export/xml.mjs';

const theme = loadTheme('house-default@1.0');
const pair = (name, diagram = {}) => ({
  diagram: { title: 'Pair', theme: 'house-default@1.0', ...diagram },
  entities: [{ id: 'a', name: 'Alder Limited' }, { id: 'b', name }], holdings: [{ parent: 'a', child: 'b', pct: 99.99 }],
});
const errors = (g, m) => [...g.diagnostics.findings, ...runAssertions(g, theme, m)].filter((f) => f.severity === 'error');

test('percentages are never rounded to nothing or to the whole', () => {
  const said = { 0: '0%', 100: '100%', 50: '50%', 0.01: '0.01%', 99.99: '99.99%', 33.333: '33.333%', 33.3333333: '33.333%', 12.5: '12.5%', 7.10: '7.1%', 94.9: '94.9%' };
  for (const [v, text] of Object.entries(said)) assert.equal(fmtPct(Number(v)), text);
  assert.doesNotMatch(fmtPct(0.0004), /^0%$/);
  assert.doesNotMatch(fmtPct(99.9999), /^100%$/);
  assert.equal(labelTextFor({ pct: 100 }, 'suppress-100', false), null);
});

test('a comparison prints percentages the same way', async () => {
  const a = pair('Birch Limited'), b = pair('Birch Limited');
  b.holdings[0].pct = 0.01;
  const r = await diffGeometry(a, b, theme), geo = r.geometry ?? r;
  assert.ok(geo.labels.some((l) => l.text.includes('99.99%') && l.text.includes('0.01%')), JSON.stringify(geo.labels.map((l) => l.text)));
});

test('text is always broken to fit', () => {
  for (const s of ['Donaudampfschifffahrtselektrizitätenhauptbetriebswerkbau GmbH', '東京海上日動火災保険株式会社ホールディングス', 'W'.repeat(80), 'A B', '한국전력공사 주식회사']) {
    const lines = wrap(s, 80, 10);
    assert.ok(lines.length);
    for (const l of lines) assert.ok(measure(l, 10) <= 80.01, l);
  }
  assert.equal(measure('東京', 10), 20);
});

test('names that cannot be broken, or have no spaces, stay in their boxes', async () => {
  for (const name of ['Donaudampfschifffahrtselektrizitätenhauptbetriebswerkbau GmbH', '東京海上日動火災保険株式会社ホールディングス', 'W'.repeat(120)]) {
    const m = pair(name), g = await computeLayout(m, theme, {});
    assert.deepEqual(errors(g, m), [], name);
    const n = g.nodes.find((x) => x.id === 'b');
    for (const l of n.text.lines) assert.ok(measure(l, n.text.font_size) <= n.w);
    if (n.text.lines.at(-1).endsWith('…')) assert.ok(g.diagnostics.findings.some((f) => f.code === 'name-does-not-fit'));
  }
});

test('a long title wraps clear of the date', async () => {
  const m = pair('Birch Limited', { title: 'Project Falcon and its subsidiaries, joint ventures and co-investment vehicles before and after completion of the proposed reorganisation', as_at: '2026-06-30' });
  const g = await computeLayout(m, theme, {}), { title, as_at: date } = g.furniture;
  assert.ok(title.lines.length > 1);
  for (const l of title.lines) assert.ok(title.x + measure(l, title.font_size, true) < date.x + date.w - measure(date.text, date.font_size), l);
});

test('characters that XML cannot carry are dropped, and markup is escaped', async () => {
  const g = await computeLayout(pair('Bir\u0000ch \u000B<b>&\uD800 "Co"\uFFFE Limited', { title: 'A\u0007 & B' }), theme, {});
  const svg = renderSVG(g);
  assert.doesNotMatch(svg, /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/);
  assert.ok(!svg.includes('<b>') && svg.isWellFormed());
  parseXml(svg);
});

test('single spaces around separators, so that every output shows the same text', async () => {
  const m = pair('Birch Limited');
  m.entities[1].jurisdiction = 'GB'; m.entities[1].roles = ['borrower'];
  const g = await computeLayout(m, theme, {});
  assert.doesNotMatch(JSON.stringify(g.nodes.map((n) => n.text)), / {2}/);
});

test('themes may hold colours only where colours belong', async () => {
  const bad = structuredClone(theme);
  bad.colour.line = '#fff" onload="alert(1)';
  assert.throws(() => checkTheme(bad), /line/);
  const g = await computeLayout(pair('Birch Limited'), theme, {});
  g.nodes[0].style.fill = '"/><script>';
  assert.ok(!renderSVG(g).includes('<script'));
});

test('percentages sit beside their line without a plate behind them', async () => {
  const m = pair('Birch Limited');
  m.groups = [{ id: 'g', label: 'Group', members: ['a', 'b'] }];
  const g = await computeLayout(m, theme, {});
  assert.deepEqual(g.labels.map((l) => l.knockout), ['none']);
});

test('a note finds room near its company, inside a container or beside a perimeter', async () => {
  const inside = (r, g) => r.x >= g.x && r.y >= g.y && r.x + r.w <= g.x + g.w && r.y + r.h <= g.y + g.h;
  const m = {
    diagram: { title: 'Notes', theme: 'house-default@1.0' },
    entities: [['top', 'Heron Holdings Limited'], ['mid', 'Heron Finance Limited'], ['eu', 'Heron Europe B.V.'], ...[1, 2, 3, 4].map((i) => [`o${i}`, `Heron Services ${i} Limited`])].map(([id, name]) => ({ id, name })),
    holdings: [['top', 'mid'], ['mid', 'eu'], ...[1, 2, 3, 4].map((i) => ['eu', `o${i}`])].map(([parent, child]) => ({ parent, child, pct: 100 })),
    groups: [{ id: 'g', label: 'Restricted Group', members: ['mid', 'eu', 'o1', 'o2', 'o3', 'o4'] }],
    overlays: [{ id: 'o', label: 'Guarantors', members: ['mid', 'eu', 'o1', 'o2'], style: 'dashed-green' }],
  };
  for (const { id } of m.entities) {
    const x = { ...m, callouts: [{ target: id, text: 'To be merged after completion' }] }, g = await computeLayout(x, theme, {});
    assert.deepEqual(errors(g, x), []);
    assert.equal(g.callouts.length, 1, `no room for a note on ${id}`);
    const { box } = g.callouts[0], hit = (n) => box.x < n.x + n.w && box.x + box.w > n.x && box.y < n.y + n.h && box.y + box.h > n.y;
    assert.ok(!g.nodes.some(hit) && !g.labels.some(hit), id);
    assert.ok(!hit(g.groups[0]) || inside(box, g.groups[0]), `the note on ${id} sits across a border`);
  }
});

test('a note with no room is left off with a warning, not a refusal', async () => {
  const m = pair('Birch Limited');
  m.callouts = [...Array(40)].map((_, i) => ({ target: 'b', text: `Note number ${i} on the same small company` }));
  const g = await computeLayout(m, theme, {});
  assert.ok(g.diagnostics.findings.some((f) => f.code === 'callout-cannot-be-placed' && f.severity === 'warn'));
  assert.deepEqual(errors(g, m).filter((f) => !/^R5\.1/.test(f.code)), []);
});
