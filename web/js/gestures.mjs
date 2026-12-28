// Mouse, pen and touch on the canvas: select, drag to another owner, nudge, marquee,
// pan and pinch.
import { S, select, isSelected, selectedCompanies, nameOf, cardOf, emit, ownersOf } from './state.mjs';
import { svgEl, menu, toast, isTyping } from './dom.mjs';
import { zoomBy, panBy, toChart, px, carry, screenBox } from './canvas.mjs';
import { canOwn, reparent, nudge, addOwner, resetPosition } from './actions.mjs';
import { undo } from './edits.mjs';
import { editName, editShare, editTitle } from './inline.mjs';
import { problemsOn } from './checks.mjs';
import { pctText, listNames } from './words.mjs';

const targets = new WeakMap();
/** Say what an element on the overlay stands for. */
export const target = (el, type, id) => targets.set(el, { type, id });
const targetOf = (ev) => { for (const e of ev.composedPath()) if (targets.has(e)) return targets.get(e); return null; };

let viewport, space = false, last = null, opened = null;
export const holdSpace = (on) => { space = on; viewport.classList.toggle('grab', on); };
const toggles = (ev) => ev.shiftKey || ev.ctrlKey || ev.metaKey;

/** Follow one pointer until it is released. Escape cancels. */
function track(ev, { move, done, cancel }) {
  const stop = () => { for (const [t, f] of on) removeEventListener(t, f, true); };
  const on = [
    ['pointermove', (e) => { if (e.pointerId === ev.pointerId) move(e); }],
    ['pointerup', (e) => { if (e.pointerId === ev.pointerId) { stop(); done(e); } }],
    ['pointercancel', () => { stop(); cancel?.(); }],
    ['keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); stop(); cancel?.(); } }],
  ];
  for (const [t, f] of on) addEventListener(t, f, true);
  return () => { stop(); cancel?.(); };
}
const far = (a, b, n = 4) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) > n;

/* ------------------------------------------------------------- clicking -- */
function click(hit, ev) {
  const again = last && last.type === hit.type && last.id === hit.id && ev.timeStamp - last.at < 450;
  last = again ? null : { ...hit, at: ev.timeStamp };
  if (hit.type === 'furniture') {
    if (hit.id === 'title') editTitle(); else { select([]); emit('show', { tab: 'details', field: hit.id }); }
  } else if (hit.type === 'callout') { select({ type: 'node', id: hit.id }); emit('show', { tab: 'details', field: 'callout' }); }
  else if (hit.type === 'problem') { select({ type: 'node', id: hit.id }); emit('show', { tab: 'checks', about: hit.id }); }
  else if (again && hit.type === 'node') { opened = ev; editName(hit.id); }
  else if (again && hit.type === 'edge') { opened = ev; editShare(hit.id); }
  else select(hit, { toggle: toggles(ev) });
}

/* ------------------------------------------------------- panning, marquee -- */
function pan(ev, onClick) {
  let at = ev, moved = false;
  viewport.classList.add('grabbing');
  const end = () => viewport.classList.remove('grabbing');
  return track(ev, {
    move: (e) => { moved ||= far(ev, e); if (moved) panBy(e.clientX - at.clientX, e.clientY - at.clientY); at = e; },
    done: () => { end(); if (!moved) onClick?.(); }, cancel: end,
  });
}
function marquee(ev) {
  const chart = viewport.querySelector('#chartspace');
  if (!chart) return;
  const a = toChart(ev);
  const rect = svgEl('rect', { class: 'marquee' });
  const spanTo = (e) => { const b = toChart(e); return { x0: Math.min(a.x, b.x), y0: Math.min(a.y, b.y), x1: Math.max(a.x, b.x), y1: Math.max(a.y, b.y) }; };
  track(ev, {
    move: (e) => {
      if (!rect.parentNode && far(ev, e)) chart.append(rect);
      const s = spanTo(e);
      rect.setAttribute('x', s.x0); rect.setAttribute('y', s.y0); rect.setAttribute('width', s.x1 - s.x0); rect.setAttribute('height', s.y1 - s.y0);
    },
    done: (e) => {
      const drawn = rect.parentNode; rect.remove();
      if (!drawn) return;
      const s = spanTo(e);
      select(S.geometry.nodes.filter((n) => n.x < s.x1 && n.x + n.w > s.x0 && n.y < s.y1 && n.y + n.h > s.y0).map((n) => ({ type: 'node', id: n.id })));
    },
    cancel: () => rect.remove(),
  });
}

/* ------------------------------------------------------- dragging a card -- */
function ghost(n) {
  const g = svgEl('g', { class: 'ghost' }, svgEl('rect', { x: n.x, y: n.y, width: n.w, height: n.h, rx: n.style.radius, fill: n.style.fill, stroke: n.style.stroke, 'stroke-width': n.style.stroke_width }));
  n.text.lines.forEach((ln, i) => g.append(svgEl('text', { x: n.x + n.w / 2, y: n.text.top + i * n.text.font_size * n.text.line_height + n.text.font_size * 0.86, 'font-size': n.text.font_size, fill: n.text.colour, 'text-anchor': 'middle' }, ln)));
  return g;
}
const HINT = 'Drop on a company to move it there. Hold Alt to place it by hand.';

function dragCard(ev, id) {
  const ids = isSelected('node', id) ? selectedCompanies() : [id];
  const cards = ids.map(cardOf).filter(Boolean), lead = cardOf(id);
  const chart = viewport.querySelector('#chartspace'), unit = S.geometry.canvas.grid || 4;
  const start = toChart(ev), layer = svgEl('g', { class: 'dragging' }), tip = viewport.querySelector('#dragTip');
  const ring = svgEl('rect', { class: 'drop', rx: 5 }), land = cards.map((c) => svgEl('rect', { class: 'landing', width: c.w, height: c.h, rx: c.style.radius }));
  const others = S.geometry.nodes.filter((n) => !ids.includes(n.id));
  let ghosts = null, over = null, ok = false, d = { x: 0, y: 0 }, snap = null;

  const move = (e) => {
    if (!ghosts) {
      if (!far(ev, e)) return;
      ghosts = cards.map(ghost);
      layer.append(...land, ring, ...ghosts);
      chart.append(layer);
      viewport.classList.add('dragging-card');
      emit('dragging', true);
    }
    const p = toChart(e);
    d = { x: p.x - start.x, y: p.y - start.y };
    for (const g of ghosts) g.setAttribute('transform', `translate(${d.x} ${d.y})`);
    const near = px(6);
    over = e.altKey ? null : others.find((n) => p.x >= n.x - near && p.x <= n.x + n.w + near && p.y >= n.y - near && p.y <= n.y + n.h + near) ?? null;
    const already = over && ids.every((x) => ownersOf(x).some((o) => o.parent === over.id));
    ok = !!over && !already && ids.some((x) => canOwn(over.id, x));
    ring.setAttribute('visibility', over ? 'visible' : 'hidden');
    ring.setAttribute('class', `drop${ok ? '' : ' no'}`);
    if (over) for (const [k, v] of Object.entries({ x: over.x - 4, y: over.y - 4, width: over.w + 8, height: over.h + 8 })) ring.setAttribute(k, v);
    snap = over ? null : landing(e.altKey);
    land.forEach((r, i) => { r.setAttribute('visibility', snap ? 'visible' : 'hidden'); if (snap) { r.setAttribute('x', cards[i].x + snap.x); r.setAttribute('y', cards[i].y + snap.y); } });
    layer.classList.toggle('over', !!over);
    tip.hidden = false;
    tip.textContent = over ? (ok ? `Move under ${nameOf(over.id)}` : already ? `Already under ${nameOf(over.id)}` : `${nameOf(over.id)} is owned by ${listNames(ids.map(nameOf), 1)}`)
      : snap ? (e.altKey ? 'Place by hand' : 'Shift along the row') : HINT;
    tip.classList.toggle('no', !!over && !ok);
    const r = viewport.getBoundingClientRect();
    tip.style.left = `${Math.min(r.width - tip.offsetWidth - 8, e.clientX - r.left + 16)}px`;
    tip.style.top = `${e.clientY - r.top + 18}px`;
  };
  /** Where a nudge would land: on the grid, in its row unless Alt is held, and pulled
   * into line with a neighbour's centre when close to it. */
  const landing = (free) => {
    if (!free && Math.abs(d.y) > lead.h * 0.75) return null;
    let x = Math.round(d.x / unit) * unit;
    const mid = lead.x + lead.w / 2 + d.x;
    const line = others.map((n) => n.x + n.w / 2).filter((c) => Math.abs(c - mid) < 6).sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid))[0];
    if (line !== undefined) x = line - lead.x - lead.w / 2;
    return { x, y: free ? Math.round(d.y / unit) * unit : 0 };
  };
  const end = () => { layer.remove(); tip.hidden = true; viewport.classList.remove('dragging-card'); if (ghosts) emit('dragging', false); };
  const done = (e) => {
    const drew = !!ghosts;
    end();
    if (!drew) return click({ type: 'node', id }, ev);
    if (over && ok) drop(ids, over.id, d, e);
    else if (snap && (snap.x || snap.y)) {
      carry(ids, snap.x, snap.y);
      nudge(ids.map((x) => ({ id: x, dx: snap.x, dy: snap.y }))).then((saved) => {
        if (saved && ids.some((x) => problemsOn(x).some((p) => p.error && p.position))) {
          toast('The chart does not work with the card there.', { kind: 'warn', actions: [['Undo', undo], ['Reset position', () => resetPosition(ids)]] });
        }
      });
    } else if (!over && !snap) toast(HINT);
  };
  track(ev, { move, done, cancel: end });
}
function drop(ids, owner, d, e) {
  const owners = ids.length === 1 ? ownersOf(ids[0]) : [];
  if (owners.length < 2) { carry(ids, d.x, d.y); if (!reparent(ids, owner)) emit('doc', {}); return; }
  // Several owners: only the person knows which one is giving way.
  const child = ids[0], at = screenBox('node', owner), r = viewport.getBoundingClientRect();
  const anchor = viewport.querySelector('#menuAnchor');
  anchor.style.left = `${at ? at.x : e.clientX - r.left}px`; anchor.style.top = `${at ? at.y + at.h : e.clientY - r.top}px`;
  menu(anchor, [...owners.map((o) => ({ label: `Take over from ${nameOf(o.parent)}`, hint: pctText(o.pct), run: () => reparent([child], owner, o.parent) })),
    '-', { label: `Add ${nameOf(owner)} as another owner`, icon: 'plus', run: () => addOwner(child, { owner }) }]);
}

/* ------------------------------------------------------------------ wiring -- */
const touches = new Map();
let pinch = null, stopOne = null;

function down(ev) {
  if (ev.target.closest('.canvas-ui') || !S.geometry) return;
  // A third quick click belongs to the double-click that opened the name for editing.
  if (opened && ev.timeStamp - opened.timeStamp < 400 && !far(ev, opened)) { ev.preventDefault(); return; }
  if (isTyping(document.activeElement)) document.activeElement.blur();
  if (ev.pointerType === 'touch') {
    touches.set(ev.pointerId, ev);
    if (touches.size === 2) { stopOne?.(); stopOne = null; pinch = spread(); return; }
  }
  if (ev.button === 1 || space) { ev.preventDefault(); stopOne = pan(ev); return; }
  if (ev.button !== 0) return;
  const hit = targetOf(ev);
  if (hit?.type === 'node' && (ev.pointerType !== 'touch' || isSelected('node', hit.id)) && !toggles(ev)) { dragCard(ev, hit.id); return; }
  if (!hit && ev.shiftKey) { marquee(ev); return; }
  stopOne = pan(ev, () => (hit ? click(hit, ev) : (last = null, S.sel.length && select([]))));
}
function spread() {
  const [a, b] = [...touches.values()];
  return { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
}

export function mount(els) {
  viewport = els.viewport;
  viewport.addEventListener('pointerdown', down);
  addEventListener('pointermove', (e) => {
    if (!touches.has(e.pointerId)) return;
    touches.set(e.pointerId, e);
    if (!pinch || touches.size < 2) return;
    const now = spread();
    panBy(now.x - pinch.x, now.y - pinch.y);
    zoomBy(now.d / pinch.d, now);
    pinch = now;
  });
  const lift = (e) => { touches.delete(e.pointerId); if (touches.size < 2) pinch = null; };
  addEventListener('pointerup', lift);
  addEventListener('pointercancel', lift);
  viewport.addEventListener('wheel', (e) => {
    if (e.target.closest('.canvas-ui')) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : 1;
    if (e.ctrlKey || e.metaKey) zoomBy(Math.exp(-Math.max(-40, Math.min(40, e.deltaY * unit)) * 0.01), { x: e.clientX, y: e.clientY });
    else if (e.shiftKey && !e.deltaX) panBy(-e.deltaY * unit, 0);
    else panBy(-e.deltaX * unit, -e.deltaY * unit);
  }, { passive: false });
  viewport.addEventListener('pointerover', (e) => { const t = targetOf(e); emit('hover', t?.type === 'node' && e.pointerType !== 'touch' ? t.id : null); });
  viewport.addEventListener('pointerleave', () => emit('hover', null));
}
