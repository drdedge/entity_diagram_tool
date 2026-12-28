// The columns arrangement, for groups too large for a family tree. The top of the group is
// drawn as a tree; once a branch is small enough to stand in one column, it is listed there,
// each company indented under its owner. A tree of a thousand companies is eighty times as
// wide as it is high; the same companies in columns take the shape of a sheet of paper.
//
// Each company has one place, under its main owner. Any other owner is named in its box,
// "+ 25% Falcon BV", so that every holding is on the chart without a line across the page.
import { ownershipTree } from '../tree.mjs';
import { buildCards } from './cards.mjs';
import { labelTextFor, otherShare } from './percent.mjs';
import { measure } from '../metrics.mjs';

const BIN = 4, SPINE = 7, ROW_GAP = 8, SIB = 14, RANK = 28, BAR = 12, LEAST = 26;
const WIDEST_LABEL = 36;
const up4 = (v) => Math.ceil(v / 4 - 1e-9) * 4;
const dashOf = (s) => (s === 'dashed' ? '4 3' : s === 'dotted' ? '1 2' : 'none');

/** The best of several card widths and column lengths for the `region`. `notes` holds more
 * small print for a company's box. */
export function layColumns(raw, theme, { region, legible, notes }) {
  const { g, owners, main, kids, beside, roots } = ownershipTree(raw);
  const policy = raw.diagram?.label_policy || 'grey-100', dual = !!raw.diagram?.dual_pct;
  const investors = new Set([...beside.values()].flat());
  const held = new Map([...g.byId.keys()].map((id) => [id, owners.get(id).find((h) => h.parent === main.get(id))]));
  const inBox = raw.diagram?.pct_position === 'box';
  const size = theme.type.label_size + 1;

  /* ---- what is said beside the line, and what in the box ---- */
  const onLine = new Map(), extra = new Map([...(notes ?? [])].map(([id, t]) => [id, [...t]]));
  const say = (id, text) => extra.set(id, [...(extra.get(id) ?? []), text]);
  let stub = 10;
  for (const [id, h] of held) {
    if (!h) continue;
    const said = labelTextFor(h, policy, dual);
    if (said) {
      const w = measure(said.text, size) + 1;
      if (inBox || w > WIDEST_LABEL) say(id, `Held ${said.text}`); else { onLine.set(id, { ...said, w }); stub = Math.max(stub, w + 5); }
    }
  }
  for (const id of g.byId.keys()) {
    for (const h of owners.get(id)) if (h !== held.get(id)) say(id, `+ ${otherShare(h, dual)} ${g.byId.get(h.parent).name}`);
  }
  stub = up4(stub);
  // An owner named in a box has no box of its own to say anything else about it.
  const aside = [...investors].map((id) => g.byId.get(id)).filter((e) => e.tags?.length || e.status || e.footnotes?.length || (raw.diagram?.show_numbers && e.number)).map((e) => e.name);
  const shown = [...g.byId.values()].filter((e) => !investors.has(e.id));

  /** Every position for one card width and one longest column. */
  const arrangeAt = (cards, width, longest) => {
    const h = (id) => cards.get(id).h, w = (id) => cards.get(id).w;
    const tall = new Map();
    const height = (id) => { let v = h(id); for (const k of kids.get(id)) v += ROW_GAP + height(k); tall.set(id, v); return v; };
    roots.forEach(height);
    const listed = (id) => tall.get(id) <= longest;
    // Rows at the top are as high as the tallest box in them.
    const rowH = [];
    const measureRows = (id, d) => { rowH[d] = Math.max(rowH[d] ?? 0, h(id)); if (!listed(id)) for (const k of kids.get(id)) if (!listed(k)) measureRows(k, d + 1); else rowH[d + 1] ??= 0; };
    roots.forEach((id) => measureRows(id, 0));
    const rowY = [0];
    for (let d = 0; d < rowH.length; d++) rowY[d + 1] = rowY[d] + rowH[d] + RANK;

    // A block is its outline, by height, and its parts at offsets; parts are placed at the end.
    const block = () => ({ L: [], R: [], parts: [] });
    const claim = (b, x0, x1, y0, y1) => {
      for (let i = Math.floor(y0 / BIN); i <= Math.floor((y1 + ROW_GAP) / BIN); i++) { if (!(b.L[i] <= x0)) b.L[i] = x0; if (!(b.R[i] >= x1)) b.R[i] = x1; }
    };
    const join = (into, b, dx) => {
      into.parts.push([b, dx]);
      b.L.forEach((v, i) => { if (!(into.L[i] <= v + dx)) into.L[i] = v + dx; if (!(into.R[i] >= b.R[i] + dx)) into.R[i] = b.R[i] + dx; });
    };
    const list = (b, id, x, y, d) => {
      b.parts.push({ id, x, y, d, listed: true });
      claim(b, x, x + w(id), y, y + h(id));
      let at = y + h(id) + ROW_GAP;
      for (const k of kids.get(id)) at = list(b, k, x + SPINE + stub, at, d + 1) + ROW_GAP;
      if (kids.get(id).length) claim(b, x + SPINE - 3, x + SPINE, y, at - ROW_GAP);
      return at - ROW_GAP;
    };
    /** Children of one owner in entries: a branch drawn as a tree, a branch listed on its
     * own, or a column that several small branches share. */
    const entriesOf = (ids, d, linked) => {
      // Each small branch goes in the first column with room for it, so columns fill up and
      // the order is only bent where a gap would be left.
      const slots = [];
      for (const id of ids) {
        if (!listed(id)) { slots.push(id); continue; }
        const need = tall.get(id) + ROW_GAP, bin = slots.find((s) => s.ids && s.h + need <= longest + ROW_GAP);
        if (bin) { bin.ids.push(id); bin.h += need; } else slots.push({ ids: [id], h: need });
      }
      return slots.map((s) => {
        if (!s.ids) return tree(s, d);
        const b = block(), [first] = s.ids, spine = linked && s.ids.length > 1;
        let y = rowY[d];
        for (const id of s.ids) y = list(b, id, spine ? stub : 0, y, d) + ROW_GAP;
        if (spine) claim(b, -2, 0, rowY[d] - RANK + BAR, y - ROW_GAP);
        return { b, at: spine ? 0 : w(first) / 2, ids: s.ids, spine };
      });
    };
    const row = (b, entries, gap) => {
      const at = [];
      for (const e of entries) {
        let dx = at.length ? -Infinity : 0;
        e.b.L.forEach((v, i) => { if (b.R[i] !== undefined) dx = Math.max(dx, b.R[i] - v + gap); });
        if (!Number.isFinite(dx)) dx = Math.max(...b.R.filter((v) => v !== undefined)) + gap;
        // A small branch may tuck under a neighbour, but not in front of it: order is kept.
        if (at.length) dx = Math.max(dx, at.at(-1) + 24 - e.at);
        dx = up4(dx);
        join(b, e.b, dx);
        at.push(dx + e.at);
      }
      return at;
    };
    const tree = (id, d) => {
      const b = block(), entries = entriesOf(kids.get(id), d + 1, true), at = row(b, entries, SIB);
      const y = rowY[d], bar = rowY[d] + rowH[d] + BAR, middle = (at[0] + at.at(-1)) / 2;
      const own = at.find((v) => Math.abs(v - middle) < 24) ?? middle;
      b.parts.push({ id, x: own - w(id) / 2, y, d, bus: { bar, trunk: own, entries: entries.map((e, i) => ({ x: at[i], ids: e.ids, spine: e.spine })) } });
      claim(b, own - w(id) / 2, own + w(id) / 2, y, y + h(id));
      claim(b, at[0] - 4, at.at(-1) + 4, bar - 4, bar - 4);
      return { b, at: own, ids: [id] };
    };
    const all = block();
    row(all, entriesOf(roots, 0, false), SIB * 2);
    const L = all.L.filter((v) => v !== undefined), R = all.R.filter((v) => v !== undefined);
    const x0 = Math.min(...L), x1 = Math.max(...R), bottom = all.L.length * BIN - ROW_GAP;
    return { all, cards, width, longest, x0, w: x1 - x0, h: bottom };
  };

  /* ---- the best of several widths and column lengths ---- */
  // Wider boxes than a tree would use are worth it here: a name on one line saves height.
  const widest = Math.max(...(theme.box.width_ladder ?? [theme.box.width]));
  const widths = [widest * 0.85, widest, widest * 1.2, widest * 1.45].map((w) => Math.round(w / 4) * 4);
  let best = null;
  let tried = 0;
  for (const width of widths) {
    const d = buildCards(shown, theme, width, true, { extra, least: LEAST });
    const cardH = Math.max(...[...d.cards.values()].map((c) => c.h));
    for (let longest = cardH * 1.5, last = null; longest < shown.length * (cardH + ROW_GAP) * 1.3; longest *= 1.15) {
      const got = arrangeAt(d.cards, width, longest);
      const scale = Math.min(region.w / got.w, region.h / got.h, legible.target / Math.max(d.common, theme.type.name_size_max * 0.9));
      const names = d.name * scale, second = Math.min(d.small, size) * scale;
      const score = Math.min(names / legible.min, second / legible.secondMin) - 0.1 * d.deep - (d.clipped.length ? 0.2 : 0);
      if (!best || score > best.score + 1e-9) best = { ...got, d, scale, main: names, second, score };
      tried++;
      // Past the best length the sheet only gets taller.
      if (last !== null && got.h > region.h / region.w * got.w * 4) break;
      last = score;
    }
  }

  /* ---- positions, lines and percentages ---- */
  const at = new Map(), trees = [];
  const settle = (b, dx) => { for (const p of b.parts) if (Array.isArray(p)) settle(p[0], dx + p[1]); else { at.set(p.id, { ...p, x: p.x + dx }); if (p.bus) trees.push({ id: p.id, dx, ...p.bus }); } };
  settle(best.all, -best.x0);
  const line = { stroke: theme.colour.line, stroke_width: theme.bus.stroke_width };
  const nodes = new Map(), buses = [], edges = [], labels = [], level = new Map();
  for (const [id, p] of at) {
    const c = best.d.cards.get(id);
    level.set(id, p.d);
    nodes.set(id, { id, x: p.x, y: p.y, w: c.w, h: c.h, level: p.d, rank: p.d, row: 0, listed: !!p.listed, pinned: false });
  }
  const box = (id) => nodes.get(id);
  const label = (id, x, y) => {
    const said = onLine.get(id), h = held.get(id);
    if (!said) return;
    labels.push({ id: `lab:${h.parent}->${id}`, edge: `${h.parent}->${id}`, text: said.text, font_size: size, colour: said.muted ? theme.colour.ink_soft : theme.colour.ink,
      knockout: 'none', muted: said.muted, x, y, w: said.w, h: size * 1.22, anchor: { x, y } });
  };
  const edge = (bus, id, points) => {
    const h = held.get(id);
    edges.push({ id: `${h.parent}->${id}`, parent: h.parent, child: id, bus: bus.id, pct: h.pct ?? null, voting_pct: h.voting_pct ?? null, points, style: { ...line, dash: dashOf(h.style) } });
  };
  /** Short lines from an upright to the boxes listed beside it. Returns where it ends. */
  const stubs = (bus, x, ids, path) => {
    let end = 0;
    for (const id of ids) {
      const n = box(id), y = n.y + n.h / 2;
      bus.via.push({ x1: x, y1: y, x2: n.x, y2: y, style: held.get(id).style ?? 'solid', child: id });
      label(id, x + (n.x - x - (onLine.get(id)?.w ?? 0)) / 2 + 0.5, y - size * 1.22 - 1.2);
      edge(bus, id, [...path, { x, y }, { x: n.x, y }]);
      end = y;
    }
    return end;
  };
  for (const t of trees) {
    const n = box(t.id), x = t.trunk + t.dx, ids = t.entries.flatMap((e) => e.ids);
    const xs = t.entries.map((e) => e.x + t.dx);
    const bus = { id: `bus:${t.id}:0`, parent: t.id, children: ids, row: 0, kind: 'comb', trunk: { x, y0: n.y + n.h, y1: t.bar }, bar: { y: t.bar, x0: Math.min(x, ...xs), x1: Math.max(x, ...xs) },
      drops: [], via: [], style: { ...line, dash: 'none' } };
    const top = [{ x, y: n.y + n.h }, { x, y: t.bar }];
    t.entries.forEach((e, i) => {
      if (e.spine) { const end = stubs(bus, xs[i], e.ids, [...top, { x: xs[i], y: t.bar }]); bus.via.unshift({ x1: xs[i], y1: t.bar, x2: xs[i], y2: end }); return; }
      const [id] = e.ids, c = box(id);
      bus.drops.push({ child: id, x: xs[i], y0: t.bar, y1: c.y, style: held.get(id).style ?? 'solid' });
      label(id, xs[i] + theme.label.offset_x, c.y - size * 1.22 - 2);
      edge(bus, id, [...top, { x: xs[i], y: t.bar }, { x: xs[i], y: c.y }]);
    });
    buses.push(bus);
  }
  for (const [id, p] of at) {
    if (!p.listed || !kids.get(id).length) continue;
    const n = box(id), x = n.x + SPINE;
    const bus = { id: `bus:${id}:0`, parent: id, children: kids.get(id).slice(), row: 0, kind: 'comb', drops: [], via: [], style: { ...line, dash: 'none' } };
    const end = stubs(bus, x, bus.children, [{ x, y: n.y + n.h }]);
    bus.trunk = { x, y0: n.y + n.h, y1: end };
    bus.bar = { y: end, x0: x, x1: x };
    buses.push(bus);
  }
  const byId = (a, b) => (a.id < b.id ? -1 : 1);
  const ids = [];
  for (const [id, d] of level) (ids[d] ??= []).push(id);
  const tops = ids.map((l) => Math.min(...l.map((id) => box(id).y)));
  return {
    aside, score: best.score, scale: best.scale, main: best.main, second: best.second, tried, d: best.d, tight: true, tops, heights: ids.map((l) => Math.max(...l.map((id) => box(id).h))),
    arr: { level, row: new Map(), levels: ids.length, info: { ids } }, nodes, buses: buses.sort(byId), edges: edges.sort(byId), labels: labels.sort(byId),
    cfg: { boxWidth: best.width, longestColumn: Math.round(best.longest) }, bb: { x: 0, y: 0, w: best.w, h: best.h },
    unresolved: 0, groups: [], overlays: [], braces: [], rules: [], callouts: [], calloutFindings: [], turned: [], chips: new Map(), chipsMoved: [],
  };
}
