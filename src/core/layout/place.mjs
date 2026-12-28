// Horizontal placement. Each company and everything under it is a block with a
// left and right outline per level; blocks are pushed together until their outlines
// are one gap apart, so a small branch tucks in beside a deep one instead of taking a
// full column. Positions are centres, on a 4pt grid.

const G = 4;
const snap = (v) => Math.round(v / G) * G;
const up4 = (v) => Math.ceil(v / G - 1e-9) * G;

function blank(levels) {
  return { ids: [], xs: [], L: new Float64Array(levels).fill(Infinity), R: new Float64Array(levels).fill(-Infinity), n: new Uint16Array(levels), centres: [] };
}
function put(into, from, dx) {
  for (let i = 0; i < from.ids.length; i++) { into.ids.push(from.ids[i]); into.xs.push(from.xs[i] + dx); }
  for (let l = 0; l < into.L.length; l++) {
    into.n[l] += from.n[l];
    if (from.L[l] + dx < into.L[l]) into.L[l] = from.L[l] + dx;
    if (from.R[l] + dx > into.R[l]) into.R[l] = from.R[l] + dx;
  }
}
const xOf = (b, id) => { const i = b.ids.indexOf(id); return i < 0 ? null : b.xs[i]; };

/**
 * `gaps` answers sib(ids) for the space between neighbours, side() for the space before
 * a party standing outside the group. `size` gives card widths. Returns Map id -> centre.
 */
export function placeX(st, arr, { width, gaps, pad, braceRoom, spread }) {
  const { level } = arr, levels = arr.levels;

  // A container's box, and a brace with its label, claim their whole rectangle.
  const box = (grp, b) => {
    let x0 = Infinity, x1 = -Infinity, l0 = Infinity, l1 = -Infinity, first = [];
    b.ids.forEach((id, i) => {
      if (!grp.members.has(id)) return;
      const w = width(id) / 2;
      if (level.get(id) < l0) first = [];
      if (level.get(id) <= l0) first.push(i);
      x0 = Math.min(x0, b.xs[i] - w); x1 = Math.max(x1, b.xs[i] + w);
      l0 = Math.min(l0, level.get(id)); l1 = Math.max(l1, level.get(id));
    });
    if (l1 < 0) return null;
    if (grp.brace) return grp.side === 'left' ? { x0: x0 - braceRoom(grp), x1, l0, l1 } : { x0, x1: x1 + braceRoom(grp), l0, l1 };
    for (const n of grp.nested) { const r = box(n, b); if (r) { x0 = Math.min(x0, r.x0); x1 = Math.max(x1, r.x1); l0 = Math.min(l0, r.l0); l1 = Math.max(l1, r.l1); } }
    return { x0: x0 - pad - spread(grp, x0 - pad, x1 + pad, first.map((i) => b.ids[i]), first.map((i) => b.xs[i])), x1: x1 + pad, l0, l1 };
  };
  const claim = (grp, b, whole) => {
    const r = box(grp, b);
    if (whole && r) { const ls = [...grp.members].map((m) => level.get(m)); r.l0 = Math.min(...ls); r.l1 = Math.max(...ls); }
    if (r) for (let l = r.l0; l <= r.l1; l++) { b.L[l] = Math.min(b.L[l], r.x0); b.R[l] = Math.max(b.R[l], r.x1); }
  };

  const apart = (a, b, gap) => {
    let need = -Infinity, first = true;
    for (let l = 0; l < levels; l++) {
      if (a.R[l] === -Infinity || b.L[l] === Infinity) continue;
      // Cousins get a little more air than siblings, so families read as families.
      need = Math.max(need, a.R[l] - b.L[l] + gap + (first || (a.n[l] === 1 && b.n[l] === 1) ? 0 : 8));
      first = false;
    }
    return need === -Infinity ? need : up4(need);
  };

  /** Put blocks side by side, spreading slack evenly, then slide the free ones to where they belong. */
  const pack = (items, gapOf) => {
    const n = items.length;
    if (n === 1) return items[0].b;
    const sep = items.map((a, i) => items.map((b, j) => (i < j ? apart(a.b, b.b, gapOf(a, b)) : 0)));
    const lo = new Array(n).fill(0), hi = new Array(n);
    for (let j = 1; j < n; j++) {
      let v = -Infinity;
      for (let i = 0; i < j; i++) v = Math.max(v, lo[i] + sep[i][j]);
      lo[j] = v === -Infinity ? lo[j - 1] : v;
    }
    hi[n - 1] = lo[n - 1];
    for (let i = n - 2; i >= 0; i--) {
      let v = Infinity;
      for (let j = i + 1; j < n; j++) v = Math.min(v, hi[j] - sep[i][j]);
      hi[i] = v === Infinity ? hi[i + 1] : v;
    }
    const x = lo.map((v, i) => snap((v + hi[i]) / 2));
    const settle = () => { for (let j = 1; j < n; j++) for (let i = 0; i < j; i++) if (x[i] + sep[i][j] > x[j]) x[j] = x[i] + sep[i][j]; };
    settle();
    const wants = new Map();
    items.forEach((it, k) => {
      if (!it.aim) return;
      let from = -Infinity, to = Infinity;
      for (let i = 0; i < k; i++) from = Math.max(from, x[i] + sep[i][k]);
      for (let j = k + 1; j < n; j++) to = Math.min(to, x[j] - sep[k][j]);
      const at = [];
      items.forEach((o, i) => { if (i !== k) for (const id of it.aim) { const v = xOf(o.b, id); if (v !== null) at.push(v + x[i]); } });
      if (!at.length) return;
      const want = snap((Math.min(...at) + Math.max(...at)) / 2 - (it.b.heart ?? 0));
      wants.set(k, want);
      if (from <= to) x[k] = Math.min(to, Math.max(from, want));
    });
    settle();
    // Free ones packed tight against each other share the shortfall, instead of the first
    // getting its place and the last being pushed off to one side.
    for (let i = 0; i < n; i++) {
      let j = i;
      while (wants.has(j) && wants.has(j + 1) && x[j + 1] - x[j] - sep[j][j + 1] < 0.5) j++;
      if (j === i) continue;
      const run = []; for (let k = i; k <= j; k++) run.push(k);
      let dx = run.reduce((a, k) => a + wants.get(k) - x[k], 0) / run.length;
      for (const k of run) {
        for (let q = 0; q < i; q++) dx = Math.max(dx, x[q] + sep[q][k] - x[k]);
        for (let q = j + 1; q < n; q++) dx = Math.min(dx, x[q] - sep[k][q] - x[k]);
      }
      dx = snap(dx);
      for (const k of run) x[k] += dx;
      i = j;
    }
    settle();
    const out = blank(levels);
    items.forEach((it, i) => { put(out, it.b, x[i]); for (const c of it.b.centres) out.centres.push(c + x[i]); });
    return out;
  };

  const single = (id) => {
    const b = blank(levels), l = level.get(id), w = width(id) / 2;
    b.ids.push(id); b.xs.push(0); b.L[l] = -w; b.R[l] = w; b.n[l] = 1; b.centres = [0];
    return b;
  };

  const stackBlock = (s) => {
    const b = blank(levels);
    s.x = 0;
    let gap = Math.max(20, gaps.sib(s.list.map((t) => t.id)));
    for (const r of s.rows) for (let i = 1; i < r.length; i++) if (st.perimeter(r[i].id) !== st.perimeter(r[i - 1].id)) gap = Math.max(gap, 28);
    s.rows.forEach((r, j) => {
      const total = r.reduce((a, t) => a + width(t.id), 0) + gap * (r.length - 1);
      let x = -total / 2;
      const l = level.get(r[0].id);
      for (const t of r) { const w = width(t.id); b.ids.push(t.id); b.xs.push(snap(x + w / 2)); if (!j) b.centres.push(snap(x + w / 2)); x += w + gap; }
      b.n[l] = r.length;
      b.L[l] = Math.min(b.L[l], -total / 2); b.R[l] = Math.max(b.R[l], total / 2);
    });
    b.spines = [s];
    return b;
  };

  /** Neighbours, with everything that shares a container packed first as one unit. */
  const run = (items, homes, gapOf, parts) => {
    if (!homes.length) return pack(items, gapOf);
    const [grp, ...rest] = homes;
    const inside = (it, x) => it.b.ids.some((id) => x.members.has(id));
    const mine = items.filter((it) => inside(it, grp));
    const part = parts.has(grp);
    if (!mine.length || (part && mine.length === items.length)) return run(items, rest, gapOf, parts);
    const within = rest.filter((x) => mine.some((it) => inside(it, x)) && !items.some((it) => !mine.includes(it) && inside(it, x)));
    const unit = run(mine, within, gapOf, parts);
    claim(grp, unit, part);
    if (mine.length === items.length) return unit;
    const list = [];
    for (const it of items) { if (it === mine[0]) list.push({ b: unit, ids: mine.flatMap((m) => m.ids), kin: mine[0].kin }); else if (!mine.includes(it)) list.push(it); }
    return run(list, rest.filter((x) => !within.includes(x)), gapOf, parts);
  };

  const build = (t) => {
    const units = arr.units.get(t);
    let b = null;
    if (units.length) {
      const items = units.map((u) => {
        if (u.stack) return { b: stackBlock(u.stack), ids: u.stack.list.map((x) => x.id), kin: 0 };
        const bb = build(u.t);
        const it = { b: bb, ids: [u.t.id], kin: u.t.kin ?? u.t.id };
        if (u.t.type === 'hub') { it.aim = u.t.owners; it.ids = u.t.items.map((x) => x.id); }
        if (u.t.soft) it.aim = u.t.kids;
        return it;
      });
      // Free-standing parts have no say in where their owner is centred.
      for (const it of items) if (it.aim) it.b.centres = [];
      const base = gaps.sib(items.flatMap((it) => (it.aim ? [] : it.ids)));
      const ring = (a, c) => (st.masks.length && st.perimeter(a.ids[0]) !== st.perimeter(c.ids[0]) ? 8 : 0);
      const parts = new Set(t.partFor);
      b = run(items, [...t.homeFor.filter((x) => t.type !== 'node' || !x.members.has(t.id)), ...t.partFor].sort((p, q) => p.depth - q.depth),
        (a, c) => (t.type === 'top' && a.kin !== c.kin ? base * 2 : base) + ring(a, c), parts);
    }
    if (t.type === 'top') { if (!b) b = blank(levels); } else if (t.type === 'hub') {
      b.heart = b.centres.length ? (Math.min(...b.centres) + Math.max(...b.centres)) / 2 : 0;
      if (b.centres.length === 1) b.heart = b.centres[0];
    } else {
      const own = single(t.id);
      if (b) {
        let c = 0;
        if (b.centres.length) {
          c = snap((Math.min(...b.centres) + Math.max(...b.centres)) / 2);
          const near = b.centres.reduce((a, v) => (Math.abs(v - c) < Math.abs(a - c) ? v : a), Infinity);
          if (Math.abs(near - c) <= 12) c = near;
        } else if (b.ids.length) c = snap((Math.min(...b.xs) + Math.max(...b.xs)) / 2);
        put(own, b, -c);
      }
      b = own;
      for (const x of t.homeFor) if (x.members.has(t.id)) claim(x, b);
    }
    const attachSide = (nb, side, gap, want) => {
      const step = side === 'left' ? -apart(nb, b, gap) : apart(b, nb, gap);
      const none = !Number.isFinite(step);
      let at = none ? want ?? 0 : step;
      if (want !== undefined && !none) at = side === 'left' ? Math.min(step, want) : Math.max(step, want);
      put(b, nb, snap(at));
    };
    for (const o of t.outside) attachSide(build(o), o.side ?? 'right', gaps.side());
    for (const s of t.beside) {
      const xs = s.kids.map((k) => xOf(b, k)).filter((v) => v !== null);
      const want = xs.length ? (Math.min(...xs) + Math.max(...xs)) / 2 : undefined;
      attachSide(build(s), s.side ?? 'right', st.external(s.id) ? gaps.side() : gaps.sib([]) + 8, want);
    }
    for (const x of t.homeFor) if (t.type === 'top' || x.brace) claim(x, b);
    return b;
  };

  const all = build(st.top);
  return { x: new Map(all.ids.map((id, i) => [id, all.xs[i]])), left: Math.min(...all.L), right: Math.max(...all.R) };
}

/* ------------------------------------------------------------------ *
 * Sibling order for charts whose holdings are not a plain tree        *
 * ------------------------------------------------------------------ */

/** Lower is better: long cross-lines, crossings, strangers inside a container, and
 * departures from the author's order all cost. The order weighs most after crossings: it
 * is never given up just to save width, so a small edit does not reshuffle the chart. */
function cost(st, arr, px, width, start) {
  const { x } = px, { level } = arr;
  let c = (px.right - px.left) * 0.1;
  const spans = [];
  for (const l of st.links) {
    const a = x.get(l.parent), b = x.get(l.child), la = level.get(l.parent), lb = level.get(l.child);
    if (l.tangled) c += Math.abs(a - b) * (l.back ? 0.3 : 1);
    if (!l.back) for (let k = la; k < lb; k++) spans.push([k, a + ((b - a) * (k - la)) / (lb - la), a + ((b - a) * (k + 1 - la)) / (lb - la), l]);
  }
  for (let i = 0; i < spans.length; i++) {
    for (let j = i + 1; j < spans.length; j++) {
      const p = spans[i], q = spans[j];
      if (p[0] === q[0] && (p[3].tangled || q[3].tangled) && (p[1] - q[1]) * (p[2] - q[2]) < -1) c += 90;
    }
  }
  for (const grp of st.groups) {
    let x0 = Infinity, x1 = -Infinity, l0 = Infinity, l1 = -1;
    for (const m of grp.members) { x0 = Math.min(x0, x.get(m)); x1 = Math.max(x1, x.get(m)); l0 = Math.min(l0, level.get(m)); l1 = Math.max(l1, level.get(m)); }
    for (const id of st.ids) if (!grp.members.has(id) && level.get(id) >= l0 && level.get(id) <= l1 && x.get(id) > x0 - width(id) && x.get(id) < x1 + width(id)) c += 1500;
  }
  st.below(st.top, (t) => {
    for (let i = 0; i < t.items.length; i++) for (let j = i + 1; j < t.items.length; j++) if (start.get(t.items[i]) > start.get(t.items[j])) c += 60;
    for (const s of [...t.outside, ...t.beside]) if (s.side === 'left') c += 60;
  });
  return c;
}

/** Hill-climb over the few moves that matter. Plain trees return at once. */
export function settleOrder(st, arrangeWith, options) {
  for (const l of st.links) l.tangled = l.back || st.tangled.includes(l);
  // Roots joined through a shared subsidiary are one family and sit close together.
  const roots = st.top.items;
  roots.forEach((t) => { t.kin = t.id; });
  const link = (a, b) => { if (a && b && a.kin !== b.kin) { const from = b.kin; for (const r of roots) if (r.kin === from) r.kin = a.kin; } };
  for (const l of st.links) link(roots.find((r) => r.has.has(l.parent)), roots.find((r) => r.has.has(l.child)));
  for (const r of roots) if (r.type === 'hub') for (const o of r.owners) link(r, roots.find((q) => q.has.has(o)));
  if (!st.links.some((l) => l.tangled)) return;

  const start = new Map();
  st.below(st.top, (t) => t.items.forEach((x, i) => start.set(x, i)));
  let left = 0;
  const score = () => { left--; const arr = arrangeWith(); return cost(st, arr, placeX(st, arr, options), options.width, start); };
  const mixed = new Set();
  for (const l of st.links) if (l.tangled) { mixed.add(l.parent); mixed.add(l.child); }
  const runs = [], sides = [];
  st.below(st.top, (t) => {
    if (t.items.length > 1 && t.items.some((x) => x.type === 'hub' || x.soft || [...x.has].some((id) => mixed.has(id)))) runs.push(t);
    sides.push(...t.outside, ...t.beside);
  });
  const place = (t, item, j) => { const list = t.items.filter((x) => x !== item); list.splice(j, 0, item); return list; };

  const switchSides = (best) => {
    for (const s of sides) {
      if (left <= 0) break;
      const was = s.side ?? 'right';
      s.side = was === 'left' ? 'right' : 'left';
      const c = score();
      if (c < best - 1e-6) best = c; else s.side = was;
    }
    return best;
  };
  const moveAlong = (best) => {
    for (const t of runs) {
      for (const item of t.items.slice()) {
        if (!(item.type === 'hub' || item.soft || [...item.has].some((id) => mixed.has(id)))) continue;
        const kept = t.items;
        let to = kept;
        for (let j = 0; j < kept.length && left > 0; j++) {
          if (j === kept.indexOf(item)) continue;
          t.items = place({ items: kept }, item, j);
          const c = score();
          if (c < best - 1e-6) { best = c; to = t.items; }
        }
        t.items = to;
      }
    }
    return best;
  };
  // Which kind of move goes first decides where the climb ends, so both are tried.
  const from = { items: runs.map((t) => t.items), sides: sides.map((s) => s.side) };
  let won = null;
  for (const steps of [[switchSides, moveAlong], [moveAlong, switchSides]]) {
    runs.forEach((t, i) => { t.items = from.items[i]; }); sides.forEach((s, i) => { s.side = from.sides[i]; });
    left = 120;
    let best = score();
    for (let round = 0; round < 3 && left > 0; round++) {
      const was = best;
      for (const step of steps) best = step(best);
      if (best > was - 1e-6) break;
    }
    if (!won || best < won.best - 1e-6) won = { best, items: runs.map((t) => t.items), sides: sides.map((s) => s.side) };
  }
  runs.forEach((t, i) => { t.items = won.items[i]; }); sides.forEach((s, i) => { s.side = won.sides[i]; });
}
