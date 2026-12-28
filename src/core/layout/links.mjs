// Loans, security and guarantees: lines that are not ownership. They are drawn last, round
// a finished chart, each by the cheapest path with few turns and few crossings. A path never
// runs through a card or its words, nor along another line.
import { measure } from '../metrics.mjs';
import { flatFrom } from '../shapes.mjs';

const CLEAR = 5, TURN = 14, CROSS = 22, PORT = 9;
const STYLE = {
  loan: { name: 'Loan', stroke: '#8A4B08', dash: 'none' },
  security: { name: 'Security', stroke: '#7A1F5C', dash: '7 3' },
  guarantee: { name: 'Guarantee', stroke: '#1F6F78', dash: '2 2' },
  other: { name: 'Other link', stroke: '#5A5F66', dash: '4 3' },
};
export const linkStyle = (type) => STYLE[type];

/** Smallest first. */
class Heap {
  constructor() { this.a = []; }
  push(k, v) {
    const { a } = this;
    let i = a.length;
    a.push([k, v]);
    while (i) { const p = (i - 1) >> 1; if (a[p][0] <= a[i][0]) break; [a[p], a[i]] = [a[i], a[p]]; i = p; }
  }
  pop() {
    const { a } = this, top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last;
      for (let i = 0; ;) { let m = i; for (const c of [2 * i + 1, 2 * i + 2]) if (c < a.length && a[c][0] < a[m][0]) m = c; if (m === i) break; [a[m], a[i]] = [a[i], a[m]]; i = m; }
    }
    return top;
  }
}

/**
 * `solid` are boxes to keep clear of, `lines` strokes to cross but not follow. Returns
 * { links, missed }, the second being those for which there was no way through.
 */
export function routeLinks({ list, nodes, kindOf, solid, lines, fontSize, bounds }) {
  const drawn = [], missed = [];
  const strokes = lines.map((s) => ({ x1: Math.min(s.x1, s.x2), y1: Math.min(s.y1, s.y2), x2: Math.max(s.x1, s.x2), y2: Math.max(s.y1, s.y2) }));
  const words = [];
  for (const link of list) {
    const from = portsOf(nodes.get(link.from), kindOf(link.from)), to = portsOf(nodes.get(link.to), kindOf(link.to));
    const points = path(from, to, [...solid, ...words], strokes, bounds);
    if (!points) { missed.push(link); continue; }
    const st = STYLE[link.type], own = [];
    for (let i = 1; i < points.length; i++) { const p = points[i - 1], q = points[i]; own.push({ x1: Math.min(p.x, q.x), y1: Math.min(p.y, q.y), x2: Math.max(p.x, q.x), y2: Math.max(p.y, q.y) }); }
    const out = { id: `${link.from}->${link.to}:${link.type}`, type: link.type, from: link.from, to: link.to, points, style: { stroke: st.stroke, stroke_width: 1, dash: st.dash } };
    if (link.label) {
      const box = placeWords(link.label, own, [...solid, ...words], strokes, fontSize);
      if (box) { out.label_box = { ...box, text: link.label, font_size: fontSize }; words.push(box); } else out.unlabelled = true;
    }
    strokes.push(...own);
    drawn.push(out);
  }
  return { links: drawn, missed };
}

/** Where a line may leave a card: the sides first, the top and bottom away from the middle. */
function portsOf(n, kind) {
  const out = [], step = CLEAR + 1;
  const add = (x, y, dx, dy, cost) => out.push({ at: { x, y }, out: { x: x + dx * step, y: y + dy * step }, dx, dy, cost });
  for (const [f, cost] of kind === 'person' ? [[0.5, 0]] : [[0.5, 0], [0.25, 4], [0.75, 4]]) { add(n.x, n.y + n.h * f, -1, 0, cost); add(n.x + n.w, n.y + n.h * f, 1, 0, cost); }
  const edge = flatFrom(kind, n);
  if (edge < 0.4) for (const f of [edge, 1 - edge]) { add(n.x + n.w * f, n.y, 0, -1, PORT); add(n.x + n.w * f, n.y + n.h, 0, 1, PORT); }
  return out;
}

function path(from, to, solid, strokes, bounds) {
  /* ---- the lanes a line may use ---- */
  const lanes = (lo, hi, a, size) => {
    const v = [];
    for (const b of solid) v.push(b[a] - CLEAR - 1, b[a] + b[size] + CLEAR + 1, b[a] - CLEAR - 7, b[a] + b[size] + CLEAR + 7);
    for (let k = 10; k <= 34; k += 6) v.push(lo - k, hi + k);
    for (const p of [...from, ...to]) v.push(p.out[a]);
    return [...new Set(v.map((x) => Math.round(x * 100) / 100))].sort((p, q) => p - q);
  };
  const X = lanes(bounds.x, bounds.x + bounds.w, 'x', 'w'), Y = lanes(bounds.y, bounds.y + bounds.h, 'y', 'h');
  const W = X.length, H = Y.length;
  const after = (list, v) => { let a = 0, b = list.length; while (a < b) { const m = (a + b) >> 1; if (list[m] < v) a = m + 1; else b = m; } return a; };
  // Cost of the step to the next lane, right and down; Infinity where something is in the way.
  const right = new Float64Array(W * H), down = new Float64Array(W * H);
  const mark = (cost, x0, x1, y0, y1, by, ends) => { // lanes strictly inside, and steps that enter the span
    const [i0, i1] = [Math.max(0, after(X, x0 + 1e-6) - (ends === 'x' ? 1 : 0)), after(X, x1 - 1e-6)], [j0, j1] = [Math.max(0, after(Y, y0 + 1e-6) - (ends === 'y' ? 1 : 0)), after(Y, y1 - 1e-6)];
    for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) cost[j * W + i] += by;
  };
  for (const b of solid) {
    const [x0, x1, y0, y1] = [b.x - CLEAR, b.x + b.w + CLEAR, b.y - CLEAR, b.y + b.h + CLEAR];
    mark(right, x0, x1, y0, y1, Infinity, 'x'); mark(down, x0, x1, y0, y1, Infinity, 'y');
  }
  for (const s of strokes) {
    if (s.y1 === s.y2) {
      mark(right, s.x1 - 2, s.x2 + 2, s.y1 - 4, s.y1 + 4, Infinity, 'x');
      mark(down, s.x1, s.x2, s.y1, s.y1 + 1e-3, CROSS, 'y');
      for (const x of [s.x1, s.x2]) mark(down, x - 4, x + 4, s.y1, s.y1 + 1e-3, 3 * CROSS, 'y'); // at a corner it would look joined on
    } else {
      mark(down, s.x1 - 4, s.x1 + 4, s.y1 - 2, s.y2 + 2, Infinity, 'y');
      mark(right, s.x1, s.x1 + 1e-3, s.y1, s.y2, CROSS, 'x');
      for (const y of [s.y1, s.y2]) mark(right, s.x1, s.x1 + 1e-3, y - 4, y + 4, 3 * CROSS, 'x');
    }
  }
  const free = (p) => { // the short piece between a card and its first lane
    const a = { x: Math.min(p.at.x, p.out.x), y: Math.min(p.at.y, p.out.y), w: Math.abs(p.at.x - p.out.x), h: Math.abs(p.at.y - p.out.y) };
    const inner = { x: a.x + (p.dx > 0 ? 1 : 0), y: a.y + (p.dy > 0 ? 1 : 0), w: Math.max(0, a.w - Math.abs(p.dx)), h: Math.max(0, a.h - Math.abs(p.dy)) };
    if (solid.some((b) => inner.x <= b.x + b.w && inner.x + inner.w >= b.x && inner.y <= b.y + b.h && inner.y + inner.h >= b.y)) return false;
    return !strokes.some((s) => ((s.y1 === s.y2) === (p.dy === 0)) && s.x1 < a.x + a.w + 4 && s.x2 > a.x - 4 && s.y1 < a.y + a.h + 4 && s.y2 > a.y - 4);
  };
  const spot = (p) => after(Y, Math.round(p.out.y * 100) / 100) * W + after(X, Math.round(p.out.x * 100) / 100);
  const goals = new Map();
  for (const p of to) if (free(p)) goals.set(spot(p) * 2 + (p.dx ? 0 : 1), p);
  if (!goals.size) return null;

  /* ---- shortest path; a state is a crossing of lanes and which way the line runs ---- */
  const far = [...goals.values()].map((p) => p.out);
  const guess = (at) => { const x = X[at % W], y = Y[(at / W) | 0]; let m = Infinity; for (const g of far) m = Math.min(m, Math.abs(g.x - x) + Math.abs(g.y - y)); return m; };
  const cost = new Float64Array(W * H * 2).fill(Infinity), back = new Int32Array(W * H * 2).fill(-1), first = new Map(), heap = new Heap();
  for (const p of from) {
    if (!free(p)) continue;
    const s = spot(p) * 2 + (p.dx ? 0 : 1);
    if (p.cost < cost[s]) { cost[s] = p.cost; first.set(s, p); heap.push(p.cost + guess(s >> 1), s); }
  }
  let end = -1;
  while (heap.a.length) {
    const [k, s] = heap.pop(), at = s >> 1, run = s & 1, i = at % W, j = (at / W) | 0;
    if (k > cost[s] + guess(at) + 1e-6) continue;
    if (goals.has(s)) { end = s; break; }
    const go = (next, way, c) => { const v = cost[s] + c, t = next * 2 + way; if (v < cost[t] - 1e-9) { cost[t] = v; back[t] = s; heap.push(v + guess(next), t); } };
    go(at, 1 - run, TURN);
    if (!run) { if (i + 1 < W) go(at + 1, 0, right[at] + X[i + 1] - X[i]); if (i) go(at - 1, 0, right[at - 1] + X[i] - X[i - 1]); } else { if (j + 1 < H) go(at + W, 1, down[at] + Y[j + 1] - Y[j]); if (j) go(at - W, 1, down[at - W] + Y[j] - Y[j - 1]); }
  }
  if (end < 0) return null;
  const pts = [goals.get(end).at];
  let s = end;
  for (; s >= 0; s = back[s]) { const at = s >> 1; pts.push({ x: X[at % W], y: Y[(at / W) | 0] }); if (back[s] < 0) break; }
  const start = first.get(s);
  pts.push(start.at);
  pts.reverse();
  // Lanes are rounded, so the piece at each card takes the exact place of its neighbour.
  const line = [start.at];
  for (const p of pts.slice(1)) {
    const a = line[line.length - 1], b = line[line.length - 2];
    const q = { x: Math.abs(p.x - a.x) < 0.02 ? a.x : p.x, y: Math.abs(p.y - a.y) < 0.02 ? a.y : p.y };
    if (q.x === a.x && q.y === a.y) continue;
    if (b && ((b.x === a.x && a.x === q.x) || (b.y === a.y && a.y === q.y))) line[line.length - 1] = q; else line.push(q);
  }
  const z = line[line.length - 1], y = line[line.length - 2];
  if (y.x !== z.x && y.y !== z.y) { if (goals.get(end).dx) y.y = z.y; else y.x = z.x; }
  return line;
}

/** Words on their own line, on a white plate, clear of everything else. */
function placeWords(text, own, solid, strokes, size) {
  const w = measure(text, size) + 4, h = size * 1.3;
  const spots = [];
  for (const s of own) {
    const flat = s.y1 === s.y2, long = flat ? s.x2 - s.x1 : s.y2 - s.y1;
    if (long < (flat ? w : h) + 14) continue;
    for (const f of [0.5, 0.35, 0.65, 0.2, 0.8]) {
      const cx = flat ? s.x1 + long * f : s.x1, cy = flat ? s.y1 : s.y1 + long * f;
      if (flat ? cx - w / 2 < s.x1 + 5 || cx + w / 2 > s.x2 - 5 : cy - h / 2 < s.y1 + 5 || cy + h / 2 > s.y2 - 5) continue;
      spots.push({ x: cx - w / 2, y: cy - h / 2, w, h, rank: Math.abs(f - 0.5) - (flat ? 0.4 : 0) - long / 2000 });
      if (!flat) for (const x of [cx + 3, cx - 3 - w]) spots.push({ x, y: cy - h / 2, w, h, rank: Math.abs(f - 0.5) + 0.3 });
    }
  }
  const hits = (a, b, m) => a.x < b.x + b.w + m && a.x + a.w > b.x - m && a.y < b.y + b.h + m && a.y + a.h > b.y - m;
  const ok = (p) => !solid.some((b) => hits(p, b, 2)) && !strokes.some((s) => hits(p, { x: s.x1, y: s.y1, w: s.x2 - s.x1, h: s.y2 - s.y1 }, 1.5))
    && own.filter((s) => hits(p, { x: s.x1, y: s.y1, w: s.x2 - s.x1, h: s.y2 - s.y1 }, 0.5)).length <= 1;
  const best = spots.sort((a, b) => a.rank - b.rank).find(ok);
  return best && { x: best.x, y: best.y, w, h };
}
