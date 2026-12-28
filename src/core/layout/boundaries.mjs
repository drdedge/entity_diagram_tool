// Everything drawn round companies rather than between them: containers, perimeters,
// braces and dividing rules, with their headings.
import { measure } from '../metrics.mjs';
import { distance } from './clearance.mjs';

export const headingHeight = (theme) => theme.type.group_label_size * 1.5 + theme.group_box.label_gap;

/**
 * How much wider a container has to be on the left for its heading to stand beside the
 * line that comes in at the top. `taken` are the stretches of its first row that are not free.
 */
export function headingSpread(theme, label, x0, x1, taken) {
  const need = measure(label, theme.type.group_label_size, true) + 4 + theme.group_box.label_inset + 4;
  const left = Math.min(...taken.map((t) => t[0])) - x0, right = x1 - Math.max(...taken.map((t) => t[1]));
  return left >= need || right >= need ? 0 : Math.min(100, Math.ceil((need - left) / 4) * 4);
}

/** Left and right edge of a container, and the levels it covers, before anything has a
 * height. `at(id)` gives a company's centre, width and level. */
export function groupSpan(g, theme, at, entry) {
  const mine = [...g.members].map((id) => ({ id, ...at(id) })), l0 = Math.min(...mine.map((m) => m.level)), l1 = Math.max(...mine.map((m) => m.level));
  let x0 = Math.min(...mine.map((m) => m.x - m.w / 2)), x1 = Math.max(...mine.map((m) => m.x + m.w / 2));
  if (g.brace) return g.side === 'left' ? { x0: x0 - braceRoom(theme, g), x1, l0, l1 } : { x0, x1: x1 + braceRoom(theme, g), l0, l1 };
  for (const n of g.nested) { const r = groupSpan(n, theme, at, entry); x0 = Math.min(x0, r.x0); x1 = Math.max(x1, r.x1); }
  x0 -= theme.group_box.padding; x1 += theme.group_box.padding;
  return { x0: x0 - headingSpread(theme, g.label, x0, x1, mine.filter((m) => m.level === l0).map((m) => entry(m.id, m.x, m.w))), x1, l0, l1 };
}

/** Levels at which containers open and close, as room needed in each corridor. */
export function borderRoom(st, arr, theme) {
  const pad = theme.group_box.padding, extra = headingHeight(theme);
  const head = new Array(arr.levels + 1).fill(0), foot = new Array(arr.levels + 1).fill(0);
  const reach = (g) => {
    const ls = [...g.members].map((m) => arr.level.get(m));
    const l0 = Math.min(...ls), l1 = Math.max(...ls);
    let up = 0, down = 0;
    for (const n of g.nested) { if (n.brace) continue; const r = reach(n); if (r.l0 === l0) up = Math.max(up, r.up); if (r.l1 === l1) down = Math.max(down, r.down); }
    return { l0, l1, up: up + pad + extra, down: down + pad };
  };
  for (const g of st.groups) {
    const r = reach(g);
    head[r.l0] = Math.max(head[r.l0], r.up);
    foot[r.l1 + 1] = Math.max(foot[r.l1 + 1], r.down);
  }
  return { head, foot };
}

export function drawGroups(st, nodes, theme, entry) {
  const pad = theme.group_box.padding, extra = headingHeight(theme), done = new Map();
  const box = (g) => {
    if (done.has(g)) return done.get(g);
    if (g.brace) {
      const rs = [...g.members].map((m) => nodes.get(m)), room = braceRoom(theme, g) - theme.group_box.padding / 2;
      const x0 = Math.min(...rs.map((r) => r.x)) - (g.side === 'left' ? room : 0), x1 = Math.max(...rs.map((r) => r.x + r.w)) + (g.side === 'left' ? 0 : room);
      return { x: x0, y: rs[0].y, w: x1 - x0, h: rs[0].h };
    }
    const rs = [...[...g.members].map((m) => nodes.get(m)), ...g.nested.map(box)];
    const x1 = Math.max(...rs.map((r) => r.x + r.w)) + pad;
    let x0 = Math.min(...rs.map((r) => r.x)) - pad;
    const mine = [...g.members].map((m) => nodes.get(m)), first = Math.min(...mine.map((r) => r.level));
    x0 -= headingSpread(theme, g.label, x0, x1, mine.filter((r) => r.level === first).map((r) => entry(r.id, r.x + r.w / 2, r.w)));
    const y0 = Math.min(...rs.map((r) => r.y)) - pad - extra, y1 = Math.max(...rs.map((r) => r.y + r.h)) + pad;
    const rung = (list) => list[Math.min(g.depth, list.length - 1)];
    const c = theme.colour.group;
    const out = { id: g.id, label: g.label, x: x0, y: y0, w: x1 - x0, h: y1 - y0, depth: g.depth, members: g.listed,
      style: { fill: rung(c.fill), stroke: rung(c.stroke), stroke_width: c.stroke_width, dash: 'none', radius: c.radius } };
    done.set(g, out);
    return out;
  };
  return st.groups.map(box).sort((a, b) => a.depth - b.depth || (a.id < b.id ? -1 : 1));
}

/** A heading sits top left inside its container, or as near to that as everything else
 * there allows. `marks` are the boxes and lines to stay clear of. */
export function headGroups(groups, marks, theme) {
  const fs = theme.type.group_label_size, h = fs * 1.5, placed = [];
  for (const g of groups) {
    const w = measure(g.label, fs, true) + 4, y = g.y + theme.group_box.label_gap;
    const left = g.x + theme.group_box.label_inset, right = Math.max(left, g.x + g.w - w - theme.group_box.label_inset);
    const near = [...marks, ...placed].filter((m) => m.y < y + h + 2 && m.y + m.h > y - 2 && m.x < g.x + g.w && m.x + m.w > g.x);
    const cost = (x) => near.reduce((c, m) => { const d = distance({ x, y, w, h }, m); return c + (d < 0 ? 100 : d < 1.9 ? 10 : 0); }, 0);
    let best = { x: left, c: cost(left) };
    for (const x of [...near.flatMap((m) => [m.x + m.w + 3, m.x - 3 - w]), right].filter((v) => v >= left && v <= right).sort((a, b) => a - b)) {
      if (!best.c) break;
      const c = cost(x);
      if (c < best.c) best = { x, c };
    }
    g.label_box = { x: best.x, y, w, h, font_size: fs };
    placed.push(g.label_box);
  }
}

/** Reduce a closed right-angled ring to its corners. */
export function cleanRing(pts) {
  let P = pts.filter((p, i, all) => { const q = all[(i + all.length - 1) % all.length]; return Math.abs(p.x - q.x) > 1e-9 || Math.abs(p.y - q.y) > 1e-9; });
  for (;;) {
    const i = P.length <= 4 ? -1 : P.findIndex((b, k) => {
      const a = P[(k + P.length - 1) % P.length], c = P[(k + 1) % P.length];
      return (Math.abs(a.x - b.x) < 1e-9 && Math.abs(b.x - c.x) < 1e-9) || (Math.abs(a.y - b.y) < 1e-9 && Math.abs(b.y - c.y) < 1e-9);
    });
    if (i < 0) return P;
    P = P.filter((_, k) => k !== i);
  }
}

export const braceRoom = (theme, grp) => theme.brace.gap + theme.brace.depth + 8 + measure(grp.label, theme.type.group_label_size);

export function drawBracesAndRules(raw, nodes, theme, groups) {
  const braces = [], rules = [], turned = [], fs = theme.type.group_label_size;
  for (const g of raw.groups || []) {
    const mem = (g.members || []).map((m) => nodes.get(m)).filter(Boolean);
    if (!mem.length) continue;
    if (g.device === 'brace') {
      const y0 = Math.min(...mem.map((n) => n.y)) - 2, y1 = Math.max(...mem.map((n) => n.y + n.h)) + 2, w = measure(g.label, fs) + 4;
      const asked = (g.side || 'right') === 'right', reach = theme.brace.depth + 4 + w;
      const free = (a, list) => list.every((o) => a >= o.x + o.w || a + reach <= o.x || y0 >= o.y + o.h || y1 <= o.y);
      const stand = (right) => {
        let x = right ? Math.max(...mem.map((n) => n.x + n.w)) + theme.brace.gap : Math.min(...mem.map((n) => n.x)) - theme.brace.gap;
        // A bracket whose words would sit on a container's edge goes just outside it
        // instead, if there is nothing in the way.
        const cuts = groups.filter((c) => { const e = right ? c.x + c.w : c.x, from = right ? x : x - reach; return e > from - 1 && e < from + reach + 1 && c.y < y1 && c.y + c.h > y0; }).map((c) => (right ? c.x + c.w : c.x));
        if (cuts.length) {
          const past = right ? Math.max(...cuts) + 5 : Math.min(...cuts) - 5;
          if (free(right ? past : past - reach, [...nodes.values(), ...groups])) x = past;
        }
        return { right, x, clear: free(right ? x : x - reach, [...nodes.values()]) };
      };
      // On the side asked for, or the other one if a company is in the way there.
      let at = stand(asked);
      if (!at.clear) { const other = stand(!asked); if (other.clear) { at = other; turned.push({ id: g.id, label: g.label, side: asked ? 'left' : 'right' }); } }
      const { right, x } = at;
      braces.push({ id: g.id, label: g.label, x, y0, y1, depth: theme.brace.depth, side: right ? 'right' : 'left', members: mem.map((n) => n.id),
        label_box: { x: right ? x + theme.brace.depth + 4 : x - theme.brace.depth - 4 - w, y: (y0 + y1) / 2 - fs * 0.75, w, h: fs * 1.5, font_size: fs, align: right ? 'left' : 'right' },
        style: { stroke: theme.colour.ink_soft, stroke_width: theme.brace.stroke_width, dash: 'none' } });
    } else if (g.device === 'rule') {
      const y = Math.round((Math.min(...mem.map((n) => n.y)) - 15) / 2) * 2, w = measure(g.label, fs, true) + 4;
      rules.push({ id: g.id, label: g.label, y, x0: 0, x1: 0, label_box: { x: 0, y: y - fs * 1.6, w, h: fs * 1.5, font_size: fs, align: 'right' },
        style: { stroke: theme.colour.ink_soft, stroke_width: 0.9, dash: '5 3' } });
    }
  }
  return { braces, rules, turned };
}
