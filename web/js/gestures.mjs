// Mouse, pen and touch on the canvas: select, drag to another owner, nudge, marquee,
// pan and pinch.
import { S, select, isSelected, selectedCompanies, nameOf, cardOf, emit, ownersOf } from './state.mjs';
import { svgEl, menu, toast, isTyping } from './dom.mjs';
import { view, zoomBy, panBy, toChart, px, carry, screenBox } from './canvas.mjs';
import { canOwn, reparent, nudge, addOwner, resetPosition, rowOf, reorder } from './actions.mjs';
import { placed, keptBy, ownerInCommon } from './order.mjs';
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

/** Follow one pointer until it is released. Escape cancels. Alt counts at once, without
 * waiting for the pointer to move again. */
function track(ev, { move, done, cancel }) {
  let at = ev;
  const alt = (e) => { if (e.key === 'Alt') { e.preventDefault(); move({ clientX: at.clientX, clientY: at.clientY, altKey: e.type === 'keydown' }); } };
  const stop = () => { for (const [t, f] of on) removeEventListener(t, f, true); };
  const on = [
    ['pointermove', (e) => { if (e.pointerId === ev.pointerId) { at = e; move(e); } }],
    ['pointerup', (e) => { if (e.pointerId === ev.pointerId) { stop(); done(e); } }],
    ['pointercancel', () => { stop(); cancel?.(); }],
    ['keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); stop(); cancel?.(); } else alt(e); }],
    ['keyup', alt],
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
const HINT = 'Drop a card on a company to move it there, or between two to change the order. Hold Alt to place it by hand.';
const within = (n, p, m = 0) => p.x >= n.x - m && p.x <= n.x + n.w + m && p.y >= n.y - m && p.y <= n.y + n.h + m;
const midX = (n) => n.x + n.w / 2;

/** What letting go at a point would do. A card takes the drop in its middle; its two sides,
 * and the gaps between cards, are places in the row. */
function planner(ids, others) {
  const row = rowOf(ids), beside = others.filter((n) => row.includes(n.id));
  const own = ids.map(cardOf).filter(Boolean);
  const gap = (near, p) => { // the two cards either side of the point
    const line = near.sort((a, b) => a.x - b.x);
    return { a: line.filter((n) => midX(n) <= p.x).at(-1), b: line.find((n) => midX(n) > p.x) };
  };
  const spot = (a, b, more) => ({ kind: 'between', left: a?.id, right: b?.id, a, b, ...more });
  const inRow = (n, p) => Math.abs(n.y + n.h / 2 - p.y) < n.h * 0.85;
  return (p) => {
    const over = others.find((n) => within(n, p)) ?? others.find((n) => within(n, p, Math.min(px(6), 3)));
    const side = over ? Math.min(over.w * 0.28, Math.max(over.w * 0.18, px(26))) : 0;
    const atEdge = over && beside.includes(over) && (p.x < over.x + side || p.x > over.x + over.w - side);
    if (over && !atEdge) return { kind: 'onto', over };
    const line = beside.filter((n) => inRow(n, p));
    if (line.length) {
      const reach = [...line, ...own.filter((n) => inRow(n, p))], w = own[0].w;
      const cousin = others.some((n) => !beside.includes(n) && inRow(n, p) && Math.abs(midX(n) - p.x) < Math.min(...reach.map((x) => Math.abs(midX(x) - p.x))));
      if (!cousin && p.x > Math.min(...reach.map((n) => n.x)) - w && p.x < Math.max(...reach.map((n) => n.x + n.w)) + w) {
        const { a, b } = gap(line, p);
        return { ...spot(a, b), same: placed(row, ids, { left: a?.id, right: b?.id }).join() === row.join(), kept: keptBy(S.model, row, ids, { left: a?.id, right: b?.id }) };
      }
    }
    // Between two companies of another owner: under that owner, at that place.
    const { a, b } = gap(others.filter((n) => inRow(n, p)), p);
    const owner = a && b && ownerInCommon(S.model, S.geometry, a.id, b.id);
    if (owner && !ids.includes(owner) && ids.every((x) => canOwn(owner, x) && !ownersOf(x).some((o) => o.parent === owner))) return spot(a, b, { owner });
    return { kind: 'nothing' };
  };
}

function dragCard(ev, id) {
  const ids = isSelected('node', id) ? selectedCompanies() : [id];
  const cards = ids.map(cardOf).filter(Boolean), lead = cardOf(id);
  const chart = viewport.querySelector('#chartspace'), unit = S.geometry.canvas.grid || 4;
  const start = toChart(ev), layer = svgEl('g', { class: 'dragging' }), tip = viewport.querySelector('#dragTip');
  const ring = svgEl('rect', { class: 'drop', rx: 5 }), land = cards.map((c) => svgEl('rect', { class: 'landing', width: c.w, height: c.h, rx: c.style.radius })), mark = svgEl('path', { class: 'insert' });
  const others = S.geometry.nodes.filter((n) => !ids.includes(n.id)), plan = planner(ids, others);
  const see = (el, yes) => el.setAttribute('visibility', yes ? 'visible' : 'hidden');
  let ghosts = null, d = { x: 0, y: 0 }, now = { kind: 'nothing' };

  const move = (e) => {
    latest = e;
    if (!ghosts) {
      if (!far(ev, e)) return;
      ghosts = cards.map(ghost);
      layer.append(...cards.map((c) => svgEl('rect', { class: 'origin', x: c.x - 1, y: c.y - 1, width: c.w + 2, height: c.h + 2, rx: c.style.radius })), ...land, ring, ...ghosts, mark);
      chart.append(layer);
      viewport.classList.add('dragging-card');
      emit('dragging', true);
    }
    const p = toChart(e);
    d = { x: p.x - start.x, y: p.y - start.y };
    for (const g of ghosts) g.setAttribute('transform', `translate(${d.x} ${d.y})`);
    now = e.altKey ? { kind: 'by-hand', ...landing() } : plan(p);
    let ok = true, words;
    see(ring, now.kind === 'onto');
    if (now.kind === 'onto') {
      const { over } = now, already = ids.every((x) => ownersOf(x).some((o) => o.parent === over.id));
      ok = now.ok = !already && ids.some((x) => canOwn(over.id, x));
      words = ok ? `Move under ${nameOf(over.id)}` : already ? `Already under ${nameOf(over.id)}` : `${nameOf(over.id)} is owned by ${listNames(ids.map(nameOf), 1)}`;
      ring.setAttribute('class', `drop${ok ? '' : ' no'}`);
      for (const [k, v] of Object.entries({ x: over.x - 4, y: over.y - 4, width: over.w + 8, height: over.h + 8 })) ring.setAttribute(k, v);
    }
    const between = now.kind === 'between' && !now.same;
    see(mark, between);
    if (between) {
      const { a, b } = now, one = a ?? b, x = a && b && b.x > a.x + a.w ? (a.x + a.w + b.x) / 2 : b ? b.x - px(7) : a.x + a.w + px(7), cap = px(5);
      mark.setAttribute('d', `M${x - cap} ${one.y - 2} H${x + cap} M${x} ${one.y - 2} V${one.y + one.h + 2} M${x - cap} ${one.y + one.h + 2} H${x + cap}`);
      words = `${now.owner ? `Move under ${nameOf(now.owner)}, ` : 'Move '}${b && (!a || b.x - p.x < p.x - a.x - a.w) ? `before ${nameOf(b.id)}` : `after ${nameOf(a.id)}`}`;
      if (now.kept) { ok = false; words = `“${now.kept.outline.label}” is kept together`; }
      mark.setAttribute('class', `insert${ok ? '' : ' no'}`);
    } else if (now.kind === 'between') words = 'Stays here. Hold Alt to place it by hand';
    land.forEach((r, i) => { see(r, now.kind === 'by-hand'); if (now.kind === 'by-hand') { r.setAttribute('x', cards[i].x + now.x); r.setAttribute('y', cards[i].y + now.y); } });
    layer.classList.toggle('over', now.kind === 'onto');
    layer.classList.toggle('sorting', between);
    tip.hidden = false;
    tip.textContent = words ?? (now.kind === 'by-hand' ? 'Place by hand' : 'Drop on a company, or between two');
    tip.classList.toggle('no', !ok);
    const r = viewport.getBoundingClientRect(), y = e.clientY - r.top;
    tip.style.left = `${Math.max(8, Math.min(r.width - tip.offsetWidth - 8, e.clientX - r.left + 16))}px`;
    tip.style.top = `${y + 18 + tip.offsetHeight > r.height ? y - tip.offsetHeight - 12 : y + 18}px`;
  };
  /** Where placing by hand would land: on the grid, and pulled into line with a
   * neighbour's centre when close to it. */
  const landing = () => {
    let x = Math.round(d.x / unit) * unit;
    const mid = midX(lead) + d.x;
    const line = others.map(midX).filter((c) => Math.abs(c - mid) < 6).sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid))[0];
    if (line !== undefined) x = line - midX(lead);
    return { x, y: Math.round(d.y / unit) * unit };
  };
  // Near the edge of the view, the chart slides along under the card.
  let slide = 0, latest = ev;
  const edge = () => {
    const r = viewport.getBoundingClientRect(), pull = (at, from, to) => (at < from + 36 ? 9 : at > to - 36 ? -9 : 0);
    const dx = pull(latest.clientX, r.left, r.right), dy = pull(latest.clientY, r.top, r.bottom);
    if (ghosts && (dx || dy) && !view.fitted) { panBy(dx, dy); move(latest); }
    slide = requestAnimationFrame(edge);
  };
  slide = requestAnimationFrame(edge);
  const end = () => { cancelAnimationFrame(slide); layer.remove(); tip.hidden = true; viewport.classList.remove('dragging-card'); if (ghosts) emit('dragging', false); };
  const done = (e) => {
    const drew = !!ghosts, back = () => emit('doc', { animate: true });
    end();
    if (!drew) return click({ type: 'node', id }, ev);
    if (now.kind === 'onto') { if (now.ok) drop(ids, now.over.id, d, e); else toast(tip.textContent); } else if (now.kind === 'by-hand') {
      if (!now.x && !now.y) return undefined;
      carry(ids, now.x, now.y);
      nudge(ids.map((x) => ({ id: x, dx: now.x, dy: now.y }))).then((saved) => {
        if (saved && ids.some((x) => problemsOn(x).some((p) => p.error && p.position))) {
          toast('The chart does not work with the card there.', { kind: 'warn', actions: [['Undo', undo], ['Reset position', () => resetPosition(ids)]] });
        }
      });
    } else if (now.kind === 'nothing' || now.same) toast(HINT, { ms: 6000 });
    else if (now.owner) drop(ids, now.owner, d, e, now);
    else { carry(ids, d.x, d.y); reorder(ids, now).then((moved) => moved || back()); }
    return undefined;
  };
  track(ev, { move, done, cancel: end });
}
function drop(ids, owner, d, e, spot) {
  const owners = ids.length === 1 ? ownersOf(ids[0]) : [];
  if (owners.length < 2) { carry(ids, d.x, d.y); if (!reparent(ids, owner, undefined, spot)) emit('doc', {}); return; }
  // Several owners: only the person knows which one is giving way.
  const child = ids[0], at = screenBox('node', owner), r = viewport.getBoundingClientRect();
  const anchor = viewport.querySelector('#menuAnchor');
  anchor.style.left = `${at ? at.x : e.clientX - r.left}px`; anchor.style.top = `${at ? at.y + at.h : e.clientY - r.top}px`;
  menu(anchor, [...owners.map((o) => ({ label: `Take over from ${nameOf(o.parent)}`, hint: pctText(o.pct), run: () => reparent([child], owner, o.parent, spot) })),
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
