// Percentages: beside the vertical stroke that enters the owned company, clear of every
// line, card and heading. Nothing is masked, so no line is ever broken by a label.
import { measure } from '../metrics.mjs';
import { labelTextFor } from './percent.mjs';
import { strokes } from './route.mjs';

export const hits = (a, b, m = 0) => a.x < b.x + b.w + m && a.x + a.w > b.x - m && a.y < b.y + b.h + m && a.y + a.h > b.y - m;
const asRect = (s) => ({ x: Math.min(s.x1, s.x2) - 0.4, y: Math.min(s.y1, s.y2) - 0.4, w: Math.abs(s.x2 - s.x1) + 0.8, h: Math.abs(s.y2 - s.y1) + 0.8 });

/** `skip` holds the companies whose percentage is a chip on the card instead. */
export function placeLabels({ st, theme, raw, texts, fontSize, nodes, drops, buses, ceiling, headings, borders, groups, skip }) {
  const policy = raw.diagram?.label_policy || 'grey-100', dual = !!raw.diagram?.dual_pct;
  const lines = [...strokes(buses), ...borders].map(asRect);
  const solid = [...[...nodes.values()].map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h })), ...headings];
  const off = theme.label.offset_x;
  const byKey = new Map();
  for (const l of st.links) {
    const said = labelTextFor(l.hold, policy, dual);
    if (!said || skip?.has(l.child)) continue;
    const d = drops.get(l.id);
    if (!d) continue;
    const key = d.key ?? `${l.parent}|leg`;
    const text = texts?.get(l.id) ?? said.text;
    if (d.key === null) { const first = [...byKey.values()].find((v) => v.d.leg && v.l.parent === l.parent); if (first) first.edges.push(l.id); continue; }
    if (byKey.has(key)) { byKey.get(key).edges.push(l.id); continue; }
    byKey.set(key, { l, d, text, muted: said.muted, edges: [l.id] });
  }
  const labels = [];
  let unresolved = 0;
  const order = [...byKey.values()].sort((a, b) => a.d.y1 - b.d.y1 || a.d.x - b.d.x || (a.l.id < b.l.id ? -1 : 1));
  for (const { l, d, text, muted, edges } of order) {
    const top = d.leg ? d.y0 : Math.max(d.y0, ceiling(l.child)), end = d.y1;
    // Between lines that enter a card close together, slightly smaller type may be needed.
    let best = null;
    for (const [size, gap] of [[fontSize, off], [fontSize * 0.86, 1.6]]) {
      const w = measure(text, size) + 1, h = size * 1.22;
      const middle = (top + end) / 2 - h / 2;
      const nearCard = d.leg ? d.y0 + 2.5 : end - h - 2.5;
      const heights = d.leg ? [Math.min(nearCard, middle), middle, end - h - 1] : [end - top > 40 && d.port?.n === 1 ? middle : Math.max(middle, nearCard - 4), nearCard, middle, top + 1.5, middle - 6];
      const lefts = d.port?.side === 'left' && !d.leg ? [d.x - gap - w, d.x + gap] : [d.x + gap, d.x - gap - w];
      for (const x of lefts) {
        for (const y of heights) {
          const box = { x, y, w, h };
          const bad = 4 * solid.filter((r) => hits(box, r, 0.5)).length + 4 * labels.filter((r) => hits(box, r, 0.5)).length
            + lines.filter((r) => hits(box, r)).length;
          if (!best || bad < best.bad) best = { ...box, bad, size };
          if (!bad) break;
        }
        if (!best.bad) break;
      }
      if (!best.bad) break;
    }
    if (best.bad) unresolved++;
    // Only a label that could not be kept clear of a line gets a plate behind it, in
    // the colour of whatever it stands on.
    const behind = groups.filter((g) => hits(best, g)).sort((a, b) => b.depth - a.depth)[0];
    labels.push({
      id: `lab:${l.id}`, edge: l.id, ...(edges.length > 1 ? { edges } : {}), text, font_size: best.size,
      colour: muted ? theme.colour.ink_soft : theme.colour.ink,
      knockout: best.bad ? behind?.style.fill ?? theme.colour.canvas : 'none', muted,
      x: best.x, y: best.y, w: best.w, h: best.h, anchor: { x: d.x, y: best.y + best.h / 2 },
    });
  }
  labels.sort((a, b) => (a.id < b.id ? -1 : 1));
  return { labels, unresolved };
}

/** Percentages as chips on the owned company's card. A chip that fits nowhere is
 * reported in `failed`, and the caller puts that percentage back on its line. */
export function placeChips({ plan, theme, nodes, cards, buses, labels, fontSize }) {
  const chips = new Map(), failed = [];
  const taken = [...labels, ...strokes(buses).map(asRect)];
  const topY = Math.min(...[...nodes.values()].map((n) => n.y));
  const round = (v) => Math.round(v * 1000) / 1000;
  for (const [id, chip] of plan.chips) {
    const n = nodes.get(id), c = cards.get(id);
    if (!n) continue;
    const w = round(measure(chip.text, fontSize, true) + 2 * theme.label.pad_x + 3), h = round(fontSize * 1.22 + 2 * theme.label.pad_y);
    const textW = Math.max(...c.lines.map((t) => measure(t, c.size)));
    const name = { x: n.x + n.w / 2 - textW / 2, y: n.y + (n.h - c.textH) / 2, w: textW, h: c.textH };
    // Half over the edge, or further out where the name needs the room.
    const edges = [[n.y - h * 0.5, n.y - h * 0.7, n.y - h * 0.85], [n.y + n.h - h * 0.5, n.y + n.h - h * 0.3, n.y + n.h - h * 0.15]];
    if (n.y <= topY) edges.reverse();
    const spot = w > n.w - 8 ? undefined : edges.flat().flatMap((y) => [n.x + n.w - w - 4, n.x + 4].map((x) => ({ x: round(x), y: round(y), w, h })))
      .find((b) => !hits(b, name, 1) && !taken.some((t) => hits(b, t)));
    if (!spot) { failed.push(id); continue; }
    taken.push(spot);
    chips.set(id, [{ text: chip.text, ...spot, font_size: fontSize, colour: chip.muted ? theme.colour.ink_soft : theme.colour.ink,
      fill: theme.colour.knockout, kind: 'pct', edge: chip.edge, muted: chip.muted }]);
  }
  return { chips, failed };
}
