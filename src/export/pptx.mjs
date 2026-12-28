// Native PowerPoint export: DrawingML written directly into a copy of a template.
//
// Every entity is a real rounded rectangle with a text frame, every line a
// straight connector glued at both ends, and the whole chart one tagged group so
// a later export can find it and replace it. Pure: bytes in, bytes out.
import { parseXml, serializeXml, escapeText, escapeAttr, stripIllegal } from './xml.mjs';
import { readPackage, writePackage, readRels, related, relsName, relXml, relativeTarget, REL_NS } from './package.mjs';
import { fmtPct } from '../core/layout/percent.mjs';
import { outlineOf, cutOf } from '../core/shapes.mjs';

const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const MANIFEST_NS = 'urn:structchart:manifest:1';
const NS = { a: A, p: P, r: R };
const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const PRESENTATION_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml';
const SLIDE_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml';
const TAG = 'structchart';
const EMU = 12700;            // English Metric Units per point
const FALLBACK_INK = '#5A5F66';

const utf8 = new TextEncoder();

export class ExportError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ExportError';
    this.code = code;
  }
}

/* ---------------------------------------------------------------- text */

// PowerPoint sets a first baseline about one font size below the inset, and the
// next paragraph's about 0.2 of the previous size plus one of its own below that.
// The drawn chart puts baselines at 0.86 of the size, hence these corrections.
const SVG_ASCENT = 0.86;
const RTL_FIRST = /^\P{L}*[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/u;

const oneLine = (s) => stripIllegal(s).replace(/[\t\r\n]+/g, ' ');

function hex(colour) {
  let h = String(colour ?? '').replace(/^#/, '').toUpperCase();
  if (/^[0-9A-F]{3}$/.test(h)) h = [...h].map((c) => c + c).join('');
  if (!/^[0-9A-F]{6}$/.test(h)) throw new ExportError('bad-colour', `"${colour}" is not a #RRGGBB colour`);
  return h;
}
const solid = (colour, alpha) => `<a:solidFill><a:srgbClr val="${hex(colour)}"${
  alpha === undefined ? '/>' : `><a:alpha val="${Math.round(alpha * 100000)}"/></a:srgbClr>`}</a:solidFill>`;

function runProps(tag, st, extra = '') {
  const size = Math.max(100, Math.round(st.size * 100));
  return `<a:${tag} lang="en-GB" sz="${size}" b="${st.bold ? 1 : 0}" cap="none"${extra} dirty="0">${
    solid(st.colour, st.alpha)}<a:latin typeface="${escapeAttr(st.font)}"/><a:cs typeface="${escapeAttr(st.font)}"/></a:${tag}>`;
}

/**
 * One paragraph. `exact` pins the distance to the previous baseline and `before`
 * adds space above, both in points; the template's own list styles never apply.
 */
function para(text, st, { align = 'ctr', exact, before = 0, marker } = {}) {
  const t = oneLine(text);
  const pts = (v) => `<a:spcPts val="${Math.max(0, Math.round(v * 100))}"/>`;
  const rtl = align === 'ctr' && RTL_FIRST.test(t) ? ' rtl="1"' : '';
  let s = `<a:p><a:pPr marL="0" indent="0" algn="${align}"${rtl}>`
    + `<a:lnSpc>${exact ? pts(exact) : '<a:spcPct val="100000"/>'}</a:lnSpc>`
    + `<a:spcBef>${pts(before)}</a:spcBef><a:spcAft>${pts(0)}</a:spcAft><a:buNone/></a:pPr>`;
  if (t) s += `<a:r>${runProps('rPr', st)}<a:t>${escapeText(t)}</a:t></a:r>`;
  // Superscript already shrinks the glyph; shrinking the size as well hid it.
  if (marker) s += `<a:r>${runProps('rPr', st, ' baseline="30000"')}<a:t>${escapeText(oneLine(marker))}</a:t></a:r>`;
  if (!t && !marker) s += runProps('endParaRPr', st);
  return `${s}</a:p>`;
}

const bodyProps = (l, t, r, b, anchor) => `<a:bodyPr wrap="none" lIns="${l}" tIns="${t}" rIns="${r}" bIns="${b}" rtlCol="0" anchor="${anchor}"><a:noAutofit/></a:bodyPr><a:lstStyle/>`;

/* --------------------------------------------------------------- lines */

/**
 * The nearest preset to an SVG dash array. Custom dashes would be exact, but
 * several viewers draw them solid, and then a third party looks like a subsidiary.
 */
function dashXml(dash) {
  const on = parseFloat(dash);
  if (!(on > 0)) return '';
  return `<a:prstDash val="${on >= 7 ? (dash.trim().split(/\s+/).length > 2 ? 'lgDashDot' : 'lgDash') : on >= 4 ? 'dash' : on >= 2 ? 'sysDash' : 'sysDot'}"/>`;
}

const NO_LINE = '<a:ln><a:noFill/></a:ln>';
function lineXml(st, scale, unit, dot = false, arrow = false) {
  const w = Math.max(1, Math.round(st.stroke_width * scale * unit));
  return `<a:ln w="${w}">${solid(st.stroke)}${dashXml(st.dash)}<a:miter lim="800000"/>${dot ? '<a:headEnd type="oval" w="med" len="med"/>' : ''}${arrow ? '<a:tailEnd type="triangle" w="med" len="med"/>' : ''}</a:ln>`;
}

/* --------------------------------------------------------------- chart */

/**
 * Collects the shapes of one chart. Coordinates come in as page points; `fit`
 * scales and centres the page onto the slide when the two differ in size.
 */
class Canvas {
  constructor(fit, newId) {
    this.fit = fit;
    this.unit = EMU * fit.k;
    this.newId = newId;
    this.layers = new Map();
    this.boxes = [];
  }

  x(v) { return Math.round(v * this.unit + this.fit.ox); }
  y(v) { return Math.round(v * this.unit + this.fit.oy); }
  len(v) { return Math.max(0, Math.round(v * this.unit)); }

  add(layer, box, xml) {
    if (!this.layers.has(layer)) this.layers.set(layer, []);
    this.layers.get(layer).push(xml);
    this.boxes.push(box);
  }

  /** An autoshape, freeform (`path` markup) or text box. Returns its frame in EMU. */
  shape(layer, name, b, { radius, path, inset = 0, fill, line = NO_LINE, body, textBox, rot }) {
    const id = this.newId(name);
    const s = { id, x: this.x(b.x), y: this.y(b.y), cx: this.len(b.w), cy: this.len(b.h), inset: this.len(inset) };
    let geom = path ?? '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>';
    if (radius !== undefined) {
      const adj = Math.round(Math.min(0.5, radius / Math.max(0.01, Math.min(b.w, b.h))) * 100000);
      s.inset = Math.round(((Math.min(s.cx, s.cy) * adj) / 100000) * (1 - Math.SQRT1_2));
      geom = `<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val ${adj}"/></a:avLst></a:prstGeom>`;
    }
    this.add(layer, s, `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${escapeAttr(name)}"/>`
      + `<p:cNvSpPr${textBox ? ' txBox="1"' : ''}/><p:nvPr/></p:nvSpPr>`
      + `<p:spPr><a:xfrm${rot ? ` rot="${rot}"` : ''}><a:off x="${s.x}" y="${s.y}"/><a:ext cx="${s.cx}" cy="${s.cy}"/></a:xfrm>`
      + `${geom}${fill ? solid(fill) : '<a:noFill/>'}${line}</p:spPr>`
      + `<p:txBody>${(typeof body === 'function' ? body(s) : body)
        ?? `${bodyProps(0, 0, 0, 0, 't')}<a:p><a:endParaRPr lang="en-GB" sz="800" dirty="0"/></a:p>`}</p:txBody></p:sp>`);
    return s;
  }

  /** A text box whose first baseline lands on `baseline`. */
  text(layer, name, b, text, st, { baseline, align = 'l', fill, pad = 0, rot } = {}) {
    let top = baseline - b.y - st.size;
    // An unfilled box can move up to meet its baseline; a filled one is ink itself.
    if (top < 0 && !fill) { b = { ...b, y: b.y + top, h: b.h - top }; }
    top = Math.max(0, top);
    const side = this.len(pad);
    const body = bodyProps(side, this.len(top), side, 0, 't') + para(text, this.type(st), { align });
    return this.shape(layer, name, b, { fill, body, textBox: true, rot });
  }

  type(st) { return { ...st, size: st.size * this.fit.k }; }

  connector(layer, name, from, to, line) {
    const id = this.newId(name);
    let [ax, ay] = from.at;
    let [bx, by] = to.at;
    // Rounding can leave a one-unit lean on what is meant to be a straight line.
    if (Math.abs(ax - bx) <= 2) bx = ax;
    if (Math.abs(ay - by) <= 2) by = ay;
    const box = { x: Math.min(ax, bx), y: Math.min(ay, by), cx: Math.abs(ax - bx), cy: Math.abs(ay - by) };
    const glue = (tag, e) => (e.id ? `<a:${tag} id="${e.id}" idx="${e.site}"/>` : '');
    const flip = `${bx < ax ? ' flipH="1"' : ''}${by < ay ? ' flipV="1"' : ''}`;
    this.add(layer, box, `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${id}" name="${escapeAttr(name)}"/>`
      + `<p:cNvCxnSpPr>${glue('stCxn', from)}${glue('endCxn', to)}</p:cNvCxnSpPr><p:nvPr/></p:nvCxnSpPr>`
      + `<p:spPr><a:xfrm${flip}><a:off x="${box.x}" y="${box.y}"/><a:ext cx="${box.cx}" cy="${box.cy}"/></a:xfrm>`
      + `<a:prstGeom prst="line"><a:avLst/></a:prstGeom>${line}</p:spPr></p:cxnSp>`);
  }

  xml() {
    return LAYERS.flatMap((l) => this.layers.get(l) ?? []).join('');
  }
}

// Back to front, matching the drawn chart: lines run under the cards they join.
const LAYERS = ['groups', 'rules', 'overlays', 'lines', 'links', 'braces', 'cards', 'labels', 'leaders', 'callouts', 'furniture', 'watermark'];

/** Connection sites of a rectangle, in the order DrawingML numbers them. */
const sites = (s) => {
  const mx = s.x + Math.floor(s.cx / 2);
  const my = s.y + Math.floor(s.cy / 2);
  return [[mx, s.y], [s.x, my], [mx, s.y + s.cy], [s.x + s.cx, my]];
};

/** Straight outline through points, as a custom shape. */
function freeform(points, close) {
  const xs = points.map((q) => q.x);
  const ys = points.map((q) => q.y);
  const box = { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
  return { box, path: (c) => {
    const x0 = c.x(box.x);
    const y0 = c.y(box.y);
    const pt = (q) => `<a:pt x="${c.x(q.x) - x0}" y="${c.y(q.y) - y0}"/>`;
    return `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst>`
      + `<a:path w="${c.len(box.w)}" h="${c.len(box.h)}"${close ? '' : ' fill="none"'}>`
      + points.map((q, i) => (i ? `<a:lnTo>${pt(q)}</a:lnTo>` : `<a:moveTo>${pt(q)}</a:moveTo>`)).join('')
      + `${close ? '<a:close/>' : ''}</a:path></a:pathLst></a:custGeom>`;
  } };
}

/** A card's outline. Each of these shapes numbers its connection sites as sites() does. */
function form(c, b, kind, radius) {
  const preset = (name, guides = '') => `<a:prstGeom prst="${name}"><a:avLst>${guides}</a:avLst></a:prstGeom>`;
  if (kind === 'person') return { radius: b.h / 2 };
  if (kind === 'branch') return { path: preset('flowChartPredefinedProcess') };
  if (kind === 'trust') {
    const cut = Math.round((cutOf(b) / Math.min(b.w, b.h)) * 100000);
    return { path: preset('plaque', `<a:gd name="adj" fmla="val ${cut}"/>`), inset: cutOf(b) * Math.SQRT1_2 };
  }
  if (kind === 'line') return { path: freeform(outlineOf(kind, b).points, false).path(c) };
  return { radius };
}

/**
 * Reduce overlapping sibling paths to the lines actually seen.
 *
 * Every child's path retraces the trunk and part of the bar. Drawn as given they
 * stack up: the trunk of a ten-child parent is ten lines deep, looks heavier than
 * its neighbours, and picks up a dashed child's dashes. So the paths are laid onto
 * shared axes, cut where another line joins, and each piece is emitted once.
 */
function joinLines(geo, X, Y) {
  // Snap coordinates that differ only by floating-point noise.
  const snapper = () => {
    const seen = new Map();
    return (v) => {
      const b = Math.round(v * 50);
      for (const d of [0, -1, 1]) {
        const c = seen.get(b + d);
        if (c !== undefined && Math.abs(c - v) <= 0.02) return c;
      }
      seen.set(b, v);
      return v;
    };
  };
  const sx = snapper();
  const sy = snapper();
  const axes = new Map();
  const corners = [];
  const slanted = [];
  const span = (p, q, info) => {
    const horiz = p.y === q.y;
    if (!horiz && p.x !== q.x) {
      // Not something the layout draws, but losing a line would be worse than drawing it.
      if (info.edge) slanted.push({ from: [p.x, p.y], to: [q.x, q.y], style: info.style, name: `${TAG}:edge:${info.edge.id}`, ends: new Set([info.edge.parent, info.edge.child]) });
      return;
    }
    const [lo, hi] = horiz ? [p.x, q.x].sort((a, b) => a - b) : [p.y, q.y].sort((a, b) => a - b);
    if (hi - lo < 0.02) return;
    const at = horiz ? p.y : p.x;
    const key = `${horiz ? 'h' : 'v'}${at}`;
    if (!axes.has(key)) axes.set(key, { horiz, at, spans: [], stops: new Set() });
    const axis = axes.get(key);
    axis.spans.push({ lo, hi, ...info });
    axis.stops.add(lo).add(hi);
    corners.push(p, q);
  };
  const pt = (x, y) => ({ x: sx(X(x)), y: sy(Y(y)) });

  const buses = new Map((geo.buses || []).map((b) => [b.id, b]));
  const cards = new Set(geo.nodes.map((n) => n.id));
  for (const e of geo.edges || []) {
    if (!cards.has(e.parent) || !cards.has(e.child)) continue;
    const path = e.points.map((q) => pt(q.x, q.y));
    for (let i = 1; i < path.length; i++) span(path[i - 1], path[i], { edge: e, style: e.style });
  }
  for (const b of buses.values()) {
    const t = b.trunk;
    span(pt(t.x, t.y0), pt(t.x, t.y1), { bus: b, style: b.style, shared: true });
    span(pt(b.bar.x0, b.bar.y), pt(b.bar.x1, b.bar.y), { bus: b, style: b.style, shared: true });
    for (const d of b.drops) {
      const dash = d.style === 'dashed' ? '4 3' : d.style === 'dotted' ? '1 2' : b.style.dash;
      span(pt(d.x, d.y0), pt(d.x, d.y1), { bus: b, style: { ...b.style, dash } });
    }
  }

  // A line ending part-way along another one has to be able to join it there.
  for (const c of corners) {
    for (const [key, v] of [[`h${c.y}`, c.x], [`v${c.x}`, c.y]]) {
      const axis = axes.get(key);
      if (axis?.spans.some((s) => s.lo <= v && s.hi >= v)) axis.stops.add(v);
    }
  }

  const out = [];
  const isPlain = (st) => !st.dash || st.dash === 'none';
  const sameStyle = (a, b) => a.stroke === b.stroke && a.stroke_width === b.stroke_width && (a.dash || 'none') === (b.dash || 'none');
  for (const axis of axes.values()) {
    const crossed = (v) => {
      const other = axes.get(`${axis.horiz ? 'v' : 'h'}${v}`);
      return !!other && [...other.stops].some((s) => s === axis.at)
        && other.spans.some((s) => s.lo <= axis.at && s.hi >= axis.at);
    };
    const stops = [...axis.stops].sort((a, b) => a - b);
    let prev = null;
    for (let i = 1; i < stops.length; i++) {
      const [lo, hi] = [stops[i - 1], stops[i]];
      const over = axis.spans.filter((s) => s.lo <= lo && s.hi >= hi);
      if (!over.length) { prev = null; continue; }
      const edges = [...new Set(over.map((s) => s.edge).filter(Boolean))];
      const shared = over.find((s) => s.shared);
      const own = over.filter((s) => s.edge);
      // Shared ink takes the bus style; a child's own drop keeps the child's.
      const { style } = shared ?? own.find((s) => isPlain(s.style)) ?? own[0] ?? over[0];
      const owner = edges.length === 1 ? edges[0] : null;
      const bus = over.find((s) => s.bus)?.bus ?? buses.get(edges[0]?.bus);
      // Where several owners share a company's line, it is named after all of them.
      const joint = edges.length > 1 && edges.every((e) => e.child === edges[0].child);
      const name = owner || joint ? `${TAG}:edge:${edges.map((e) => e.id).sort().join(' ')}` : `${TAG}:bus:${bus?.id ?? edges[0]?.id}`;
      const ends = new Set(edges.flatMap((e) => [e.parent, e.child]).concat(bus ? [bus.parent, ...bus.children] : []));
      if (prev && prev.name === name && sameStyle(prev.style, style) && !crossed(lo)) {
        prev.hi = hi;
        for (const e of ends) prev.ends.add(e);
      } else {
        prev = { horiz: axis.horiz, at: axis.at, lo, hi, style, name, ends };
        out.push(prev);
      }
    }
  }
  return [...slanted, ...out.map((s) => ({ ...s,
    from: s.horiz ? [s.lo, s.at] : [s.at, s.lo],
    to: s.horiz ? [s.hi, s.at] : [s.at, s.hi] }))];
}

function drawChart(c, geo, { font, soft }) {
  const { scale: s = 1, dx = 0, dy = 0 } = geo.canvas.transform ?? {};
  const X = (v) => v * s + dx;
  const Y = (v) => v * s + dy;
  const box = (b) => ({ x: X(b.x), y: Y(b.y), w: b.w * s, h: b.h * s });
  const line = (st) => lineXml(st, s, c.unit);
  const type = (size, colour, bold = false, face = font) => ({ size: size * s, colour, bold, font: face });
  const label = (layer, name, lb, text, st, k, opts) => c.text(layer, name, box(lb), text, st, { baseline: Y(lb.y + k), ...opts });

  for (const g of geo.groups || []) {
    c.shape('groups', `${TAG}:group:${g.id}`, box(g), { radius: g.style.radius * s, fill: g.style.fill, line: line(g.style) });
    const lb = g.label_box;
    label('groups', `${TAG}:grouplabel:${g.id}`, lb, g.label, type(lb.font_size, soft, true), lb.font_size);
  }

  for (const r of geo.rules || []) {
    // A boundary rule joins nothing, so its ends are left free.
    const end = (x) => ({ at: [c.x(X(x)), c.y(Y(r.y))] });
    c.connector('rules', `${TAG}:rule:${r.id}`, end(r.x0), end(r.x1), line(r.style));
    const lb = r.label_box;
    if (lb) label('rules', `${TAG}:rulelabel:${r.id}`, lb, r.label, type(lb.font_size, r.style.stroke, true), lb.font_size, { align: 'r' });
  }

  for (const o of geo.overlays || []) {
    const f = freeform(o.points.map((q) => ({ x: X(q.x), y: Y(q.y) })), true);
    c.shape('overlays', `${TAG}:overlay:${o.id}`, f.box, { path: f.path(c), line: line(o.style) });
    const lb = o.label_box;
    if (lb) label('overlays', `${TAG}:overlaylabel:${o.id}`, lb, o.label, type(lb.font_size, o.style.stroke, true), lb.font_size * 0.92);
  }

  for (const b of geo.braces || []) {
    const arm = b.x + b.depth * (b.side === 'right' ? 1 : -1);
    const f = freeform([[b.x, b.y0], [arm, b.y0], [arm, b.y1], [b.x, b.y1]].map(([x, y]) => ({ x: X(x), y: Y(y) })), false);
    c.shape('braces', `${TAG}:brace:${b.id}`, f.box, { path: f.path(c), line: line(b.style) });
    const lb = b.label_box;
    label('braces', `${TAG}:bracelabel:${b.id}`, lb, b.label, type(lb.font_size, b.style.stroke), lb.font_size,
      { align: lb.align === 'right' ? 'r' : 'l' });
  }

  // Text starts inside the corners of a shape, so the insets give back that distance.
  const less = (v, sh) => Math.max(0, c.len(Math.max(0, v)) - sh.inset);

  const cards = new Map();
  for (const n of geo.nodes) {
    const T = n.text;
    const st = type(T.font_size, T.colour, false, T.font || font);
    const lh = (T.line_height ?? 1.18) * T.font_size;
    const lines = T.lines?.length ? T.lines : [''];
    const body = (sh) => {
      const placed = Number.isFinite(T.top);
      const top = placed ? less((T.top - n.y - T.font_size * (1 - SVG_ASCENT)) * s, sh) : 0;
      const side = c.len(1.5);
      let out = bodyProps(side, top, side, 0, placed ? 't' : 'ctr');
      lines.forEach((l, i) => {
        out += para(l, c.type(st), { exact: i ? lh * s * c.fit.k : undefined, marker: i === lines.length - 1 && T.footnote_marker });
      });
      let above = T.font_size;
      for (const j of T.small ?? []) {
        const before = (T.line_height ?? 1.18) * above - 1.06 * above - (1 - SVG_ASCENT) * j.font_size;
        out += para(j.text, c.type(type(j.font_size, j.colour, false, T.font || font)), { before: before * s * c.fit.k });
        above = j.font_size;
      }
      return out;
    };
    cards.set(n.id, { name: n.id, style: n.style, frame: c.shape('cards', `${TAG}:node:${n.id}`, box(n),
      { ...form(c, box(n), n.style.shape, n.style.radius * s), fill: n.style.fill, line: line(n.style), body }) });
    (n.badges || []).forEach((b, i) => {
      const bst = type(b.font_size ?? 6.5, b.colour ?? soft);
      c.shape('cards', `${TAG}:badge:${n.id}:${i}`, box(b), {
        radius: 1.5 * s, fill: b.fill ?? '#FFFFFF', line: line({ stroke: b.colour ?? soft, stroke_width: 0.4 }),
        body: (sh) => bodyProps(0, less(b.h * 0.76 * s - bst.size, sh), 0, 0, 't') + para(b.text, c.type(bst)),
      });
    });
  }

  // Invisible points where lines meet. A hub hangs below its point so that its
  // top-centre site, which everything glues to, is the point itself.
  const hubs = new Map();
  const hub = (x, y) => {
    const key = `${c.x(x)},${c.y(y)}`;
    if (!hubs.has(key)) {
      const half = 0.5 / c.fit.k;
      const sh = c.shape('lines', `${TAG}:hub:${hubs.size}`, { x: x - half, y, w: 2 * half, h: 2 * half }, {});
      hubs.set(key, { id: sh.id, site: 0, at: [c.x(x), c.y(y)] });
    }
    return hubs.get(key);
  };

  /**
   * What a line ending at a point is glued to: a shape's connection site if the
   * point is one; otherwise a hub, tied to the shape when it lies on the border so
   * that the line still follows the shape when it is dragged.
   */
  const near = 0.35 * c.unit;
  const tied = new Set();
  const attach = ([x, y], shapes, layer = 'lines') => {
    const at = [c.x(x), c.y(y)];
    let border = null;
    for (const sh of shapes) {
      const f = sh.frame;
      const pts = sites(f);
      const site = pts.findIndex((q) => Math.max(Math.abs(q[0] - at[0]), Math.abs(q[1] - at[1])) <= near);
      if (site >= 0) return { id: f.id, site, at: pts[site] };
      const inX = at[0] >= f.x - near && at[0] <= f.x + f.cx + near;
      const inY = at[1] >= f.y - near && at[1] <= f.y + f.cy + near;
      const side = inX && Math.abs(at[1] - f.y) <= near ? 0 : inX && Math.abs(at[1] - f.y - f.cy) <= near ? 2
        : inY && Math.abs(at[0] - f.x) <= near ? 1 : inY && Math.abs(at[0] - f.x - f.cx) <= near ? 3 : -1;
      if (side >= 0) border ??= { sh, side };
    }
    const h = hub(x, y);
    if (border && !tied.has(`${h.id}:${border.sh.frame.id}`)) {
      const { sh, side } = border;
      tied.add(`${h.id}:${sh.frame.id}`);
      // The tie lies on the border in the border's own style, adding no ink. Over a
      // dashed border it would fill the gaps, so there it is left invisible.
      const plain = !sh.style.dash || sh.style.dash === 'none';
      c.connector(layer, `${TAG}:tie:${sh.name}`, h, { id: sh.frame.id, site: side, at: sites(sh.frame)[side] },
        plain ? line(sh.style) : NO_LINE);
    }
    return h;
  };
  const joined = joinLines(geo, X, Y);
  const hop = 3 * s;
  for (const l of joined) {
    const shapes = [...l.ends].map((id) => cards.get(id)).filter(Boolean);
    // Where this line passes over another it bridges it, so the two do not read as joined.
    const over = l.horiz ? (geo.crossings || []).map((q) => [X(q.x), Y(q.y)])
      .filter(([x, y]) => Math.abs(y - l.at) < 0.05 && x - hop > l.lo && x + hop < l.hi).sort((a, b) => a[0] - b[0]) : [];
    let from = l.from;
    for (const [x, y] of over) {
      if (x - hop > from[0]) c.connector('lines', l.name, attach(from, shapes), attach([x - hop, l.at], shapes), line(l.style));
      const arc = freeform([...Array(13)].map((_, i) => ({ x: x - hop * Math.cos((i * Math.PI) / 12), y: y - hop * Math.sin((i * Math.PI) / 12) })), false);
      c.shape('lines', `${TAG}:hop`, arc.box, { path: arc.path(c), line: line({ ...l.style, dash: 'none' }) });
      from = [x + hop, l.at];
    }
    c.connector('lines', l.name, attach(from, shapes), attach(l.to, shapes), line(l.style));
  }
  // A cross-holding runs up the page, so an arrow says which way ownership goes.
  for (const e of geo.edges || []) {
    if (!e.cross_holding) continue;
    const p = e.points.at(-1);
    const f = freeform([[p.x - 2.6, p.y - 5.5], [p.x + 2.6, p.y - 5.5], [p.x, p.y - 0.4]].map(([x, y]) => ({ x: X(x), y: Y(y) })), true);
    c.shape('lines', `${TAG}:arrow:${e.id}`, f.box, { path: f.path(c), fill: e.style.stroke });
  }

  for (const l of geo.links || []) {
    const ends = [cards.get(l.from), cards.get(l.to)], path = l.points.map((q) => [X(q.x), Y(q.y)]);
    for (let i = 1; i < path.length; i++) c.connector('links', `${TAG}:link:${l.id}`, attach(path[i - 1], ends, 'links'), attach(path[i], ends, 'links'), lineXml(l.style, s, c.unit, false, i === path.length - 1));
    const b = l.label_box;
    if (b) label('labels', `${TAG}:linklabel:${l.id}`, b, b.text, type(b.font_size, l.style.stroke), b.h * 0.76, { align: 'ctr', fill: '#FFFFFF' });
  }

  for (const l of geo.labels || []) {
    label('labels', `${TAG}:label:${l.edge}`, l, l.text, type(l.font_size, l.colour ?? soft), l.h * 0.76,
      { align: 'ctr', fill: l.knockout && l.knockout !== 'none' ? l.knockout : undefined });
  }

  for (const o of geo.callouts || []) {
    const b = o.box;
    const st = { fill: '#FFFFFF', radius: 3, colour: '#1A1A1A', ...o.style };
    const lines = o.lines?.length ? o.lines : [''];
    const lh = (o.line_height ?? 1.18) * o.font_size;
    const frame = c.shape('callouts', `${TAG}:callout:${o.id}`, box(b), {
      radius: st.radius * s, fill: st.fill, line: line(st),
      body: (sh) => bodyProps(less((o.text_x - b.x) * s, sh), less((o.text_top - b.y - o.font_size * (1 - SVG_ASCENT)) * s, sh), 0, 0, 't')
        + lines.map((t, i) => para(t, c.type(type(o.font_size, st.colour)), { align: 'l', exact: i ? lh * s * c.fit.k : undefined })).join(''),
    });
    const target = cards.get(o.target);
    const own = [target, { frame, style: st, name: o.id }].filter(Boolean);
    const path = (o.leader || []).map((q) => [X(q.x), Y(q.y)]);
    for (let i = 1; i < path.length; i++) {
      if (Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]) < 0.02) continue;
      c.connector('leaders', `${TAG}:calloutleader:${o.id}`, attach(path[i - 1], own, 'leaders'), attach(path[i], own, 'leaders'), lineXml(o.leader_style ?? st, s, c.unit, i === 1 && !!o.leader_style?.dot));
    }
  }

  const lg = geo.furniture?.legend;
  for (const it of lg?.items || []) {
    const w = it.swatch_box;
    const t = it.text_box;
    // A sample of a line is its own height; the others fill the space for them.
    const mid = { ...w, y: w.y + w.h / 2, h: 0 };
    c.shape('furniture', `${TAG}:legendswatch`, it.shape === 'line' ? mid : w, { ...form(c, w, it.shape), fill: it.swatch.fill === 'none' ? undefined : it.swatch.fill,
      line: lineXml({ stroke: it.swatch.stroke, stroke_width: 0.75, dash: it.dash }, 1, c.unit) });
    c.text('furniture', `${TAG}:legendlabel`, t, it.label, { size: lg.font_size, colour: soft, font },
      { baseline: t.y + lg.font_size * 0.86 });
  }

  return { nodes: cards.size, connectors: joined.length };
}

function drawWatermark(c, geo, font) {
  const { w, h } = geo.canvas;
  const size = 72;
  const bw = 400;
  const bh = 90;
  // The drawn stamp turns about its baseline, a slide shape about its middle.
  const lift = size - bh / 2;
  const turn = (-24 * Math.PI) / 180;
  const cx = w / 2 + lift * Math.sin(turn);
  const cy = h / 2 - lift * Math.cos(turn);
  c.text('watermark', `${TAG}:draft`, { x: cx - bw / 2, y: cy - bh / 2, w: bw, h: bh }, 'DRAFT',
    { size, colour: '#D00000', alpha: 0.14, font }, { baseline: cy - bh / 2 + size, align: 'ctr', rot: (360 - 24) * 60000 });
}

/* ----------------------------------------------------------- furniture */

// Title and notes go into the layout's own placeholders, matched by name.
const FURNITURE = [
  { key: 'title', name: 'title', ph: null, align: 'l', bold: true },
  { key: 'as_at', name: 'As At', ph: 'as at', align: 'r' },
  { key: 'footnotes', name: 'Footnotes', ph: 'footnotes', align: 'l' },
  { key: 'source', name: 'Source', ph: 'source', align: 'l' },
];

function furnitureText(f, spec, c, draft, font) {
  const st = c.type({ size: spec.font_size, colour: spec.colour, bold: !!f.bold, font });
  const items = f.key === 'footnotes' ? (spec.items || []).map((i) => i.text) : [spec.text + (f.key === 'title' && draft ? ' [DRAFT]' : '')];
  const lh = (spec.line_height ?? spec.font_size * 1.35) * c.fit.k;
  return bodyProps(0, 0, 0, 0, 't') + (items.length ? items : [''])
    .map((t, i) => para(t, st, { align: f.align, exact: i ? lh : undefined })).join('');
}
const hasText = (f, spec) => !!spec && (f.key === 'footnotes' ? !!spec.items?.length : !!spec.text);
const xfrm = (c, b) => `<a:xfrm><a:off x="${c.x(b.x)}" y="${c.y(b.y)}"/><a:ext cx="${c.len(b.w)}" cy="${c.len(b.h)}"/></a:xfrm>`;

/** Placeholders of a slide or layout: { name, type, idx, el }. */
function placeholders(spTree) {
  return spTree.childrenNamed(P, 'sp').flatMap((el) => {
    const ph = el.path(P, 'nvSpPr', 'nvPr', 'ph');
    if (!ph) return [];
    return [{ el, ph, type: ph.attr('type') || 'obj', idx: ph.attr('idx') || '0',
      name: el.path(P, 'nvSpPr', 'cNvPr')?.attr('name') || '' }];
  });
}
const isTitle = (p) => p.type === 'title' || p.type === 'ctrTitle';
const layoutSlot = (slots, f) => slots.find((p) => (f.ph ? p.name.trim().toLowerCase() === f.ph : isTitle(p)));

/* --------------------------------------------------------------- group */

const manifestEntries = (m) => Object.entries(m).filter(([, v]) => v !== null && v !== undefined)
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const chartName = (geo) => `${TAG}:chart:${String(geo.manifest.model_hash).split(':').pop().slice(0, 12)}`;

/** The chart in words, which is what a screen reader reads out. */
function inWords(geo) {
  const name = new Map(geo.nodes.map((n) => [n.id, n.text.full_name ?? n.text.lines.join(' ')]));
  const says = new Map((geo.labels ?? []).map((l) => [l.edge, l.text]));
  let out = `Ownership chart of ${name.size} ${name.size === 1 ? 'company' : 'companies'}.`, left = geo.edges.length;
  for (const e of geo.edges) {
    const share = says.get(e.id) ?? (typeof e.pct === 'number' ? fmtPct(e.pct) : null);
    const next = ` ${name.get(e.parent)} owns ${name.get(e.child)}${share ? ` (${share})` : ''}.`;
    if (out.length + next.length > 1500) return oneLine(`${out} And ${left} more ${left === 1 ? 'holding' : 'holdings'}.`);
    out += next; left--;
  }
  return oneLine(out);
}

function groupXml(c, geo, id, decl) {
  const x = Math.min(...c.boxes.map((b) => b.x));
  const y = Math.min(...c.boxes.map((b) => b.y));
  const cx = Math.max(...c.boxes.map((b) => b.x + b.cx)) - x;
  const cy = Math.max(...c.boxes.map((b) => b.y + b.cy)) - y;
  const descr = inWords(geo);
  const title = oneLine(`Structure chart: ${geo.furniture?.title?.text ?? ''}`);
  return `<p:grpSp${decl}><p:nvGrpSpPr><p:cNvPr id="${id}" name="${escapeAttr(chartName(geo))}" descr="${escapeAttr(descr)}" title="${escapeAttr(title)}"/>`
    + `<p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/>`
    + `<a:chOff x="${x}" y="${y}"/><a:chExt cx="${cx}" cy="${cy}"/></a:xfrm></p:grpSpPr>${c.xml()}</p:grpSp>`;
}

const manifestXml = (m) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><${TAG} xmlns="${MANIFEST_NS}">${
  manifestEntries(m).map(([k, v]) => `<${k}>${escapeText(v)}</${k}>`).join('')}</${TAG}>`;

/** Namespace declarations markup needs at a given place in a file. */
const declare = (el, prefixes) => prefixes.filter((p) => el.scope[p] !== NS[p]).map((p) => ` xmlns:${p}="${NS[p]}"`).join('');

/* --------------------------------------------------------------- slide */

function fitTo(size, canvas) {
  const w = canvas.w * EMU;
  const h = canvas.h * EMU;
  // Within a point the difference is rounding in the template, not another shape.
  if (Math.abs(size.cx - w) <= EMU && Math.abs(size.cy - h) <= EMU) return { k: 1, ox: 0, oy: 0 };
  const k = Math.min(size.cx / w, size.cy / h);
  return { k, ox: (size.cx - w * k) / 2, oy: (size.cy - h * k) / 2 };
}

/**
 * Put one chart on a slide. `slide` is null when creating; otherwise it is the
 * parsed slide, whose tagged group is replaced where it stands.
 */
function composeSlide({ geo, theme, draft, size, slots, slide }) {
  const font = theme?.type?.font || geo.nodes[0]?.text?.font || 'Arial';
  const soft = theme?.colour?.ink_soft || FALLBACK_INK;
  const F = geo.furniture || {};
  const tree = slide?.root.path(P, 'cSld', 'spTree');
  if (slide && !tree) throw new ExportError('bad-deck', 'the slide has no shape tree');

  const cNvPr = (g) => g.path(P, 'nvGrpSpPr', 'cNvPr');
  const tagged = (g) => g.is(P, 'grpSp') && (cNvPr(g)?.attr('name') || '').startsWith(`${TAG}:chart:`);
  const old = tree ? tree.childrenNamed(P, 'grpSp').filter(tagged) : [];
  if (tree && !old.length && [...tree.descendants()].some(tagged)) {
    throw new ExportError('chart-regrouped', 'the chart on this slide has been grouped with other shapes; ungroup it once, then refresh');
  }

  // Shapes keep their ids across a refresh, so animations and connectors the
  // user drew to a card still find it.
  const reuse = new Map();
  const dropped = new Set(old.flatMap((g) => [...g.descendants()]));
  for (const el of dropped) {
    if (el.local !== 'cNvPr') continue;
    const name = tagged(el.parent.parent) ? 'chart' : el.attr('name');
    if (!reuse.has(name)) reuse.set(name, []);
    reuse.get(name).push(Number(el.attr('id')));
  }
  const used = new Set([1]);
  if (tree) for (const el of tree.descendants()) if (el.local === 'cNvPr' && !dropped.has(el)) used.add(Number(el.attr('id')));
  let next = Math.max(0, ...used, ...[...reuse.values()].flat().filter(Number.isFinite)) + 1;
  const newId = (name) => {
    for (const id of reuse.get(name)?.splice(0, 1) ?? []) if (id > 0 && !used.has(id)) { used.add(id); return id; }
    used.add(next);
    return next++;
  };

  const c = new Canvas(fitTo(size, geo.canvas), newId);
  let at = tree ? tree.children.length : 0;
  if (tree) {
    const ext = tree.children.findIndex((n) => n.is?.(P, 'extLst'));
    if (ext >= 0) at = ext;
    for (const g of old) at = tree.remove(g);
  }

  const filled = [];
  let fresh = '';
  const existing = tree ? placeholders(tree) : [];
  for (const f of FURNITURE) {
    const spec = F[f.key];
    const slot = layoutSlot(slots, f);
    const here = existing.find((p) => (f.ph ? slot && p.idx === slot.idx && !isTitle(p) : isTitle(p)));
    if (here) {
      // Emptied, never deleted: a later refresh may have something to put in it.
      const wanted = hasText(f, spec);
      const body = wanted ? furnitureText(f, spec, c, draft, font) : '<a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-GB" dirty="0"/></a:p>';
      if (!wanted && f.key === 'title') continue;
      const decl = declare(here.el, ['a', 'p']);
      const oldBody = here.el.child(P, 'txBody');
      const i = oldBody ? here.el.remove(oldBody) : here.el.children.length;
      here.el.insert(`<p:txBody${decl}>${body}</p:txBody>`, i);
      if (!wanted) continue;
      const spPr = here.el.child(P, 'spPr');
      const oldX = spPr?.child(A, 'xfrm');
      const xi = oldX ? spPr.remove(oldX) : 0;
      spPr?.insert(xfrm(c, spec).replace('<a:xfrm', `<a:xfrm${declare(spPr, ['a'])}`), xi);
      filled.push(f.name);
    } else if (hasText(f, spec) && slot) {
      const attrs = slot.ph.attrs.filter((a) => /^(type|orient|sz|idx)$/.test(a.name)).map((a) => ` ${a.name}="${escapeAttr(a.value)}"`).join('');
      const name = f.ph ? slot.name.trim() : 'Title';
      fresh += `<p:sp${tree ? declare(tree, ['a', 'p']) : ''}><p:nvSpPr><p:cNvPr id="${newId(name)}" name="${escapeAttr(name)}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>`
        + `<p:nvPr><p:ph${attrs}/></p:nvPr></p:nvSpPr><p:spPr>${xfrm(c, spec)}</p:spPr>`
        + `<p:txBody>${furnitureText(f, spec, c, draft, font)}</p:txBody></p:sp>`;
      filled.push(f.name);
    } else if (hasText(f, spec)) {
      // No placeholder for it: the text still has to be on the slide.
      c.shape('furniture', `${TAG}:${f.name.toLowerCase().replace(' ', '-')}`, spec,
        { textBox: true, body: furnitureText(f, spec, c, draft, font) });
    }
  }

  const groupId = newId('chart');
  const counts = drawChart(c, geo, { font, soft });
  if (draft) drawWatermark(c, geo, font);
  const group = groupXml(c, geo, groupId, tree ? declare(tree, ['a', 'p']) : '');
  const info = { ...counts, shapes: c.boxes.length, group_name: chartName(geo), replaced: old.length, filled,
    oldHash: old.map((g) => /:chart:([0-9a-f]+)/.exec(cNvPr(g).attr('name') || '')?.[1]).find(Boolean) };
  if (tree) {
    tree.insert(fresh + group, at);
    return { ...info, xml: serializeXml(slide) };
  }
  return { ...info, xml: `${XML_DECL}<p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree>`
    + '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
    + '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>'
    + `${fresh}${group}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>` };
}

/* ---------------------------------------------------------------- deck */

/** An open presentation with the few edits an export makes to it. */
class Deck {
  constructor(bytes) {
    this.parts = readPackage(bytes);
    this.main = related(this.parts, '', 'officeDocument');
    this.docs = new Map();
    if (!this.main || !this.doc(this.main).root.is(P, 'presentation')) {
      throw new ExportError('not-a-presentation', 'the file is not a PowerPoint presentation or template (.pptx or .potx)');
    }
    const root = this.doc(this.main).root;
    const sz = root.child(P, 'sldSz');
    this.size = { cx: Number(sz?.attr('cx')), cy: Number(sz?.attr('cy')) };
    if (!(this.size.cx > 0 && this.size.cy > 0)) throw new ExportError('bad-deck', 'the presentation does not state its slide size');
    const rels = new Map(readRels(this.parts, this.main).map((r) => [r.id, r.target]));
    const list = (name, item) => (root.child(P, name)?.childrenNamed(P, item) || [])
      .map((e) => rels.get(e.attrNS(R, 'id'))).filter((t) => this.parts.has(t));
    this.slides = list('sldIdLst', 'sldId');
    this.masters = list('sldMasterIdLst', 'sldMasterId');
  }

  /** A part parsed for editing; edits are written back by bytes(). */
  doc(name) {
    if (!this.docs.has(name)) this.docs.set(name, parseXml(this.parts.get(name)));
    return this.docs.get(name);
  }

  relsDoc(part) {
    const name = relsName(part);
    if (!this.parts.has(name)) this.parts.set(name, utf8.encode(`${XML_DECL}<Relationships xmlns="${REL_NS}"></Relationships>`));
    return this.doc(name);
  }

  relate(part, type, target) {
    const { root } = this.relsDoc(part);
    const ids = new Set(root.childrenNamed(REL_NS, 'Relationship').map((r) => r.attr('Id')).concat(this.added ?? []));
    let n = 1;
    while (ids.has(`rId${n}`)) n++;
    this.added = [...(this.added ?? []), `rId${n}`];
    root.insert(relXml(`rId${n}`, type, relativeTarget(part, target)));
    return `rId${n}`;
  }

  freeName(prefix) {
    let n = 1;
    while (this.parts.has(`${prefix}${n}.xml`)) n++;
    return `${prefix}${n}.xml`;
  }

  contentType(part) {
    return this.doc('[Content_Types].xml').root.childrenNamed(CT, 'Override').find((o) => o.attr('PartName') === `/${part}`);
  }

  setPart(name, xml, type) {
    this.parts.set(name, utf8.encode(xml));
    const { root } = this.doc('[Content_Types].xml');
    const has = this.contentType(name);
    if (type && has) has.setAttr('ContentType', type);
    else if (type) root.insert(`<Override PartName="${escapeAttr(`/${name}`)}" ContentType="${type}"/>`);
    else if (!root.childrenNamed(CT, 'Default').some((d) => d.attr('Extension')?.toLowerCase() === 'xml')) {
      root.insert('<Default Extension="xml" ContentType="application/xml"/>', 0);
    }
  }

  /** Remove everything a part relates to by the given types. */
  drop(part, types) {
    const targets = readRels(this.parts, part).filter((r) => types.includes(r.type));
    if (!targets.length) return;
    const { root } = this.relsDoc(part);
    for (const t of targets) {
      root.remove(root.childrenNamed(REL_NS, 'Relationship').find((r) => r.attr('Id') === t.id));
      this.parts.delete(t.target);
      this.parts.delete(relsName(t.target));
      const o = this.contentType(t.target);
      if (o) o.parent.remove(o);
    }
  }

  /** Layouts in template order: { part, name, type, slots }. */
  layouts() {
    return this.masters.flatMap((m) => {
      const rels = new Map(readRels(this.parts, m).map((r) => [r.id, r.target]));
      return (this.doc(m).root.child(P, 'sldLayoutIdLst')?.childrenNamed(P, 'sldLayoutId') || [])
        .map((e) => rels.get(e.attrNS(R, 'id'))).filter((t) => this.parts.has(t)).map((part) => this.layout(part));
    });
  }

  layout(part) {
    const { root } = this.doc(part);
    const cSld = root.child(P, 'cSld');
    const tree = cSld?.child(P, 'spTree');
    return { part, name: cSld?.attr('name') || '', type: root.attr('type'), slots: tree ? placeholders(tree) : [] };
  }

  bytes() {
    for (const [name, doc] of this.docs) {
      if (this.parts.has(name) && doc.nodes.some((n) => n.dirty)) this.parts.set(name, utf8.encode(serializeXml(doc)));
    }
    return writePackage(this.parts);
  }

  /** Manifest parts by the model hash they record. PowerPoint renames them on save. */
  manifests() {
    const text = new TextDecoder();
    return [...this.parts].filter(([n]) => /^customXml\/[^/]+\.xml$/i.test(n)).flatMap(([part, bytes]) => {
      const s = text.decode(bytes);
      return s.includes(MANIFEST_NS) ? [{ part, hash: /<model_hash>([^<]*)</.exec(s)?.[1] }] : [];
    });
  }

  addManifest(m) {
    const name = this.freeName('customXml/structchart');
    this.setPart(name, manifestXml(m));
    this.relate(this.main, `${R}/customXml`, name);
  }
}

/** Replace whatever the template says about its author with facts about the chart. */
function neutralProperties(deck, geo) {
  deck.drop('', ['thumbnail']);
  deck.drop(deck.main, ['printerSettings', 'vbaProject']);
  const { root } = deck.doc('[Content_Types].xml');
  for (const d of root.childrenNamed(CT, 'Default')) {
    const ext = (d.attr('Extension') || '').toLowerCase();
    if (!/^(xml|rels)$/.test(ext) && ![...deck.parts.keys()].some((n) => n.toLowerCase().endsWith(`.${ext}`))) root.remove(d);
  }
  const put = (type, fallback, xml, contentType, relType) => {
    let part = related(deck.parts, '', type);
    if (!part) { part = fallback; deck.relate('', relType, part); }
    deck.setPart(part, XML_DECL + xml, contentType);
  };
  const asAt = String(geo.manifest.as_at ?? '');
  const day = /^\d{4}-\d{2}-\d{2}$/.test(asAt) && !Number.isNaN(Date.parse(asAt)) ? asAt : null;
  const stamp = (tag) => (day ? `<dcterms:${tag} xsi:type="dcterms:W3CDTF">${day}T00:00:00Z</dcterms:${tag}>` : '');
  put('core-properties', 'docProps/core.xml',
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"'
    + ' xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
    + `<dc:title>${escapeText(oneLine(geo.furniture?.title?.text ?? ''))}</dc:title>${stamp('created')}${stamp('modified')}</cp:coreProperties>`,
    'application/vnd.openxmlformats-package.core-properties+xml',
    'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties');
  put('extended-properties', 'docProps/app.xml',
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>structchart</Application></Properties>',
    'application/vnd.openxmlformats-officedocument.extended-properties+xml', `${R}/extended-properties`);
}

const bySlide = (n, r) => ({ slide: n, group_name: r.group_name, shapes: r.shapes, nodes: r.nodes, connectors: r.connectors });

function create({ list, theme, template, layout: wanted, draft }) {
  if (!template) throw new ExportError('template-required', 'no template was supplied to build the presentation from');
  const deck = new Deck(template);
  const warnings = [];
  const layouts = deck.layouts();
  if (!layouts.length) throw new ExportError('no-layouts', 'the template has no slide layouts');
  const lower = (s) => s.trim().toLowerCase();
  let layout = layouts.find((l) => l.name === wanted) ?? layouts.find((l) => lower(l.name) === lower(wanted));
  if (!layout) {
    layout = layouts.find((l) => l.type === 'titleOnly') ?? layouts.find((l) => l.type === 'blank') ?? layouts.at(-1);
    warnings.push(`the template has no layout named "${wanted}"; "${layout.name}" was used`);
  }

  if (deck.slides.length) warnings.push(`the template has ${deck.slides.length === 1 ? 'a slide' : `${deck.slides.length} slides`} of its own, which ${deck.slides.length === 1 ? 'comes' : 'come'} before the chart`);
  neutralProperties(deck, list[0]);
  const { root } = deck.doc(deck.main);
  const sz = root.child(P, 'sldSz');
  if (sz.attr('type') === 'screen4x3' && Math.abs(deck.size.cx / deck.size.cy - 4 / 3) > 0.01) sz.removeAttr('type');
  // A template saves as a presentation, and one with macros loses them.
  deck.contentType(deck.main)?.setAttr('ContentType', PRESENTATION_TYPE);

  const ids = root.child(P, 'sldIdLst');
  let id = Math.max(255, ...(ids?.childrenNamed(P, 'sldId') || []).map((e) => Number(e.attr('id')))) + 1;
  let entries = '';
  const done = list.map((geo) => {
    const r = composeSlide({ geo, theme, draft, size: deck.size, slots: layout.slots });
    const name = deck.freeName('ppt/slides/slide');
    deck.setPart(name, r.xml, SLIDE_TYPE);
    deck.parts.set(relsName(name), utf8.encode(`${XML_DECL}<Relationships xmlns="${REL_NS}">${relXml('rId1', `${R}/slideLayout`, relativeTarget(name, layout.part))}</Relationships>`));
    entries += `<p:sldId${declare(root, ['p', 'r'])} id="${id++}" r:id="${deck.relate(deck.main, `${R}/slide`, name)}"/>`;
    deck.slides.push(name);
    deck.addManifest(geo.manifest);
    return r;
  });
  if (ids) ids.insert(entries);
  else root.insert(`<p:sldIdLst${declare(root, ['p'])}>${entries}</p:sldIdLst>`, root.children.indexOf(sz));
  return { deck, done, layout, warnings, mode: 'create', first: deck.slides.length - list.length + 1 };
}

const squeeze = (s) => s.replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot|apos);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e]).replace(/\s+/g, '').toLowerCase();

/** The title of the chart on a slide when it is plainly another one, or null. */
function otherChart(xml, geo) {
  const title = /title="Structure chart: ([^"]*)"/.exec(xml)?.[1];
  if (title === undefined || squeeze(title) === squeeze(geo.furniture?.title?.text ?? '')) return null;
  const words = squeeze(xml), names = geo.nodes.map((n) => squeeze((n.text?.lines ?? n.lines ?? [n.name ?? '']).map((l) => l.text ?? l).join('')));
  return names.filter((n) => n && words.includes(n)).length * 2 < names.length ? title.replace(/&amp;/g, '&') : null;
}

function refresh({ list, theme, into, slide, replace, draft }) {
  if (list.length > 1) {
    throw new ExportError('pages-into-deck', 'a chart split over several pages cannot refresh a slide in place; export it as a new deck');
  }
  const [geo] = list;
  const deck = new Deck(into);
  const count = deck.slides.length;
  const text = new TextDecoder();
  const holds = deck.slides.map((s) => text.decode(deck.parts.get(s)).includes(`"${TAG}:chart:`));
  let n = slide;
  if (n === undefined || n === null) {
    const found = holds.flatMap((h, i) => (h ? [i + 1] : []));
    if (found.length !== 1) {
      throw new ExportError(found.length ? 'slide-ambiguous' : 'no-chart-in-deck', found.length
        ? `slides ${found.join(', ')} each hold a chart; say which one to refresh`
        : 'the deck holds no chart to refresh; say which slide to put one on');
    }
    [n] = found;
  }
  n = Number(n);
  if (!Number.isInteger(n) || n < 1 || n > count) {
    throw new ExportError('slide-out-of-range', `slide ${slide} was requested; the deck has ${count} slide${count === 1 ? '' : 's'}`);
  }
  const part = deck.slides[n - 1];
  const other = !replace && holds[n - 1] && otherChart(text.decode(deck.parts.get(part)), geo);
  if (other) throw new ExportError('different-chart', `slide ${n} holds a different chart, "${other}"`);
  const layoutPart = related(deck.parts, part, 'slideLayout');
  const layout = layoutPart ? deck.layout(layoutPart) : { name: null, slots: [] };
  const r = composeSlide({ geo, theme, draft, size: deck.size, slots: layout.slots, slide: deck.doc(part) });
  deck.docs.delete(part);
  deck.parts.set(part, utf8.encode(r.xml));

  // Update this chart's manifest, leaving those of charts on other slides alone.
  const others = deck.slides.filter((s, i) => i !== n - 1 && holds[i]).map((s) => text.decode(deck.parts.get(s)));
  const all = deck.manifests();
  const free = all.filter((m) => !others.some((s) => m.hash && s.includes(`:chart:${m.hash.split(':').pop().slice(0, 12)}`)));
  const mine = free.find((m) => r.oldHash && m.hash?.split(':').pop().startsWith(r.oldHash)) ?? (r.replaced && !others.length ? free[0] : null);
  if (mine) deck.parts.set(mine.part, utf8.encode(manifestXml(geo.manifest)));
  else deck.addManifest(geo.manifest);
  return { deck, done: [r], layout, warnings: [], mode: 'refresh', first: n };
}

/**
 * Build a presentation from laid-out charts.
 *
 * `geometry` (or `pages`, one slide each) comes from the layout engine. With
 * `into`, slide `slide` of that deck is refreshed in place: only its tagged group,
 * the four text placeholders and the manifest change, and every other part keeps
 * its bytes. Otherwise a new deck is made from `template`. Refusals throw an Error
 * with a `code`.
 */
export function exportPptx({ geometry, pages, theme, template, into, layout, slide, replace = false, draft = false } = {}) {
  const list = pages ?? (geometry ? [geometry] : []);
  if (!list.length || list.some((g) => !g?.nodes?.length || !g.canvas || !g.manifest)) {
    throw new ExportError('bad-geometry', 'there is no laid-out chart to export');
  }
  const run = { list, theme, draft: !!draft };
  const { deck, done, layout: used, warnings, mode, first } = into
    ? refresh({ ...run, into, slide, replace })
    : create({ ...run, template, layout: layout || 'Structure Chart' });
  const { k } = fitTo(deck.size, list[0].canvas);
  if (k !== 1) warnings.push(`the slide size differs from the theme's; the chart was scaled to ${Math.round(k * 100)}%`);
  const sum = (key) => done.reduce((a, r) => a + r[key], 0);
  return {
    bytes: deck.bytes(),
    report: {
      ok: true, mode, first_slide: first, slides: deck.slides.length, replaced_tagged_groups: sum('replaced'),
      placeholders_filled: [...new Set(done.flatMap((d) => d.filled))], shapes: sum('shapes'), nodes: sum('nodes'), connectors: sum('connectors'),
      group_name: done[0].group_name, manifest: { ...list[0].manifest }, layout: used.name, warnings,
      ...(pages ? { pages: done.map((r, i) => bySlide(first + i, r)) } : {}),
    },
  };
}
