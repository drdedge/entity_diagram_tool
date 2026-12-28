// The spacing rules, in one table. Everything drawn is put in one inventory of boxes,
// each with a kind, and every pair of kinds that must not meet has one row in RULES.
// A new kind of mark needs an entry in `inventory` and rows here, and nothing else:
// the checks, the audit and the tests all read this table.
import { strokes } from './route.mjs';
import { measure } from '../metrics.mjs';

/** Height of everything written on a card. */
export const textHeight = (T) => T.line_height * (T.lines.length * T.font_size + (T.small ?? []).reduce((a, s) => a + s.font_size, 0));

const rect = (x1, y1, x2, y2) => ({ x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x1 - x2), h: Math.abs(y1 - y2) });
const flat = (b) => b.w >= b.h;

/** Shortest distance between two boxes; negative when they overlap, by how deeply. */
export function distance(a, b) {
  const dx = Math.max(a.x - b.x - b.w, b.x - a.x - a.w), dy = Math.max(a.y - b.y - b.h, b.y - a.y - a.h);
  if (dx > 0 && dy > 0) return Math.sqrt(dx * dx + dy * dy);
  return Math.max(dx, dy);
}

/** How far apart two parallel strokes run, or Infinity if they never run side by side. */
export function alongside(a, b, least = 3) {
  if (flat(a) !== flat(b)) return Infinity;
  const [p, l, q] = flat(a) ? ['x', 'w', 'y'] : ['y', 'h', 'x'];
  const shared = Math.min(a[p] + a[l], b[p] + b[l]) - Math.max(a[p], b[p]);
  return shared > least ? Math.abs(a[q] - b[q]) : Infinity;
}

/** Everything drawn on the chart, as { kind, id, box, ...what it belongs to }. */
export function inventory(geo) {
  const out = [];
  const add = (kind, id, box, more = {}) => out.push({ kind, id, box: { x: box.x, y: box.y, w: box.w, h: box.h }, ...more });
  for (const n of geo.nodes) {
    add('card', n.id, n, { of: [n.id] });
    const T = n.text, words = textHeight(T);
    const wide = Math.max(...T.lines.map((l) => measure(l, T.font_size)));
    add('name', n.id, { x: n.x + (n.w - wide) / 2, y: n.y + (n.h - words) / 2, w: wide, h: words }, { of: [n.id] });
    for (const b of n.badges || []) add('chip', n.id, b, { of: [n.id] });
  }
  for (const s of strokes(geo.buses)) {
    add('line', s.id, rect(s.x1, s.y1, s.x2, s.y2), { bus: s.bus, ends: s.nodes, of: [...(s.bus.owners ?? [s.bus.parent]), ...s.bus.children] });
  }
  for (const l of geo.labels) add('percent', l.edge, l, { text: l.text, of: l.edge.split('->') });
  for (const g of geo.groups) {
    const of = g.members;
    for (const [x1, y1, x2, y2] of [[g.x, g.y, g.x + g.w, g.y], [g.x, g.y + g.h, g.x + g.w, g.y + g.h], [g.x, g.y, g.x, g.y + g.h], [g.x + g.w, g.y, g.x + g.w, g.y + g.h]]) add('border', g.id, rect(x1, y1, x2, y2), { of, text: g.label });
    add('heading', g.id, g.label_box, { of, text: g.label });
  }
  for (const o of geo.overlays) {
    o.points.forEach((p, i) => { const q = o.points[(i + 1) % o.points.length]; add('outline', o.id, rect(p.x, p.y, q.x, q.y), { of: o.members, text: o.label }); });
    if (o.label_box) add('tag', o.id, o.label_box, { of: o.members, text: o.label });
  }
  for (const b of geo.braces) {
    add('bracket', b.id, { x: b.side === 'right' ? b.x : b.x - b.depth, y: b.y0, w: b.depth, h: b.y1 - b.y0 }, { of: b.members, text: b.label });
    add('bracketText', b.id, b.label_box, { of: b.members, text: b.label });
  }
  for (const r of geo.rules || []) {
    add('divider', r.id, rect(r.x0, r.y, r.x1, r.y), { of: [], text: r.label });
    add('dividerText', r.id, r.label_box, { of: [], text: r.label });
  }
  for (const c of geo.callouts || []) {
    add('note', c.id, c.box, { of: [c.target], text: c.lines.join(' ') });
    c.leader.slice(1).forEach((p, i) => add('leader', c.id, rect(p.x, p.y, c.leader[i].x, c.leader[i].y), { of: [c.target] }));
  }
  for (const l of geo.links || []) {
    l.points.slice(1).forEach((p, i) => add('link', l.id, rect(p.x, p.y, l.points[i].x, l.points[i].y), { of: [l.from, l.to], text: l.type }));
    if (l.label_box) add('linkText', l.id, l.label_box, { of: [l.from, l.to], text: l.label_box.text });
  }
  return out;
}

const own = (a, b) => a.id === b.id;
const attached = (a, b) => a.of.includes(b.id) || b.of.includes(a.id);

/**
 * One row per pair: [kind, kind, { touch, near, along, except }], in points.
 *   touch  closer than this is an error: something is hidden or misread
 *   near   closer than this is a warning: it looks cramped
 *   along  the same two limits for strokes that run side by side
 *   except pairs that are meant to meet
 *   code   set where touching misleads the reader, so the chart is refused; the rest
 *          are reported as warnings
 */
export const RULES = [
  ['card', 'card', { code: 'R2.8', touch: 0, near: 8 }],
  ['chip', 'card', { code: 'R6.3', touch: 0, near: 1, except: own }],
  ['chip', 'name', { code: 'R6.3', touch: 0, near: 0.9 }],
  ['chip', 'outline', { touch: -1, near: 0.5 }],
  ['chip', 'chip', { touch: 0, near: 2 }],
  ['chip', 'line', { touch: 0, near: 1 }],
  ['line', 'card', { code: 'R1.3', touch: 0, near: 4, except: (l, c) => l.of.includes(c.id) }],
  ['line', 'line', { code: 'R1.6a', along: [1.5, 5], except: (a, b) => a.bus === b.bus || (a.bus.parent === b.bus.parent && a.bus.kind !== 'secondary' && b.bus.kind !== 'secondary') }],

  ['percent', 'card', { code: 'R6.3', touch: 0, near: 1 }],
  ['percent', 'percent', { code: 'R6.3', touch: 0, near: 2 }],
  ['percent', 'line', { code: 'R1.4', touch: 0, near: 1 }],
  ['percent', 'chip', { code: 'R6.3', touch: 0, near: 1 }],
  ['percent', 'border', { touch: -1, near: 0.5 }],
  ['percent', 'outline', { touch: -1, near: 0.5 }],

  ['border', 'card', { code: 'R7.1', touch: 0, near: 4 }],
  ['border', 'border', { along: [1.5, 5], except: own }],
  ['border', 'line', { along: [1.5, 4] }],
  ['heading', 'card', { code: 'R7.1', touch: 0, near: 2 }],
  ['heading', 'line', { touch: 0, near: 1 }],
  ['heading', 'percent', { code: 'R6.3', touch: 0, near: 2 }],
  ['heading', 'heading', { touch: 0, near: 2 }],
  ['heading', 'border', { touch: 0, near: 1, except: own }],

  ['outline', 'card', { code: 'R7.3', touch: 0, near: 2 }],
  ['outline', 'line', { code: 'R7.3', along: [2, 3.5] }],
  ['outline', 'border', { along: [1.5, 3] }],
  ['outline', 'outline', { code: 'R7.3', along: [1.5, 3], except: own }],
  ['outline', 'heading', { touch: 0, near: 1 }],
  ['tag', 'card', { code: 'R7.3', touch: 0, near: 1 }],
  ['tag', 'line', { touch: 0, near: 0.5 }],
  ['tag', 'percent', { touch: 0, near: 2 }],
  ['tag', 'chip', { touch: 0, near: 1 }],
  ['tag', 'heading', { touch: 0, near: 2 }],
  ['tag', 'tag', { touch: 0, near: 2, except: own }],
  ['tag', 'border', { touch: 0, near: 0.5 }],
  ['tag', 'outline', { touch: 0, near: 0.5, except: own }],

  ['bracket', 'card', { code: 'R7.4', touch: 0, near: 3 }],
  ['bracket', 'line', { touch: 0, near: 1 }],
  ['bracket', 'percent', { touch: 0, near: 1 }],
  ['bracket', 'bracket', { touch: 0, near: 4 }],
  ['bracketText', 'card', { code: 'R7.4', touch: 0, near: 2 }],
  ['bracketText', 'line', { touch: 0, near: 1 }],
  ['bracketText', 'percent', { touch: 0, near: 2 }],
  ['bracketText', 'border', { touch: 0, near: 1 }],
  ['bracketText', 'heading', { touch: 0, near: 2 }],
  ['bracketText', 'outline', { touch: 0, near: 0.5 }],
  ['bracketText', 'tag', { touch: 0, near: 2 }],
  ['bracketText', 'bracket', { touch: 0, near: 1, except: own }],
  ['bracketText', 'bracketText', { touch: 0, near: 2 }],

  ['divider', 'card', { touch: 0, near: 2 }],
  ['divider', 'line', { along: [1.5, 3] }],
  ['divider', 'percent', { touch: 0, near: 1 }],
  ['divider', 'heading', { touch: 0, near: 1 }],
  ['divider', 'tag', { touch: 0, near: 1 }],
  ['divider', 'border', { along: [1.5, 3] }],
  ['dividerText', 'divider', { touch: 0, near: 0.5 }],
  ['dividerText', 'card', { touch: 0, near: 1 }],
  ['dividerText', 'line', { touch: 0, near: 1 }],
  ['dividerText', 'percent', { touch: 0, near: 1 }],
  ['dividerText', 'heading', { touch: 0, near: 1 }],
  ['dividerText', 'tag', { touch: 0, near: 1 }],
  ['dividerText', 'border', { touch: 0, near: 0.5 }],
  ['dividerText', 'outline', { touch: 0, near: 0.5 }],
  ['dividerText', 'bracketText', { touch: 0, near: 1 }],
  ['dividerText', 'dividerText', { touch: 0, near: 1 }],

  ['note', 'card', { code: 'R7.5', touch: 0, near: 2 }],
  ['note', 'line', { touch: 0, near: 1 }],
  ['note', 'percent', { code: 'R7.5', touch: 0, near: 1 }],
  ['note', 'chip', { touch: 0, near: 1 }],
  ['note', 'border', { touch: 0, near: 2 }],
  ['note', 'heading', { touch: 0, near: 1 }],
  ['note', 'outline', { touch: 0, near: 1 }],
  ['note', 'tag', { touch: 0, near: 1 }],
  ['note', 'bracket', { touch: 0, near: 1 }],
  ['note', 'bracketText', { touch: 0, near: 1 }],
  ['note', 'divider', { touch: 0, near: 1 }],
  ['note', 'dividerText', { touch: 0, near: 1 }],
  ['note', 'note', { touch: 0, near: 3, except: own }],
  ['leader', 'card', { touch: 0, near: 1, except: attached }],
  ['leader', 'line', { along: [1.5, 2.5] }],
  ['leader', 'percent', { touch: 0, near: 0 }],
  ['leader', 'heading', { touch: 0, near: 0 }],
  ['leader', 'tag', { touch: 0, near: 0 }],
  ['leader', 'bracketText', { touch: 0, near: 0 }],
  ['leader', 'note', { touch: 0, near: 1, except: own }],

  ['link', 'card', { code: 'R9.1', touch: 0, near: 2, except: attached }],
  ['link', 'line', { code: 'R9.1', along: [1.5, 3] }],
  ['link', 'link', { code: 'R9.1', along: [1.5, 3], except: own }],
  ['link', 'outline', { along: [1.5, 2] }],
  ['link', 'border', { along: [1.5, 2] }],
  ['link', 'divider', { along: [1.5, 2] }],
  ['link', 'leader', { along: [1.5, 2] }],
  ...['percent', 'chip', 'heading', 'tag', 'note', 'bracket', 'bracketText', 'dividerText'].map((k) => ['link', k, { code: 'R9.1', touch: 0, near: 1 }]),
  ['linkText', 'link', { code: 'R9.1', touch: 0, near: 1, except: own }],
  ['linkText', 'linkText', { code: 'R9.1', touch: 0, near: 1 }],
  ...['card', 'percent', 'chip', 'heading', 'tag', 'note', 'bracket', 'bracketText', 'dividerText'].map((k) => ['linkText', k, { code: 'R9.1', touch: 0, near: 1 }]),
  ...['line', 'border', 'outline', 'divider', 'leader'].map((k) => ['linkText', k, { touch: 0, near: 0.5 }]),
];

const EPS = 0.05, CELL = 160;

/** Which of `items` could be within `reach` of a box. Short lists are simply gone through;
 * long ones are sorted into squares first, or a chart of thousands would take minutes. */
function finder(items, reach) {
  if (items.length < 80) { const all = items.map((_, i) => i); return () => all; }
  const squares = new Map();
  const over = function* (b, m) {
    for (let x = Math.floor((b.x - m) / CELL); x <= Math.floor((b.x + b.w + m) / CELL); x++) for (let y = Math.floor((b.y - m) / CELL); y <= Math.floor((b.y + b.h + m) / CELL); y++) yield `${x},${y}`;
  };
  items.forEach((it, i) => { for (const k of over(it.box, 0)) { if (!squares.has(k)) squares.set(k, []); squares.get(k).push(i); } });
  return (box) => { const out = new Set(); for (const k of over(box, reach)) for (const i of squares.get(k) ?? []) out.add(i); return [...out].sort((a, b) => a - b); };
}

/** Every breach in a finished drawing: { rule, level: 'touch' | 'near', a, b, gap }. */
export function clashes(geo, items = inventory(geo)) {
  const by = new Map();
  for (const i of items) { if (!by.has(i.kind)) by.set(i.kind, []); by.get(i.kind).push(i); }
  const out = [];
  for (const [ka, kb, r] of RULES) {
    const A = by.get(ka) ?? [], B = by.get(kb) ?? [];
    const [touch, near] = r.along ?? [r.touch, r.near];
    const nearby = finder(B, near);
    A.forEach((a, i) => {
      for (const j of nearby(a.box)) {
        if (ka === kb && j <= i) continue;
        const b = B[j];
        const gap = r.along ? alongside(a.box, b.box) : distance(a.box, b.box);
        if (gap >= near - EPS || r.except?.(a, b)) continue;
        out.push({ rule: `${ka}/${kb}`, code: r.code, along: !!r.along, level: gap < touch - EPS ? 'touch' : 'near', a, b, gap });
      }
    });
  }
  return out;
}

/** The box round everything drawn. */
export function extent(items) {
  const x0 = Math.min(...items.map((i) => i.box.x)), y0 = Math.min(...items.map((i) => i.box.y));
  return { x: x0, y: y0, w: Math.max(...items.map((i) => i.box.x + i.box.w)) - x0, h: Math.max(...items.map((i) => i.box.y + i.box.h)) - y0 };
}
