// Callouts: a short note in a box, joined to a company by a thin leader. The note stands
// as close to its company as the drawing allows: beside it if it can, else above or
// below, else out in the margin.
import { wrap } from '../metrics.mjs';
import { hits } from './labels.mjs';

export function placeCallouts({ raw, theme, nodes, groups, labels, overlays, braces, rules, lines, chips, fontSize, name }) {
  const out = [], findings = [];
  const W = theme.box.width, gap = theme.brace.gap, stub = theme.bus.min_segment;
  const cards = [...nodes.values()];
  const words = [...labels, ...chips, ...groups.map((g) => g.label_box), ...overlays.flatMap((o) => o.label_box ?? []), ...rules.map((r) => r.label_box),
    ...braces.flatMap((b) => [b.label_box, { x: b.side === 'right' ? b.x : b.x - b.depth, y: b.y0, w: b.depth, h: b.y1 - b.y0 }])];
  const asRect = (l) => ({ x: Math.min(l.x1, l.x2), y: Math.min(l.y1, l.y2), w: Math.abs(l.x1 - l.x2), h: Math.abs(l.y1 - l.y2) });
  // A leader may cross a perimeter or a boundary line, but a note may not sit on one.
  const connectors = lines.map(asRect);
  const ink = [...connectors, ...rules.map((r) => asRect({ x1: r.x0, x2: r.x1, y1: r.y, y2: r.y })),
    ...overlays.flatMap((o) => o.points.map((p, i) => { const q = o.points[(i + 1) % o.points.length]; return asRect({ x1: p.x, y1: p.y, x2: q.x, y2: q.y }); }))];
  const marks = [...words, ...ink], barred = [...words, ...connectors];
  const within = (a, b) => a.x > b.x + 4 && a.y > b.y + 4 && a.x + a.w < b.x + b.w - 4 && a.y + a.h < b.y + b.h - 4;
  const outer = [...cards, ...groups, ...overlays.flatMap((o) => o.label_box ?? []), ...braces.map((b) => b.label_box)];
  const left = Math.min(...outer.map((r) => r.x)), right = Math.max(...outer.map((r) => r.x + r.w));
  const style = { fill: theme.colour.knockout, stroke: theme.colour.ink_soft, stroke_width: theme.bus.stroke_width, dash: 'none', radius: theme.box.radius, colour: theme.colour.ink };
  // Finer than an ownership line, with a dot where it meets the company.
  const thread = { stroke: theme.colour.ink_soft, stroke_width: 0.5, dash: 'none', dot: 1.4 };
  const count = new Map();
  for (const c of raw.callouts || []) {
    const t = nodes.get(c.target);
    if (!t) continue;
    const k = (count.get(c.target) || 0) + 1;
    count.set(c.target, k);
    const id = k > 1 ? `callout:${c.target}#${k}` : `callout:${c.target}`;
    const said = wrap(c.text, W - 2 * theme.box.padding_x, fontSize);
    const h = Math.ceil((said.length * fontSize * theme.type.line_height + 2 * theme.box.padding_y) / 4) * 4;
    const explicit = c.side === 'left' || c.side === 'right';
    const first = explicit ? c.side : t.x - left < right - t.x - t.w ? 'left' : 'right';
    const sides = [first, first === 'left' ? 'right' : 'left'];

    /** `inside`: the note may stand in a container its company belongs to.
     * `cross`: its leader may cross ownership lines. */
    const attempt = (side, box, path, { inside, cross }) => {
      const legs = path.slice(1).map((p, i) => ({ x: Math.min(p.x, path[i].x) - 0.4, y: Math.min(p.y, path[i].y) - 0.4, w: Math.abs(p.x - path[i].x) + 0.8, h: Math.abs(p.y - path[i].y) + 0.8 }));
      if (cards.some((r) => hits(box, r, 2)) || marks.some((r) => hits(box, r, 1.2))) return null;
      if (groups.some((g) => hits(box, g, 5) && !(inside && g.members.includes(c.target) && within(box, g)))) return null;
      if (out.some((o) => hits(box, o.box, 4) || o.legs.some((l) => hits(box, l)))) return null;
      if (legs.some((s) => cards.some((r) => r !== t && hits(s, r)) || (cross ? words : barred).some((r) => hits(s, r, -0.2))
        || connectors.some((r) => (s.w > s.h) === (r.w > r.h) && hits(s, r, 2.5))
        || out.some((o) => hits(s, o.box) || o.legs.some((l) => hits(s, l, 2))))) return null;
      const reach = path.slice(1).reduce((a, p, i) => a + Math.abs(p.x - path[i].x) + Math.abs(p.y - path[i].y), 0);
      const crossed = cross ? legs.reduce((a, s) => a + connectors.filter((r) => hits(s, r, -0.2)).length, 0) : 0;
      return { side, box, legs, leader: path, price: 40 * crossed + reach };
    };
    const mid = Math.round((t.y + t.h / 2) / 2) * 2;
    const levels = [0, -8, 8, -16, 16].map((dy) => mid + dy).filter((y) => y >= t.y + 3 && y <= t.y + t.h - 3);
    const edge = (side) => (side === 'right' ? t.x + t.w : t.x);

    const beside = function* (rule) {
      for (const side of sides) {
        const from = edge(side), dir = side === 'right' ? 1 : -1;
        const boxAt = (d) => (side === 'right' ? from + d : from - d - W);
        const far = Math.max(side === 'right' ? right + gap - from : from - left + gap, stub + gap);
        const reach = [far];
        for (let d = stub + gap; d < far; d += 12) reach.push(d);
        // Once a card or a line is in the way of a leader, it is in the way of every longer one.
        const open = new Set(levels);
        for (const d of reach.sort((p, q) => p - q)) {
          if (!open.size) break;
          for (const y of levels) {
            if (!open.has(y)) continue;
            const way = { x: dir > 0 ? from - 0.4 : from - d - 0.4, y: y - 0.4, w: d + 0.8, h: 0.8 };
            if (cards.some((r) => r !== t && hits(way, r)) || (!rule.cross && connectors.some((r) => hits(way, r, -0.2)))) { open.delete(y); continue; }
            // The box may slide along its leader, so that notes on neighbours stack.
            for (const slide of [0, -0.4, 0.4]) {
              yield attempt(side, { x: boxAt(d), y: Math.round((y - h / 2 + slide * h) / 2) * 2, w: W, h }, [{ x: from, y }, { x: from + dir * d, y }], rule);
            }
          }
        }
      }
    };
    const aboveOrBelow = function* (rule) {
      for (const d of [gap + stub, 2 * gap + stub, 3 * gap + stub]) {
        for (const side of sides) {
          const x = Math.round(t.x + t.w * (side === 'right' ? 0.8 : 0.2));
          for (const up of [true, false]) {
            const from = up ? t.y : t.y + t.h, to = up ? from - d : from + d;
            for (const lean of [0.12, 0.5, 0.88]) {
              yield attempt(side, { x: x - (side === 'right' ? lean : 1 - lean) * W, y: up ? to - h : to, w: W, h }, [{ x, y: from }, { x, y: to }], rule);
            }
          }
        }
      }
    };
    // Out into the margin, then one step up or down to a free spot.
    const margin = function* (rule) {
      for (const side of sides) {
        const from = edge(side), dir = side === 'right' ? 1 : -1;
        const to = side === 'right' ? Math.max(right, from + stub) + 2 * gap : Math.min(left, from - stub) - 2 * gap;
        for (const y of levels) {
          for (const jog of [1, -1, 2, -2, 3, -3]) {
            const turn = to - dir * (gap + Math.abs(jog) * 2), by = y + jog * (h + 8);
            yield attempt(side, { x: side === 'right' ? to : to - W, y: by - h / 2, w: W, h }, [{ x: from, y }, { x: turn, y }, { x: turn, y: by }, { x: to, y: by }], rule);
          }
        }
      }
    };
    // From a card with neighbours on both sides: between the rows, and out into the margin.
    const between = function* (rule) {
      for (const up of [false, true]) {
        for (const off of [5, 8, 12]) {
          for (const side of sides) {
            const x = Math.round(t.x + t.w * (side === 'right' ? 0.85 : 0.15)), y = up ? t.y - off : t.y + t.h + off;
            const to = side === 'right' ? right + gap : left - gap;
            for (const slide of [0, -0.4, 0.4]) {
              yield attempt(side, { x: side === 'right' ? to : to - W, y: y - h / 2 + slide * h, w: W, h }, [{ x, y: up ? t.y : t.y + t.h }, { x, y }, { x: to, y }], rule);
            }
          }
        }
      }
    };
    // Close by and clear of every line if possible; otherwise the way that crosses the
    // fewest ownership lines over the shortest distance.
    const clear = function* () {
      yield* beside({ inside: true });
      yield* aboveOrBelow({ inside: true });
      yield* margin({});
    };
    const crossing = function* () {
      yield* beside({ inside: true, cross: true });
      yield* aboveOrBelow({ inside: true, cross: true });
      yield* margin({ cross: true });
      yield* between({ cross: true });
    };
    let chosen = null;
    for (const found of clear()) if (found) { chosen = found; break; }
    if (!chosen || chosen.price > 160) for (const found of crossing()) if (found && (!chosen || found.price < chosen.price)) chosen = found;
    if (!chosen) {
      findings.push({ code: 'callout-cannot-be-placed', severity: 'warn', subject: id,
        message: `There is no clear space near ${name(c.target)} for the note “${String(c.text).slice(0, 40)}”, so it is left off the chart. Use a footnote instead.` });
      continue;
    }
    if (explicit && chosen.side !== c.side) {
      findings.push({ code: 'callout-side-overridden', severity: 'warn', subject: id,
        message: `There is no clear space on the ${c.side} of ${name(c.target)} for its note, so the note is on the ${chosen.side}.` });
    }
    out.push({ id, target: c.target, ...chosen, lines: said, font_size: fontSize, line_height: theme.type.line_height,
      text_x: chosen.box.x + theme.box.padding_x, text_top: chosen.box.y + (h - said.length * fontSize * theme.type.line_height) / 2, style, leader_style: thread });
  }
  return { callouts: out.map(({ legs, price, ...c }) => c), findings };
}
