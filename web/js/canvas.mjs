// The slide on screen: the engine's own renderer paints it, and a transparent layer on
// top carries what can be clicked, focused and highlighted. No chart ink is added here.
import { renderSVG } from '/engine/render/svg.mjs';
import { S, on, emit, isSelected, nameOf, company, ownersOf, ownedBy, holding, cardOf, linkOf, pickOf } from './state.mjs';
import { $, svgEl, parseSVG, reducedMotion } from './dom.mjs';
import { between, ease } from './tween.mjs';
import { problemsOn } from './checks.mjs';
import { roleOf, roleWord, countryName, pctText, statusWord } from './words.mjs';
import * as gestures from './gestures.mjs';

const PT = 4 / 3; // CSS pixels in a point
export const view = { x: 0, y: 0, k: 1, fitted: true };
let viewport, stage, paper, overlay, shown = null, carried = null, frame = 0;

/* ------------------------------------------------------------------ zoom -- */
function applyView() {
  stage.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
  $('zoomLevel').textContent = `${Math.round(view.k * 100)}%`;
  emit('view');
}
export function fit() {
  if (!S.geometry || !viewport.clientWidth) return;
  const { w, h } = S.geometry.canvas;
  const pad = viewport.clientWidth < 700 ? 8 : 28, foot = viewport.clientHeight < 420 ? pad : 60; // room for the bars at the foot
  const vw = viewport.clientWidth - pad * 2, vh = viewport.clientHeight - pad - foot;
  if (vh < 40) return;
  view.k = Math.min(vw / (w * PT), vh / (h * PT), 2.5);
  view.x = pad + (vw - w * PT * view.k) / 2;
  view.y = pad + (vh - h * PT * view.k) / 2;
  view.fitted = true;
  applyView();
}
/** Zoom by a factor, keeping the given viewport point (default: the middle) still. */
export function zoomBy(factor, at) {
  const r = viewport.getBoundingClientRect();
  const px = at ? at.x - r.left : r.width / 2, py = at ? at.y - r.top : r.height / 2;
  const k = Math.min(8, Math.max(0.15, view.k * factor));
  view.x = px - (px - view.x) * (k / view.k);
  view.y = py - (py - view.y) * (k / view.k);
  view.k = k; view.fitted = false;
  applyView();
}
export function panBy(dx, dy) { view.x += dx; view.y += dy; view.fitted = false; applyView(); }

const scaleOf = () => S.geometry?.canvas.transform?.scale ?? 1;
/** Chart units for a length in screen pixels at the current zoom. */
export const px = (n) => n / (scaleOf() * view.k * PT);
export function toChart(e) {
  const m = overlay.querySelector('#chartspace')?.getScreenCTM();
  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
  return { x: p.x, y: p.y };
}
/** Where a company, a % or the title is on screen, relative to the canvas area. */
export function screenBox(type, id) {
  const g = S.geometry;
  if (!g) return null;
  const t = g.canvas.transform ?? { scale: 1, dx: 0, dy: 0 };
  let b, slide = false;
  if (type === 'node') b = cardOf(id);
  else if (type === 'edge') {
    b = g.labels.find((l) => l.edge === id) ?? g.nodes.flatMap((n) => n.badges ?? []).find((x) => x.edge === id);
    if (!b) { const p = g.edges.find((e) => e.id === id)?.points?.at(-1); if (p) b = { x: p.x - 12, y: p.y - 22, w: 24, h: 12 }; }
  } else if (type === 'title') { b = g.furniture?.title; slide = true; }
  if (!b) return null;
  const s = slide ? 1 : t.scale, k = view.k * PT;
  return { x: view.x + ((slide ? 0 : t.dx) + b.x * s) * k, y: view.y + ((slide ? 0 : t.dy) + b.y * s) * k, w: b.w * s * k, h: b.h * s * k };
}
/** How large a company's name is on screen, in pixels. */
export const textSize = (id) => (cardOf(id)?.text.font_size ?? 0) * scaleOf() * view.k * PT;
/** Bring something into sight if it is not already. */
export function reveal(type, id) {
  const b = screenBox(type, id);
  if (!b) return;
  const W = viewport.clientWidth, H = viewport.clientHeight, m = 40;
  const dx = b.x < m ? m - b.x : b.x + b.w > W - m ? W - m - b.x - b.w : 0;
  const dy = b.y < m ? m - b.y : b.y + b.h > H - 80 ? H - 80 - b.y - b.h : 0;
  if (dx || dy) panBy(dx, dy);
}

/* --------------------------------------------------------------- drawing -- */
// The renderer writes one element to a line. So while a drawing keeps the same elements, as
// it does through an animation and after most edits, only the lines that differ are touched;
// anything else is parsed afresh.
let lines = [], drawnBy = []; // what is on screen, and the element each line made
function paint(geo) {
  const text = renderSVG(geo), next = text.split('\n');
  if (next.length !== lines.length || !next.every((line, i) => line === lines[i] || retouch(drawnBy[i], lines[i], line))) {
    const svg = parseSVG(text), all = [svg, ...svg.querySelectorAll('*')];
    paper.replaceChildren(svg);
    drawnBy = next.map((line) => (/^<\w/.test(line) ? all.shift() : null));
  }
  lines = next;
}
const ELEMENT = /^<(\w+)((?: [\w-]+="[^"&]*")*)(?:\/>|>(?:([^<]*)<\/\1>)?)$/;
/** Turn the element that `was` made into the one `now` would make. False if that takes more
 * than changing values and words. */
function retouch(el, was, now) {
  const a = ELEMENT.exec(was), b = el && ELEMENT.exec(now);
  if (!a || !b || a[1] !== b[1] || (a[3] === undefined) !== (b[3] === undefined)) return false;
  if (a[2] !== b[2]) {
    const old = a[2].split('"'), fresh = b[2].split('"'); // name=, value, name=, value…
    if (old.length !== fresh.length || old.some((x, i) => i % 2 === 0 && x !== fresh[i])) return false;
    for (let i = 1; i < fresh.length; i += 2) if (old[i] !== fresh[i]) el.setAttribute(fresh[i - 1].slice(1, -1), fresh[i]);
  }
  if (a[3] === b[3]) return true;
  if (b[3].includes('&')) return false; // an escaped character, which the parser had better read
  el.textContent = b[3];
  return true;
}

const shifted = (geo, { ids, dx, dy }) => ({ ...geo, nodes: geo.nodes.map((n) => (!ids.includes(n.id) ? n : { ...n, x: n.x + dx, y: n.y + dy,
  text: { ...n.text, top: n.text.top + dy }, badges: (n.badges ?? []).map((b) => ({ ...b, x: b.x + dx, y: b.y + dy })) })) });
/** Leave dropped cards where they were let go until the new drawing arrives. */
export function carry(ids, dx, dy) {
  carried = { ids, dx, dy };
  shown = shifted(shown, carried);
  paint(shown);
}

function draw({ animate = false, optimistic = false } = {}) {
  cancelAnimationFrame(frame);
  stage.classList.remove('moving');
  if (!optimistic) carried = null;
  const geo = carried && S.geometry ? shifted(S.geometry, carried) : S.geometry;
  $('undrawn').hidden = !S.undrawn;
  $('undrawnWhy').textContent = S.undrawn ?? '';
  stage.classList.toggle('stale', !!S.undrawn);
  if (!geo) { paper.replaceChildren(); lines = []; drawnBy = []; overlay.replaceChildren(); shown = null; return; }
  stage.style.width = `${geo.canvas.w}pt`;
  stage.style.height = `${geo.canvas.h}pt`;
  const from = shown;
  if (animate && from && from !== geo && geo.nodes.length <= 120 && !reducedMotion() && !document.hidden) {
    const start = performance.now(), ms = 170;
    stage.classList.add('moving');
    const step = (now) => {
      const t = Math.min(1, (now - start) / ms);
      shown = t < 1 ? between(from, geo, ease(t)) : geo;
      paint(shown);
      if (t < 1) frame = requestAnimationFrame(step); else stage.classList.remove('moving');
    };
    frame = requestAnimationFrame(step);
  } else if (!optimistic || from !== geo) { paint(geo); shown = geo; }
  if (view.fitted) fit();
  buildOverlay();
}

/* --------------------------------------------------------------- overlay -- */
const path = (pts) => pts.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join(' ');
const bracePath = (b) => { const d = b.side === 'right' ? b.depth : -b.depth; return `M${b.x} ${b.y0} L${b.x + d} ${b.y0} L${b.x + d} ${b.y1} L${b.x} ${b.y1}`; };
const groupId = (o) => String(o.id).split('#')[0];

function describe(id) {
  const e = company(id);
  if (!e) return `${nameOf(id)}, one box for ${cardOf(id)?.stands_for?.length ?? 'several'} companies`;
  const owners = ownersOf(id).map((x) => `${pctText(x.pct)} ${nameOf(x.parent)}`.trim());
  const kids = ownedBy(id).length;
  return [e.name, e.jurisdiction && countryName(e.jurisdiction), roleOf(e) && roleWord(roleOf(e)), e.status && e.status !== 'active' && statusWord(e.status),
    owners.length ? `owned by ${owners.join(', ')}` : 'top of the chart', kids ? `owns ${kids}` : null].filter(Boolean).join(', ');
}

/** What a line on the chart stands for: a holding or, into a box for several companies, that box. */
const lineTo = (id) => (holding(id) ? ['edge', id] : ['box', id.slice(id.indexOf('->') + 2)]);

function buildOverlay() {
  const g = S.geometry;
  if (!g) return;
  const held = document.activeElement?.closest?.('#overlay [data-node]')?.dataset.node;
  const { w, h } = g.canvas, t = g.canvas.transform ?? { scale: 1, dx: 0, dy: 0 };
  overlay.setAttribute('width', `${w}pt`);
  overlay.setAttribute('height', `${h}pt`);
  overlay.setAttribute('viewBox', `0 0 ${w} ${h}`);
  const slide = svgEl('g'), chart = svgEl('g', { id: 'chartspace', transform: `translate(${t.dx} ${t.dy}) scale(${t.scale})` });
  const hit = (host, el, type, id, opts) => { gestures.target(el, type, id, opts); host.append(el); return el; };
  const box = (b, cls, grow = 0, extra = {}) => svgEl('rect', { x: b.x - grow, y: b.y - grow, width: Math.max(1, b.w + grow * 2), height: Math.max(1, b.h + grow * 2), class: cls, ...extra });

  const F = g.furniture ?? {};
  for (const [part, b] of [['title', F.title], ['as_at', F.as_at], ['source', F.source], ['notes', F.footnotes]]) {
    if (b) hit(slide, box(b, 'hit text-hit', 2), 'furniture', part);
  }

  const outline = (type, o, shape, attrs) => {
    const id = groupId(o), on = isSelected(type, id);
    hit(chart, svgEl(shape, { ...attrs, class: `ring${on ? ' on' : ''}` }), type, id);
    if (o.label_box) hit(chart, box(o.label_box, 'hit', 2), type, id);
  };
  for (const x of g.groups ?? []) outline('group', x, 'rect', { x: x.x, y: x.y, width: x.w, height: x.h, rx: 5 });
  for (const x of g.braces ?? []) outline('group', x, 'path', { d: bracePath(x) });
  for (const x of g.rules ?? []) outline('group', x, 'line', { x1: x.x0, y1: x.y, x2: x.x1, y2: x.y });
  for (const x of g.overlays ?? []) outline('overlay', x, 'path', { d: `${path(x.points)} Z` });

  for (const e of g.edges ?? []) {
    if (!(e.points?.length > 1)) continue;
    if (isSelected('edge', e.id)) chart.append(svgEl('path', { d: path(e.points), class: 'line-on' }));
    const [type, id] = lineTo(e.id);
    hit(chart, svgEl('path', { d: path(e.points), class: 'line' }), type, id);
  }
  for (const l of g.links ?? []) {
    if (!linkOf(l.id)) continue; // one end is in a box that stands for several
    if (isSelected('link', l.id)) chart.append(svgEl('path', { d: path(l.points), class: 'line-on' }));
    hit(chart, svgEl('path', { d: path(l.points), class: 'line' }), 'link', l.id);
    if (l.label_box) hit(chart, box(l.label_box, 'hit', 1.5), 'link', l.id);
  }
  for (const l of g.labels ?? []) if (l.edge) hit(chart, box(l, `hit pct${isSelected('edge', l.edge) ? ' on' : ''}`, 1.5, { rx: 2 }), ...lineTo(l.edge));
  for (const c of g.callouts ?? []) if (c.box) hit(chart, box(c.box, 'hit'), 'callout', c.target ?? String(c.id).replace(/^callout:/, ''));

  // Cards are one Tab stop; the arrow keys move between them.
  const stop = g.nodes.some((n) => n.id === held) ? held : S.sel.find((s) => s.type === 'node' || s.type === 'box')?.id ?? g.nodes[0]?.id;
  for (const n of g.nodes) {
    const { type } = pickOf(n), on = isSelected(type, n.id);
    const card = svgEl('g', { class: `card${on ? ' on' : ''}`, role: 'button', tabindex: n.id === stop ? 0 : -1, 'data-node': n.id, 'aria-label': describe(n.id), 'aria-pressed': String(on) },
      box(n, 'card-ring', 2.5, { rx: (n.style?.radius ?? 3) + 2 }), box(n, 'hit'));
    if (n.pinned) card.append(svgEl('circle', { cx: n.x + 5, cy: n.y + 5, r: 1.8, class: 'moved-dot' }, svgEl('title', {}, 'Moved by hand')));
    hit(chart, card, type, n.id);
    for (const b of n.badges ?? []) if (b.kind === 'pct' && b.edge) hit(chart, box(b, 'hit pct', 1), 'edge', b.edge);
  }
  for (const n of g.nodes) {
    const list = problemsOn(n.id);
    if (!list.length) continue;
    const bad = list.some((p) => p.error);
    const r = Math.min(6, Math.max(3.4, px(7)));
    const mark = svgEl('g', { class: `mark ${bad ? 'bad' : 'warn'}`, transform: `translate(${n.x + n.w} ${n.y}) scale(${r / 6})` },
      svgEl('circle', { r: 6 }), svgEl('path', { d: 'M0 -3 V0.8 M0 3 V3.1' }), svgEl('title', {}, list.map((p) => p.message).join('\n')));
    hit(chart, mark, 'problem', n.id);
  }
  overlay.replaceChildren(slide, chart);
  if (held) overlay.querySelector(`[data-node="${CSS.escape(held)}"]`)?.focus({ preventScroll: true });
}
export function focusCard(id) {
  const el = overlay.querySelector(`[data-node="${CSS.escape(id)}"]`);
  if (!el) return;
  overlay.querySelector('[data-node][tabindex="0"]')?.setAttribute('tabindex', -1);
  el.setAttribute('tabindex', 0);
  el.focus({ preventScroll: true });
}

export function mount() {
  viewport = $('viewport'); stage = $('stage'); paper = $('paper'); overlay = $('overlay');
  gestures.mount({ viewport, overlay });
  on('open', () => { view.fitted = true; shown = null; });
  on('doc', draw);
  on('select', buildOverlay);
  let size = '';
  new ResizeObserver(() => {
    const now = `${viewport.clientWidth}x${viewport.clientHeight}`;
    if (now !== size && S.geometry && view.fitted) fit();
    size = now;
  }).observe(viewport);
  $('zoomIn').onclick = () => zoomBy(1.25);
  $('zoomOut').onclick = () => zoomBy(0.8);
  $('zoomFit').onclick = fit;
  $('zoomLevel').onclick = () => zoomBy(1 / view.k);
}
