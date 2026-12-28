// Outlines (guarantor groups, security perimeters): one stepped ring round each set of
// neighbouring members. Rings branch where the ownership does, never take in a company
// that is not a member, and rings of different outlines keep their own distance from the
// cards so that they nest instead of lying on top of each other.
import { measure } from '../metrics.mjs';
import { distance, alongside } from './clearance.mjs';
import { outlineLooks } from '../theme.mjs';
import { cleanRing } from './boundaries.mjs';

/** How far from its cards each outline runs: the smaller of two that meet is the inner. */
export function outlineOffsets(raw, theme) {
  const list = (raw.overlays || []).map((o, i) => ({ i, set: new Set(o.members || []) })).sort((a, b) => a.set.size - b.set.size || a.i - b.i);
  const depth = new Map();
  list.forEach((o, k) => depth.set(o.i, Math.max(0, ...list.slice(0, k).filter((p) => [...p.set].some((m) => o.set.has(m))).map((p) => depth.get(p.i) + 1))));
  const most = Math.max(0, ...depth.values()), base = theme.overlay_route.inflate;
  const [first, step] = most === 0 ? [base, 0] : most === 1 ? [base - 2, 4] : [base - 3, 3.5];
  return { of: (i) => first + step * (depth.get(i) ?? 0), widest: first + step * most, most };
}

/** Room outlines need in each corridor: { over, under } the rows they close on. */
export function outlineRoom(raw, st, arr, theme) {
  const over = new Array(arr.levels + 1).fill(0), under = new Array(arr.levels + 1).fill(0);
  const { of } = outlineOffsets(raw, theme);
  (raw.overlays || []).forEach((o, i) => {
    const mine = new Set(o.members), has = Array.from({ length: arr.levels }, () => 0), all = has.slice();
    for (const id of st.ids) { all[arr.level.get(id)]++; if (mine.has(id)) has[arr.level.get(id)]++; }
    for (let k = 0; k < arr.levels; k++) {
      if (!has[k]) continue;
      const whole = (j) => j >= 0 && j < arr.levels && has[j] === all[j];
      if (!(whole(k) && whole(k - 1))) over[k] = Math.max(over[k], of(i));
      if (!(whole(k) && whole(k + 1))) under[k + 1] = Math.max(under[k + 1], of(i));
    }
  });
  return { over, under };
}

// Distances are measured hundreds of thousands of times here, so everything measured is
// first made the same plain shape: the engine reads one shape far faster than ten.
const plain = ({ x, y, w, h }) => ({ x, y, w, h });
const rectOf = (l) => ({ x: Math.min(l.x1, l.x2), y: Math.min(l.y1, l.y2), w: Math.abs(l.x1 - l.x2), h: Math.abs(l.y1 - l.y2) });
const sidesOf = (points) => points.map((p, i) => { const q = points[(i + 1) % points.length]; return rectOf({ x1: p.x, y1: p.y, x2: q.x, y2: q.y }); });
const bordersOf = (groups) => groups.flatMap((g) => [{ x: g.x, y: g.y, w: g.w, h: 0 }, { x: g.x, y: g.y + g.h, w: g.w, h: 0 }, { x: g.x, y: g.y, w: 0, h: g.h }, { x: g.x + g.w, y: g.y, w: 0, h: g.h }]);

/** The outer edge of a set of rectangles that meet edge to edge. */
function outerEdge(rects) {
  const xs = [...new Set(rects.flatMap((r) => [r.x0, r.x1]))].sort((a, b) => a - b), ys = [...new Set(rects.flatMap((r) => [r.y0, r.y1]))].sort((a, b) => a - b);
  const full = (i, j) => i >= 0 && j >= 0 && i < xs.length - 1 && j < ys.length - 1 && rects.some((r) => r.x0 <= xs[i] && r.x1 >= xs[i + 1] && r.y0 <= ys[j] && r.y1 >= ys[j + 1]);
  const next = new Map();
  const edge = (a, b, c, d) => { const k = `${a},${b}`; if (!next.has(k)) next.set(k, []); next.get(k).push([c, d]); };
  for (let i = 0; i < xs.length - 1; i++) {
    for (let j = 0; j < ys.length - 1; j++) {
      if (!full(i, j)) continue;
      if (!full(i, j - 1)) edge(i, j, i + 1, j);
      if (!full(i + 1, j)) edge(i + 1, j, i + 1, j + 1);
      if (!full(i, j + 1)) edge(i + 1, j + 1, i, j + 1);
      if (!full(i - 1, j)) edge(i, j + 1, i, j);
    }
  }
  let best = [], size = -1;
  while (next.size) {
    const [start] = next.keys(), loop = [];
    let at = start, from = null;
    do {
      const [i, j] = at.split(',').map(Number), out = next.get(at);
      // Where two corners touch, turn right, so that the ring stays in one piece.
      let pick = 0;
      if (out.length > 1 && from) { const right = [i - (j - from[1]), j + (i - from[0])]; pick = Math.max(0, out.findIndex(([a, b]) => a === right[0] && b === right[1])); }
      const [to] = out.splice(pick, 1);
      if (!out.length) next.delete(at);
      loop.push({ x: xs[i], y: ys[j] });
      from = [i, j]; at = to.join();
    } while (at !== start && next.has(at));
    const area = Math.abs(loop.reduce((a, p, i) => { const q = loop[(i + 1) % loop.length]; return a + p.x * q.y - q.x * p.y; }, 0));
    if (area > size) { size = area; best = loop; }
  }
  return cleanRing(best);
}

/** The cheapest value in lo..hi, trying every half point. */
function slide(want, lo, hi, cost) {
  let best = null;
  const tries = [Math.min(hi, Math.max(lo, want))];
  for (let v = Math.ceil(lo * 2) / 2; v <= hi + 1e-9; v += 0.5) tries.push(v);
  for (const v of tries) {
    const away = Math.abs(v - want) * 0.25;
    if (best && away >= best.c - 1e-9) continue; // a cost is never negative, so this cannot win
    const c = cost(v) + away;
    if (!best || c < best.c - 1e-9) best = { v, c };
  }
  return best.v;
}

export function drawOutlines({ raw, theme, nodes, tops, heights, texts, lines, groups }) {
  const all = [...nodes.values()], strokes = lines.map(rectOf), borders = bordersOf(groups), headings = groups.map((g) => plain(g.label_box));
  const boxes = all.map(({ x, y, w, h, id }) => ({ x, y, w, h, id })), words = texts.map(plain);
  const { of: offset } = outlineOffsets(raw, theme);
  const bottom = (l) => tops[l] + heights[l];
  const order = (raw.overlays || []).map((ov, i) => ({ ov, i, off: offset(i) })).sort((a, b) => a.off - b.off || a.i - b.i);
  const drawn = [], out = [], looks = outlineLooks(raw, theme);

  /** Price of drawing a side of an outline somewhere inside `area`. */
  const pricer = (area, mine, kin = []) => {
    const near = (list) => list.filter((r) => distance(r, area) < 7);
    const cards = near(boxes), S = near(strokes), T = near(words), H = near(headings), B = near(borders), D = near([...drawn, ...kin]);
    return (seg) => {
      let c = 0;
      for (const n of cards) { const d = distance(seg, n); if (d < 0) c += 400; else if (d < 2) c += 60; else if (!mine.has(n.id) && d < 4) c += 6; }
      for (const s of S) { const d = alongside(seg, s, 2); if (d < 2.5) c += 120; else if (d < 4) c += 40; else if (d < 7) c += 4 * (7 - d); }
      for (const t of T) if (distance(seg, t) < 0.6) c += 90;
      for (const t of H) if (distance(seg, t) < 1) c += 30;
      for (const b of B) { const d = alongside(seg, b, 2); if (d < 2) c += 80; else if (d < 3.5) c += 25; }
      for (const o of D) { const d = alongside(seg, o, 2); if (d < 2) c += 100; else if (d < 3.5) c += 30; }
      return c;
    };
  };

  for (const { ov, off, i } of order) {
    const mine = new Set(ov.members), rows = new Map(), bands = [];
    const levels = [...new Set(all.filter((n) => mine.has(n.id)).map((n) => n.level))].sort((a, b) => a - b);
    for (const l of levels) {
      let open = null;
      const list = [];
      for (const n of all.filter((q) => q.level === l).sort((a, b) => a.x - b.x)) {
        if (!mine.has(n.id)) { if (open) open.wallR = n.x; open = null; list.wall = n.x + n.w; continue; }
        if (!open) { open = { l, ids: [], in0: n.x, wallL: list.wall ?? -Infinity, wallR: Infinity, top: Math.min(tops[l], n.y), base: Math.max(bottom(l), n.y + n.h) }; bands.push(open); list.push(open); }
        open.ids.push(n.id); open.in1 = n.x + n.w;
        open.top = Math.min(open.top, n.y); open.base = Math.max(open.base, n.y + n.h);
      }
      rows.set(l, list);
    }

    // Join bands on neighbouring levels, but never into a loop: a loop would close
    // round companies that are not members. Where one is about to form, the band is
    // parted at its widest gap instead, which leaves them a way out.
    let kept, skipped, root, find;
    for (let tries = 0; ; tries++) {
      root = new Map(bands.map((b) => [b, b]));
      find = (b) => { while (root.get(b) !== b) b = root.get(b); return b; };
      const joins = [];
      for (const p of bands) for (const q of rows.get(p.l + 1) || []) { const w = Math.min(p.in1, q.in1) - Math.max(p.in0, q.in0); if (w > 0) joins.push({ p, q, w }); }
      joins.sort((x, y) => y.w - x.w || x.p.l - y.p.l || x.p.in0 - y.p.in0);
      kept = []; skipped = [];
      for (const j of joins) { const x = find(j.p), y = find(j.q); if (x === y) skipped.push(j); else { root.set(x, y); kept.push(j); } }
      if (!skipped.length || tries > 12) break;
      const parts = skipped.flatMap((j) => [j.p, j.q]).flatMap((b) => b.ids.slice(1).map((id, i) => {
        const l = nodes.get(b.ids[i]), r = nodes.get(id);
        return { b, at: i + 1, from: l.x + l.w, to: r.x, gap: r.x - l.x - l.w };
      })).sort((x, y) => y.gap - x.gap);
      if (!parts.length || parts[0].gap < 2 * off + 3) break;
      const { b, at, from, to } = parts[0], mid = (from + to) / 2, list = rows.get(b.l);
      const rest = { ...b, ids: b.ids.slice(at), in0: to, wallL: mid - 0.25 };
      Object.assign(b, { ids: b.ids.slice(0, at), in1: from, wallR: mid + 0.25 });
      bands.splice(bands.indexOf(b) + 1, 0, rest); list.splice(list.indexOf(b) + 1, 0, rest);
    }

    // The sides and the levels depend on each other a little, so both are settled twice.
    for (const pass of [0, 1]) {
      // The other parts of the same outline, once they have a place, are kept clear of too.
      const parts = (b) => (pass ? bands.filter((o) => find(o) !== find(b)).flatMap((o) => sidesOf([{ x: o.x0, y: o.y0 }, { x: o.x1, y: o.y0 }, { x: o.x1, y: o.y1 }, { x: o.x0, y: o.y1 }])) : []);
      // Left and right edges, then drop steps too small to mean anything.
      for (const b of bands) {
        const up = kept.find((j) => j.q === b), down = kept.find((j) => j.p === b);
        const y0 = pass ? b.y0 : up ? (up.p.base + b.top) / 2 : b.top - off, y1 = pass ? b.y1 : down ? (b.base + down.q.top) / 2 : b.base + off;
        const at = (x) => ({ x, y: y0, w: 0, h: y1 - y0 });
        const side = pricer({ x: b.in0 - 2 * off, y: y0, w: b.in1 - b.in0 + 4 * off, h: y1 - y0 }, mine, parts(b));
        b.fits = (x) => side(at(x)) < 40;
        b.x0 = slide(b.in0 - off, Math.max(b.in0 - off - 4, Math.min(b.wallL + 2, b.in0 - 3)), b.in0 - 3, (v) => side(at(v)));
        b.x1 = slide(b.in1 + off, b.in1 + 3, Math.min(b.in1 + off + 4, Math.max(b.wallR - 2, b.in1 + 3)), (v) => side(at(v)));
      }
      for (let round = 0; round < 3; round++) {
        for (const { p, q } of kept) {
          const x0 = Math.min(p.x0, q.x0), x1 = Math.max(p.x1, q.x1);
          if (Math.abs(p.x0 - q.x0) < 14 && x0 > p.wallL + 2 && x0 > q.wallL + 2 && p.fits(x0) && q.fits(x0)) p.x0 = q.x0 = x0;
          if (Math.abs(p.x1 - q.x1) < 14 && x1 < p.wallR - 2 && x1 < q.wallR - 2 && p.fits(x1) && q.fits(x1)) p.x1 = q.x1 = x1;
        }
      }

      // One height per corridor for bands that are joined through it.
      const steps = [];
      for (const { p, q } of kept) {
        const met = steps.filter((s) => s.l === p.l && (s.up.has(p) || s.dn.has(q)));
        const s = { l: p.l, up: new Set([p, ...met.flatMap((m) => [...m.up])]), dn: new Set([q, ...met.flatMap((m) => [...m.dn])]) };
        for (const m of met) steps.splice(steps.indexOf(m), 1);
        steps.push(s);
      }
      const exposed = (up, dn) => {
        const cuts = [...new Set([...up, ...dn].flatMap((b) => [b.x0, b.x1]))].sort((a, b) => a - b), spans = [];
        const covers = (list, a, b) => list.some((r) => r.x0 <= a && r.x1 >= b);
        for (let i = 1; i < cuts.length; i++) {
          const [a, b] = [cuts[i - 1], cuts[i]];
          if (covers([...up], a, b) === covers([...dn], a, b)) continue;
          if (spans.length && spans[spans.length - 1][1] === a) spans[spans.length - 1][1] = b; else spans.push([a, b]);
        }
        return spans;
      };
      const across = (spans, lo, hi, kin) => {
        const priced = spans.map(([a, b]) => [a, b, pricer({ x: a, y: lo, w: b - a, h: hi - lo }, mine, kin)]);
        return (y) => priced.reduce((c, [a, b, price]) => c + price({ x: a, y, w: b - a, h: 0 }), 0);
      };
      // Moving an edge makes the sides it joins longer or shorter, so they are priced with
      // it, once they have had one chance to step aside.
      const uprights = (list, lo, hi) => {
        if (!pass) return () => 0;
        const priced = list.flatMap(({ b, down }) => [b.x0, b.x1].map((x) => [x, down ? b.base : b.top, pricer({ x, y: lo, w: 0, h: hi - lo }, mine)]));
        return (y) => priced.reduce((c, [x, from, price]) => c + price({ x, y: Math.min(from, y), w: 0, h: Math.abs(y - from) }), 0);
      };
      for (const s of steps) {
        const lo = Math.max(...[...s.up].map((b) => b.base)) + 3, hi = Math.min(...[...s.dn].map((b) => b.top)) - 3;
        const near = skipped.some((j) => s.up.has(j.p) || s.dn.has(j.q)) ? off + 4 : 0;
        const edge = across(exposed(s.up, s.dn), lo, hi, parts([...s.up][0])), sides = uprights([...[...s.up].map((b) => ({ b, down: true })), ...[...s.dn].map((b) => ({ b }))], lo - 3, hi + 3);
        const y = lo + near < hi ? slide((lo + hi) / 2, lo + near, hi, (v) => edge(v) + sides(v)) : (lo + hi) / 2;
        for (const b of s.up) b.y1 = y;
        for (const b of s.dn) b.y0 = y;
      }
      for (const b of bands) {
        const lo = b.top - 3 * off - 40, hi = b.base + 3 * off + 40, edge = across([[b.x0, b.x1]], lo, hi, parts(b));
        const over = uprights([{ b }], lo, b.top), under = uprights([{ b, down: true }], b.base, hi);
        if (!kept.some((j) => j.q === b)) b.y0 = slide(b.top - off, b.l ? Math.min(bottom(b.l - 1) + 3, b.top - 3) : b.top - 3 * off, b.top - 3, (v) => edge(v) + over(v));
        if (!kept.some((j) => j.p === b)) b.y1 = slide(b.base + off, b.base + 3, b.l + 1 < tops.length ? Math.max(tops[b.l + 1] - 3, b.base + 3) : b.base + 3 * off, (v) => edge(v) + under(v));
      }
    }

    const rings = new Map();
    for (const b of bands) { const r = find(b); if (!rings.has(r)) rings.set(r, []); rings.get(r).push(b); }
    const look = looks[i];
    const list = [...rings.values()].sort((a, b) => a[0].l - b[0].l || a[0].x0 - b[0].x0);
    list.forEach((ring, k) => {
      const points = outerEdge(ring);
      drawn.push(...sidesOf(points));
      out.push({ id: list.length > 1 ? `${ov.id}#${k + 1}` : ov.id, of: ov.id, label: ov.label, members: ring.flatMap((b) => b.ids), points,
        style: { stroke: look.stroke, stroke_width: look.stroke_width, dash: look.dash, fill: 'none' } });
    });
  }
  return out;
}

/**
 * Names for the outlines, each beside its own ring and clear of everything else. An
 * outline in several parts is named on every part with a clear place for the name; the
 * others go without, since the first part and the legend already say what it is.
 */
export function nameOutlines({ outlines, theme, nodes, texts, lines, groups, top, legend }) {
  const strokes = lines.map(rectOf), borders = bordersOf(groups), named = new Set();
  const cards = [...nodes.values()].map(plain), words = texts.map(plain); // names join `words` as they are placed
  const rings = outlines.map((o) => sidesOf(o.points));
  const planned = (o, fs) => {
    const w = measure(o.label, fs, true) + 2, h = fs * 1.4, seats = [];
    const P = o.points;
    P.forEach((p, i) => {
      const q = P[(i + 1) % P.length], x0 = Math.min(p.x, q.x), x1 = Math.max(p.x, q.x), y0 = Math.min(p.y, q.y), y1 = Math.max(p.y, q.y);
      if (q.x > p.x) { // the ring runs clockwise, so this is an edge with the outside above it
        const wide = x1 - x0 >= w;
        for (const x of wide ? [x0, x1 - w, (x0 + x1 - w) / 2] : [x0, x1 - w]) seats.push([p.y * 0.05 + (x === x0 ? 0 : 2) + (wide ? 0 : 3), { x, y: p.y - h - 1 }]);
      } else if (q.x < p.x) {
        for (const x of [x0, x1 - w]) seats.push([p.y * 0.05 + 14 + (x === x0 ? 0 : 1), { x, y: p.y + 1.5 }]);
      } else {
        const right = q.y > p.y, x = right ? x0 + 5 : x0 - w - 5;
        for (let y = y0 + (y0 === P[0].y ? -2 : 2); y <= Math.max(y0, y1 - h); y += 6) seats.push([y * 0.05 + (right ? 5 : 6) + Math.min(6, (y - y0) * 0.08), { x, y }]);
      }
    });
    return { o, fs, w, h, seats };
  };
  const others = rings.flat();
  const choose = ({ w, h, seats }) => {
    /** Stops counting at `most`, past which a seat has lost anyway. */
    const cost = (s, most) => {
      let c = s.y < top - 34 ? 8 : 0;
      for (const n of cards) { const d = distance(s, n); if (d < 1) c += d < 0 ? 400 : 20; }
      if (c >= most) return c;
      for (const t of words) { const d = distance(s, t); if (d < 2) c += d < 0 ? 300 : 20; }
      for (const l of strokes) { const d = distance(s, l); if (d < 0.8) c += d < 0 ? 120 : 15; }
      for (const b of borders) { const d = distance(s, b); if (d < 0.8) c += d < 0 ? 100 : 15; }
      for (const r of others) { const d = distance(s, r); if (d < 0.8) c += d < 0 ? 100 : 15; }
      return c;
    };
    let best = null;
    for (const [like, at] of seats) {
      if (best && like >= best.c) continue;
      const s = { ...at, w, h }, c = cost(s, best ? best.c - like : Infinity) + like;
      if (!best || c < best.c - 1e-9) best = { c, s, like };
    }
    return { s: best.s, clean: best.c - best.like < 15 };
  };
  const give = ({ o, fs }, s) => { named.add(o.of); words.push(plain(s)); o.label_box = { ...s, font_size: fs, align: 'left' }; };
  const size = theme.type.group_label_size;
  for (const fs of [size, size * 0.86]) {
    for (const o of outlines) {
      if (o.label_box || (fs !== size && named.has(o.of))) continue;
      const p = planned(o, fs), got = choose(p);
      if (got.clean) give(p, got.s);
    }
  }
  for (const o of outlines) if (!named.has(o.of) && !legend.has(o.label)) { const p = planned(o, size); give(p, choose(p).s); }
}
