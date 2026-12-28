// Checks run on every finished drawing, independently of how it was made. An error
// means a reader would be misled or could not read it, and the chart is refused; a
// warning means it could look better. Messages are shown to the person making the
// chart, so they name companies and say what is wrong in plain words.
import { measure } from './metrics.mjs';
import { contrast } from './theme.mjs';
import { pctChipPlan, legibility } from './layout.mjs';
import { strokes } from './layout/route.mjs';

const EPS = 1e-6;
const boxOf = (s) => ({ x: Math.min(s.x1, s.x2), y: Math.min(s.y1, s.y2), w: Math.abs(s.x1 - s.x2), h: Math.abs(s.y1 - s.y2) });
/** Overlap of two boxes by more than `slack`; touching is not overlapping. */
const over = (a, b, slack = EPS) => a.x < b.x + b.w - slack && a.x + a.w > b.x + slack && a.y < b.y + b.h - slack && a.y + a.h > b.y + slack;
const flat = (s) => Math.abs(s.y1 - s.y2) < EPS;

/** For two parallel strokes that face each other: how far apart, and over what length. */
function facing(a, b) {
  const [p, q] = flat(a) ? ['x', 'y'] : ['y', 'x'];
  const length = Math.min(Math.max(a[`${p}1`], a[`${p}2`]), Math.max(b[`${p}1`], b[`${p}2`])) - Math.max(Math.min(a[`${p}1`], a[`${p}2`]), Math.min(b[`${p}1`], b[`${p}2`]));
  return { apart: Math.abs(a[`${q}1`] - b[`${q}1`]), length };
}

function within(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

export function runAssertions(geo, theme, model) {
  const found = new Map();
  const say = (severity) => (code, subject, message) => { const k = `${code}|${subject}|${message}`; if (!found.has(k)) found.set(k, { code, severity, subject, message }); };
  const fail = say('error'), warn = say('warn');
  const byId = new Map(geo.nodes.map((n) => [n.id, n]));
  const name = (id) => byId.get(id)?.text.full_name ?? id;
  const lines = strokes(geo.buses);
  const ownersOf = (bus) => bus.owners ?? [bus.parent];
  const lineName = (bus) => `The line below ${ownersOf(bus).map(name).join(' and ')}`;
  const holdingName = (e) => `${name(e.parent)}’s holding in ${name(e.child)}`;

  /* ---- lines ---- */
  for (const e of geo.edges) {
    for (let i = 1; i < e.points.length; i++) {
      const a = e.points[i - 1], b = e.points[i];
      if (Math.abs(a.x - b.x) > EPS && Math.abs(a.y - b.y) > EPS) fail('R1.1', e.id, `The line for ${holdingName(e)} is drawn at a slant.`);
    }
    const from = byId.get(e.parent), to = byId.get(e.child), a = e.points[0], z = e.points[e.points.length - 1];
    if (Math.abs(a.y - from.y - from.h) > 0.01 || a.x < from.x || a.x > from.x + from.w || Math.abs(z.y - to.y) > 0.01 || z.x < to.x || z.x > to.x + to.w) {
      fail('R1.7', e.id, `The line for ${holdingName(e)} does not reach both companies.`);
    }
  }
  for (const s of lines) {
    for (const n of geo.nodes) {
      if (over(boxOf(s), n, s.nodes.includes(n.id) ? 1 : 0.4)) fail('R1.3', n.id, `${lineName(s.bus)} runs through ${name(n.id)}.`);
    }
    for (const l of geo.labels) {
      if (over(boxOf(s), l, 0.05)) (l.knockout === 'none' ? fail : warn)('R1.4', l.edge, `A line runs across the percentage ${l.text} for ${name(l.edge.split('->')[1])}.`);
    }
    for (const g of geo.groups) {
      const kin = [...ownersOf(s.bus), ...s.bus.children];
      if (!kin.some((id) => g.members.includes(id)) && over(boxOf(s), g, 0.5)) warn('R1.5', g.id, `${lineName(s.bus)} passes through “${g.label}”, which it has nothing to do with.`);
    }
  }
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const a = lines[i], b = lines[j];
      if (a.bus === b.bus || flat(a) !== flat(b) || a.bus.parent === b.bus.parent) continue;
      const { apart, length } = facing(a, b);
      if (length > 0.5 && apart < 1.5) fail('R1.6a', a.bus.parent, `${lineName(a.bus)} and the line below ${ownersOf(b.bus).map(name).join(' and ')} run on top of each other, so it is not clear who owns what.`);
      else if (length > 0.5 && apart < 4) warn('R1.6b', a.bus.parent, `${lineName(a.bus)} runs very close to the line below ${ownersOf(b.bus).map(name).join(' and ')}.`);
    }
  }

  /* ---- cards ---- */
  const rows = new Map();
  for (const n of geo.nodes) {
    if (n.pinned) continue;
    const first = rows.get(n.rank * 1000 + n.row);
    if (!first) rows.set(n.rank * 1000 + n.row, n);
    else if (Math.abs(first.y - n.y) > EPS || Math.abs(first.h - n.h) > EPS) fail('R2.1', n.id, `${name(n.id)} does not line up with ${name(first.id)}.`);
  }
  for (let i = 0; i < geo.nodes.length; i++) {
    for (let j = i + 1; j < geo.nodes.length; j++) if (over(geo.nodes[i], geo.nodes[j])) fail('R2.8', geo.nodes[i].id, `${name(geo.nodes[i].id)} and ${name(geo.nodes[j].id)} overlap.`);
  }
  const bare = (s) => String(s).replace(/[\s-]+/g, '');
  for (const n of geo.nodes) {
    const T = n.text, given = (model?.entities || []).find((e) => e.id === n.id);
    if (T.lines.some((l) => measure(l, T.font_size) > n.w - 4)) fail('R4.1', n.id, `The name of ${T.full_name} is wider than its box.`);
    const tall = T.lines.length * T.font_size * T.line_height + (T.jurisdiction ? T.jurisdiction.font_size * T.line_height : 0);
    if (tall > n.h - 2) fail('R4.1', n.id, `The name of ${T.full_name} is taller than its box.`);
    const said = bare(T.lines.join(' '));
    if (given && !said.endsWith('…') && said !== bare(T.used_short ? given.short : given.name)) fail('R4.2', n.id, `The box for ${T.full_name} does not show its full name.`);
    if (contrast(T.colour, n.style.fill) < 4.5) fail('R5.2', n.id, `The name of ${T.full_name} is hard to read against the colour of its box.`);
  }

  /* ---- size in print ---- */
  const scale = geo.canvas.transform.scale, size = legibility(theme);
  const main = Math.min(...geo.nodes.map((n) => n.text.font_size)) * scale;
  const small = Math.min(...geo.nodes.flatMap((n) => [n.text.jurisdiction?.font_size ?? Infinity, ...(n.badges || []).map((b) => b.font_size)]), ...geo.labels.map((l) => l.font_size)) * scale;
  const pt = (v) => `${Math.max(1, Math.round(v * 2) / 2)}pt`;
  if (main < size.min - 0.05) fail('R5.1a', '(chart)', `Company names would print at about ${pt(main)}, which is too small to read. Split the chart or leave some companies out.`);
  else if (small < size.secondMin - 0.05) fail('R5.1b', '(chart)', `Percentages and other small print would come out at about ${pt(small)}, which is too small to read. Split the chart or leave some companies out.`);
  else if (main < size.floor - 0.05) warn('R5.1a', '(chart)', `This is a full slide: company names print at about ${pt(main)}. It is readable, but fewer companies would read better.`);
  const { bbox } = geo.diagnostics, { region } = geo.canvas;
  if (bbox.w * scale > region.w + 0.5 || bbox.h * scale > region.h + 0.5) fail('R3.1', '(chart)', 'The chart is larger than the space for it on the slide.');

  /* ---- percentages ---- */
  const plan = pctChipPlan(model || {});
  const labelled = new Map(geo.labels.flatMap((l) => (l.edges ?? [l.edge]).map((id) => [id, l])));
  for (const e of geo.edges) {
    if (e.pct === null || e.pct === undefined || (plan.policy === 'suppress-100' && e.pct === 100)) continue;
    const chip = (byId.get(e.child).badges || []).some((b) => b.kind === 'pct' && b.edge === e.id);
    if (!labelled.has(e.id) && !chip) fail('R6.5', e.id, `The percentage for ${holdingName(e)} is missing from the chart.`);
  }
  for (const [i, l] of geo.labels.entries()) {
    const who = `The percentage ${l.text} for ${name(l.edge.split('->')[1])}`;
    const e = geo.edges.find((x) => x.id === l.edge);
    const beside = lines.some((s) => s.bus.id === e?.bus && !flat(s) && Math.min(Math.abs(l.x - s.x1), Math.abs(l.x + l.w - s.x1)) < 7 && l.y + l.h > Math.min(s.y1, s.y2) && l.y < Math.max(s.y1, s.y2));
    if (!beside) fail('R6.1', l.edge, `${who} is not beside its line.`);
    for (const n of geo.nodes) if (over(l, n)) fail('R6.3', l.edge, `${who} overlaps ${name(n.id)}.`);
    for (const g of geo.groups) if (over(l, g.label_box)) fail('R6.3', l.edge, `${who} overlaps the heading “${g.label}”.`);
    for (const o of geo.labels.slice(i + 1)) if (over(l, o)) fail('R6.3', l.edge, `${who} overlaps the percentage for ${name(o.edge.split('->')[1])}.`);
  }

  /* ---- containers, perimeters, braces ---- */
  for (const g of geo.groups) {
    const nested = (id) => geo.groups.some((o) => o !== g && o.members.includes(id) && o.depth > g.depth && o.x >= g.x && o.x + o.w <= g.x + g.w && o.y >= g.y && o.y + o.h <= g.y + g.h);
    for (const n of geo.nodes) {
      const member = g.members.includes(n.id);
      const inside = n.x >= g.x - EPS && n.x + n.w <= g.x + g.w + EPS && n.y >= g.y - EPS && n.y + n.h <= g.y + g.h + EPS;
      if (member && !inside) fail('R7.1', n.id, `${name(n.id)} belongs to “${g.label}” but is drawn outside it.`);
      if (!member && over(n, g) && !nested(n.id)) fail('R7.1', n.id, `${name(n.id)} is drawn in “${g.label}” but does not belong to it. Add it to “${g.label}”, or take out the companies around it.`);
    }
    for (const o of geo.groups) {
      if (o.id <= g.id || !over(g, o)) continue;
      const holds = (a, b) => b.x >= a.x && b.y >= a.y && b.x + b.w <= a.x + a.w && b.y + b.h <= a.y + a.h;
      if (!holds(g, o) && !holds(o, g)) fail('R7.2', g.id, `“${g.label}” and “${o.label}” overlap. Put one inside the other, or take the companies they share out of one of them.`);
    }
  }
  for (const o of geo.overlays) {
    const sides = o.points.map((p, i) => { const q = o.points[(i + 1) % o.points.length]; return { x1: p.x, y1: p.y, x2: q.x, y2: q.y }; });
    if (sides.some((s) => Math.abs(s.x1 - s.x2) > EPS && !flat(s))) fail('R7.3', o.id, `The outline of “${o.label}” is drawn at a slant.`);
    for (const n of geo.nodes) {
      const inside = within({ x: n.x + n.w / 2, y: n.y + n.h / 2 }, o.points), member = o.members.includes(n.id);
      if (member && !inside) fail('R7.3', n.id, `${name(n.id)} is part of “${o.label}” but is drawn outside it.`);
      if (!member && inside) fail('R7.3', n.id, `${name(n.id)} is drawn inside “${o.label}” but is not part of it.`);
      if (sides.some((s) => over(boxOf(s), n, 0.4))) fail('R7.3', n.id, `The outline of “${o.label}” runs through ${name(n.id)}.`);
    }
    const shared = lines.find((s) => sides.some((q) => { if (flat(q) !== flat(s)) return false; const f = facing(q, s); return f.apart < 2 && f.length > 2; }));
    if (shared) fail('R7.3', o.id, `The outline of “${o.label}” is drawn along the line below ${ownersOf(shared.bus).map(name).join(' and ')}, so it looks broken.`);
    for (const l of geo.labels) if (sides.some((s) => over(boxOf(s), l, 0.3))) warn('R7.3', l.edge, `The outline of “${o.label}” runs across the percentage ${l.text}.`);
  }
  for (const b of geo.braces) {
    const arm = { x: b.side === 'right' ? b.x : b.x - b.depth, y: b.y0, w: b.depth, h: b.y1 - b.y0 };
    for (const n of geo.nodes) if (over(arm, n) || over(b.label_box, n)) fail('R7.4', n.id, `The bracket for “${b.label}” overlaps ${name(n.id)}.`);
  }
  return [...found.values()];
}
