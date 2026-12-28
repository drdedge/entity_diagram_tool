// Ownership lines. Every line leaves an owner's bottom edge and enters the owned
// company's top edge, using only vertical and horizontal strokes. Horizontal strokes
// live in the corridors between levels, each on its own lane; a line that has to pass a
// level goes down a channel between cards. Nothing ever runs through a card.

const LANE = 8;          // distance between parallel strokes
const CLEAR = 6;         // least distance between a stroke and a card
const LABEL = 14;        // room a percentage needs beside a vertical stroke
const even = (v) => Math.round(v / 2) * 2;

/** What has to be drawn: one bar per owner per row, one per shared set of owners, and
 * one path for each holding that skips a level or points back up. */
function collect(st, arr) {
  const { level } = arr;
  const bars = [], longs = [];
  for (const s of st.shared) {
    const [a] = s.owners;
    const rows = new Map();
    for (const k of s.kids) { const j = level.get(k) - level.get(a) - 1; if (!rows.has(j)) rows.set(j, []); rows.get(j).push(k); }
    bars.push({ id: `bus:~c:${s.kids.length === 1 ? s.kids[0] : s.owners.join('+')}`, kind: 'merge', owners: s.owners, parent: `~c:${s.kids[0]}`, row: 0, kids: rows.get(0) ?? [], rows });
  }
  for (const p of st.ids) {
    const rows = new Map();
    for (const l of st.links) {
      if (l.parent !== p || st.sharedLink.has(l.id)) continue;
      const step = level.get(l.child) - level.get(p) - 1;
      const stacked = (arr.row.get(l.child) ?? 0) > 0 && step === arr.row.get(l.child);
      if (l.back || (step > 0 && !stacked)) { longs.push(l); continue; }
      if (!rows.has(step)) rows.set(step, []);
      rows.get(step).push(l.child);
    }
    if (!rows.size) continue;
    const mainline = [...rows.values()].flat().some((k) => st.nodes.get(k).parent === st.nodes.get(p) || st.nodes.get(k).excluded || st.nodes.get(k).parent?.type === 'hub');
    bars.push({ id: mainline ? `bus:${p}:0` : `bus:x:${p}`, kind: mainline ? 'comb' : 'secondary', owners: [p], parent: p, row: 0, kids: rows.get(0) ?? [], rows });
  }
  return { bars, longs };
}

/** Vertical gaps through which a line can pass every level in `from..to`. */
function channel(cards, spines, from, to, wantsA, wantB, taken, boxes) {
  const blocks = [];
  for (let l = from; l <= to; l++) for (const c of cards[l] || []) blocks.push([c.x0, c.x1]);
  for (const s of spines) if (s.to >= from && s.from <= to) blocks.push([s.x - 1, s.x + 1]);
  blocks.sort((a, b) => a[0] - b[0]);
  const free = [];
  let edge = -Infinity;
  for (const [a, b] of blocks) { if (a > edge) free.push([edge, a]); edge = Math.max(edge, b); }
  free.push([edge, Infinity]);
  let best = null;
  for (const [a, b] of free) {
    if (b - a < 2 * CLEAR) continue;
    const m = Number.isFinite(a) && Number.isFinite(b) ? Math.min(12, (b - a) / 2) : 12;
    const lo = a + m, hi = b - m;
    const tries = new Set([lo, hi, ...wantsA, wantB].map((v) => even(Math.min(hi, Math.max(lo, v)))).filter(Number.isFinite));
    for (const g of boxes) for (const e of [g.x0, g.x1]) for (const t of [e - 8, e + 8]) if (t > lo && t < hi) tries.add(even(t));
    for (const t of [...tries]) for (const u of taken) if (Math.abs(u.x - t) < LANE) { tries.add(u.x + LANE); tries.add(u.x - LANE); }
    for (const x of tries) {
      if (x < a + CLEAR || x > b - CLEAR) continue;
      // Lines that meet in the corridor between two levels also need their own channel.
      if (taken.some((u) => Math.abs(u.x - x) < CLEAR && u.to >= from - 1 && u.from <= to + 1)) continue;
      let c = 1.5 * Math.min(...wantsA.map((w) => Math.abs(x - w))) + Math.abs(x - wantB);
      if (!Number.isFinite(a) || !Number.isFinite(b)) c += 24;
      for (const g of boxes) {
        if (g.l1 < from || g.l0 > to) continue;
        if (g.foreign && x > g.x0 && x < g.x1) c += 400;
        // Coming in at the top of a container, stay off its heading.
        if (g.l0 >= from && g.l0 <= to && x > g.x0 && x < g.x0 + g.heading) c += 90;
        if (Math.min(Math.abs(x - g.x0), Math.abs(x - g.x1)) < 5) c += 60; // too close to the container's edge
      }
      if (!best || c < best.c - 1e-6 || (Math.abs(c - best.c) < 1e-6 && x > best.x)) best = { x, c };
    }
  }
  // Every channel is taken: go round the outside of everything, past the lines already there.
  return best?.x ?? even(Math.max(...blocks.map((b) => b[1] + 12), ...taken.map((u) => u.x + LANE), wantB));
}

/** Everything that does not depend on heights: channels, ports and the order of lanes. */
export function planRoutes(st, arr, x, width, { braceSpace, spanOf, headingWidth }) {
  const { level, levels } = arr;
  const { bars, longs } = collect(st, arr);
  const cards = Array.from({ length: levels }, () => []);
  for (const id of st.ids) cards[level.get(id)].push({ id, x0: x.get(id) - width(id) / 2, x1: x.get(id) + width(id) / 2 });

  const ids = (l) => (cards[l] ?? []).filter((c) => c.id).map((c) => c.id);

  // The line that feeds the lower rows of a stack runs down the middle of the stack.
  const spines = [];
  for (const b of bars) {
    b.down = [];
    const under = b.kind === 'merge' ? st.nodes.get(b.kids[0]).parent : st.nodes.get(b.owners[0]);
    for (const s of arr.stacks.get(under) || []) {
      if (!b.kids.includes(s.rows[0][0].id)) continue;
      const first = s.rows[0], xs = [x.get(first[0].id), x.get(first[first.length - 1].id)];
      const spine = { x: (xs[0] + xs[1]) / 2, from: level.get(first[0].id), to: level.get(first[0].id) + s.rows.length - 2, rows: s.rows };
      spines.push(spine); b.down.push(spine);
    }
  }

  // A bracket and its words take up room on the rows they mark, as a card does.
  for (const b of st.braces) {
    const ms = [...b.members], room = braceSpace(b);
    const x0 = Math.min(...ms.map((m) => x.get(m) - width(m) / 2)), x1 = Math.max(...ms.map((m) => x.get(m) + width(m) / 2));
    for (let l = Math.min(...ms.map((m) => level.get(m))); l <= Math.max(...ms.map((m) => level.get(m))); l++) cards[l].push(b.side === 'left' ? { x0: x0 - room, x1: x0 } : { x0: x1, x1: x1 + room });
  }

  /* -- channels for lines that pass a level -------------------------------- */
  const spans = st.groups.map((g) => ({ g, ...spanOf(g) }));
  const boxesFor = (l) => spans.map(({ g, ...r }) => ({ ...r, heading: headingWidth(g), foreign: !g.members.has(l.parent) && !g.members.has(l.child) }));
  const taken = [];
  longs.sort((a, b) => Math.abs(level.get(a.child) - level.get(a.parent)) - Math.abs(level.get(b.child) - level.get(b.parent)) || (a.id < b.id ? -1 : 1));
  const busy = new Set(bars.flatMap((b) => b.owners));
  const exits = new Map();
  const paths = longs.map((l) => {
    const lp = level.get(l.parent), lc = level.get(l.child);
    const from = l.back ? lc : lp + 1, to = l.back ? lp : lc - 1;
    // An owner whose centre already feeds a bar lets this line out nearer a corner.
    const reach = width(l.parent) * 0.3, c = x.get(l.parent);
    const cx = channel(cards, spines, from, to, busy.has(l.parent) || l.back ? [c - reach, c + reach] : [c], x.get(l.child), taken, boxesFor(l));
    taken.push({ x: cx, from, to });
    const path = { link: l, cx, from, to, lp, lc };
    if (!exits.has(l.parent)) exits.set(l.parent, []);
    exits.get(l.parent).push(path);
    return path;
  });
  // Leave the owner off-centre when its centre is already used by its own bar.
  for (const [id, list] of exits) {
    const c = x.get(id), w = width(id);
    for (const side of [-1, 1]) {
      const mine = list.filter((p) => (p.cx < c ? -1 : 1) === side).sort((a, b) => side * (b.cx - a.cx));
      mine.forEach((p, i) => {
        const off = !busy.has(id) && list.length === 1 ? 0 : side * even((w / 2) * (0.55 + 0.4 * ((i + 1) / (mine.length + 1)) - 0.15 * (mine.length > 1 ? 1 : 0)));
        p.px = c + off;
        const straight = Math.abs(p.cx - c);
        if (!p.link.back && straight <= w / 2 - 10 && (straight >= 14 || !busy.has(id))) p.px = p.cx;
      });
    }
  }

  /* -- where each line enters the company below ----------------------------- */
  const into = new Map(st.ids.map((id) => [id, []]));
  for (const b of bars) {
    for (const k of [...b.rows.values()].flat()) {
      const ox = b.kind === 'merge' ? x.get(k) : x.get(b.owners[0]);
      into.get(k).push({ key: b.id, ox, straight: b.kind === 'merge' || (Math.abs(ox - x.get(k)) < 0.01 && [...b.rows.values()].flat().length === 1) });
    }
  }
  for (const p of paths) into.get(p.link.child).push({ key: p.link.id, ox: p.cx, straight: false });
  const port = new Map();
  for (const [k, list] of into) {
    const c = x.get(k), w = width(k);
    list.sort((a, b) => a.ox - b.ox || (a.key < b.key ? -1 : 1));
    let s = list.findIndex((e) => e.straight);
    // A straight run down the middle is worth having only while the lines beside it keep
    // room for their percentages.
    if (Math.max(s, list.length - 1 - s) > 1) s = -1;
    list.forEach((e, i) => {
      let at;
      if (list.length === 1 || i === s) at = c;
      else if (s < 0) at = c - w / 2 + (list.length > 2 ? (w * (i + 0.5)) / list.length : (w * (i + 1)) / 3);
      else if (i < s) at = c - ((w / 2) * (s - i)) / (s + 0.5);
      else at = c + ((w / 2) * (i - s)) / (list.length - s - 0.5);
      port.set(`${e.key}|${k}`, { x: even(at), n: list.length, i, side: list.length > 1 && i === 0 ? 'left' : 'right' });
    });
  }
  const portOf = (key, k) => port.get(`${key}|${k}`);
  // A channel that lines up with its port, or nearly, goes straight in.
  for (const p of paths) {
    const q = portOf(p.link.id, p.link.child);
    const c = x.get(p.link.child), w = width(p.link.child);
    const others = into.get(p.link.child).filter((e) => e.key !== p.link.id).map((e) => portOf(e.key, p.link.child).x);
    if (!p.link.back && Math.abs(p.cx - c) <= w / 2 - 8 && others.every((o) => Math.abs(o - p.cx) >= 12)) q.x = p.cx;
  }

  // A line does not leave its owner right above the point where another one comes down.
  for (const p of paths) {
    if (Math.abs(p.px - p.cx) < 0.5) continue;
    const down = ids(p.lp + 1).flatMap((k) => into.get(k).filter((e) => e.key !== p.link.id).map((e) => portOf(e.key, k).x));
    const others = exits.get(p.link.parent).filter((q) => q !== p).map((q) => q.px);
    const c = x.get(p.link.parent), w = width(p.link.parent) / 2 - 6;
    const free = (v) => Math.abs(v - c) <= w && down.every((d) => Math.abs(d - v) >= CLEAR) && [...others, ...(busy.has(p.link.parent) ? [c] : [])].every((o) => Math.abs(o - v) >= LANE);
    if (!free(p.px)) p.px = [6, -6, 10, -10, 14, -14, 20, -20].map((d) => p.px + d).find(free) ?? p.px;
  }

  /* -- horizontals, by corridor (k lies above level k) ----------------------- */
  const corridors = Array.from({ length: levels + 1 }, () => []);
  const lay = (k, h) => {
    const xs = [...h.ups, ...h.downs];
    h.x0 = Math.min(...xs); h.x1 = Math.max(...xs); h.lane = 0; h.k = k;
    corridors[k].push(h);
    return h;
  };
  for (const b of bars) {
    const k0 = level.get(b.owners[0]) + 1;
    const drops = b.kids.map((k) => portOf(b.id, k).x);
    b.trunkX = b.kind === 'merge' ? (b.kids.length === 1 ? drops[0] : null) : x.get(b.owners[0]);
    b.bars = [lay(k0, { bar: b, row: 0, ups: b.owners.map((o) => x.get(o)), downs: [...drops, ...b.down.map((s) => s.x)], merge: b.kind === 'merge' })];
    for (const s of b.down) {
      for (let j = 1; j < s.rows.length; j++) {
        const kids = s.rows[j].map((t) => t.id);
        const h = lay(k0 + j, { bar: b, row: j, spine: s.x, kids, ups: [s.x], downs: [...kids.map((k) => portOf(b.id, k).x), ...(j < s.rows.length - 1 ? [s.x] : [])] });
        b.bars.push(h);
      }
    }
  }
  for (const p of paths) {
    const q = portOf(p.link.id, p.link.child).x;
    if (p.link.back) {
      p.h1 = lay(p.lp + 1, { path: p, ups: [p.px, p.cx], downs: [] });
      p.h2 = lay(p.lc, { path: p, ups: [], downs: [p.cx, q] });
    } else {
      p.h1 = lay(p.lp + 1, { path: p, ups: [p.px], downs: [p.cx] });
      p.h2 = lay(p.lc, { path: p, ups: [p.cx], downs: [q] });
    }
    p.port = q;
  }

  /* -- lanes: overlapping strokes stack, in the order that crosses least ------ */
  const inside = (v, h) => v > h.x0 + 0.5 && v < h.x1 - 0.5;
  const near = (a, b) => Math.abs(a - b) < CLEAR - 0.5;
  // Price of drawing `a` above `b`.
  const price = (a, b) => {
    let c = 0;
    for (const u of b.ups) { if (inside(u, a)) c++; for (const d of a.downs) if (near(u, d)) c += 100; }
    for (const d of a.downs) if (inside(d, b)) c++;
    return c;
  };
  const lanes = corridors.map((list) => {
    const flat = list.filter((h) => h.x1 - h.x0 > 0.5);
    flat.sort((a, b) => a.x0 - b.x0 || a.x1 - b.x1);
    const n = flat.length;
    if (!n) return 0;
    const meet = (a, b) => a.x0 < b.x1 + LANE && b.x0 < a.x1 + LANE;
    const prefers = (a, b) => (meet(a, b) ? price(a, b) - price(b, a) : 0);
    // Insertion: put each stroke where the total price against those placed is lowest.
    const order = [];
    for (const h of flat) {
      let at = order.length, total = 0, low = 0;
      for (let i = order.length - 1; i >= 0; i--) { total += prefers(h, order[i]); if (total < low) { low = total; at = i; } }
      order.splice(at, 0, h);
    }
    let most = 0;
    order.forEach((h, i) => {
      h.lane = 0;
      for (let j = 0; j < i; j++) if (meet(h, order[j])) h.lane = Math.max(h.lane, order[j].lane + 1);
      most = Math.max(most, h.lane + 1);
    });
    return most;
  });
  let crossings = 0;
  for (const list of corridors) {
    for (const a of list) for (const b of list) {
      if (a === b || a.x1 - a.x0 < 0.5) continue;
      const flat = b.x1 - b.x0 < 0.5;
      for (const u of b.ups) if (inside(u, a) && (flat || a.lane < b.lane)) crossings++;
      if (!flat) for (const d of b.downs) if (inside(d, a) && a.lane > b.lane) crossings++;
    }
  }
  return { bars, paths, corridors, lanes, spines, portOf, crossings };
}

/** Least height of each corridor for its lanes, labels and container borders. */
export function corridorNeeds(plan, { foot, head, over, under }) {
  return plan.corridors.map((list, k) => {
    const n = plan.lanes[k];
    const merge = list.some((h) => h.merge);
    const top = Math.max(merge ? LABEL : k === plan.lanes.length - 1 ? 10 : 6, foot[k] ? foot[k] + 4 : 0, under[k] ? under[k] + 4 : 0);
    // An outline that closes above a row runs between the percentages and the line.
    const bottom = head[k] ? head[k] + (merge ? 8 : 6) + (over[k] ? 8 : 0) : (list.every((h) => h.merge) && merge ? 8 : LABEL) + (over[k] && k < plan.lanes.length - 1 ? 8 : 0);
    return { top, bottom, merge, need: list.length ? top + Math.max(0, n - 1) * LANE + bottom : foot[k] + head[k] + 8 };
  });
}

/** Give every stroke its height, then write out buses and edges. */
export function drawRoutes(st, arr, plan, nodes, tops, heights, needs, theme, routes, gridUnit, nudged) {
  const line = { stroke: theme.colour.line, stroke_width: theme.bus.stroke_width };
  const dashOf = (s) => (s === 'dashed' ? '4 3' : s === 'dotted' ? '1 2' : 'none');
  const levels = arr.levels;
  const bottomOf = (id) => nodes.get(id).y + nodes.get(id).h, topOf = (id) => nodes.get(id).y;
  plan.corridors.forEach((list, k) => {
    const n = plan.lanes[k], { top, bottom, merge, need } = needs[k];
    let y0;
    if (k === 0) y0 = tops[0] - bottom - (n - 1) * LANE;
    else {
      const from = tops[k - 1] + heights[k - 1] + nudged.down[k - 1], until = k === levels ? 0 : tops[k] - nudged.up[k];
      const spare = k === levels ? 0 : until - from - need;
      y0 = from + top + Math.max(0, spare) * (merge ? 0.5 : 0.4);
      if (k < levels) y0 = Math.min(y0, until - bottom - (n - 1) * LANE);
    }
    for (const h of list) h.y = even(y0 + h.lane * LANE);
  });

  const buses = [], edges = [], drops = new Map();
  const link = new Map(st.links.map((l) => [l.id, l]));
  const clean = (pts) => pts.filter((p, i) => i === 0 || Math.abs(p.x - pts[i - 1].x) > 1e-9 || Math.abs(p.y - pts[i - 1].y) > 1e-9)
    .filter((p, i, a) => i === 0 || i === a.length - 1 || !((p.x === a[i - 1].x && p.x === a[i + 1].x) || (p.y === a[i - 1].y && p.y === a[i + 1].y)));
  const edge = (l, bus, points, drop) => {
    const e = { id: l.id, parent: l.parent, child: l.child, bus: bus.id, pct: l.hold.pct ?? null, voting_pct: l.hold.voting_pct ?? null,
      points: clean(points), style: { ...line, dash: l.back ? '4 3' : dashOf(l.hold.style) }, ...(l.back ? { cross_holding: true } : {}) };
    edges.push(e);
    drops.set(l.id, drop);
  };
  const sameDash = (ls) => { const d = new Set(ls.map((l) => dashOf(l.hold.style))); return d.size === 1 ? [...d][0] : 'none'; };
  const hinted = new Map();
  for (const r of routes) hinted.set(`${r.parent}|${r.row ?? 0}`, r);

  for (const b of plan.bars) {
    const byRow = new Map();
    for (const h of b.bars) {
      const kids = h.row === 0 ? b.kids : h.kids;
      const twin = byRow.get(h.row) ?? 0;
      byRow.set(h.row, twin + 1);
      const hint = b.kind === 'merge' ? null : hinted.get(`${b.parent}|${h.row}`);
      if (hint && Number.isInteger(hint.bar_shift ?? 0)) h.y += (hint.bar_shift ?? 0) * gridUnit;
      const legs = b.kind === 'merge' && h.row === 0 ? b.owners : null;
      const ls = legs ? legs.map((o) => link.get(`${o}->${b.kids[0]}`)) : kids.map((k) => link.get(`${b.owners[0]}->${k}`)).filter(Boolean);
      const style = { ...line, dash: sameDash(ls) };
      const kidDrops = kids.map((k) => ({ child: k, x: plan.portOf(b.id, k).x, y0: h.y, y1: topOf(k), style: legs || b.kind === 'merge' ? 'solid' : link.get(`${b.owners[0]}->${k}`).hold.style ?? 'solid' }));
      const above = h.row === 0 ? null : b.bars.find((q) => q.row === h.row - 1 && (q.row === 0 || q.spine === h.spine)).y;
      const bus = {
        id: h.row === 0 ? b.id : `${b.id.replace(/:0$/, '')}:${h.row}${twin ? `.${twin + 1}` : ''}`,
        parent: b.parent, children: kids.slice(), row: h.row, kind: h.row && b.kind === 'merge' ? 'comb' : b.kind,
        trunk: null, bar: { y: h.y, x0: h.x0, x1: h.x1 }, drops: null, style,
      };
      if (legs) {
        const legDrops = legs.map((o, i) => ({ child: `~p:${o}`, x: nodes.get(o).x + nodes.get(o).w / 2, y0: bottomOf(o), y1: h.y, style: ls[i].hold.style ?? 'solid' }));
        const one = kids.length === 1;
        bus.trunk = one ? { x: kidDrops[0].x, y0: h.y, y1: kidDrops[0].y1 } : { x: h.x0, y0: h.y, y1: h.y };
        bus.drops = one ? legDrops : [...legDrops, ...kidDrops];
        bus.owners = legs.slice();
      } else {
        const tx = h.row === 0 ? nodes.get(b.owners[0]).x + nodes.get(b.owners[0]).w / 2 : h.spine;
        bus.trunk = { x: tx, y0: h.row === 0 ? bottomOf(b.owners[0]) : above, y1: h.y };
        bus.drops = kidDrops;
        if (h.row && b.kind === 'merge') bus.owners = b.owners.slice();
      }
      const out = kids.filter((k) => st.nodes.get(k).excluded);
      if (out.length) bus.outside = out;
      if (hint) bus.routed = true;
      buses.push(bus);
      for (const o of b.owners) {
        for (const k of kids) {
          const l = link.get(`${o}->${k}`);
          if (!l) continue;
          const d = bus.drops.find((q) => q.child === `~p:${o}`) ?? kidDrops.find((q) => q.child === k);
          const kd = kidDrops.find((q) => q.child === k);
          const ox = nodes.get(o).x + nodes.get(o).w / 2;
          const pts = [{ x: ox, y: bottomOf(o) }];
          if (h.row) {
            const zero = b.bars[0].y;
            pts.push({ x: ox, y: zero }, { x: h.spine, y: zero }, { x: h.spine, y: h.y });
          } else pts.push({ x: ox, y: h.y });
          pts.push({ x: kd.x, y: h.y }, { x: kd.x, y: kd.y1 });
          edge(l, bus, pts, { ...d, port: plan.portOf(b.id, k), leg: d.child.startsWith('~p:'), key: d.child.startsWith('~p:') ? `${b.id}|${o}` : h.row && b.kind === 'merge' ? null : l.id });
        }
      }
    }
  }
  for (const p of plan.paths) {
    const l = p.link, a = l.parent, c = l.child;
    const yA = bottomOf(a), yC = topOf(c);
    const flat1 = Math.abs(p.px - p.cx) < 0.5, flat2 = Math.abs(p.cx - p.port) < 0.5;
    const y1 = p.h1.y, y2 = p.h2.y;
    const drop = { child: c, x: p.port, y0: flat2 && !l.back ? (flat1 ? yA : y1) : y2, y1: yC, style: l.back ? 'dashed' : l.hold.style ?? 'solid' };
    const bus = {
      id: `bus:x:${a}:${c}`, parent: a, children: [c], row: 0, kind: 'secondary',
      trunk: { x: p.cx, y0: flat1 ? yA : y1, y1: flat2 ? drop.y0 : y2 },
      bar: { y: flat2 ? drop.y0 : y2, x0: Math.min(p.cx, p.port), x1: Math.max(p.cx, p.port) },
      drops: [drop], style: { ...line, dash: l.back ? '4 3' : dashOf(l.hold.style) },
      via: flat1 ? [] : [{ x1: p.px, y1: yA, x2: p.px, y2: y1 }, { x1: Math.min(p.px, p.cx), y1, x2: Math.max(p.px, p.cx), y2: y1 }],
    };
    buses.push(bus);
    edge(l, bus, [{ x: p.px, y: yA }, { x: p.px, y: y1 }, { x: p.cx, y: y1 }, { x: p.cx, y: y2 }, { x: p.port, y: y2 }, { x: p.port, y: yC }],
      { ...drop, y0: drop.y0, port: plan.portOf(l.id, c), leg: false, key: l.id });
  }
  const byId = (a, b) => (a.id < b.id ? -1 : 1);
  return { buses: buses.sort(byId), edges: edges.sort(byId), drops };
}

/** The strokes of a bus, for everything that has to steer clear of lines. */
export function strokes(buses) {
  const out = [];
  const add = (bus, what, nodes, x1, y1, x2, y2) => {
    if (Math.abs(x1 - x2) + Math.abs(y1 - y2) > 1e-6) out.push({ bus, id: `${bus.id}/${what}`, nodes, x1, y1, x2, y2 });
  };
  for (const b of buses) {
    (b.via || []).forEach((v, i) => add(b, `via${i}`, [b.parent], v.x1, v.y1, v.x2, v.y2));
    add(b, 'trunk', [b.parent], b.trunk.x, b.trunk.y0, b.trunk.x, b.trunk.y1);
    add(b, 'bar', [], b.bar.x0, b.bar.y, b.bar.x1, b.bar.y);
    for (const d of b.drops) add(b, `drop:${d.child}`, [d.child.replace(/^~p:/, '')], d.x, d.y0, d.x, d.y1);
  }
  return out;
}

/** Places where a line crosses another owner's line. Drawn as a small bridge, so a
 * crossing is never read as a junction. */
export function crossingsOf(buses) {
  const all = strokes(buses);
  const flat = all.filter((s) => s.y1 === s.y2), tall = all.filter((s) => s.x1 === s.x2);
  const out = [];
  for (const h of flat) {
    for (const v of tall) {
      if (h.bus === v.bus || (h.bus.parent === v.bus.parent && h.bus.kind !== 'secondary' && v.bus.kind !== 'secondary')) continue;
      const lo = Math.min(v.y1, v.y2), hi = Math.max(v.y1, v.y2);
      if (v.x1 > Math.min(h.x1, h.x2) + 1 && v.x1 < Math.max(h.x1, h.x2) - 1 && h.y1 > lo + 1 && h.y1 < hi - 1) out.push({ x: v.x1, y: h.y1, over: h.bus.id, under: v.bus.id });
    }
  }
  return out.sort((a, b) => a.y - b.y || a.x - b.x);
}
