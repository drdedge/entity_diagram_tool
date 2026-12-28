// Measures how well charts are laid out, over the fixtures, the samples and a few
// hundred generated structures.   node test/audit.mjs [count] [--from seed] [--json file]
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { computeLayout } from '../src/core/layout.mjs';
import { runAssertions } from '../src/core/assertions.mjs';
import { loadTheme } from '../src/core/theme.mjs';
import { inventory, clashes } from '../src/core/layout/clearance.mjs';
import { structure } from './corpus.mjs';

/** The box round everything drawn. */
function extent(items) {
  const x0 = Math.min(...items.map((i) => i.box.x)), y0 = Math.min(...items.map((i) => i.box.y));
  return { x: x0, y: y0, w: Math.max(...items.map((i) => i.box.x + i.box.w)) - x0, h: Math.max(...items.map((i) => i.box.y + i.box.h)) - y0 };
}

const theme = loadTheme('house-default@1.0');
const here = (p) => fileURLToPath(new URL(p, import.meta.url));

/** How a drawing is arranged, as numbers where lower is better. */
export function arrangement(g, m) {
  const at = new Map(g.nodes.map((n) => [n.id, n])), mid = (n) => n.x + n.w / 2, k = g.canvas.transform.scale;
  let off = 0, uneven = 0, bends = 0;
  for (const b of g.buses) {
    if (b.kind !== 'comb' || b.row) continue;
    const kids = b.children.filter((c) => !(b.outside || []).includes(c)).map((c) => at.get(c)).sort((p, q) => p.x - q.x), p = at.get(b.parent);
    if (!p || !kids.length) continue;
    if (Math.abs(mid(p) - (mid(kids[0]) + mid(kids.at(-1))) / 2) > 8 && !kids.some((c) => Math.abs(mid(c) - mid(p)) < 1)) off++;
    const gaps = kids.slice(1).map((c, i) => c.x - kids[i].x - kids[i].w);
    if (gaps.length > 1 && Math.max(...gaps) > 3 * Math.min(...gaps) + 24) uneven++;
  }
  for (const e of g.edges) bends += Math.max(0, e.points.length - 4);
  const box = extent(inventory(g)), region = g.canvas.region;
  const place = new Map(m.entities.map((e, i) => [e.id, i]));
  let swapped = 0;
  for (const b of g.buses) { const c = b.children.map((id) => at.get(id)).sort((p, q) => p.x - q.x); c.forEach((n, i) => c.slice(i + 1).forEach((o) => { if (place.get(n.id) > place.get(o.id)) swapped++; })); }
  const sx = box.x * k + g.canvas.transform.dx, sy = box.y * k + g.canvas.transform.dy;
  return { crossings: g.crossings.length, offCentre: off, uneven, bends, swapped, rings: Math.max(0, g.overlays.length - (m.overlays || []).length),
    outside: +(sx < region.x - 0.6 || sy < region.y - 0.6 || sx + box.w * k > region.x + region.w + 0.6 || sy + box.h * k > region.y + region.h + 0.6),
    pt: g.diagnostics.compaction.rendered_font_floor, fill: g.canvas.fill_ratio };
}

export async function examine(name, m) {
  const t = performance.now(), g = await computeLayout(m, theme, {}), ms = performance.now() - t;
  const found = [...g.diagnostics.findings, ...runAssertions(g, theme, m)];
  return { name, m, g, ms, size: m.entities.length, errors: found.filter((f) => f.severity === 'error'), warnings: found.filter((f) => f.severity !== 'error'), clashes: clashes(g), arr: arrangement(g, m) };
}

export function charts(count, from = 0) {
  const out = [];
  if (from) { for (let i = from; i < from + count; i++) out.push([`gen ${i}`, structure(i)]); return out; }
  const dir = here('./fixtures/layout/draws/');
  for (const f of readdirSync(dir).sort()) out.push([f.replace('.json', ''), JSON.parse(readFileSync(dir + f, 'utf8'))]);
  for (const f of readdirSync(here('../samples/')).filter((x) => x.endsWith('.yaml')).sort()) out.push([`sample ${f}`, YAML.parse(readFileSync(here('../samples/') + f, 'utf8'))]);
  for (let i = 0; i < count; i++) out.push([`gen ${i}`, structure(i)]);
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const count = Number(process.argv[2]) || 600, arg = (k) => { const i = process.argv.indexOf(k); return i < 0 ? null : process.argv[i + 1]; };
  const all = [], rules = new Map(), codes = new Map(), sum = {};
  for (const [name, m] of charts(count, Number(arg('--from')) || 0)) all.push(await examine(name, m));
  const tally = (map, key, name) => { if (!map.has(key)) map.set(key, { n: 0, in: new Set() }); const t = map.get(key); t.n++; t.in.add(name); };
  for (const r of all) {
    for (const c of r.clashes) tally(rules, `${c.level.padEnd(5)} ${c.rule}`, r.name);
    for (const f of [...r.errors, ...r.warnings]) tally(codes, `${f.severity.padEnd(5)} ${f.code}`, r.name);
    for (const [k, v] of Object.entries(r.arr)) sum[k] = (sum[k] ?? 0) + v;
  }
  const show = (map) => [...map].sort((a, b) => (a[0] < b[0] ? 1 : -1)).sort((a, b) => b[0].startsWith('touch') - a[0].startsWith('touch') || b[1].in.size - a[1].in.size)
    .forEach(([k, v]) => console.log(`  ${k.padEnd(34)} ${String(v.n).padStart(5)} in ${String(v.in.size).padStart(4)} charts   e.g. ${[...v.in].slice(0, 4).join(', ')}`));
  const clean = all.filter((r) => !r.clashes.length && !r.errors.length).length, touching = all.filter((r) => r.clashes.some((c) => c.level === 'touch')).length;
  console.log(`${all.length} charts: ${clean} clean, ${touching} with something touching, ${all.filter((r) => r.errors.length).length} refused`);
  console.log('spacing'); show(rules); console.log('findings'); show(codes);
  const ms = all.map((r) => r.ms).sort((a, b) => a - b);
  console.log('arrangement', Object.entries(sum).map(([k, v]) => `${k} ${k === 'pt' || k === 'fill' ? (v / all.length).toFixed(2) : v}`).join('  '), ` ms median ${ms[ms.length >> 1].toFixed(1)} p95 ${ms[Math.floor(ms.length * 0.95)].toFixed(1)}`);
  if (arg('--json')) writeFileSync(arg('--json'), JSON.stringify(all.map((r) => ({ name: r.name, clashes: r.clashes.map((c) => [c.rule, c.level, c.a.id, c.b.id, +c.gap.toFixed(1)]), errors: r.errors, arr: r.arr }))));
}
