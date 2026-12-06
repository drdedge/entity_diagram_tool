// Rubric assertions, run against emitted geometry (R1-R7). Violations are errors.
// These are the same checks FR-6 wires into every render, so a bad chart cannot
// be produced, not merely detected after the fact.
import { measure, isWidow } from '../src/core/metrics.mjs';
import { contrast } from '../src/core/theme.mjs';
import { pctChipPlan } from '../src/core/layout.mjs';

const EPS = 1e-6;
const INSET = 0.4; // touching a box edge is legal; entering it is not

const segsOf = (geo) => {
  const out = [];
  for (const b of geo.buses) {
    if (Math.abs(b.trunk.y1 - b.trunk.y0) > EPS) out.push({ id: `${b.id}/trunk`, kind: 'trunk', bus: b, x1: b.trunk.x, y1: b.trunk.y0, x2: b.trunk.x, y2: b.trunk.y1, nodes: [b.parent] });
    if (Math.abs(b.bar.x1 - b.bar.x0) > EPS) out.push({ id: `${b.id}/bar`, kind: 'bar', bus: b, x1: b.bar.x0, y1: b.bar.y, x2: b.bar.x1, y2: b.bar.y, nodes: [] });
    for (const d of b.drops) out.push({ id: `${b.id}/drop:${d.child}`, kind: 'drop', bus: b, x1: d.x, y1: d.y0, x2: d.x, y2: d.y1, nodes: [d.child.replace(/^~p:/, '')] });
  }
  return out;
};
const isV = (s) => Math.abs(s.x1 - s.x2) < EPS;
const isH = (s) => Math.abs(s.y1 - s.y2) < EPS;
const segLen = (s) => Math.abs(s.x2 - s.x1) + Math.abs(s.y2 - s.y1);

function segHitsRect(s, r, inset = INSET) {
  const rx0 = r.x + inset, rx1 = r.x + r.w - inset, ry0 = r.y + inset, ry1 = r.y + r.h - inset;
  if (rx1 <= rx0 || ry1 <= ry0) return false;
  const sx0 = Math.min(s.x1, s.x2), sx1 = Math.max(s.x1, s.x2);
  const sy0 = Math.min(s.y1, s.y2), sy1 = Math.max(s.y1, s.y2);
  return sx0 < rx1 && sx1 > rx0 && sy0 < ry1 && sy1 > ry0;
}
const rectHit = (a, b) => a.x < b.x + b.w - EPS && a.x + a.w > b.x + EPS && a.y < b.y + b.h - EPS && a.y + a.h > b.y + EPS;

function overlapLen(a, b) {
  if (isV(a) && isV(b) && Math.abs(a.x1 - b.x1) < 0.05) {
    const lo = Math.max(Math.min(a.y1, a.y2), Math.min(b.y1, b.y2));
    const hi = Math.min(Math.max(a.y1, a.y2), Math.max(b.y1, b.y2));
    return Math.max(0, hi - lo);
  }
  if (isH(a) && isH(b) && Math.abs(a.y1 - b.y1) < 0.05) {
    const lo = Math.max(Math.min(a.x1, a.x2), Math.min(b.x1, b.x2));
    const hi = Math.min(Math.max(a.x1, a.x2), Math.max(b.x1, b.x2));
    return Math.max(0, hi - lo);
  }
  return 0;
}

// Perpendicular distance between two parallel axis-aligned segments, and whether
// their projections overlap at all. Returns null when they are not parallel or do
// not face each other.
function parallelGap(a, b) {
  if (isV(a) && isV(b)) {
    const lo = Math.max(Math.min(a.y1, a.y2), Math.min(b.y1, b.y2));
    const hi = Math.min(Math.max(a.y1, a.y2), Math.max(b.y1, b.y2));
    if (hi - lo <= EPS) return null;
    return Math.abs(a.x1 - b.x1);
  }
  if (isH(a) && isH(b)) {
    const lo = Math.max(Math.min(a.x1, a.x2), Math.min(b.x1, b.x2));
    const hi = Math.min(Math.max(a.x1, a.x2), Math.max(b.x1, b.x2));
    if (hi - lo <= EPS) return null;
    return Math.abs(a.y1 - b.y1);
  }
  return null;
}

// Distance from a point to an axis-aligned segment (clamped, so a point beyond the
// segment's end is measured to the end, not to the infinite line).
function pointSegDist(px, py, s) {
  const x = Math.min(Math.max(px, Math.min(s.x1, s.x2)), Math.max(s.x1, s.x2));
  const y = Math.min(Math.max(py, Math.min(s.y1, s.y2)), Math.max(s.y1, s.y2));
  return Math.hypot(px - x, py - y);
}

const polySegs = (P) => {
  const out = [];
  for (let i = 1; i < P.length; i++) out.push({ i, x1: P[i - 1].x, y1: P[i - 1].y, x2: P[i].x, y2: P[i].y });
  const a = P[P.length - 1], b = P[0];
  if (Math.abs(a.x - b.x) > EPS || Math.abs(a.y - b.y) > EPS) out.push({ i: P.length, x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  return out;
};

function pointInPoly(pt, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
    if ((yi > pt.y) !== (yj > pt.y) && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function runAssertions(geo, theme, model) {
  const F = [];
  const fail = (code, msg, subject) => F.push({ code, severity: 'error', subject: subject ?? '', message: msg });
  const warn = (code, msg, subject) => F.push({ code, severity: 'warn', subject: subject ?? '', message: msg });
  const byId = new Map(geo.nodes.map((n) => [n.id, n]));
  const U = geo.canvas.grid;
  const segs = segsOf(geo);

  /* ---------------- R1 connector discipline ---------------- */
  for (const e of geo.edges) {
    for (let i = 1; i < e.points.length; i++) {
      const a = e.points[i - 1], b = e.points[i];
      if (Math.abs(a.x - b.x) > EPS && Math.abs(a.y - b.y) > EPS) fail('R1.1', `edge ${e.id} segment ${i} is diagonal (${a.x},${a.y})->(${b.x},${b.y})`, e.id);
    }
  }
  for (const s of segs) if (!isV(s) && !isH(s)) fail('R1.1', `segment ${s.id} is neither vertical nor horizontal`, s.id);

  // R1.2 one bus per parent per row
  const busKey = new Map();
  for (const b of geo.buses) {
    if ((b.kind || 'comb') !== 'comb') continue; // side/merge routes are not sibling runs
    const k = `${b.parent}|${b.row}`;
    if (busKey.has(k)) fail('R1.2', `parent ${b.parent} row ${b.row} has more than one bus record`, b.parent);
    busKey.set(k, b);
  }
  const edgeByBus = new Map();
  for (const e of geo.edges) {
    if (!e.bus) { fail('R1.2', `edge ${e.id} is not bundled onto a bus`, e.id); continue; }
    if (!edgeByBus.has(e.bus)) edgeByBus.set(e.bus, []);
    edgeByBus.get(e.bus).push(e);
  }

  // R1.3 connectors vs node boxes
  for (const s of segs) {
    for (const nd of geo.nodes) {
      if (s.nodes.includes(nd.id)) continue;
      if (s.bus?.parent === nd.id) continue;
      if (s.bus?.children?.includes(nd.id)) continue;
      if (segHitsRect(s, nd)) fail('R1.3', `segment ${s.id} crosses node box ${nd.id}`, nd.id);
    }
  }
  // R1.4 connectors vs label boxes
  for (const s of segs) {
    for (const l of geo.labels) {
      if (l.edge && s.id.includes(l.edge.split('->')[1] || '\u0000')) continue;
      if (segHitsRect(s, l, 0.05)) {
        const own = geo.edges.find((e) => e.id === l.edge);
        if (own && own.bus === s.bus?.id) continue; // its own bus is knocked out
        fail('R1.4', `segment ${s.id} crosses label ${l.id}`, l.id);
      }
    }
  }
  // R1.5 connectors vs group / overlay borders (a border crossed by an edge that
  // legitimately enters the group is whitelisted)
  const borderSegs = [];
  for (const gr of geo.groups) {
    borderSegs.push({ id: `${gr.id}/L`, x1: gr.x, y1: gr.y, x2: gr.x, y2: gr.y + gr.h, group: gr });
    borderSegs.push({ id: `${gr.id}/R`, x1: gr.x + gr.w, y1: gr.y, x2: gr.x + gr.w, y2: gr.y + gr.h, group: gr });
    borderSegs.push({ id: `${gr.id}/T`, x1: gr.x, y1: gr.y, x2: gr.x + gr.w, y2: gr.y, group: gr });
    borderSegs.push({ id: `${gr.id}/B`, x1: gr.x, y1: gr.y + gr.h, x2: gr.x + gr.w, y2: gr.y + gr.h, group: gr });
  }
  const crossesAt = (a, b) => {
    if (isV(a) && isH(b)) {
      const inX = a.x1 > Math.min(b.x1, b.x2) + EPS && a.x1 < Math.max(b.x1, b.x2) - EPS;
      const inY = b.y1 > Math.min(a.y1, a.y2) + EPS && b.y1 < Math.max(a.y1, a.y2) - EPS;
      return inX && inY;
    }
    if (isH(a) && isV(b)) return crossesAt(b, a);
    return false;
  };
  for (const s of segs) {
    for (const bs of borderSegs) {
      if (!crossesAt(s, bs)) continue;
      const grp = bs.group;
      const inside = (id) => grp.members.includes(id);
      const p = s.bus?.parent, kids = s.bus?.children || [];
      const declared = (s.bus?.exits_groups || []).includes(grp.id);
      const legit = declared || kids.some((k) => inside(k) !== inside(p)) || (p && !inside(p) && kids.some(inside));
      if (!legit) fail('R1.5', `segment ${s.id} crosses group border ${bs.id} without entering it`, grp.id);
    }
  }
  // R1.6 collinear overlaps and too-close parallel runs. The second clause was
  // asserted in the rubric and unimplemented: two runs 1pt apart read as one
  // thick line, so proximity is checked as well as overlap.
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const a = segs[i], b = segs[j];
      if (a.bus === b.bus) continue;
      const ol = overlapLen(a, b);
      if (ol > 0.05) fail('R1.6a', `segments ${a.id} and ${b.id} overlap collinearly over ${ol.toFixed(2)}pt`, a.id);
      const gap = parallelGap(a, b);
      if (gap !== null && gap > 0.05 && gap < theme.bus.min_segment - 0.01) {
        fail('R1.6b', `parallel runs ${a.id} and ${b.id} are ${gap.toFixed(2)}pt apart, below the ${theme.bus.min_segment}pt minimum`, a.id);
      }
    }
  }
  // R1.7 drops vertical and anchored
  for (const b of geo.buses) {
    for (const d of b.drops) {
      if (Math.abs(d.y1 - d.y0) < EPS) continue;
      const cid = d.child.replace(/^~p:/, '');
      const nd = byId.get(cid);
      if (!nd) continue;
      const isParentDrop = d.child.startsWith('~p:');
      const nParents = (model?.holdings || []).filter((h) => h.child === cid).length;
      if (!isParentDrop && nParents <= 1) {
        const cx = nd.x + nd.w / 2;
        if (Math.abs(d.x - cx) > 0.001) fail('R1.7a', `drop into ${cid} is at x=${d.x} but the box centre is ${cx}`, cid);
      } else {
        if (d.x <= nd.x + EPS || d.x >= nd.x + nd.w - EPS) fail('R1.7b', `drop into ${cid} at x=${d.x} is outside its top edge`, cid);
      }
    }
  }
  // R1.8 minimum segment length
  for (const s of segs) {
    const L = segLen(s);
    if (L > EPS && L < theme.bus.min_segment - 0.01) fail('R1.8', `segment ${s.id} is ${L.toFixed(2)}pt, below the ${theme.bus.min_segment}pt minimum`, s.id);
  }
  /* R1.9 (added after the open-sided-table finding, 2026-07-30). Every R1 clause
     passed on a multi-row comb whose wrap riser hung `bus.spine_offset` LEFT of the
     whole block: each segment was orthogonal, long enough, non-overlapping and
     correctly anchored, and yet 184pt of golden 2's bar — 31% of the chart width —
     had nothing attached to it, so the comb read as an open-sided table missing its
     right border. What no clause said was that a bus segment may not run beyond the
     geometry it connects. Two halves:
       (a) the bar stays within the x-span of its own drops and its own riser;
       (b) the riser itself is attached — it leaves the parent's centre line, or it
           branches off the row it feeds from a point inside that row's drop span.
     (a) alone is not enough: it is satisfied by stretching the bar out to a riser
     that is itself outside the row, which is precisely the defect. */
  for (const b of geo.buses) {
    const xs = b.drops.map((d) => d.x);
    if (!xs.length) continue;
    const dropLo = Math.min(...xs), dropHi = Math.max(...xs);
    const lo = Math.min(dropLo, b.trunk.x), hi = Math.max(dropHi, b.trunk.x);
    const over = Math.max(lo - b.bar.x0, b.bar.x1 - hi);
    if (over > 0.01) {
      fail('R1.9a', `bus ${b.id} bar spans x ${b.bar.x0}..${b.bar.x1} but its attachments only reach `
        + `${lo}..${hi} (drops at ${xs.join(', ')}; riser at x=${b.trunk.x}): ${over.toFixed(2)}pt of bar `
        + `has nothing on it`, b.id);
    }
    const p = byId.get(b.parent);
    const onParentCentre = p ? Math.abs(b.trunk.x - (p.x + p.w / 2)) < 0.01 : false;
    const insideRow = b.trunk.x > dropLo - 0.01 && b.trunk.x < dropHi + 0.01;
    if (!onParentCentre && !insideRow) {
      fail('R1.9b', `bus ${b.id} riser is at x=${b.trunk.x}, neither on ${b.parent}'s centre line`
        + `${p ? ` (x=${p.x + p.w / 2})` : ''} nor inside its own row's drop span (${dropLo}..${dropHi}): `
        + `a riser outside the row extent forces the bar out to meet it`, b.id);
    }
  }

  /* ---------------- R2 alignment / uniform geometry ---------------- */
  const levels = new Map();
  for (const nd of geo.nodes) {
    const k = `${nd.rank}|${nd.row}`;
    if (!levels.has(k)) levels.set(k, []);
    levels.get(k).push(nd);
  }
  for (const [k, list] of levels) {
    const ys = new Set(list.map((x) => x.y));
    if (ys.size > 1) fail('R2.1', `level ${k} has ${ys.size} distinct tops: ${[...ys].join(', ')}`, k);
    const hs = new Set(list.map((x) => x.h));
    if (hs.size > 1) fail('R2.2', `level ${k} has ${hs.size} distinct heights: ${[...hs].join(', ')}`, k);
  }
  const widths = new Set(geo.nodes.map((x) => x.w));
  if (widths.size > 2) fail('R2.3', `${widths.size} distinct box widths in use: ${[...widths].sort().join(', ')}`);
  for (const nd of geo.nodes) {
    for (const key of ['x', 'y', 'w', 'h']) {
      if (Math.abs(nd[key] / U - Math.round(nd[key] / U)) > 1e-9) fail('R2.5', `node ${nd.id} ${key}=${nd[key]} is off the ${U}pt grid`, nd.id);
    }
  }
  const radii = new Set(geo.nodes.map((x) => x.style.radius));
  if (radii.size > 1) fail('R2.6', `${radii.size} distinct corner radii in use`);
  // R2.4 equal gutters within each sibling run. Measured on SUBTREE BLOCKS: when
  // siblings carry subtrees of different widths, equal box gaps and centred
  // parents are mutually exclusive, and the deck convention is equal blocks.
  const blk = (nd) => nd.block || { x: nd.x, w: nd.w };
  for (const b of geo.buses) {
    if ((b.kind || 'comb') !== 'comb') continue;
    const outs = new Set(b.outside || []);
    const kids = b.children.filter((c) => !outs.has(c)).map((c) => byId.get(c)).filter(Boolean).sort((p, q) => blk(p).x - blk(q).x);
    if (kids.length < 3) continue;
    const gaps = [];
    for (let i = 1; i < kids.length; i++) gaps.push(Math.round((blk(kids[i]).x - (blk(kids[i - 1]).x + blk(kids[i - 1]).w)) * 1000) / 1000);
    const uniq = [...new Set(gaps)];
    if (uniq.length > 1) fail('R2.4', `sibling block gutters under ${b.parent} row ${b.row} differ: ${uniq.join(', ')}`, b.parent);
  }
  // R2.7 comb rows centred beneath the parent
  for (const b of geo.buses) {
    if ((b.kind || 'comb') !== 'comb') continue;
    const p = byId.get(b.parent);
    if (!p) continue;
    const outs2 = new Set(b.outside || []);
    const kids = b.children.filter((c) => !outs2.has(c)).map((c) => byId.get(c)).filter(Boolean);
    if (!kids.length) continue;
    const left = Math.min(...kids.map((k) => blk(k).x)), right = Math.max(...kids.map((k) => blk(k).x + blk(k).w));
    const rowCentre = (left + right) / 2, pc = p.x + p.w / 2;
    if (Math.abs(rowCentre - pc) > U / 2 + 1e-9) {
      const rows = geo.buses.filter((x) => x.parent === b.parent).length;
      if (rows > 1) fail('R2.7', `comb row ${b.row} under ${b.parent} is off-centre by ${(rowCentre - pc).toFixed(2)}pt`, b.parent);
    }
  }

  /* ---------------- R3 compactness ---------------- */
  const reg = geo.canvas.region;
  const t = geo.canvas.transform;
  const bb = geo.diagnostics.bbox;
  const sw = bb.w * t.scale, sh = bb.h * t.scale;
  if (sw > reg.w + 0.5 || sh > reg.h + 0.5) fail('R3.1', `scaled chart ${sw.toFixed(1)}x${sh.toFixed(1)} overflows the region ${reg.w}x${reg.h}`);
  // R3.3 is an ERROR: the rubric says a tall skinny chart on a wide region is a
  // fail, and it emitted a warning here, so two adversarial models exported clean.
  const ratio = geo.canvas.aspect / geo.canvas.region_aspect;
  if (ratio < 0.65 || ratio > 1.35) fail('R3.3', `chart aspect ${geo.canvas.aspect} is ${(ratio * 100 - 100).toFixed(0)}% from the region aspect ${geo.canvas.region_aspect} (bar +-35%)`);

  /* ---------------- R4 / R5 text and legibility ---------------- */
  for (const nd of geo.nodes) {
    const T = nd.text;
    const maxW = nd.w - 2 * theme.box.padding_x;
    for (const ln of T.lines) {
      const w = measure(ln, T.font_size);
      if (w > maxW + 0.01) fail('R4.1', `node ${nd.id} line "${ln}" is ${w.toFixed(1)}pt wide in a ${maxW}pt text box`, nd.id);
    }
    const src = (T.used_short ? (model?.entities || []).find((e) => e.id === nd.id)?.short : T.full_name) || T.full_name;
    const joined = T.lines.join(' ').replace(/\s+/g, ' ').trim();
    if (joined !== String(src).replace(/\s+/g, ' ').trim()) fail('R4.2', `node ${nd.id} text does not reassemble to its source string`, nd.id);
    if (/(\u2026|\.\.\.)$/.test(joined) && !/(\u2026|\.\.\.)$/.test(String(src))) fail('R4.3', `node ${nd.id} text appears truncated`, nd.id);
    if (T.used_short && !T.full_name) fail('R4.3', `node ${nd.id} fell back to a short name without carrying the full name`, nd.id);
    if (T.lines.length > 1 && isWidow(T.lines[T.lines.length - 1])) fail('R4.4', `node ${nd.id} last line "${T.lines[T.lines.length - 1]}" is a widow`, nd.id);
    const textH = T.lines.length * T.font_size * T.line_height + (T.jurisdiction ? T.jurisdiction.font_size * T.line_height : 0);
    if (textH > nd.h - 2 * theme.box.padding_y + 0.01) fail('R4.1', `node ${nd.id} text block ${textH.toFixed(1)}pt exceeds the ${(nd.h - 2 * theme.box.padding_y).toFixed(1)}pt available`, nd.id);
    const c = contrast(T.colour, nd.style.fill);
    if (c < 4.5) fail('R5.2', `node ${nd.id} text/fill contrast is ${c.toFixed(2)}:1`, nd.id);
    const rendered = T.font_size * t.scale;
    if (rendered < theme.type.legibility_floor - 0.05) fail('R5.1a', `node ${nd.id} name renders at ${rendered.toFixed(2)}pt, below the ${theme.type.legibility_floor}pt primary floor`, nd.id);
    const sec = theme.type.legibility_floor_secondary ?? 7;
    if (T.jurisdiction && T.jurisdiction.font_size * t.scale < sec - 0.05) fail('R5.1b', `node ${nd.id} jurisdiction renders at ${(T.jurisdiction.font_size * t.scale).toFixed(2)}pt, below the ${sec}pt secondary floor`, nd.id);
    // FR-30 box-mode % chips are annotation type: the R5.1b floor applies to the
    // chip after scaling, and text-fit must have accounted for it (R17.4).
    for (const b of nd.badges || []) {
      if (b.kind !== 'pct') continue;
      if (b.font_size * t.scale < sec - 0.05) fail('R5.1b', `node ${nd.id} % chip renders at ${(b.font_size * t.scale).toFixed(2)}pt, below the ${sec}pt secondary floor`, nd.id);
      const need = measure(b.text, b.font_size, true);
      if (b.w + 1e-6 < need) fail('R4.1', `node ${nd.id} % chip box is ${b.w.toFixed(2)}pt wide for ${need.toFixed(2)}pt of chip text`, nd.id);
      if (b.w > nd.w - 8 + 1e-6) fail('R4.1', `node ${nd.id} % chip (${b.w.toFixed(2)}pt) is wider than the ${nd.w}pt card accommodates`, nd.id);
    }
  }
  const fills = new Set(geo.nodes.map((x) => x.style.fill));
  if (fills.size > 4) fail('R5.5', `${fills.size} distinct role fills in use (max 4)`);
  // R5.4 no colour-only meaning
  const roleFill = new Map();
  for (const nd of geo.nodes) {
    if (!roleFill.has(nd.style.role)) roleFill.set(nd.style.role, { fill: nd.style.fill, badge: (nd.roles || []).length > 0, dash: nd.style.dash });
  }
  for (const [role, v] of roleFill) {
    if (role === 'default' || role === 'sponsor' || role === 'management') continue;
    if (!v.badge && v.dash === 'none') fail('R5.4', `role "${role}" is distinguished by fill alone`, role);
  }

  /* ---------------- R6 labels ---------------- */
  // R6.1/R6.2 are measured against the DROP SEGMENT taken from bus geometry, never
  // against the label's own emitted anchor. The old check computed
  // hypot(anchor - (label.x - offset_x), anchor.y - label centre), which is zero by
  // construction for every label the label engine emits: it compared the engine's
  // output with itself and could not fail. A label placed 200pt from its drop
  // passed. The drop for edge p->c is the drop in the edge's own bus keyed by the
  // child, or by `~p:<parent>` on a merge bus where several parents drop into one
  // child.
  const edgeById = new Map(geo.edges.map((e) => [e.id, e]));
  const busById = new Map(geo.buses.map((b) => [b.id, b]));
  const dropFor = (edgeId) => {
    const e = edgeById.get(edgeId);
    if (!e) return null;
    const b = busById.get(e.bus);
    if (!b) return null;
    return b.drops.find((d) => d.child === e.child)
      || b.drops.find((d) => d.child === `~p:${e.parent}`)
      || null;
  };
  const labelled = new Set();
  for (const l of geo.labels) {
    const d = dropFor(l.edge);
    if (!d) {
      fail('R6.1', `label ${l.id} has no drop segment in the geometry of its edge (${l.edge}) to be measured against`, l.id);
    } else {
      const seg = { x1: d.x, y1: d.y0, x2: d.x, y2: d.y1 };
      // the label's left-centre is the point that must sit on the drop, offset by
      // exactly label.offset_x; the residual is what the 2pt bar applies to
      const dist = pointSegDist(l.x, l.y + l.h / 2, seg);
      const residual = Math.abs(dist - theme.label.offset_x);
      if (residual > theme.label.max_anchor_delta + 1e-6) {
        fail('R6.1', `label ${l.id} left-centre is ${dist.toFixed(2)}pt from its drop segment `
          + `(x=${d.x}, y ${d.y0}..${d.y1}); with the ${theme.label.offset_x}pt right-of-line offset that is `
          + `${residual.toFixed(2)}pt off, above the ${theme.label.max_anchor_delta}pt bar`, l.id);
      }
      if (l.x < d.x + theme.label.offset_x - 1e-6) {
        fail('R6.2a', `label ${l.id} starts at x=${l.x}, left of its drop at x=${d.x} plus the ${theme.label.offset_x}pt offset`, l.id);
      }
      // R6.2 second clause, previously unimplemented: the label sits in the upper
      // third of the drop. Measured on the label's vertical centre, because the
      // label box is taller than the upper third of a short drop.
      const y0 = Math.min(d.y0, d.y1), y1 = Math.max(d.y0, d.y1);
      const third = y0 + (y1 - y0) / 3;
      const cy = l.y + l.h / 2;
      if (cy < y0 - 1e-6 || cy > third + 1e-6) {
        fail('R6.2b', `label ${l.id} centre y=${cy.toFixed(2)} is outside the upper third of its drop `
          + `(${y0.toFixed(2)}..${third.toFixed(2)})`, l.id);
      }
    }
    if (!l.knockout || l.knockout === 'none') fail('R6.6', `label ${l.id} has no knockout`, l.id);
    if (l.knockout && l.knockout !== 'none') {
      const need = measure(l.text, l.font_size);
      if (l.w + 1e-6 < need) fail('R6.6', `label ${l.id} knockout is ${l.w.toFixed(2)}pt wide for ${need.toFixed(2)}pt of text`, l.id);
      if (l.h + 1e-6 < l.font_size) fail('R6.6', `label ${l.id} knockout is ${l.h.toFixed(2)}pt tall for ${l.font_size}pt type`, l.id);
    }
    labelled.add(l.edge);
  }
  for (let i = 0; i < geo.labels.length; i++) {
    for (let j = i + 1; j < geo.labels.length; j++) {
      if (rectHit(geo.labels[i], geo.labels[j])) fail('R6.3', `labels ${geo.labels[i].id} and ${geo.labels[j].id} overlap`, geo.labels[i].id);
    }
    for (const nd of geo.nodes) if (rectHit(geo.labels[i], nd)) fail('R6.3', `label ${geo.labels[i].id} overlaps node ${nd.id}`, nd.id);
    for (const gr of geo.groups) if (rectHit(geo.labels[i], { x: gr.label_box.x, y: gr.label_box.y, w: gr.label_box.w, h: gr.label_box.h })) fail('R6.3', `label ${geo.labels[i].id} overlaps group label ${gr.id}`, gr.id);
    for (const nd of geo.nodes) {
      for (const b of nd.badges || []) {
        if (b.kind === 'pct' && rectHit(geo.labels[i], b)) fail('R6.3', `label ${geo.labels[i].id} overlaps the % chip on ${nd.id}`, nd.id);
      }
    }
  }
  const policy = geo.manifest.label_policy;
  /* R6.4/R6.5, MODE-AWARE (R17.4/R17.5). In `pct_position: box` a single-parent
   * holding's % is carried by exactly one chip on the child card and NO connector
   * label exists for it; a multi-parent child, or an entity whose chip could not
   * be placed, falls back to on-line labels and owes every line-mode bar above.
   * The plan is recomputed from the model with the engine's own pctChipPlan(), so
   * this check and the layout cannot drift apart. Line mode is byte-for-byte the
   * check it always was.
   */
  const plan = pctChipPlan(model || {});
  const pctChipsFor = (childId, edgeId) => {
    const nd = byId.get(childId);
    return ((nd && nd.badges) || []).filter((b) => b.kind === 'pct' && b.edge === edgeId);
  };
  for (const e of geo.edges) {
    if (e.pct === null || e.pct === undefined) continue;
    const has = labelled.has(e.id);
    if (policy === 'suppress-100' && e.pct === 100) {
      if (has) fail('R6.4', `edge ${e.id} is 100% but a label was emitted under suppress-100`, e.id);
      if (plan.mode === 'box' && pctChipsFor(e.child, e.id).length) fail('R6.4', `edge ${e.id} is 100% but a % chip was emitted under suppress-100`, e.id);
      continue;
    }
    if (plan.mode === 'box' && plan.chips.has(e.child)) {
      const chips = pctChipsFor(e.child, e.id);
      if (has && chips.length) fail('R6.5', `edge ${e.id} carries both an on-line label and a % chip in box mode`, e.id);
      if (!has && chips.length !== 1) fail('R6.5', `edge ${e.id} carries ${e.pct}% in box mode but ${chips.length === 0 ? 'no % chip and no fallback label' : `${chips.length} chips`} (exactly one chip, or a warned fallback label, is required)`, e.id);
      if (!has && chips.length === 1) {
        const want = plan.chips.get(e.child);
        if (chips[0].text !== want.text) fail('R6.4', `edge ${e.id} chip reads "${chips[0].text}" but the DL-4 policy text is "${want.text}"`, e.id);
        if (policy === 'grey-100' && e.pct === 100 && !chips[0].muted) fail('R6.4', `edge ${e.id} is 100% but its chip is not muted under grey-100`, e.id);
      }
      if (has && !chips.length && policy === 'grey-100' && e.pct === 100) {
        // geometric fallback: the on-line label owes the same DL-4 policy
        const l = geo.labels.find((x) => x.edge === e.id);
        if (l && !l.muted) fail('R6.4', `edge ${e.id} is 100% but its fallback label is not muted under grey-100`, e.id);
      }
      continue;
    }
    if (!has) fail('R6.5', `edge ${e.id} carries ${e.pct}% but has no label`, e.id);
    if (policy === 'grey-100' && e.pct === 100) {
      const l = geo.labels.find((x) => x.edge === e.id);
      if (l && !l.muted) fail('R6.4', `edge ${e.id} is 100% but its label is not muted under grey-100`, e.id);
    }
  }
  const dупe = new Map();
  for (const l of geo.labels) { dупe.set(l.edge, (dупe.get(l.edge) || 0) + 1); }
  for (const [e, cnt] of dупe) if (cnt > 1) fail('R6.5', `edge ${e} has ${cnt} labels`, e);

  /* ---------------- R7 groups / overlays / legend ---------------- */
  for (const gr of geo.groups) {
    for (const m of gr.members) {
      const nd = byId.get(m);
      if (!nd || nd.external) continue;
      if (!(nd.x >= gr.x - EPS && nd.x + nd.w <= gr.x + gr.w + EPS && nd.y >= gr.y - EPS && nd.y + nd.h <= gr.y + gr.h + EPS)) {
        fail('R7.1', `group ${gr.id} does not enclose member ${m}`, gr.id);
      }
    }
    for (const nd of geo.nodes) {
      if (gr.members.includes(nd.id)) continue;
      const cx = nd.x + nd.w / 2, cy = nd.y + nd.h / 2;
      if (cx > gr.x && cx < gr.x + gr.w && cy > gr.y && cy < gr.y + gr.h) {
        const nested = geo.groups.some((o) => o.depth > gr.depth && o.members.includes(nd.id) && o.x >= gr.x - EPS && o.x + o.w <= gr.x + gr.w + EPS);
        const inSub = geo.groups.some((o) => o.id !== gr.id && o.members.includes(nd.id) && isNestedIn(o, gr));
        if (!nested && !inSub) fail('R7.1', `group ${gr.id} encloses non-member ${nd.id}`, gr.id);
      }
    }
  }
  // R7.1 padding: containment is not enough — the rubric asks for exactly
  // `group_box.padding` clearance on the tight side. Measured on all four sides.
  const PAD = theme.group_box.padding;
  for (const gr of geo.groups) {
    // The enclosed set is member nodes AND nested child boxes. Measuring nodes
    // only made a nested parent report 2x padding (its own plus the child's) and
    // fail unconditionally — the box is correctly hugging the child box, which is
    // the tightest thing inside it.
    const mem = gr.members.map((m) => byId.get(m)).filter((n) => n && !n.external)
      .map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h }));
    for (const o of geo.groups) {
      if (o.id === gr.id || o.depth <= gr.depth) continue;
      if (o.x >= gr.x - EPS && o.x + o.w <= gr.x + gr.w + EPS
        && o.y >= gr.y - EPS && o.y + o.h <= gr.y + gr.h + EPS) {
        mem.push({ x: o.x, y: o.y, w: o.w, h: o.h });
      }
    }
    if (!mem.length) continue;
    const clear = {
      left: Math.min(...mem.map((n) => n.x - gr.x)),
      right: Math.min(...mem.map((n) => gr.x + gr.w - (n.x + n.w))),
      top: Math.min(...mem.map((n) => n.y - gr.y)),
      bottom: Math.min(...mem.map((n) => gr.y + gr.h - (n.y + n.h))),
    };
    for (const [side, v] of Object.entries(clear)) {
      if (v < PAD - 0.01) fail('R7.1b', `group ${gr.id} leaves only ${v}pt clearance on the ${side} (token group_box.padding is ${PAD}pt)`, gr.id);
    }
    const tight = Math.min(...Object.values(clear));
    if (Math.abs(tight - PAD) > 0.01) {
      fail('R7.1c', `group ${gr.id} tight-side clearance is ${tight}pt, not the ${PAD}pt `
        + `group_box.padding (clearances ${JSON.stringify(clear)})`, gr.id);
    }
  }
  // R7.2 nesting + shading ladder index = nesting depth
  const ladderFill = theme.colour.group.fill, ladderStroke = theme.colour.group.stroke;
  for (const gr of geo.groups) {
    const wantFill = ladderFill[Math.min(gr.depth, ladderFill.length - 1)];
    const wantStroke = ladderStroke[Math.min(gr.depth, ladderStroke.length - 1)];
    if (gr.style.fill !== wantFill) fail('R7.2b', `group ${gr.id} at depth ${gr.depth} is filled ${gr.style.fill}, but rung ${gr.depth} of the shading ladder is ${wantFill}`, gr.id);
    if (gr.style.stroke !== wantStroke) fail('R7.2b', `group ${gr.id} at depth ${gr.depth} is stroked ${gr.style.stroke}, but rung ${gr.depth} of the ladder is ${wantStroke}`, gr.id);
    if (!gr.depth) continue;
    const parent = geo.groups.find((o) => o.depth === gr.depth - 1 && isNestedIn(gr, o));
    if (!parent) { fail('R7.2a', `nested group ${gr.id} has no enclosing parent box`, gr.id); continue; }
    if (!(gr.x > parent.x + EPS && gr.y > parent.y + EPS
          && gr.x + gr.w < parent.x + parent.w - EPS && gr.y + gr.h < parent.y + parent.h - EPS)) {
      fail('R7.2a', `nested group ${gr.id} is not strictly inside ${parent.id}`, gr.id);
    }
  }
  for (const ov of geo.overlays) {
    const p0 = ov.points[0], pl = ov.points[ov.points.length - 1];
    for (let i = 1; i < ov.points.length; i++) {
      const a = ov.points[i - 1], b = ov.points[i];
      if (Math.abs(a.x - b.x) > EPS && Math.abs(a.y - b.y) > EPS) fail('R7.3', `overlay ${ov.id} has a diagonal boundary segment`, ov.id);
    }
    if (Math.abs(p0.x - pl.x) > EPS && Math.abs(p0.y - pl.y) > EPS) fail('R7.3', `overlay ${ov.id} does not close orthogonally`, ov.id);
    for (const m of ov.members) {
      const nd = byId.get(m);
      if (!nd) continue;
      if (!pointInPoly({ x: nd.x + nd.w / 2, y: nd.y + nd.h / 2 }, ov.points)) fail('R7.3', `overlay ${ov.id} does not contain member ${m}`, ov.id);
    }
    for (const nd of geo.nodes) {
      if (ov.members.includes(nd.id)) continue;
      if (pointInPoly({ x: nd.x + nd.w / 2, y: nd.y + nd.h / 2 }, ov.points)) fail('R7.3', `overlay ${ov.id} contains non-member ${nd.id}`, ov.id);
    }
    for (let i = 1; i < ov.points.length; i++) {
      const s = { x1: ov.points[i - 1].x, y1: ov.points[i - 1].y, x2: ov.points[i].x, y2: ov.points[i].y };
      for (const nd of geo.nodes) if (segHitsRect(s, nd)) fail('R7.3', `overlay ${ov.id} boundary crosses node ${nd.id}`, ov.id);
    }
    /* R7.3 additions: a closed orthogonal polygon that contains the right centres
       can still be unreadable. Four further clauses, none of which existed. */
    // (a) no zero-length boundary segments
    for (let i = 1; i < ov.points.length; i++) {
      const a = ov.points[i - 1], b = ov.points[i];
      if (Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS) {
        fail('R7.3a', `overlay ${ov.id} boundary segment ${i} has zero length (duplicate point at ${a.x},${a.y})`, ov.id);
      }
    }
    const S = polySegs(ov.points).filter((s) => Math.abs(s.x1 - s.x2) > EPS || Math.abs(s.y1 - s.y2) > EPS);
    // (b) no two boundary segments closer than bus.min_segment
    for (let i = 0; i < S.length; i++) {
      for (let j = i + 1; j < S.length; j++) {
        const gap = parallelGap(S[i], S[j]);
        if (gap !== null && gap > 0.05 && gap < theme.bus.min_segment - 0.01) {
          fail('R7.3b', `overlay ${ov.id} boundary segments ${S[i].i} and ${S[j].i} run ${gap.toFixed(2)}pt apart, below the ${theme.bus.min_segment}pt minimum`, ov.id);
        }
      }
    }
    // (c) a simple polygon: no two non-adjacent boundary segments may cross
    for (let i = 0; i < S.length; i++) {
      for (let j = i + 2; j < S.length; j++) {
        if (i === 0 && j === S.length - 1) continue; // adjacent through the closing point
        if (crossesAt(S[i], S[j])) fail('R7.3c', `overlay ${ov.id} boundary is not a simple polygon: segments ${S[i].i} and ${S[j].i} cross`, ov.id);
      }
    }
    /* (d) the boundary crosses no group border, no % label and no bus bar.
       Two of these three have the same exception the rubric already states for
       connectors, and for the same physical event. R1.5 covers "connector<->group-
       border and connector<->overlay-border crossings, EXCEPT a border deliberately
       crossed by an edge entering the group from outside", and implements it by
       computing the necessity from membership (`kids.some((k) => inside(k) !== inside(p))`)
       as well as honouring a declared list. A perimeter crossing is the same event seen
       from the overlay's side:

         - a group border is crossed of necessity when the perimeter's OWN MEMBERS are
           split by that group — some inside it, some outside — because the perimeter
           then has enclosed area on both sides of the border. (Note the direction: it
           is the overlay's members that must be split, not the group's. A perimeter
           whose every member sits inside the group has no business leaving it.)
         - a bus bar is crossed of necessity when the crossing sits in a corridor the
           perimeter has to BRIDGE — between two ranks it has members on — and the bus
           itself straddles the perimeter, so its bar has to reach a non-member. A
           single-rank ring bridges nothing: its edges span one rank band, where no bar
           belongs, so any bar crossing it is a defect.

       Necessity is computed here from the geometry, not taken on trust from a flag, so a
       perimeter that wanders across a border it has no business crossing — or one drawn
       across a bar that is not in a corridor it bridges — still fails. A % label has NO
       exception: a knockout erases the dash wherever it lands, so R7.3e is absolute and
       the perimeter must dodge it. */
    const declared = new Set(ov.crosses_groups || []);
    const memNodes = ov.members.map((m) => byId.get(m)).filter(Boolean);
    const rowsY = [...new Set(memNodes.map((n) => n.y))].sort((a, b) => a - b);
    const corridors = [];
    for (let i = 1; i < rowsY.length; i++) {
      corridors.push([
        Math.max(...memNodes.filter((n) => n.y === rowsY[i - 1]).map((n) => n.y + n.h)),
        Math.min(...memNodes.filter((n) => n.y === rowsY[i]).map((n) => n.y)),
      ]);
    }
    const bridged = (y) => corridors.some(([a, b]) => y > a - 1e-6 && y < b + 1e-6);
    for (const s of S) {
      for (const bs of borderSegs) {
        if (!crossesAt(s, bs)) continue;
        if (declared.has(bs.group.id)) continue;
        const inG = ov.members.filter((m) => bs.group.members.includes(m)).length;
        if (inG > 0 && inG < ov.members.length) continue;
        fail('R7.3d', `overlay ${ov.id} boundary crosses group border ${bs.id} without needing to: `
          + `${inG ? `all ${inG} of its members are inside "${bs.group.id}"`
            : `none of its members is inside "${bs.group.id}"`}, so the perimeter has enclosed `
          + `area on one side of that border only`, ov.id);
      }
      for (const l of geo.labels) {
        if (segHitsRect(s, l, 0.05)) fail('R7.3e', `overlay ${ov.id} boundary crosses % label ${l.id}, whose knockout will break the perimeter`, ov.id);
      }
      for (const b of geo.buses) {
        if (Math.abs(b.bar.x1 - b.bar.x0) < EPS) continue;
        if (!crossesAt(s, { x1: b.bar.x0, y1: b.bar.y, x2: b.bar.x1, y2: b.bar.y })) continue;
        const att = [b.parent, ...b.children];
        const inO = att.filter((x) => ov.members.includes(x)).length;
        if (bridged(b.bar.y) && inO > 0 && inO < att.length) continue;
        fail('R7.3f', `overlay ${ov.id} boundary crosses the bus bar of ${b.id} at y=${b.bar.y}, `
          + `which is not a crossing it has to make: `
          + `${bridged(b.bar.y) ? `${b.parent} and its children (${b.children.join(', ')}) are all `
            + `${inO ? 'inside' : 'outside'} the perimeter, so the bar never has to leave it`
            : `the bar does not sit in a corridor this perimeter bridges (member ranks at `
              + `y ${rowsY.join(', ')})`}`, ov.id);
      }
    }
  }
  for (const br of geo.braces) {
    const mem = br.members.map((m) => byId.get(m)).filter(Boolean);
    if (!mem.length) continue;
    const y0 = Math.min(...mem.map((n) => n.y)), y1 = Math.max(...mem.map((n) => n.y + n.h));
    if (br.y0 > y0 + 0.01 || br.y1 < y1 - 0.01) fail('R7.4', `brace ${br.id} does not span its members`, br.id);
    for (const nd of geo.nodes) {
      const arm = { x: Math.min(br.x, br.x + (br.side === 'right' ? br.depth : -br.depth)), y: br.y0, w: br.depth, h: br.y1 - br.y0 };
      if (rectHit(arm, nd)) fail('R7.4', `brace ${br.id} overlaps node ${nd.id}`, br.id);
    }
    for (const l of geo.labels) if (rectHit(br.label_box, l)) fail('R7.4', `brace ${br.id} label overlaps ${l.id}`, br.id);
  }
  // R7.7 legend matches styles in use
  const legend = geo.furniture.legend;
  const rolesInUse = new Set(geo.nodes.map((x) => x.style.role));
  const distinct = new Set(geo.nodes.map((x) => x.style.fill)).size + new Set(geo.overlays.map((o) => o.style.stroke)).size;
  if (distinct >= (theme.furniture.legend_min_styles || 2) && !legend) fail('R7.7', `${distinct} styles in use but no legend was emitted`);
  if (legend) {
    for (const ov of geo.overlays) {
      const base = ov.id.split('#')[0];
      if (!legend.items.some((i) => i.label === ov.label)) fail('R7.7', `overlay ${base} has no legend entry`, base);
    }
  }

  // R7.8 a role names itself identically everywhere it appears. The Phase 3 judge
  // marked golden 2 down for a chip reading "Non-Gtor" against a legend reading
  // "Non-guarantor"; R7.7 compares legend STYLE sets, so nothing caught it.
  if (geo.furniture?.legend) {
    const legendLabels = new Set(geo.furniture.legend.items.map((i) => i.label));
    const chips = new Set();
    for (const nd of geo.nodes) for (const r of (nd.roles || [])) chips.add(r);
    const ROLE_ALIAS = new Set(['Sponsor', 'Mgmt', 'JV', 'External', 'JV Partner']);
    for (const c of [...chips].sort()) {
      if (ROLE_ALIAS.has(c) || legendLabels.has(c)) continue;
      const near = [...legendLabels].find((l) => l.toLowerCase() === c.toLowerCase()
        || l.toLowerCase().startsWith(c.toLowerCase().slice(0, 5)));
      if (near) fail('R7.8', `role chip "${c}" and legend entry "${near}" name the same role differently`, c);
    }
  }

  return F;
}

function isNestedIn(a, b) {
  return a.x >= b.x - EPS && a.x + a.w <= b.x + b.w + EPS && a.y >= b.y - EPS && a.y + a.h <= b.y + b.h + EPS;
}
