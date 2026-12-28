// Checks run on every finished drawing, independently of how it was made. An error
// means a reader would be misled or could not read it, and the chart is refused; a
// warning means it could look better. Messages are shown to the person making the
// chart, so they name companies and say what is wrong in plain words.
import { measure } from './metrics.mjs';
import { contrast } from './theme.mjs';
import { pctChipPlan, legibility } from './layout.mjs';
import { strokes } from './layout/route.mjs';
import { linkStyle } from './layout/links.mjs';
import { clashes, textHeight } from './layout/clearance.mjs';

const EPS = 1e-6;
const boxOf = (s) => ({ x: Math.min(s.x1, s.x2), y: Math.min(s.y1, s.y2), w: Math.abs(s.x1 - s.x2), h: Math.abs(s.y1 - s.y2) });
/** Overlap of two boxes by more than `slack`; touching is not overlapping. */
const over = (a, b, slack = EPS) => a.x < b.x + b.w - slack && a.x + a.w > b.x + slack && a.y < b.y + b.h - slack && a.y + a.h > b.y + slack;
const flat = (s) => Math.abs(s.y1 - s.y2) < EPS;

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
    if (Math.abs(a.y - from.y - from.h) > 0.01 || a.x < from.x || a.x > from.x + from.w || !(to.listed ? Math.abs(z.x - to.x) < 0.01 && z.y > to.y && z.y < to.y + to.h : false) && (Math.abs(z.y - to.y) > 0.01 || z.x < to.x || z.x > to.x + to.w)) {
      fail('R1.7', e.id, `The line for ${holdingName(e)} does not reach both companies.`);
    }
  }
  for (const s of lines) {
    for (const g of geo.groups) {
      const kin = [...ownersOf(s.bus), ...s.bus.children];
      if (!kin.some((id) => g.members.includes(id)) && over(boxOf(s), g, 0.5)) warn('R1.5', g.id, `${lineName(s.bus)} passes through “${g.label}”, which it has nothing to do with.`);
    }
  }

  /* ---- spacing: the table in layout/clearance.mjs ---- */
  const called = {
    card: (i) => name(i.id), name: (i) => `the name of ${name(i.id)}`, chip: (i) => `the percentage on ${name(i.id)}`, line: (i) => `the line below ${ownersOf(i.bus).map(name).join(' and ')}`,
    percent: (i) => `the percentage ${i.text} for ${name(i.of[1])}`, border: (i) => `the edge of “${i.text}”`, heading: (i) => `the heading “${i.text}”`,
    outline: (i) => `the outline of “${i.text}”`, tag: (i) => `the name “${i.text}”`, bracket: (i) => `the bracket for “${i.text}”`, bracketText: (i) => `the words “${i.text}”`,
    divider: (i) => `the dividing line “${i.text}”`, dividerText: (i) => `the words “${i.text}”`, note: (i) => `the note on ${name(i.of[0])}`, leader: (i) => `the line from the note on ${name(i.of[0])}`,
    link: (i) => `the ${linkStyle(i.text).name.toLowerCase()} from ${name(i.of[0])} to ${name(i.of[1])}`, linkText: (i) => `the words “${i.text}”`,
  };
  const plated = new Set(geo.labels.filter((l) => l.knockout !== 'none').map((l) => l.edge));
  for (const c of clashes(geo)) {
    const a = called[c.a.kind](c.a), b = called[c.b.kind](c.b), A = a[0].toUpperCase() + a.slice(1);
    const subject = c.a.kind === 'line' ? (c.b.kind === 'card' ? c.b.id : c.a.bus.parent) : c.a.id;
    if (c.rule === 'line/line') {
      if (c.level === 'touch') fail(c.code, subject, `${A} and ${b} run on top of each other, so it is not clear who owns what.`);
      else if (c.gap < 4) warn('R1.6b', subject, `${A} runs very close to ${b}.`);
    } else if (c.level === 'touch') {
      const say = c.code && !(c.rule === 'percent/line' && plated.has(c.a.id)) ? fail : warn;
      say(c.code ?? 'R8.1', subject, c.along ? `${A} is drawn along ${b}, so it looks broken.` : ['line', 'outline', 'link'].includes(c.a.kind) ? `${A} runs through ${b}.` : `${A} overlaps ${b}.`);
    }
  }

  /* ---- cards ---- */
  const rows = new Map(), columns = geo.diagnostics.arrangement === 'columns';
  for (const n of geo.nodes) {
    if (n.pinned || n.listed) continue;
    const first = rows.get(n.rank * 1000 + n.row);
    if (!first) rows.set(n.rank * 1000 + n.row, n);
    else if (Math.abs(first.y - n.y) > EPS || (!columns && Math.abs(first.h - n.h) > EPS)) fail('R2.1', n.id, `${name(n.id)} does not line up with ${name(first.id)}.`);
  }
  const bare = (s) => String(s).replace(/[\s-]+/g, '');
  const written = new Map((model?.entities || []).map((e) => [e.id, e]));
  for (const n of geo.nodes) {
    const T = n.text, given = written.get(n.id);
    if (T.lines.some((l) => measure(l, T.font_size) > n.w - 4)) fail('R4.1', n.id, `The name of ${T.full_name} is wider than its box.`);
    if (textHeight(T) > n.h - 2) fail('R4.1', n.id, `The name of ${T.full_name} is taller than its box.`);
    const said = bare(T.lines.join(' '));
    if (given && !said.endsWith('…') && said !== bare(T.used_short ? given.short : given.name)) fail('R4.2', n.id, `The box for ${T.full_name} does not show its full name.`);
    if (contrast(T.colour, n.style.fill) < 4.5) fail('R5.2', n.id, `The name of ${T.full_name} is hard to read against the colour of its box.`);
  }

  /* ---- size in print ---- */
  const scale = geo.canvas.transform.scale, size = legibility(theme);
  const main = Math.min(...geo.nodes.map((n) => n.text.font_size)) * scale;
  const small = Math.min(...geo.nodes.flatMap((n) => [...(n.text.small ?? []), ...(n.badges || [])].map((t) => t.font_size)), ...geo.labels.map((l) => l.font_size)) * scale;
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
    const chip = (byId.get(e.child).badges || []).some((b) => b.kind === 'pct' && b.edge === e.id) || (byId.get(e.child).text.small ?? []).some((t) => t.text.startsWith('Held '));
    if (!labelled.has(e.id) && !chip) fail('R6.5', e.id, `The percentage for ${holdingName(e)} is missing from the chart.`);
  }
  const edgeOf = new Map(geo.edges.map((e) => [e.id, e])), byBus = new Map();
  for (const s of lines) byBus.set(s.bus.id, [...(byBus.get(s.bus.id) ?? []), s]);
  for (const l of geo.labels) {
    const who = `The percentage ${l.text} for ${name(l.edge.split('->')[1])}`;
    const e = edgeOf.get(l.edge);
    const beside = (byBus.get(e?.bus) ?? []).some((s) => (flat(s) ? byId.get(e.child).listed && s.y1 - l.y - l.h < 3 && s.y1 >= l.y + l.h && l.x >= s.x1 && l.x + l.w <= s.x2
      : Math.min(Math.abs(l.x - s.x1), Math.abs(l.x + l.w - s.x1)) < 7 && l.y + l.h > Math.min(s.y1, s.y2) && l.y < Math.max(s.y1, s.y2)));
    if (!beside) fail('R6.1', l.edge, `${who} is not beside its line.`);
  }

  /* ---- containers and outlines ---- */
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
    }
  }
  return [...found.values()];
}
