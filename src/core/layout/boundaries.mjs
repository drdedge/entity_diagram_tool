// Everything drawn round companies rather than between them: containers, perimeters,
// braces and dividing rules, with their headings.
import { measure } from '../metrics.mjs';
import { hits } from './labels.mjs';

export const headingHeight = (theme) => theme.type.group_label_size * 1.5 + theme.group_box.label_gap;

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

export function drawGroups(st, nodes, theme) {
  const pad = theme.group_box.padding, extra = headingHeight(theme), done = new Map();
  const box = (g) => {
    if (done.has(g)) return done.get(g);
    if (g.brace) {
      const rs = [...g.members].map((m) => nodes.get(m)), room = braceRoom(theme, g) - theme.group_box.padding / 2;
      const x0 = Math.min(...rs.map((r) => r.x)) - (g.side === 'left' ? room : 0), x1 = Math.max(...rs.map((r) => r.x + r.w)) + (g.side === 'left' ? 0 : room);
      return { x: x0, y: rs[0].y, w: x1 - x0, h: rs[0].h };
    }
    const rs = [...[...g.members].map((m) => nodes.get(m)), ...g.nested.map(box)];
    const x0 = Math.min(...rs.map((r) => r.x)) - pad, x1 = Math.max(...rs.map((r) => r.x + r.w)) + pad;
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

/** A heading sits top left inside its container, or as near to that as the lines allow. */
export function headGroups(groups, lines, theme) {
  const fs = theme.type.group_label_size;
  for (const g of groups) {
    const w = measure(g.label, fs, true) + 4, y = g.y + theme.group_box.label_gap, h = fs * 1.5;
    const left = g.x + theme.group_box.label_inset, right = g.x + g.w - w - theme.group_box.label_inset;
    const tries = [left];
    for (const l of lines) if (l.x1 === l.x2 && l.x1 > g.x && l.x1 < g.x + g.w) tries.push(l.x1 + 5, l.x1 - 5 - w);
    tries.push(right);
    const clear = (x) => x >= left - 0.01 && x <= right + 0.01
      && !lines.some((l) => hits({ x, y, w, h }, { x: Math.min(l.x1, l.x2), y: Math.min(l.y1, l.y2), w: Math.abs(l.x1 - l.x2), h: Math.abs(l.y1 - l.y2) }, 1));
    const x = clear(left) ? left : tries.filter(clear).sort((a, b) => a - b)[0] ?? left;
    g.label_box = { x, y, w, h, font_size: fs };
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

/**
 * Perimeters. Members that are neighbours on a level form a band, and bands that meet
 * one to one on adjoining levels join into one stepped ring. A company that is not a
 * member is never inside: the ring splits round it instead.
 */
export function drawPerimeters({ raw, theme, nodes, tops, heights, labels, lines, groups }) {
  const inf = theme.overlay_route.inflate, all = [...nodes.values()];
  const bottom = (l) => tops[l] + heights[l];
  const inRow = (y, a, b, r, m) => Math.min(a, b) < r.x + r.w - m && Math.max(a, b) > r.x + m && y > r.y + m && y < r.y + r.h - m;
  const texts = [...labels, ...groups.map((g) => g.label_box)];
  const bars = lines.filter((l) => l.y1 === l.y2);
  const clearY = (want, lo, hi, spans) => {
    // A boundary drawn along an ownership line would hide it.
    const onBar = (y, a, b) => bars.some((l) => Math.abs(l.y1 - y) < 4 && Math.min(l.x1, l.x2) < Math.max(a, b) && Math.max(l.x1, l.x2) > Math.min(a, b));
    const blocked = (y) => spans.some(([a, b]) => onBar(y, a, b)) || spans.some(([a, b]) => texts.some((r) => inRow(y, a, b, r, -0.5)) || all.some((r) => inRow(y, a, b, r, 0.4)));
    if (want >= lo && want <= hi && !blocked(want)) return want;
    return [...bars.flatMap((l) => [l.y1 - 5, l.y1 + 5]), ...[...texts, ...all].flatMap((r) => [Math.floor(r.y - 1), Math.ceil(r.y + r.h + 1)])]
      .filter((y) => y >= lo && y <= hi && !blocked(y)).sort((a, b) => Math.abs(a - want) - Math.abs(b - want) || a - b)[0] ?? want;
  };
  const out = [];
  for (const ov of raw.overlays || []) {
    const inside = new Set(ov.members);
    const rows = new Map();
    for (const n of all) if (inside.has(n.id)) rows.set(n.level, []);
    const bands = [];
    for (const l of [...rows.keys()].sort((a, b) => a - b)) {
      let open = null;
      for (const n of all.filter((q) => q.level === l).sort((a, b) => a.x - b.x)) {
        if (!inside.has(n.id)) { open = null; continue; }
        if (!open) { open = { l, ids: [], x0: n.x - inf, y0: Math.min(tops[l], n.y) - inf, y1: Math.max(bottom(l), n.y + n.h) + inf }; bands.push(open); rows.get(l).push(open); }
        open.ids.push(n.id); open.x1 = n.x + n.w + inf;
      }
    }
    const over = (a, b) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > 16;
    const joined = new Set();
    for (const b of bands) {
      const under = (rows.get(b.l + 1) || []).filter((o) => over(b, o));
      if (under.length === 1 && rows.get(b.l).filter((o) => over(under[0], o)).length === 1) { b.next = under[0]; joined.add(under[0]); }
    }
    const rings = bands.filter((b) => !joined.has(b)).map((b) => { const r = []; for (let c = b; c; c = c.next) r.push(c); return r; });
    const st = theme.colour.overlay[ov.style || 'dashed-accent'] || theme.colour.overlay['dashed-accent'];
    rings.forEach((ring, i) => {
      const a = ring[0], z = ring[ring.length - 1];
      a.y0 = clearY(a.y0, a.l ? bottom(a.l - 1) + 0.5 : a.y0 - 2 * inf, tops[a.l] - inf / 2, [[a.x0, a.x1]]);
      z.y1 = clearY(z.y1, bottom(z.l) + inf / 2, z.l + 1 < tops.length ? tops[z.l + 1] - 0.5 : z.y1 + 2 * inf, [[z.x0, z.x1]]);
      for (let k = 1; k < ring.length; k++) {
        const p = ring[k - 1], q = ring[k];
        p.y1 = q.y0 = clearY((bottom(p.l) + tops[q.l]) / 2, bottom(p.l) + 0.5, tops[q.l] - 0.5, [[p.x1, q.x1], [p.x0, q.x0]]);
      }
      const pts = [];
      ring.forEach((b) => pts.push({ x: b.x1, y: b.y0 }, { x: b.x1, y: b.y1 }));
      ring.slice().reverse().forEach((b) => pts.push({ x: b.x0, y: b.y1 }, { x: b.x0, y: b.y0 }));
      const points = cleanRing(pts);
      const fs = theme.type.group_label_size, w = measure(ov.label, fs, true) + 2, h = fs * 1.4;
      const seats = [
        { x: a.x0, y: a.y0 - h - 1 }, { x: a.x1 - w, y: a.y0 - h - 1 }, { x: a.x1 + 5, y: a.y0 - 2 },
        { x: a.x0 - w - 5, y: a.y0 - 2 }, { x: z.x0, y: z.y1 + 1.5 }, { x: z.x1 - w, y: z.y1 + 1.5 }, { x: z.x1 + 5, y: z.y1 - h },
        { x: a.x1 + 5, y: (tops[a.l] + bottom(a.l)) / 2 - h / 2 },
      ].map((s) => ({ ...s, w, h }));
      const lineBoxes = [...lines, ...groups.flatMap((g) => [
        { x1: g.x, x2: g.x + g.w, y1: g.y, y2: g.y }, { x1: g.x, x2: g.x + g.w, y1: g.y + g.h, y2: g.y + g.h },
        { x1: g.x, x2: g.x, y1: g.y, y2: g.y + g.h }, { x1: g.x + g.w, x2: g.x + g.w, y1: g.y, y2: g.y + g.h }])]
        .map((l) => ({ x: Math.min(l.x1, l.x2), y: Math.min(l.y1, l.y2), w: Math.abs(l.x1 - l.x2), h: Math.abs(l.y1 - l.y2) }));
      const bad = (s) => 4 * all.filter((r) => hits(s, r, 1)).length + 4 * [...texts, ...out.map((o) => o.label_box)].filter((r) => hits(s, r, 1)).length
        + lineBoxes.filter((r) => hits(s, r, 0.5)).length + (s.y < tops[0] - 30 ? 1 : 0);
      let seat = seats[0], least = Infinity;
      for (const s of seats) { const b = bad(s); if (b < least) { least = b; seat = s; } if (!b) break; }
      out.push({ id: rings.length > 1 ? `${ov.id}#${i + 1}` : ov.id, label: ov.label, members: ring.flatMap((b) => b.ids), points,
        label_box: { ...seat, font_size: fs, align: 'left' },
        style: { stroke: st.stroke, stroke_width: st.stroke_width, dash: st.dash, fill: 'none' } });
    });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

export const braceRoom = (theme, grp) => theme.brace.gap + theme.brace.depth + 8 + measure(grp.label, theme.type.group_label_size);

export function drawBracesAndRules(raw, nodes, theme) {
  const braces = [], rules = [], fs = theme.type.group_label_size;
  for (const g of raw.groups || []) {
    const mem = (g.members || []).map((m) => nodes.get(m)).filter(Boolean);
    if (!mem.length) continue;
    if (g.device === 'brace') {
      const right = (g.side || 'right') === 'right';
      const y0 = Math.min(...mem.map((n) => n.y)) - 2, y1 = Math.max(...mem.map((n) => n.y + n.h)) + 2;
      const x = right ? Math.max(...mem.map((n) => n.x + n.w)) + theme.brace.gap : Math.min(...mem.map((n) => n.x)) - theme.brace.gap;
      const w = measure(g.label, fs) + 4;
      braces.push({ id: g.id, label: g.label, x, y0, y1, depth: theme.brace.depth, side: right ? 'right' : 'left', members: mem.map((n) => n.id),
        label_box: { x: right ? x + theme.brace.depth + 4 : x - theme.brace.depth - 4 - w, y: (y0 + y1) / 2 - fs * 0.75, w, h: fs * 1.5, font_size: fs, align: right ? 'left' : 'right' },
        style: { stroke: theme.colour.ink_soft, stroke_width: theme.brace.stroke_width, dash: 'none' } });
    } else if (g.device === 'rule') {
      const y = Math.round((Math.min(...mem.map((n) => n.y)) - 15) / 2) * 2, w = measure(g.label, fs, true) + 4;
      rules.push({ id: g.id, label: g.label, y, x0: 0, x1: 0, label_box: { x: 0, y: y - fs * 1.6, w, h: fs * 1.5, font_size: fs, align: 'right' },
        style: { stroke: theme.colour.ink_soft, stroke_width: 0.9, dash: '5 3' } });
    }
  }
  return { braces, rules };
}
