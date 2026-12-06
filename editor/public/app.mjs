// structchart editor client — spec §9 v1.1.
//
// The spine (get this wrong and the project is over):
//
//   model ──layout──▶ geometry ──▶ this file renders it
//     ▲                                    │
//     └── model delta (pin/reorder/token) ◀┘  then re-layout, new geometry
//
// This file contains NO positioning logic. The chart is painted by the engine's
// own reference renderer (src/render/svg.mjs, served unmodified at
// /engine/render/svg.mjs), so canvas-vs-SVG agreement is byte-identity by
// construction. A drag writes a `pins` entry and re-runs layout on the server;
// the box lands where the engine puts it. Every other edit is a
// `structchart update` patch. The overlay this file draws (hit areas, selection,
// badges, drag ghost) is editor chrome ON TOP of the chart, never chart ink.
import { renderSVG } from '/engine/render/svg.mjs';

/* ------------------------------------------------------------------- state -- */
const S = {
  path: null,        // repo-relative model path
  text: null,        // the model file's exact bytes (undo restores these)
  model: null,       // parsed canonical model (engine's loader, via the server)
  modelHash: null,
  payload: null,     // last `structchart geometry` payload — findings + assertions
  geometry: null,    // last geometry document — what the canvas renders
  lastSVG: null,     // the exact string handed to the DOM (byte-identity evidence)
  theme: null,
  sel: [],           // ARRAY of { type: 'node'|'edge'|'group', id } — multiselect
  addEdge: null,     // add-arrow mode: null | { parent: null|id, cursor: {x,y}|null }
  undo: [], redo: [],
  view: { x: 24, y: 24, k: 1 },
  fitted: false,
  drag: null,
  contractWarning: null,
  clientFindings: [],  // editor-computed warnings (pin misalignment) — never engine output
  assist: null,        // /api/assist status: { enabled, model } once fetched
};

/** Multi-select modifier: ctrl/cmd-click and shift-click both toggle membership. */
const isToggle = (ev) => ev.shiftKey || ev.ctrlKey || ev.metaKey;
// Test/Critic hook: read-only access to what the canvas actually holds.
window.__editor = {
  svgString: () => S.lastSVG,
  state: S,
  open: (p) => openModel(p),
};

const $ = (id) => document.getElementById(id);
const viewport = $('viewport'), stage = $('stage'), master = $('master'), overlay = $('overlay');
const PT = 4 / 3; // CSS px per pt at zoom 1 (the master svg is sized in pt)

/* -------------------------------------------------------------------- api --- */
/** Every server call funnels through here. A dead server must be LOUD — the
 * silent failure mode ("clicked Apply, nothing happened") was every control
 * rejecting into a swallowed promise while the server was down. */
async function api(path, body) {
  try {
    const res = await fetch(path, body === undefined
      ? undefined
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return await res.json();
  } catch (e) {
    const reason = `cannot reach the editor server — is it still running? (${String(e.message || e)})`;
    toast(reason, 'error', 8000);
    return { ok: false, code: 'server-unreachable', reason, payload: { ok: false, code: 'server-unreachable', reason } };
  }
}

/* ------------------------------------------------------------------- toast -- */
let toastTimer = null;
let toastFloor = 0; // an error toast holds the floor for its display window
function toast(msg, kind = '', ms = 4200) {
  // A queued operation's late "done" must not paper over a fresher refusal
  // (Critic pass 2, finding 3): an INFO toast never replaces a live error or
  // warning. Warnings and errors always display — a refusal must never be the
  // thing suppressed.
  const now = Date.now();
  if (kind === '' && now < toastFloor) return;
  if (kind === 'error' || kind === 'warn') toastFloor = now + ms;
  const t = $('toast');
  t.textContent = msg;
  t.className = kind;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

/* ------------------------------------------------------------- open + load -- */
/** Serialized with the mutating operations: switching files must wait for any
 * queued edit/undo to finish, or a queued restore could write the OLD file's
 * bytes onto the newly-opened path. */
const openModel = serialized(openModelNow);
async function openModelNow(path) {
  const opened = await api('/api/open', { path });
  if (!opened.ok) { toast(`${opened.code}: ${opened.reason || path}`, 'error'); return false; }
  S.path = path;
  S.text = opened.text;
  S.undo = []; S.redo = []; S.sel = []; S.fitted = false;
  if (S.addEdge) exitAddEdge();
  await reload();
  updateUndoButtons();
  history.replaceState(null, '', `#${encodeURIComponent(path)}`);
  const picker = $('filePicker');
  if (![...picker.options].some((o) => o.value === path)) picker.append(new Option(path, path));
  picker.value = path;
  return true;
}

/** Re-read model + geometry after any change. The single source of truth is the
 * file on disk; the client never mutates its copy of the model directly. */
async function reload() {
  const [m, g] = await Promise.all([
    api('/api/model', { path: S.path }),
    api('/api/geometry', { path: S.path }),
  ]);
  S.model = m.ok ? m.model : null;
  S.modelHash = m.ok ? m.model_hash : null;
  S.editable = !!(m.ok && m.editable !== false);
  S.sourceFormat = m.format || (m.ok ? 'canonical' : null);
  // Three distinct non-editable situations, kept apart so none can borrow
  // another's UI (Critic finding, 2026-07-30: a parse failure was resting under
  // a Convert offer and a green chip):
  //   convertible — a recognised alternate form (register / nested tree)
  //   loadError   — the document itself failed to load; nothing to convert
  S.convertible = (!m.ok && m.code === 'not-in-place-editable') || (m.ok && m.editable === false);
  S.loadError = (!m.ok && m.code !== 'not-in-place-editable')
    ? { code: m.code, reason: m.reason || g.payload?.reason || '' } : null;
  S.payload = g.payload;
  S.geometry = g.geometry;
  S.contractWarning = g.contract_warning || null;
  if (S.contractWarning) toast(S.contractWarning, 'error', 8000);
  const pin = S.geometry?.manifest?.theme || S.model?.diagram?.theme;
  if (pin && S.theme?.__pin !== pin) {
    const t = await api(`/api/theme?pin=${encodeURIComponent(pin)}`);
    if (t.ok) { S.theme = t.theme; S.theme.__pin = pin; }
  }
  render();
}

/* ------------------------------------------------------------------ render -- */
function render() {
  S.clientFindings = computeAlignmentFindings();
  $('canvasHint').style.display = S.geometry ? 'none' : '';
  $('btnExport').disabled = !S.geometry;
  $('btnAddEdge').disabled = !(S.geometry && S.model && S.editable);
  $('btnAddEntity').disabled = !(S.model && S.editable);
  if (S.geometry) {
    // The reference renderer, byte for byte. Nothing is added, removed or
    // restyled inside this string — R1-R7 hold on the canvas because they hold
    // on the geometry, and R9.8-style agreement is identity, not a diff.
    S.lastSVG = renderSVG(S.geometry);
    master.innerHTML = S.lastSVG;
    const { w, h } = S.geometry.canvas;
    stage.style.width = `${w}pt`;
    stage.style.height = `${h}pt`;
    if (!S.fitted) { fitView(); S.fitted = true; }
    buildOverlay();
  } else {
    master.innerHTML = '';
    overlay.replaceChildren();
    S.lastSVG = null;
    renderSelBar();
  }
  applyView();
  renderChips();
  renderInspector();
  renderFindings();
  renderPins();
  renderAlts();
}

function renderChips() {
  const hash = S.modelHash || S.geometry?.manifest?.model_hash || '';
  $('chipHash').textContent = hash ? hash.replace('sha256:', '').slice(0, 12) : '—';
  const comp = S.payload?.compaction;
  $('chipFill').textContent = comp ? `fill ${comp.fill_ratio}` : '';
  $('chipFill').className = 'chip ' + (comp ? (comp.legible ? 'ok' : 'warn') : '');
  const { errors, warns } = countFindings();
  const chip = $('chipErrors');
  if (errors) { chip.textContent = `${errors} error${errors > 1 ? 's' : ''}`; chip.className = 'chip err'; }
  else if (warns) { chip.textContent = `${warns} warning${warns > 1 ? 's' : ''}`; chip.className = 'chip warn'; }
  // 'clean' requires ok:true — a payload that failed with zero findings (e.g.
  // malformed-model) is a failure, and a green chip over it is the lying green
  // this project is organised against (Critic finding, CHECKPOINT-4 §1a class).
  else if (S.payload?.ok === true) { chip.textContent = 'clean'; chip.className = 'chip ok'; }
  else if (S.payload) { chip.textContent = S.payload.code || 'failed'; chip.className = 'chip err'; }
  else { chip.textContent = ''; chip.className = 'chip'; }
}

/* ------------------------------------------------ findings, normalised once -- */
/** findings[] + assertions[] from the GEOMETRY payload. `assertions` missing is
 * an error state surfaced by the server (contract_warning), never an empty
 * list — that silent default once reported zero violations for a chart with
 * ten, and it reached a checkpoint. */
function allFindings() {
  if (!S.payload) return S.clientFindings || [];
  const f = (S.payload.findings || []).map((x) => ({ ...x, from: 'lint' }));
  const a = (Array.isArray(S.payload.assertions) ? S.payload.assertions : [])
    .map((x) => ({ severity: 'error', ...x, from: 'assertion' }));
  return [...f, ...a, ...(S.clientFindings || [])];
}

/** Editor-side alignment check for PINNED nodes: a pin that lands a card a few
 * points off a neighbouring row baseline or column centre almost always means
 * "meant to line up, missed" — the engine accepts it, so the editor says so.
 * Each finding carries the corrective delta, so one click can snap it in. */
function computeAlignmentFindings() {
  const g = S.geometry;
  if (!g || !g.nodes) return [];
  const grid = g.canvas.grid || 4;
  const tol = grid * 2; // pins are grid-snapped, so a near-miss is 1-2 grid steps
  const out = [];
  for (const nd of g.nodes) {
    if (!nd.pinned) continue;
    const exactRow = g.nodes.some((o) => o.id !== nd.id && Math.abs(o.y - nd.y) < 0.01);
    if (!exactRow) {
      let best = null;
      for (const o of g.nodes) {
        if (o.id === nd.id) continue;
        const dy = o.y - nd.y;
        if (Math.abs(dy) > 0.01 && Math.abs(dy) <= tol && (!best || Math.abs(dy) < Math.abs(best.dy))) best = { id: o.id, dy };
      }
      if (best) out.push({
        severity: 'warn', code: 'pin-off-row', subject: nd.id, from: 'editor',
        message: `"${nd.id}" sits ${Math.abs(best.dy)}pt ${best.dy > 0 ? 'above' : 'below'} the row of "${best.id}" — snap it in, or drag again`,
        fix: { dx: 0, dy: best.dy },
      });
    }
    const cx = nd.x + nd.w / 2;
    const exactCol = g.nodes.some((o) => o.id !== nd.id && Math.abs((o.x + o.w / 2) - cx) < 0.01);
    if (!exactCol) {
      let best = null;
      for (const o of g.nodes) {
        if (o.id === nd.id) continue;
        const dx = (o.x + o.w / 2) - cx;
        if (Math.abs(dx) > 0.01 && Math.abs(dx) <= tol && (!best || Math.abs(dx) < Math.abs(best.dx))) best = { id: o.id, dx };
      }
      if (best) out.push({
        severity: 'warn', code: 'pin-off-col', subject: nd.id, from: 'editor',
        message: `"${nd.id}" is ${Math.abs(best.dx)}pt off centre with "${best.id}" — snap it in, or drag again`,
        fix: { dx: best.dx, dy: 0 },
      });
    }
  }
  return out;
}
function countFindings() {
  let errors = 0, warns = 0;
  for (const f of allFindings()) (f.severity === 'error' ? errors++ : warns++);
  return { errors, warns };
}

/** Resolve a finding's subject to a chart-space box it can badge. */
function subjectBox(subject) {
  if (!S.geometry || !subject) return null;
  const g = S.geometry;
  const node = g.nodes.find((n) => n.id === subject);
  if (node) return { x: node.x, y: node.y, w: node.w, h: node.h };
  if (subject.startsWith('callout:')) {
    const c = (g.callouts || []).find((x) => x.id === subject || x.target === subject.slice(8));
    if (c) return c.box;
  }
  const gr = (g.groups || []).find((x) => x.id === subject);
  if (gr) return { x: gr.x, y: gr.y, w: gr.w, h: gr.h };
  const ov = (g.overlays || []).find((x) => x.id === subject || x.id.split('#')[0] === subject);
  if (ov) {
    const xs = ov.points.map((p) => p.x), ys = ov.points.map((p) => p.y);
    return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
  }
  if (subject.includes('->')) {
    const e = (g.edges || []).find((x) => x.id === subject);
    if (e && e.points?.length) {
      const xs = e.points.map((p) => p.x), ys = e.points.map((p) => p.y);
      return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
    }
  }
  const lab = (g.labels || []).find((x) => x.id === subject || x.id === `lab:${subject}`);
  if (lab) return { x: lab.x, y: lab.y, w: lab.w, h: lab.h };
  return null;
}

/* ----------------------------------------------------------------- overlay -- */
const SVGNS = 'http://www.w3.org/2000/svg';
const el = (name, attrs = {}) => {
  const e = document.createElementNS(SVGNS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
};

function buildOverlay() {
  const g = S.geometry;
  const { w, h } = g.canvas;
  overlay.setAttribute('width', `${w}pt`);
  overlay.setAttribute('height', `${h}pt`);
  overlay.setAttribute('viewBox', `0 0 ${w} ${h}`);
  overlay.replaceChildren();
  const t = g.canvas.transform || { scale: 1, dx: 0, dy: 0 };
  const chart = el('g', { id: 'chartspace', transform: `translate(${t.dx} ${t.dy}) scale(${t.scale})` });
  overlay.appendChild(chart);
  const sw = (px) => px / t.scale; // constant-vs-slide stroke widths in chart space

  // Group hit rings FIRST (bottom-most, so edges/labels/cards win any overlap).
  // groups[]/braces[]/rules[] are all `groups` in the MODEL (`device` picks the
  // drawing); selection carries the model group id either way. The ring is a
  // transparent stroke along the drawn perimeter — the interior stays
  // click-through (fill none), so a group never steals its members' clicks.
  const groupHit = (id) => (ev) => { ev.stopPropagation(); if (S.addEdge) return; select('group', id, isToggle(ev)); };
  const labelHitRect = (lb, id) => {
    if (!lb) return;
    const r = el('rect', { x: lb.x, y: lb.y, width: lb.w, height: lb.h, class: 'hit' });
    r.addEventListener('pointerdown', groupHit(id));
    chart.appendChild(r);
  };
  for (const gr of (g.groups || [])) {
    const ring = el('rect', { x: gr.x, y: gr.y, width: gr.w, height: gr.h, class: 'hit-ring', 'stroke-width': sw(10) });
    ring.addEventListener('pointerdown', groupHit(gr.id));
    chart.appendChild(ring);
    labelHitRect(gr.label_box, gr.id);
  }
  for (const br of (g.braces || [])) {
    const dir = br.side === 'right' ? 1 : -1;
    const ring = el('path', { d: bracePath(br, dir), class: 'hit-ring', 'stroke-width': sw(10) });
    ring.addEventListener('pointerdown', groupHit(br.id));
    chart.appendChild(ring);
    labelHitRect(br.label_box, br.id);
  }
  for (const ru of (g.rules || [])) {
    const ring = el('line', { x1: ru.x0, y1: ru.y, x2: ru.x1, y2: ru.y, class: 'hit-ring', 'stroke-width': sw(10) });
    ring.addEventListener('pointerdown', groupHit(ru.id));
    chart.appendChild(ring);
    labelHitRect(ru.label_box, ru.id);
  }
  // Edge hit paths (under node hits so cards win): select the HOLDING.
  for (const e of (g.edges || [])) {
    if (!e.points || e.points.length < 2) continue;
    const d = e.points.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join(' ');
    const hit = el('path', { d, class: 'hit-edge', 'stroke-width': sw(9) });
    hit.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); if (S.addEdge) return; select('edge', e.id, isToggle(ev)); });
    chart.appendChild(hit);
  }
  // % label hits select their edge too.
  for (const l of (g.labels || [])) {
    if (!l.edge) continue;
    const hit = el('rect', { x: l.x, y: l.y, width: l.w, height: l.h, class: 'hit' });
    hit.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); if (S.addEdge) return; select('edge', l.edge, isToggle(ev)); });
    chart.appendChild(hit);
  }
  // pct_position: box — the % chip on the owned card selects its holding, the
  // way the on-line label does.
  for (const nd of g.nodes) {
    for (const b of (nd.badges || [])) {
      if (b.kind !== 'pct' || !b.edge) continue;
      const hit = el('rect', { x: b.x, y: b.y, width: b.w, height: b.h, class: 'hit' });
      hit.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); if (S.addEdge) return; select('edge', b.edge, isToggle(ev)); });
      chart.appendChild(hit);
    }
  }
  // Node hit rects: click selects, drag pins.
  for (const nd of g.nodes) {
    const hit = el('rect', { x: nd.x, y: nd.y, width: nd.w, height: nd.h, class: 'hit', 'data-node': nd.id });
    hit.addEventListener('pointerdown', (ev) => beginNodeDrag(ev, nd));
    chart.appendChild(hit);
    if (nd.pinned) {
      const glyph = el('circle', {
        cx: nd.x + 5, cy: nd.y + 5, r: sw(3.2),
        class: 'pin-glyph' + (nd.pin_stale ? ' stale' : ''),
      });
      glyph.append(title(nd.pin_stale
        ? `pinned — STALE: taken against a different model revision (stale-pin)` : 'pinned'));
      chart.appendChild(glyph);
    }
  }
  // Selecting an edge highlights its WHOLE bus bundle — trunk, bar and every
  // drop — because "the arrows from this parent into its divisions" is the
  // unit a route hint moves. The specific edge gets its stronger stroke below.
  const selBusIds = new Set(S.sel.filter((s) => s.type === 'edge')
    .map((s) => (g.edges || []).find((e) => e.id === s.id)?.bus).filter(Boolean));
  for (const busId of selBusIds) {
    const b = (g.buses || []).find((x) => x.id === busId);
    if (!b) continue;
    const grp = el('g', { class: 'sel-bus' });
    const line = (x1, y1, x2, y2) => grp.appendChild(el('line', { x1, y1, x2, y2, 'stroke-width': sw(4.5) }));
    if (b.trunk && b.trunk.y1 !== b.trunk.y0) line(b.trunk.x, b.trunk.y0, b.trunk.x, b.trunk.y1);
    if (b.bar && b.bar.x1 !== b.bar.x0) line(b.bar.x0, b.bar.y, b.bar.x1, b.bar.y);
    for (const d of (b.drops || [])) line(d.x, d.y0, d.x, d.y1);
    chart.appendChild(grp);
  }
  // Selection — every selected element gets its outline (multiselect draws all).
  for (const s of S.sel) {
    if (s.type === 'node') {
      const nd = g.nodes.find((n) => n.id === s.id);
      if (nd) chart.appendChild(el('rect', {
        x: nd.x - 2, y: nd.y - 2, width: nd.w + 4, height: nd.h + 4,
        rx: 4, class: 'sel-outline', 'stroke-width': sw(1.6),
      }));
    } else if (s.type === 'edge') {
      const e = (g.edges || []).find((x) => x.id === s.id);
      if (e?.points?.length >= 2) chart.appendChild(el('path', {
        d: e.points.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join(' '),
        class: 'sel-edge', 'stroke-width': sw(3),
      }));
    } else if (s.type === 'group') {
      const gr = (g.groups || []).find((x) => x.id === s.id);
      const br = (g.braces || []).find((x) => x.id === s.id);
      const ru = (g.rules || []).find((x) => x.id === s.id);
      if (gr) chart.appendChild(el('rect', {
        x: gr.x - 3, y: gr.y - 3, width: gr.w + 6, height: gr.h + 6,
        rx: 6, class: 'sel-group', 'stroke-width': sw(2),
      }));
      else if (br) chart.appendChild(el('path', {
        d: bracePath(br, br.side === 'right' ? 1 : -1),
        class: 'sel-edge', 'stroke-width': sw(4),
      }));
      else if (ru) chart.appendChild(el('line', {
        x1: ru.x0, y1: ru.y, x2: ru.x1, y2: ru.y,
        class: 'sel-edge', 'stroke-width': sw(4),
      }));
    }
  }
  // Add-arrow chrome: the picked parent, and the rubber band to the pointer.
  if (S.addEdge?.parent) {
    const nd = g.nodes.find((n) => n.id === S.addEdge.parent);
    if (nd) {
      chart.appendChild(el('rect', {
        x: nd.x - 2, y: nd.y - 2, width: nd.w + 4, height: nd.h + 4,
        rx: 4, class: 'addedge-parent', 'stroke-width': sw(1.8), 'stroke-dasharray': '5 4',
      }));
      const from = { x: nd.x + nd.w / 2, y: nd.y + nd.h };
      const to = S.addEdge.cursor || from;
      chart.appendChild(el('line', {
        x1: from.x, y1: from.y, x2: to.x, y2: to.y,
        class: 'rubber', 'stroke-width': sw(1.6), 'stroke-dasharray': '5 4',
      }));
    }
  }
  // Finding badges, on the elements they name.
  const seen = new Map();
  for (const f of allFindings()) {
    const box = subjectBox(f.subject);
    if (!box) continue;
    const key = `${f.subject}`;
    if (!seen.has(key)) seen.set(key, { box, errors: 0, warns: 0, msgs: [] });
    const s = seen.get(key);
    (f.severity === 'error' ? s.errors++ : s.warns++);
    s.msgs.push(`${f.code}: ${f.message}`);
  }
  for (const { box, errors, msgs } of seen.values()) {
    const badge = el('circle', {
      cx: box.x + box.w - 1, cy: box.y + 1, r: sw(4.5),
      class: errors ? 'badge-err' : 'badge-warn',
    });
    badge.append(title(msgs.join('\n')));
    chart.appendChild(badge);
  }
  renderSelBar();
}

/* ------------------------------------------------- selection action bar ---- */
/** Floating bar over the canvas: the selection's obvious next actions, without
 * hunting through the Inspector. Rebuilt with the overlay, so it always
 * reflects the live selection. */
function renderSelBar() {
  const bar = $('selbar');
  bar.replaceChildren();
  if (!S.sel.length || !S.geometry) { bar.hidden = true; return; }
  const nodes = S.sel.filter((s) => s.type === 'node');
  const edges = S.sel.filter((s) => s.type === 'edge');
  const count = document.createElement('span');
  count.className = 'sel-count';
  const parts = [];
  if (nodes.length) parts.push(`${nodes.length} entit${nodes.length > 1 ? 'ies' : 'y'}`);
  if (edges.length) parts.push(`${edges.length} arrow${edges.length > 1 ? 's' : ''}`);
  const groups = S.sel.length - nodes.length - edges.length;
  if (groups) parts.push(`${groups} group${groups > 1 ? 's' : ''}`);
  count.textContent = parts.join(', ');
  bar.append(count);
  const btn = (label, title, fn, danger = false) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.title = title;
    if (danger) b.className = 'danger';
    b.onclick = fn;
    bar.append(b);
  };
  if (S.editable) {
    if (nodes.length >= 2 && nodes.length === S.sel.length) {
      btn('Group', 'Ctrl+G — put the selected entities in a new group', groupSelection);
      btn('Align row', 'pin the other cards onto the FIRST-selected card\'s row', () => alignSelection('row'));
      btn('Align centres', 'pin the other cards onto the first-selected card\'s vertical centre line', () => alignSelection('col'));
      if (nodes.length >= 3) btn('Spread', 'even horizontal spacing — the outermost cards stay put', distributeSelection);
    }
    if (nodes.length === 1 && S.sel.length === 1) {
      btn('+ Child', 'n — add a new entity held 100% by this one', () => addEntity());
    }
    const pinned = new Set((S.model?.pins || []).map((p) => p.id));
    const pinnedSel = nodes.filter((s) => pinned.has(s.id));
    if (pinnedSel.length) {
      btn(`Clear pin${pinnedSel.length > 1 ? 's' : ''}`, 'remove the selected cards\' pins — auto layout places them again',
        () => applyPatch({ remove_pins: pinnedSel.map((s) => s.id) }, `cleared ${pinnedSel.length} pin${pinnedSel.length > 1 ? 's' : ''}`));
    }
    if (edges.length) {
      btn(`Delete arrow${edges.length > 1 ? 's' : ''}`, 'Delete — remove the selected holdings', deleteSelectedEdges, true);
    } else if (nodes.length && nodes.length === S.sel.length) {
      btn(`Delete entit${nodes.length > 1 ? 'ies' : 'y'}`, 'Delete — remove the entities and their holdings (Ctrl+Z undoes)', deleteSelectedEntities, true);
    }
  }
  btn('×', 'Esc — clear the selection', () => { S.sel = []; buildOverlay(); renderInspector(); });
  bar.hidden = false;
}

/** One patch: the selected entities become a new group, which is then selected
 * so the label field is right there for naming. */
async function groupSelection() {
  const ids = S.sel.filter((s) => s.type === 'node').map((s) => s.id);
  if (ids.length < 2) { toast('select at least two entities to group (ctrl-click or shift-drag)', 'warn', 4500); return; }
  const taken = new Set([
    ...(S.model.groups || []).map((x) => x.id),
    ...(S.model.entities || []).map((x) => x.id),
  ]);
  let n = 1;
  while (taken.has(`group-${n}`)) n++;
  const gid = `group-${n}`;
  const ok = await applyPatch({ groups: [{ id: gid, label: 'New group', members: ids }] }, `created ${gid}`);
  if (ok) {
    S.sel = [{ type: 'group', id: gid }];
    buildOverlay();
    renderInspector();
    activateTab('inspector');
  }
}

/** Delete the selected entities; the engine drops their holdings and group
 * memberships in the same patch. Undoable (Ctrl+Z restores the exact bytes). */
async function deleteSelectedEntities() {
  const ids = S.sel.filter((s) => s.type === 'node').map((s) => s.id);
  if (!ids.length) return;
  const ok = await applyPatch({ remove_entities: ids },
    `deleted ${ids.length} entit${ids.length > 1 ? 'ies' : 'y'} (Ctrl+Z undoes)`);
  if (ok) { S.sel = []; buildOverlay(); renderInspector(); }
}

function title(text) {
  const t = document.createElementNS(SVGNS, 'title');
  t.textContent = text;
  return t;
}

/** The bracket arm the reference renderer draws (src/render/svg.mjs) — the hit
 * path and the selection visual trace the same three segments. */
function bracePath(br, dir) {
  return `M${br.x} ${br.y0} L${br.x + dir * br.depth} ${br.y0} L${br.x + dir * br.depth} ${br.y1} L${br.x} ${br.y1}`;
}

const selHas = (type, id) => S.sel.some((s) => s.type === type && s.id === id);

/** Plain click replaces the selection (clicking the sole selected element
 * deselects it, as it always did); shift-click toggles membership. */
function select(type, id, toggle = false) {
  if (toggle) {
    S.sel = selHas(type, id)
      ? S.sel.filter((s) => !(s.type === type && s.id === id))
      : [...S.sel, { type, id }];
  } else {
    S.sel = (S.sel.length === 1 && selHas(type, id)) ? [] : [{ type, id }];
  }
  buildOverlay();
  renderInspector();
}

/* ---------------------------------------------------------------- viewport -- */
function applyView() {
  stage.style.transform = `translate(${S.view.x}px, ${S.view.y}px) scale(${S.view.k})`;
}
function fitView() {
  const { w, h } = S.geometry.canvas;
  const vw = viewport.clientWidth, vh = viewport.clientHeight;
  const k = Math.min(vw / (w * PT), vh / (h * PT)) * 0.94;
  S.view = { k, x: (vw - w * PT * k) / 2, y: (vh - h * PT * k) / 2 };
}
viewport.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  const factor = Math.exp(-ev.deltaY * 0.0015);
  const k = Math.min(8, Math.max(0.1, S.view.k * factor));
  const r = viewport.getBoundingClientRect();
  const px = ev.clientX - r.left, py = ev.clientY - r.top;
  S.view.x = px - (px - S.view.x) * (k / S.view.k);
  S.view.y = py - (py - S.view.y) * (k / S.view.k);
  S.view.k = k;
  applyView();
}, { passive: false });
viewport.addEventListener('pointerdown', (ev) => {
  if (ev.target.closest('#overlay') && ev.target !== overlay) return; // element hits handle themselves
  // Empty canvas from here on.
  if (S.addEdge) { exitAddEdge(); toast('add arrow cancelled', '', 1600); return; }
  if (isToggle(ev) && S.geometry) { beginMarquee(ev); return; }
  const start = { x: ev.clientX, y: ev.clientY, vx: S.view.x, vy: S.view.y };
  const move = (e) => { S.view.x = start.vx + e.clientX - start.x; S.view.y = start.vy + e.clientY - start.y; applyView(); };
  const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  if (ev.target === overlay || ev.target === viewport) { S.sel = []; buildOverlay(); renderInspector(); }
});

/* ----------------------------------------------------------------- marquee -- */
/** Shift+drag on empty canvas: a selection rectangle (overlay chrome, chart
 * space), selecting every NODE whose box lies fully inside on release. */
function beginMarquee(ev) {
  const chart = overlay.querySelector('#chartspace');
  if (!chart) return;
  ev.preventDefault(); // the drag draws a marquee, not a browser text selection
  const inv = chart.getScreenCTM().inverse();
  const scale = S.geometry.canvas.transform?.scale || 1;
  const toChart = (e) => {
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(inv);
    return { x: p.x, y: p.y };
  };
  const a = toChart(ev);
  let rect = null;
  const move = (e) => {
    const b = toChart(e);
    if (!rect) {
      if (Math.abs(e.clientX - ev.clientX) < 3 && Math.abs(e.clientY - ev.clientY) < 3) return;
      rect = el('rect', { class: 'marquee', 'stroke-width': 1 / scale, 'stroke-dasharray': '4 3' });
      chart.appendChild(rect);
    }
    rect.setAttribute('x', Math.min(a.x, b.x));
    rect.setAttribute('y', Math.min(a.y, b.y));
    rect.setAttribute('width', Math.abs(b.x - a.x));
    rect.setAttribute('height', Math.abs(b.y - a.y));
  };
  const up = (e) => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    if (!rect) return; // shift-click on empty canvas without a drag: no-op
    const b = toChart(e);
    const x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y);
    const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
    S.sel = (S.geometry.nodes || [])
      .filter((n) => n.x >= x0 && n.y >= y0 && n.x + n.w <= x1 && n.y + n.h <= y1)
      .map((n) => ({ type: 'node', id: n.id }));
    buildOverlay(); // removes the marquee rect with the rebuild
    renderInspector();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

/* -------------------------------------------------------------- drag → pin -- */
/** Dragging never moves the box. It accumulates a grid-snapped delta, writes a
 * `pins` entry through `structchart update`, and re-runs layout — the box lands
 * where the engine puts it, and a pin that breaks R1/R2/R6/R7 comes back as an
 * error naming the pin (pin-breaks-*), surfaced on the element and in Findings. */
/** A live ghost is the card's own ink (rect + name + jurisdiction), so the drag
 * reads as moving the card, not a wireframe. It tracks the pointer CONTINUOUSLY;
 * the dashed outline shows the grid-snapped landing position, and a readout
 * gives the exact delta. Dragging a card that is part of a multi-node selection
 * moves the whole selection — one patch pins them all together. */
function ghostFor(node, scale) {
  const g = el('g', { class: 'ghost-g' });
  g.appendChild(el('rect', {
    x: node.x, y: node.y, width: node.w, height: node.h, rx: node.style.radius,
    fill: node.style.fill, stroke: node.style.stroke,
    'stroke-width': node.style.stroke_width || 1 / scale,
  }));
  const T = node.text;
  if (T?.lines) {
    const cx = node.x + node.w / 2;
    T.lines.forEach((ln, i) => {
      const base = T.top + i * T.font_size * T.line_height + T.font_size * 0.86;
      const t = el('text', { x: cx, y: base, 'font-size': T.font_size, fill: T.colour, 'text-anchor': 'middle' });
      t.textContent = ln;
      g.appendChild(t);
    });
    if (T.jurisdiction) {
      const jb = T.top + T.lines.length * T.font_size * T.line_height + T.jurisdiction.font_size * 0.86;
      const t = el('text', { x: cx, y: jb, 'font-size': T.jurisdiction.font_size, fill: T.jurisdiction.colour, 'text-anchor': 'middle' });
      t.textContent = T.jurisdiction.text;
      g.appendChild(t);
    }
  }
  return g;
}

function beginNodeDrag(ev, nd) {
  ev.stopPropagation();
  ev.preventDefault();
  if (S.addEdge) { addEdgePick(nd); return; }
  const chart = overlay.querySelector('#chartspace');
  const ctm = chart.getScreenCTM();
  const unit = S.geometry.canvas.grid || 4;
  const scale = S.geometry.canvas.transform?.scale || 1;
  const start = { x: ev.clientX, y: ev.clientY };
  // Dragging a selected card moves every selected card (multi-drag); dragging
  // an unselected one moves just it, leaving the selection alone.
  const selNodeIds = S.sel.filter((s) => s.type === 'node').map((s) => s.id);
  const dragIds = selNodeIds.includes(nd.id) && selNodeIds.length > 1 ? selNodeIds : [nd.id];
  const dragNodes = dragIds.map((id) => S.geometry.nodes.find((n) => n.id === id)).filter(Boolean);
  let ghosts = null, outlines = null, readout = null, snapped = { dx: 0, dy: 0 }, moved = false;
  viewport.classList.add('dragging-node');

  const move = (e) => {
    const dx = (e.clientX - start.x) / ctm.a;
    const dy = (e.clientY - start.y) / ctm.d;
    snapped = { dx: Math.round(dx / unit) * unit, dy: Math.round(dy / unit) * unit };
    moved = moved || Math.abs(dx) > 2 || Math.abs(dy) > 2;
    if (!moved) return;
    if (!ghosts) {
      outlines = dragNodes.map((n) => {
        const o = el('rect', {
          x: n.x, y: n.y, width: n.w, height: n.h, rx: n.style.radius,
          class: 'snap-outline', 'stroke-width': 1.2 / scale,
        });
        chart.appendChild(o);
        return o;
      });
      ghosts = dragNodes.map((n) => { const g = ghostFor(n, scale); chart.appendChild(g); return g; });
      readout = el('text', { class: 'drag-delta', 'font-size': 10 / scale * (4 / 3) });
      chart.appendChild(readout);
    }
    for (const g of ghosts) g.setAttribute('transform', `translate(${dx} ${dy})`);
    outlines.forEach((o, i) => {
      o.setAttribute('x', dragNodes[i].x + snapped.dx);
      o.setAttribute('y', dragNodes[i].y + snapped.dy);
    });
    readout.setAttribute('x', nd.x + dx);
    readout.setAttribute('y', nd.y + dy - 4 / scale);
    readout.textContent = `${snapped.dx >= 0 ? '+' : ''}${snapped.dx}, ${snapped.dy >= 0 ? '+' : ''}${snapped.dy}${dragNodes.length > 1 ? ` · ${dragNodes.length} cards` : ''}`;
  };
  const finish = (commit) => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('keydown', key);
    viewport.classList.remove('dragging-node');
    const cleanup = () => { ghosts?.forEach((g) => g.remove()); outlines?.forEach((o) => o.remove()); readout?.remove(); };
    if (commit && moved && (snapped.dx || snapped.dy)) {
      // Ghosts stay (dimmed) until the engine's re-layout replaces the overlay,
      // so the card never blinks back to its old spot mid-round-trip.
      ghosts?.forEach((g) => { g.classList.add('settling'); g.setAttribute('transform', `translate(${snapped.dx} ${snapped.dy})`); });
      outlines?.forEach((o) => o.remove());
      readout?.remove();
      applyPins(dragIds, snapped.dx, snapped.dy).finally(cleanup);
    } else {
      cleanup();
      if (!moved) select('node', nd.id, isToggle(ev));
    }
  };
  const up = () => finish(true);
  const key = (e) => { if (e.key === 'Escape') finish(false); };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('keydown', key);
}

/** One patch for a set of per-node pin adjustments. A pin whose accumulated
 * delta returns to zero is removed rather than stored as (0,0). */
async function applyPinDeltas(entries, description) {
  const pins = [], removals = [];
  for (const { id, ddx, ddy } of entries) {
    const existing = (S.model?.pins || []).find((p) => p.id === id);
    const dx = (existing?.dx || 0) + (ddx || 0);
    const dy = (existing?.dy || 0) + (ddy || 0);
    if (dx === 0 && dy === 0) removals.push(id);
    else pins.push({ id, dx, dy, model_hash: S.modelHash });
  }
  const patch = {};
  if (pins.length) patch.pins = pins;
  if (removals.length) patch.remove_pins = removals;
  if (!pins.length && !removals.length) return false;
  const ids = entries.map((e) => e.id);
  const ok = await applyPatch(patch, description);
  if (ok) {
    const mine = (f) => ids.includes(f.subject);
    const pinErrors = allFindings().filter((f) => f.severity === 'error' && f.code.startsWith('pin-') && mine(f));
    if (pinErrors.length) {
      toast(`${pinErrors[0].code} on ${pinErrors[0].subject}: ${pinErrors[0].message.slice(0, 140)} — Undo (Ctrl+Z) or clear the pin`, 'error', 8000);
    } else {
      // Misalignment is a warning, not an engine error: say it now, and point
      // at the one-click fix in the Findings tab.
      const off = (S.clientFindings || []).filter(mine);
      if (off.length) {
        toast(`${off[0].message} — Findings has a one-click Snap fix`, 'warn', 7000);
      }
    }
  }
  return ok;
}

/** Same delta for every id — the drag path and the Snap fixes. */
function applyPins(ids, ddx, ddy) {
  const what = ids.length > 1 ? `${ids.length} cards` : ids[0];
  const moving = ddx || ddy;
  return applyPinDeltas(ids.map((id) => ({ id, ddx, ddy })), moving
    ? `pinned ${what} (${ddx >= 0 ? '+' : ''}${ddx}, ${ddy >= 0 ? '+' : ''}${ddy})`
    : `pin cleared on ${what}`);
}

/* --------------------------------------------------------------- alignment -- */
/** Align the selected cards via pins: the FIRST-selected card is the anchor and
 * stays put; the rest take exactly the delta that puts them on its line.
 * `axis` 'row' aligns tops (how chart rows read — R2.1); 'col' aligns vertical
 * centre lines. Deltas are exact, not grid-snapped: alignment is the intent,
 * and the engine's own pin lint still gets its say afterwards. */
function alignSelection(axis) {
  const ids = S.sel.filter((s) => s.type === 'node').map((s) => s.id);
  if (ids.length < 2) { toast('select at least two entities to align (ctrl-click)', 'warn', 4500); return; }
  const nodes = ids.map((id) => S.geometry.nodes.find((n) => n.id === id)).filter(Boolean);
  const anchor = nodes[0];
  const entries = [];
  for (const n of nodes.slice(1)) {
    if (axis === 'row') {
      const ddy = anchor.y - n.y;
      if (ddy) entries.push({ id: n.id, ddx: 0, ddy });
    } else {
      const ddx = (anchor.x + anchor.w / 2) - (n.x + n.w / 2);
      if (ddx) entries.push({ id: n.id, ddx, ddy: 0 });
    }
  }
  if (!entries.length) {
    toast(axis === 'row' ? 'already on one row' : 'already on one centre line', '', 2600);
    return;
  }
  applyPinDeltas(entries, axis === 'row'
    ? `aligned ${nodes.length} cards onto ${anchor.id}'s row`
    : `centred ${nodes.length} cards on ${anchor.id}'s column`);
}

/** Even horizontal spacing: the leftmost and rightmost cards hold their ground;
 * the ones between move to equalise the centre-to-centre steps. */
function distributeSelection() {
  const ids = S.sel.filter((s) => s.type === 'node').map((s) => s.id);
  if (ids.length < 3) { toast('select at least three entities to spread evenly', 'warn', 4500); return; }
  const nodes = ids.map((id) => S.geometry.nodes.find((n) => n.id === id)).filter(Boolean)
    .sort((a, b) => (a.x + a.w / 2) - (b.x + b.w / 2));
  const firstC = nodes[0].x + nodes[0].w / 2;
  const lastC = nodes[nodes.length - 1].x + nodes[nodes.length - 1].w / 2;
  const step = (lastC - firstC) / (nodes.length - 1);
  const entries = [];
  nodes.slice(1, -1).forEach((n, i) => {
    const ddx = (firstC + (i + 1) * step) - (n.x + n.w / 2);
    if (Math.abs(ddx) >= 0.5) entries.push({ id: n.id, ddx, ddy: 0 });
  });
  if (!entries.length) { toast('already evenly spread', '', 2600); return; }
  applyPinDeltas(entries, `spread ${nodes.length} cards evenly`);
}

/* ------------------------------------------------------ add-arrow (holding) -- */
/** Two clicks, one patch: parent then child → `{holdings:[{parent,child}]}`.
 * No pct is set — the `unlabeled-edge` warning surfacing right after is the
 * lint doing its job; the new edge is selected so the holding form is there
 * for typing the pct. Escape or empty canvas exits without a patch. */
function toggleAddEdge() {
  if (S.addEdge) { exitAddEdge(); toast('add arrow cancelled', '', 1600); return; }
  if (!(S.geometry && S.model && S.editable)) return;
  S.addEdge = { parent: null, cursor: null };
  viewport.classList.add('adding-edge');
  $('btnAddEdge').classList.add('active');
  toast('Add arrow: click the parent node, then the child node. Esc cancels.', '', 5000);
}
function exitAddEdge() {
  S.addEdge = null;
  viewport.classList.remove('adding-edge');
  $('btnAddEdge').classList.remove('active');
  if (S.geometry) buildOverlay(); // drops the parent highlight and rubber band
}
function addEdgePick(nd) {
  const mode = S.addEdge;
  if (!mode.parent) {
    mode.parent = nd.id;
    buildOverlay();
    toast(`parent: ${nd.id} — now click the child node`, '', 4000);
    return;
  }
  if (nd.id === mode.parent) { toast(`refused: ${nd.id} cannot hold itself (self-holding)`, 'warn', 4500); return; }
  if ((S.model?.holdings || []).some((h) => h.parent === mode.parent && h.child === nd.id)) {
    toast(`refused: holding ${mode.parent} → ${nd.id} already exists — select it to edit`, 'warn', 5000);
    return;
  }
  const parent = mode.parent, child = nd.id;
  exitAddEdge();
  applyPatch({ holdings: [{ parent, child }] }, `added holding ${parent} → ${child}`).then((ok) => {
    if (ok) { S.sel = [{ type: 'edge', id: `${parent}->${child}` }]; buildOverlay(); renderInspector(); }
  });
}
// The rubber band follows the pointer from the parent's bottom-centre.
viewport.addEventListener('pointermove', (ev) => {
  if (!S.addEdge?.parent) return;
  const chart = overlay.querySelector('#chartspace');
  if (!chart) return;
  const p = new DOMPoint(ev.clientX, ev.clientY).matrixTransform(chart.getScreenCTM().inverse());
  S.addEdge.cursor = { x: p.x, y: p.y };
  const line = overlay.querySelector('.rubber');
  if (line) { line.setAttribute('x2', p.x); line.setAttribute('y2', p.y); }
});

/** Delete every selected arrow: `{remove_holdings:[{parent,child},…]}`. The
 * engine's `orphan-entity` (and friends) surfacing afterwards is lint doing
 * its job — never suppressed here. */
async function deleteSelectedEdges() {
  const edges = S.sel.filter((s) => s.type === 'edge');
  if (!edges.length) return;
  const pairs = edges.map((s) => {
    const e = (S.geometry?.edges || []).find((x) => x.id === s.id);
    if (e) return { parent: e.parent, child: e.child };
    const i = s.id.indexOf('->');
    return { parent: s.id.slice(0, i), child: s.id.slice(i + 2) };
  });
  const ok = await applyPatch({ remove_holdings: pairs },
    `removed ${pairs.length} holding${pairs.length > 1 ? 's' : ''}`);
  if (ok) { S.sel = S.sel.filter((s) => s.type !== 'edge'); buildOverlay(); renderInspector(); }
}

/* --------------------------------------------------------- patch/undo/redo -- */
/** The file on disk is the document. Before ANY write — a patch or an undo
 * restore — the disk must still hold exactly the bytes this session last read;
 * otherwise another tab or an external editor has moved the document on, and
 * writing would silently destroy edits this session never saw (Critic finding,
 * 2026-07-30: undo in one tab reverted another tab's saved rename). On drift:
 * refuse the write, adopt the disk's state, drop the dead undo lineage. */
async function diskInSync() {
  const cur = await api('/api/open', { path: S.path });
  if (!cur.ok) { toast(`${cur.code}: cannot re-read ${S.path}`, 'error', 6000); return false; }
  if (cur.text === S.text) return true;
  toast('the file changed outside this session (another tab, or an editor) — nothing was written; showing the file\'s current state. This session\'s undo history no longer applies.', 'error', 9000);
  S.text = cur.text;
  S.undo = []; S.redo = [];
  await reload();
  updateUndoButtons();
  return false;
}

let busyDepth = 0;
function setBusy(on) {
  busyDepth = Math.max(0, busyDepth + (on ? 1 : -1));
  document.body.classList.toggle('busy', busyDepth > 0);
}

/** Mutating operations run one at a time, in the order they were asked for. A
 * guard that silently DROPPED an undo pressed during a re-layout would lose the
 * user's intent; a queue keeps it. */
let opChain = Promise.resolve();
function serialized(fn) {
  return (...args) => {
    const run = opChain.then(() => fn(...args));
    opChain = run.catch(() => { /* the operation reported its own failure */ });
    return run;
  };
}

/** Every edit is a model edit: `structchart update --in-place`, schema-checked
 * by the CLI before a byte is written. The pre-edit bytes go on the undo stack,
 * so drag → undo returns the original model hash exactly. */
const applyPatch = serialized(applyPatchNow);
async function applyPatchNow(patch, description) {
  if (!S.editable) { toast('this source is read-only — convert to canonical YAML first (Inspector)', 'warn', 5000); return false; }
  setBusy(true);
  try {
    if (!await diskInSync()) return false;
    const before = S.text;
    const r = await api('/api/update', { path: S.path, patch });
    if (!r.payload?.ok) {
      // The CLI now refuses to write in place on lint errors (fixed after this
      // guard caught it), so this restore is belt-and-braces against any future
      // failure mode that leaves bytes behind a refusal. Refused means refused.
      const now = await api('/api/open', { path: S.path });
      if (now.ok && now.text !== before) await api('/api/write', { path: S.path, text: before });
      const f = (r.payload?.findings || []).find((x) => x.severity === 'error') || (r.payload?.findings || [])[0];
      toast(`edit refused — ${r.payload?.code || 'update failed'}: ${f ? `${f.code} ${f.message}` : (r.payload?.reason || '')}`.slice(0, 220), 'error', 7000);
      // Reset the form controls to the model's truth: a select left showing the
      // refused value misreports the document (Critic pass 2, finding 1's tail).
      renderInspector();
      return false;
    }
    S.undo.push(before);
    S.redo = [];
    // The update response carries the file's new bytes; only re-read on the
    // rare payload that omits them (saves a round trip on every edit).
    S.text = typeof r.text === 'string' ? r.text : (await api('/api/open', { path: S.path })).text;
    await reload();
    updateUndoButtons();
    if (description) toast(description, '', 2600);
    return true;
  } finally {
    setBusy(false);
  }
}

async function restore(text) {
  await api('/api/write', { path: S.path, text });
  S.text = text;
  await reload();
  updateUndoButtons();
}
const undo = serialized(async () => {
  if (!S.undo.length) return;
  setBusy(true);
  try {
    if (!await diskInSync()) return;
    S.redo.push(S.text);
    await restore(S.undo.pop());
    toast('undone', '', 1600);
  } finally { setBusy(false); }
});
const redo = serialized(async () => {
  if (!S.redo.length) return;
  setBusy(true);
  try {
    if (!await diskInSync()) return;
    S.undo.push(S.text);
    await restore(S.redo.pop());
    toast('redone', '', 1600);
  } finally { setBusy(false); }
});
function updateUndoButtons() {
  $('btnUndo').disabled = !S.undo.length;
  $('btnRedo').disabled = !S.redo.length;
}

/* --------------------------------------------------------------- inspector -- */
const KINDS = ['entity', 'jv', 'person', 'management', 'sponsor', 'branch', 'trust'];
const LABEL_POLICIES = ['show', 'grey-100', 'suppress-100'];

/* FR-28 density: named presets are exact numeric points on the same dial. */
const DENSITY_NAMES = { comfortable: 1, compact: 0.6, dense: 0.25 };
const densityToNumber = (v) => (typeof v === 'number' ? v : (DENSITY_NAMES[v] ?? 1));
const densityName = (n) => Object.keys(DENSITY_NAMES).find((k) => DENSITY_NAMES[k] === n) || null;

/** Slider + live value readout, one row. */
function densitySlider(id, value) {
  const row = document.createElement('div');
  row.className = 'inline-row';
  const slider = document.createElement('input');
  slider.type = 'range'; slider.min = '0'; slider.max = '1'; slider.step = '0.05';
  slider.id = id; slider.value = String(value);
  const out = document.createElement('span');
  out.className = 'slider-val';
  out.textContent = Number(value).toFixed(2);
  slider.addEventListener('input', () => { out.textContent = Number(slider.value).toFixed(2); });
  row.append(slider, out);
  return { row, slider, out };
}

/** The inline floor-limit notice under a density control. */
function limitNote(text) {
  const d = document.createElement('div');
  d.className = 'limit-note';
  d.textContent = text;
  return d;
}

function field(label, input) {
  const d = document.createElement('div');
  d.className = 'field';
  const l = document.createElement('label');
  l.textContent = label;
  d.append(l, input);
  return d;
}
function textInput(value, ph = '') {
  const i = document.createElement('input');
  i.type = 'text'; i.value = value ?? ''; i.placeholder = ph;
  return i;
}
function numInput(value, min, max, step = 'any') {
  const i = document.createElement('input');
  i.type = 'number'; i.value = value ?? ''; i.step = step;
  if (min !== undefined) i.min = min;
  if (max !== undefined) i.max = max;
  return i;
}
function selectInput(value, options, allowEmpty = true) {
  const s = document.createElement('select');
  if (allowEmpty) s.append(new Option('—', ''));
  for (const o of options) s.append(new Option(o, o, false, o === value));
  if (!allowEmpty && !options.includes(value)) s.value = options[0];
  return s;
}
function checkbox(label, value) {
  const d = document.createElement('div');
  d.className = 'field inline';
  const i = document.createElement('input');
  i.type = 'checkbox'; i.checked = !!value; i.id = `cb-${label}`;
  const l = document.createElement('label');
  l.textContent = label; l.htmlFor = i.id;
  d.append(i, l);
  return { row: d, input: i };
}
/** Only changed keys go in the patch; a cleared value is an explicit null,
 * which `update` treats as removal. */
const delta = (patchObj, key, oldVal, newVal) => {
  const o = oldVal ?? null;
  const n = (newVal === '' || newVal === undefined) ? null : newVal;
  if (JSON.stringify(o) !== JSON.stringify(n)) patchObj[key] = n;
};

function renderInspector() {
  const pane = $('tab-inspector');
  pane.replaceChildren();
  if (S.loadError) return loadErrorPanel(pane);
  if (S.path && S.convertible) return convertOffer(pane);
  if (!S.model) {
    pane.innerHTML = '<div class="empty">No model open.</div>';
    return;
  }
  const counts = { node: 0, edge: 0, group: 0 };
  for (const s of S.sel) counts[s.type]++;
  if (S.sel.length === 1) {
    if (counts.node) return entityForm(pane);
    if (counts.edge) return holdingForm(pane);
    return groupForm(pane);
  }
  if (S.sel.length > 1 && counts.node === S.sel.length) return bulkPanel(pane);
  if (S.sel.length > 1) return summaryPanel(pane, counts);
  return diagramForm(pane);
}

/** The document failed to load. This panel RESTS — a toast that expires leaving
 * green chrome behind it was the Critic's second major finding. */
function loadErrorPanel(pane) {
  const h = document.createElement('div');
  h.className = 'form-title';
  h.textContent = 'The model could not be loaded';
  const row = document.createElement('div');
  row.className = 'finding error';
  const code = document.createElement('span'); code.className = 'code'; code.textContent = S.loadError.code || 'load-failed';
  const msg = document.createElement('div'); msg.className = 'msg'; msg.textContent = S.loadError.reason || '';
  row.append(code, msg);
  const sub = document.createElement('div');
  sub.className = 'form-sub';
  sub.textContent = 'Fix the file on disk, then reopen it. Nothing was rendered and nothing can be edited or converted until it parses.';
  pane.append(h, row, sub);
}

/** A nested tree or a register renders on the canvas, but writing back in place
 * would destroy the source's own format. The documented road is `structchart
 * create` — offered here, never silently taken. */
function convertOffer(pane) {
  const h = document.createElement('div');
  h.className = 'form-title';
  h.textContent = S.model ? `Read-only: ${S.sourceFormat} source` : 'Not in-place editable';
  const p = document.createElement('div');
  p.className = 'form-sub';
  p.textContent = 'The canvas renders this source, but every edit is a model edit, and editing in place would overwrite the source\'s own format. Convert to a canonical YAML twin to edit (structchart create — hash-equal, R18.3).';
  const btn = document.createElement('button');
  btn.className = 'primary';
  btn.textContent = 'Convert to canonical YAML';
  btn.onclick = async () => {
    btn.disabled = true;
    const was = btn.textContent;
    btn.textContent = 'Converting…';
    try {
      const base = S.path.split('/').pop().replace(/\.[^.]+$/, '');
      const out = `out/editor/${base}.yaml`;
      const r = await api('/api/create', { path: S.path, out });
      if (r.payload?.ok) { toast(`created ${out}`, '', 3000); await openModel(out); }
      else toast(`create failed — ${r.payload?.code}: ${r.payload?.reason || ''}`, 'error', 7000);
    } finally {
      btn.textContent = was;
      btn.disabled = false;
    }
  };
  const actions = document.createElement('div');
  actions.className = 'form-actions';
  actions.append(btn);
  pane.append(h, p, actions);
}

function entityForm(pane) {
  const ent = (S.model.entities || []).find((e) => e.id === S.sel[0].id);
  if (!ent) { pane.innerHTML = '<div class="empty">Entity not in model.</div>'; return; }
  const h = document.createElement('div');
  h.className = 'form-title';
  h.textContent = `Entity: ${ent.id}`;
  const name = textInput(ent.name), short = textInput(ent.short, 'used only if the full name cannot be set legibly');
  name.id = 'entName';
  const jur = textInput(ent.jurisdiction, 'e.g. LU'); const kind = selectInput(ent.kind, KINDS);
  const tags = textInput((ent.tags || []).join(', '), 'Borrower, Guarantor, …');
  const foot = textInput((ent.footnotes || []).join(', '), 'footnote ids, e.g. 1, 2');
  const other = textInput(ent.other_holders, 'declaration, not painted');
  const rank = numInput(ent.rank_hint, 0, undefined, 1);
  const ext = checkbox('external (third party, DL-10)', ent.external);
  const wide = checkbox('wide (second box width)', ent.wide);
  const apply = document.createElement('button');
  apply.className = 'primary';
  apply.textContent = 'Apply';
  apply.onclick = () => {
    const p = { id: ent.id };
    delta(p, 'name', ent.name, name.value.trim());
    delta(p, 'short', ent.short, short.value.trim());
    delta(p, 'jurisdiction', ent.jurisdiction, jur.value.trim());
    delta(p, 'kind', ent.kind, kind.value || null);
    delta(p, 'tags', ent.tags ?? null, tags.value.trim() ? tags.value.split(',').map((s) => s.trim()).filter(Boolean) : null);
    delta(p, 'footnotes', ent.footnotes ?? null, foot.value.trim() ? foot.value.split(',').map((s) => Number(s.trim())).filter((n) => !Number.isNaN(n)) : null);
    delta(p, 'other_holders', ent.other_holders, other.value.trim());
    delta(p, 'rank_hint', ent.rank_hint ?? null, rank.value === '' ? null : Number(rank.value));
    delta(p, 'external', ent.external ?? null, ext.input.checked || null);
    delta(p, 'wide', ent.wide ?? null, wide.input.checked || null);
    if (Object.keys(p).length === 1) { toast('no changes'); return; }
    applyPatch({ entities: [p] }, `updated ${ent.id}`);
  };
  const addChild = document.createElement('button');
  addChild.textContent = 'Add child';
  addChild.title = 'add a new entity held 100% by this one (n)';
  addChild.onclick = () => addEntity();
  const del = document.createElement('button');
  del.className = 'danger';
  del.textContent = 'Delete entity';
  del.title = 'remove the entity and its holdings (Ctrl+Z undoes)';
  del.onclick = () => deleteSelectedEntities();
  const actions = document.createElement('div');
  actions.className = 'form-actions';
  actions.append(apply, addChild, del);
  pane.append(h,
    field('name (never truncated — R4)', name), field('short', short),
    field('jurisdiction', jur), field('kind (placement, not annotation)', kind),
    field('role tags (draw the chip + fill; one chip per box)', tags),
    field('footnotes cited', foot), field('other holders', other),
    field('rank hint (only to fix a genuine misplacement)', rank),
    ext.row, wide.row, actions);
}

function holdingForm(pane) {
  const selId = S.sel[0].id;
  const e = (S.geometry?.edges || []).find((x) => x.id === selId);
  const hold = (S.model.holdings || []).find((x) => e ? (x.parent === e.parent && x.child === e.child) : `${x.parent}->${x.child}` === selId);
  if (!hold) { pane.innerHTML = '<div class="empty">Holding not in model.</div>'; return; }
  const h = document.createElement('div');
  h.className = 'form-title';
  h.textContent = `Holding: ${hold.parent} → ${hold.child}`;
  const pct = numInput(hold.pct, 0, 100);
  pct.id = 'holdPct';
  const vot = numInput(hold.voting_pct, 0, 100);
  const style = selectInput(hold.style, ['solid', 'dashed', 'dotted']);
  const label = textInput(hold.label, 'overrides the computed % text');
  const note = textInput(hold.note, 'not painted in v1 — use a footnote or callout');
  const apply = document.createElement('button');
  apply.className = 'primary';
  apply.textContent = 'Apply';
  apply.onclick = () => {
    const p = { parent: hold.parent, child: hold.child };
    delta(p, 'pct', hold.pct ?? null, pct.value === '' ? null : Number(pct.value));
    delta(p, 'voting_pct', hold.voting_pct ?? null, vot.value === '' ? null : Number(vot.value));
    delta(p, 'style', hold.style, style.value || null);
    delta(p, 'label', hold.label, label.value.trim());
    delta(p, 'note', hold.note, note.value.trim());
    if (Object.keys(p).length === 2) { toast('no changes'); return; }
    applyPatch({ holdings: [p] }, `updated ${hold.parent} → ${hold.child}`);
  };
  const del = document.createElement('button');
  del.className = 'danger';
  del.textContent = 'Delete arrow';
  del.onclick = () => deleteSelectedEdges();
  const actions = document.createElement('div');
  actions.className = 'form-actions';
  actions.append(apply, del);
  pane.append(h,
    field('pct (0–100; one % label per holding, DL-4)', pct),
    field('voting pct (rendered only with diagram.dual_pct)', vot),
    field('line style', style), field('label override', label), field('note', note),
    actions);
  routeSection(pane); // the bus this holding rides — bar_shift / corridor
}

/** The one bus every selected edge sits on, or null. Dave's mental unit is
 * "the arrows from this parent into its divisions" — the bus record. */
function selectedBus() {
  const edges = S.sel.filter((s) => s.type === 'edge');
  if (!edges.length) return null;
  const busIds = new Set(edges.map((s) => (S.geometry?.edges || []).find((e) => e.id === s.id)?.bus).filter(Boolean));
  if (busIds.size !== 1) return null;
  return (S.geometry?.buses || []).find((b) => b.id === [...busIds][0]) || null;
}

/** Route hints (FR route surface): a bar_shift in whole grid multiples and an
 * advisory corridor for the bus keyed parent+row. Hash-excluded, like pins. */
function routeSection(pane) {
  const bus = selectedBus();
  if (!bus) return;
  const h = document.createElement('div');
  h.className = 'form-title';
  h.style.marginTop = '16px';
  const isMerge = !(S.model.entities || []).some((e) => e.id === bus.parent);
  // A merge bus's internal parent is a cluster pseudo-id (~c:<child>) — an
  // implementation detail the user should never see (Critic pass 2, finding 4).
  h.textContent = isMerge
    ? `Route: shared bar into ${String(bus.parent).replace(/^~c:/, '')}`
    : `Route: bus of ${bus.parent} (row ${bus.row ?? 0})`;
  pane.append(h);
  if (isMerge) {
    const n = document.createElement('div');
    n.className = 'form-sub';
    n.textContent = 'This is a merge bus — co-parents sharing one bar. A route hint addresses a single parent\'s bus, so a merge bus cannot carry one (unknown-route-parent).';
    pane.append(n);
    return;
  }
  const row = bus.row ?? 0;
  const hint = (S.model.routes || []).find((r) => r.parent === bus.parent && (r.row ?? 0) === row);
  const grid = S.geometry?.canvas?.grid || 4;
  const shift = numInput(hint?.bar_shift ?? 0, -12, 12, 1);
  shift.id = 'routeShift';
  const corr = selectInput(hint?.corridor, ['left', 'right']);
  corr.id = 'routeCorridor';
  const apply = document.createElement('button');
  apply.id = 'routeApply';
  apply.className = 'primary';
  apply.textContent = 'Apply route';
  apply.onclick = async () => {
    const v = Math.round(Number(shift.value || 0));
    const p = { parent: bus.parent, row, bar_shift: v, model_hash: S.modelHash };
    if (corr.value) p.corridor = corr.value;
    else if (hint?.corridor) p.corridor = null;
    const ok = await applyPatch({ routes: [p] }, null);
    if (!ok) return;
    // The headline must match the outcome: a route that broke the chart is not
    // a success with 21 errors underneath it (Critic pass 2, finding 2).
    const broke = allFindings().filter((f) => f.severity === 'error'
      && f.code.startsWith('route-') && String(f.subject).includes(bus.parent));
    if (broke.length) {
      toast(`${broke[0].code} on ${bus.parent}: ${broke[0].message.slice(0, 130)} — adjust the shift, Undo, or Clear route`, 'error', 8000);
    } else {
      toast(`routed ${bus.parent}:${row} (shift ${v >= 0 ? '+' : ''}${v})`, '', 2600);
    }
  };
  const actions = document.createElement('div');
  actions.className = 'form-actions';
  actions.append(apply);
  if (hint) {
    const clear = document.createElement('button');
    clear.className = 'danger';
    clear.textContent = 'Clear route';
    clear.onclick = () => applyPatch({ remove_routes: [{ parent: bus.parent, row }] },
      `route cleared on ${bus.parent}:${row}`);
    actions.append(clear);
  }
  const routeFindings = allFindings().filter((f) => f.subject === `route:${bus.parent}`);
  pane.append(
    field(`bar shift (whole grid steps of ${grid}pt — positive lowers the bar; trunk and drops follow)`, shift),
    field('corridor (advisory — v1 has no flank choice point, so setting it always warns route-corridor-ignored)', corr),
    actions);
  for (const f of routeFindings.slice(0, 3)) {
    pane.append(limitNote(`${f.code}: ${f.message}`));
  }
}

/** One group selected (box, brace or rule — they are all `groups` in the model;
 * `device` picks the drawing). Field changes apply as one `groups` upsert. */
function groupForm(pane) {
  const id = S.sel[0].id;
  const grp = (S.model.groups || []).find((x) => x.id === id);
  if (!grp) { pane.innerHTML = '<div class="empty">Group not in model.</div>'; return; }
  const members = grp.members || [];
  const h = document.createElement('div');
  h.className = 'form-title';
  h.textContent = `Group: ${id}`;
  const label = textInput(grp.label);
  const device = selectInput(grp.device || 'box', ['box', 'brace', 'rule'], false);
  const side = selectInput(grp.side || 'right', ['right', 'left'], false);
  const sideField = field('side (which flank the bracket sits on)', side);
  const showSide = () => { sideField.style.display = device.value === 'brace' ? '' : 'none'; };
  device.onchange = showSide;
  showSide();
  const otherIds = (S.model.groups || []).map((x) => x.id).filter((x) => x !== id);
  const parent = selectInput(grp.parent, otherIds);
  // FR-28 scoped density: gaps wholly inside this group's members; innermost wins.
  const gs = densitySlider('groupDensity', densityToNumber(grp.density));
  const gdClear = document.createElement('button');
  gdClear.id = 'groupDensityClear';
  gdClear.textContent = 'clear';
  gdClear.title = 'unset — inherit the global density';
  gdClear.onclick = () => {
    if (grp.density === undefined) { toast('compression is already unset on this group'); return; }
    applyPatch({ groups: [{ id, density: null }] }, `compression cleared on ${id}`);
  };
  gs.row.append(gdClear);
  gs.slider.addEventListener('change', () => applyPatch(
    { groups: [{ id, density: Number(gs.slider.value) }] },
    `compression ${Number(gs.slider.value).toFixed(2)} on ${id}`));
  const gdField = field(grp.density === undefined
    ? 'compression (unset — inherits the global density)'
    : 'compression (scoped density, innermost group wins)', gs.row);
  const scopeWarn = allFindings().find((f) => f.code === 'density-scope-ineffective' && f.subject === id);
  if (scopeWarn) gdField.append(limitNote(`density-scope-ineffective: ${scopeWarn.message}`));
  // Members as removable chips. A group needs ≥1 member (schema minItems), so
  // removing the last one is refused here rather than bounced off the engine.
  const chips = document.createElement('div');
  chips.className = 'chips';
  for (const m of members) {
    const chip = document.createElement('span');
    chip.className = 'chip-member';
    const t = document.createElement('span'); t.textContent = m;
    const x = document.createElement('button');
    x.textContent = '×';
    x.title = `remove ${m} from ${id}`;
    x.onclick = () => {
      if (members.length <= 1) { toast('a group needs at least one member — delete the group instead', 'warn', 5000); return; }
      applyPatch({ groups: [{ id, members: members.filter((y) => y !== m) }] }, `removed ${m} from ${id}`);
    };
    chip.append(t, x);
    chips.append(chip);
  }
  const selMembers = document.createElement('button');
  selMembers.textContent = 'Select members';
  selMembers.onclick = () => { S.sel = members.map((m) => ({ type: 'node', id: m })); buildOverlay(); renderInspector(); };
  const addSel = document.createElement('button');
  addSel.textContent = 'Add selected entities';
  addSel.onclick = () => {
    const add = S.sel.filter((s) => s.type === 'node' && !members.includes(s.id)).map((s) => s.id);
    if (!add.length) { toast('no selected entities to add — shift-click nodes first', 'warn', 4500); return; }
    applyPatch({ groups: [{ id, members: [...members, ...add] }] }, `added ${add.length} to ${id}`);
  };
  const del = document.createElement('button');
  del.className = 'danger';
  del.textContent = 'Delete group';
  del.title = 'remove the group; its member entities are untouched';
  del.onclick = async () => {
    const ok = await applyPatch({ remove_groups: [id] }, `deleted group ${id}`);
    if (ok) { S.sel = []; buildOverlay(); renderInspector(); }
  };
  const apply = document.createElement('button');
  apply.className = 'primary';
  apply.textContent = 'Apply';
  apply.onclick = () => {
    const p = { id };
    delta(p, 'label', grp.label, label.value.trim());
    if (device.value !== (grp.device || 'box')) p.device = device.value;
    if (device.value === 'brace') {
      if (side.value !== (grp.side || 'right')) p.side = side.value;
    } else if (grp.side !== undefined) p.side = null;
    delta(p, 'parent', grp.parent, parent.value);
    if (Object.keys(p).length === 1) { toast('no changes'); return; }
    applyPatch({ groups: [p] }, `updated group ${id}`);
  };
  const actions = document.createElement('div');
  actions.className = 'form-actions';
  actions.append(apply, selMembers, addSel, del);
  const membersLabel = document.createElement('div');
  membersLabel.className = 'form-sub';
  membersLabel.textContent = `members (${members.length}):`;
  pane.append(h, field('label', label),
    field('device (box = containment, brace = side bracket, rule = boundary line)', device),
    sideField, field('parent group (nesting — one rung down the shading ladder)', parent),
    gdField, membersLabel, chips, actions);
}

/** N ≥ 2 nodes selected: bulk group operations. */
function bulkPanel(pane) {
  const ids = S.sel.map((s) => s.id);
  const h = document.createElement('div');
  h.className = 'form-title';
  h.textContent = `${ids.length} entities selected`;
  const list = document.createElement('div');
  list.className = 'id-list';
  list.textContent = ids.join(', ');
  pane.append(h, list);

  const mk = document.createElement('button');
  mk.className = 'primary';
  mk.textContent = 'Group selection';
  mk.title = 'Ctrl+G';
  mk.onclick = groupSelection;
  const alignRow = document.createElement('button');
  alignRow.textContent = 'Align row';
  alignRow.title = 'pin the other cards onto the FIRST-selected card\'s row';
  alignRow.onclick = () => alignSelection('row');
  const alignCol = document.createElement('button');
  alignCol.textContent = 'Align centres';
  alignCol.title = 'pin the other cards onto the first-selected card\'s vertical centre line';
  alignCol.onclick = () => alignSelection('col');
  const mkRow = document.createElement('div');
  mkRow.className = 'form-actions';
  mkRow.append(mk, alignRow, alignCol);
  if (ids.length >= 3) {
    const spread = document.createElement('button');
    spread.textContent = 'Spread evenly';
    spread.title = 'even horizontal spacing — the outermost cards stay put';
    spread.onclick = distributeSelection;
    mkRow.append(spread);
  }
  pane.append(mkRow);

  const groupIds = (S.model.groups || []).map((x) => x.id);
  if (groupIds.length) {
    const addSel = selectInput(groupIds[0], groupIds, false);
    const addBtn = document.createElement('button');
    addBtn.textContent = 'Add';
    addBtn.onclick = () => {
      const grp = (S.model.groups || []).find((x) => x.id === addSel.value);
      if (!grp) return;
      const union = [...new Set([...(grp.members || []), ...ids])];
      if (union.length === (grp.members || []).length) { toast(`all selected entities are already members of ${grp.id}`, 'warn', 4000); return; }
      applyPatch({ groups: [{ id: grp.id, members: union }] }, `added selection to ${grp.id}`);
    };
    const addRow = document.createElement('div');
    addRow.className = 'inline-row';
    addRow.append(addSel, addBtn);
    pane.append(field('add to group…', addRow));

    const remSel = selectInput(groupIds[0], groupIds, false);
    const remBtn = document.createElement('button');
    remBtn.textContent = 'Remove';
    remBtn.onclick = () => {
      const grp = (S.model.groups || []).find((x) => x.id === remSel.value);
      if (!grp) return;
      const left = (grp.members || []).filter((m) => !ids.includes(m));
      if (left.length === (grp.members || []).length) { toast(`none of the selection is a member of ${grp.id}`, 'warn', 4000); return; }
      if (!left.length) { toast('a group needs at least one member — delete the group instead', 'warn', 5000); return; }
      applyPatch({ groups: [{ id: grp.id, members: left }] }, `removed selection from ${grp.id}`);
    };
    const remRow = document.createElement('div');
    remRow.className = 'inline-row';
    remRow.append(remSel, remBtn);
    pane.append(field('remove from group…', remRow));
  }
}

/** Mixed selection, or ≥ 2 edges: a summary, plus arrow deletion if any edges. */
function summaryPanel(pane, counts) {
  const parts = [];
  if (counts.node) parts.push(`${counts.node} entit${counts.node > 1 ? 'ies' : 'y'}`);
  if (counts.group) parts.push(`${counts.group} group${counts.group > 1 ? 's' : ''}`);
  if (counts.edge) parts.push(`${counts.edge} arrow${counts.edge > 1 ? 's' : ''}`);
  const h = document.createElement('div');
  h.className = 'form-title';
  h.textContent = `${parts.join(', ')} selected`;
  const sub = document.createElement('div');
  sub.className = 'form-sub';
  sub.textContent = 'Shift-click toggles membership. Click empty canvas to clear.';
  pane.append(h, sub);
  if (counts.edge) {
    const del = document.createElement('button');
    del.className = 'danger';
    del.textContent = `Delete ${counts.edge} arrow${counts.edge > 1 ? 's' : ''}`;
    del.onclick = () => deleteSelectedEdges();
    const actions = document.createElement('div');
    actions.className = 'form-actions';
    actions.append(del);
    pane.append(actions);
    // Edges all on one bus → the bus is routable from here too.
    if (counts.edge === S.sel.length) routeSection(pane);
  }
}

function diagramForm(pane) {
  const d = S.model.diagram || {};
  const h = document.createElement('div');
  h.className = 'form-title';
  h.textContent = 'Diagram';
  const sub = document.createElement('div');
  sub.className = 'form-sub';
  sub.textContent = 'Select a card to edit the entity, a connector or % label to edit the holding. Drag a card to pin it.';
  const title = textInput(d.title), asAt = textInput(d.as_at, 'YYYY-MM-DD');
  const source = textInput(d.source);
  const policy = selectInput(d.label_policy, LABEL_POLICIES);
  const comb = numInput(d.comb_max, 1, undefined, 1);
  const dual = checkbox('dual_pct — render "90% (75% voting)"', d.dual_pct);
  const apply = document.createElement('button');
  apply.className = 'primary';
  apply.textContent = 'Apply';
  apply.onclick = () => {
    const p = {};
    delta(p, 'title', d.title, title.value.trim());
    delta(p, 'as_at', d.as_at, asAt.value.trim());
    delta(p, 'source', d.source, source.value.trim());
    delta(p, 'label_policy', d.label_policy, policy.value || null);
    delta(p, 'comb_max', d.comb_max ?? null, comb.value === '' ? null : Number(comb.value));
    delta(p, 'dual_pct', d.dual_pct ?? null, dual.input.checked || null);
    if (!Object.keys(p).length) { toast('no changes'); return; }
    applyPatch({ diagram: p }, 'updated diagram');
  };
  const actions = document.createElement('div');
  actions.className = 'form-actions';
  actions.append(apply);

  // ---- FR-28 density + FR-30 % position: model fields, applied on change ----
  const layoutHead = document.createElement('div');
  layoutHead.className = 'form-sub';
  layoutHead.style.marginTop = '14px';
  layoutHead.textContent = 'Density and % placement apply immediately (each is one diagram patch).';
  const dVal = d.density;
  const dSel = selectInput(
    typeof dVal === 'string' ? dVal : (dVal === undefined ? 'comfortable' : (densityName(dVal) || 'custom')),
    ['comfortable', 'compact', 'dense', 'custom'], false);
  dSel.id = 'densitySelect';
  const ds = densitySlider('densitySlider', densityToNumber(dVal));
  // `comfortable` is the engine default: applying it REMOVES the field, so the
  // model (and its hash — density is hash-borne) matches the pre-FR-28 chart.
  // If the engine FLOORS the request (legibility guard), the patch applied but
  // nothing visible moved — that must be a loud warning, not fine print under
  // the slider ("the slider does nothing" was the complaint this fixes).
  const applyDensity = async (v) => {
    const ok = await applyPatch({ diagram: { density: v === 'comfortable' ? null : v } },
      `density → ${v === 'comfortable' ? 'comfortable (default)' : v}`);
    if (!ok) return;
    const dd = S.geometry?.diagnostics?.density;
    if (dd?.limited && dd.requested?.diagram !== undefined) {
      toast(`density: requested ${dd.requested.diagram} but the chart is already at its legibility floor (${dd.effective?.diagram}) — nothing tighter is legal, so nothing visibly changed`, 'warn', 8000);
    }
  };
  dSel.addEventListener('change', () => {
    if (dSel.value === 'custom') return; // the slider owns custom values
    ds.slider.value = String(DENSITY_NAMES[dSel.value]);
    ds.out.textContent = Number(ds.slider.value).toFixed(2);
    applyDensity(dSel.value);
  });
  ds.slider.addEventListener('input', () => { dSel.value = densityName(Number(ds.slider.value)) || 'custom'; });
  ds.slider.addEventListener('change', () => {
    const n = Number(ds.slider.value);
    applyDensity(densityName(n) || n);
  });
  const densityField = field('density (gap compression — the space BETWEEN cards; card size is box width, below)', dSel);
  densityField.append(ds.row);
  const dd = S.geometry?.diagnostics?.density;
  if (dd?.limited && dd.requested?.diagram !== undefined) {
    densityField.append(limitNote(`requested ${dd.requested.diagram}, served ${dd.effective?.diagram} — `
      + 'cannot compress further without violating floors'));
  }

  // ---- box width: the control that actually RESIZES the cards. It is a
  // layout_hint (hash-excluded, like pins) constraining the search to one rung
  // of the theme's width ladder — the engine still validates legibility.
  const ladder = S.theme?.box?.width_ladder || (S.theme?.box?.width ? [S.theme.box.width] : []);
  const bwCurrent = S.model.layout_hint?.box_width;
  const bwSel = document.createElement('select');
  bwSel.id = 'boxWidth';
  bwSel.append(new Option('auto (the search picks)', 'auto', false, bwCurrent === undefined));
  for (const w of ladder) bwSel.append(new Option(`${w}pt`, String(w), false, bwCurrent === w));
  bwSel.addEventListener('change', async () => {
    const v = bwSel.value;
    const patch = v === 'auto'
      ? { layout_hint: { box_width: null } }
      : { layout_hint: { box_width: Number(v), model_hash: S.modelHash } };
    const ok = await applyPatch(patch, v === 'auto' ? 'box width → auto' : `box width → ${v}pt`);
    if (!ok) return;
    const unsat = allFindings().find((x) => x.code === 'layout-hint-unsatisfiable');
    if (unsat) toast(`box width ${v}pt: ${unsat.message.slice(0, 160)}`, 'warn', 8000);
  });
  const bwField = field('box width (resizes the cards — smaller cards fit more per row)', bwSel);
  const pctSel = selectInput(d.pct_position || 'line', ['line', 'box'], false);
  pctSel.id = 'pctPosition';
  pctSel.addEventListener('change', () => applyPatch(
    { diagram: { pct_position: pctSel.value === 'line' ? null : pctSel.value } },
    `% position → ${pctSel.value}`));
  const pctField = field('% position (FR-30: line = on the connector, box = a chip on the owned card)', pctSel);
  const pctHint = document.createElement('div');
  pctHint.className = 'form-sub';
  pctHint.style.marginTop = '2px';
  pctHint.textContent = 'Multi-parent entities keep on-line labels either way (pct-box-fallback).';
  pctField.append(pctHint);

  const altsBtn = document.createElement('button');
  altsBtn.id = 'openAlts';
  altsBtn.textContent = 'Browse layout alternatives…';
  altsBtn.title = 'the search\'s top candidates, rendered for real — pick one to pin it as a layout_hint';
  altsBtn.onclick = () => activateTab('alts');
  const altsRow = document.createElement('div');
  altsRow.className = 'form-actions';
  altsRow.append(altsBtn);

  pane.append(h, sub, field('title', title), field('as at', asAt), field('source', source),
    field('100% label policy (DL-4)', policy), field('comb max (children per row)', comb),
    dual.row, actions, layoutHead, densityField, bwField, pctField, altsRow);
}

/* ---------------------------------------------------------------- findings -- */
function renderFindings() {
  const pane = $('tab-findings');
  pane.replaceChildren();
  const rows = allFindings();
  const { errors, warns } = countFindings();
  const count = $('findingsCount');
  count.textContent = rows.length ? `${rows.length}` : '';
  count.className = 'count' + (errors ? ' err' : '');
  if (S.contractWarning) {
    const w = document.createElement('div');
    w.className = 'finding error';
    w.innerHTML = `<span class="code">contract</span><div class="msg"></div>`;
    w.querySelector('.msg').textContent = S.contractWarning;
    pane.append(w);
  }
  if (!rows.length) {
    // "no findings" is only true of a payload that SUCCEEDED — a failure with
    // zero findings (malformed-model, file-not-found) is reported as itself.
    if (S.payload && S.payload.ok === false) {
      const d = document.createElement('div');
      d.className = 'finding error';
      const code = document.createElement('span'); code.className = 'code'; code.textContent = S.payload.code || 'failed';
      const msg = document.createElement('div'); msg.className = 'msg'; msg.textContent = S.payload.reason || 'the command failed before any findings could be produced';
      d.append(code, msg);
      pane.append(d);
      return;
    }
    const d = document.createElement('div');
    d.className = 'all-clear';
    d.textContent = S.payload ? 'No findings, no assertion violations.' : 'Nothing open.';
    pane.append(d);
    return;
  }
  const order = { error: 0, warn: 1 };
  for (const f of [...rows].sort((a, b) => (order[a.severity] ?? 2) - (order[b.severity] ?? 2))) {
    const d = document.createElement('div');
    const navigable = !!subjectBox(f.subject);
    d.className = `finding ${f.severity === 'error' ? 'error' : 'warn'}${navigable ? '' : ' static'}`;
    const code = document.createElement('span'); code.className = 'code'; code.textContent = f.code;
    const subj = document.createElement('span'); subj.className = 'subject'; subj.textContent = f.subject || '';
    const msg = document.createElement('div'); msg.className = 'msg'; msg.textContent = f.message;
    d.append(code, subj, msg);
    if (navigable) d.onclick = () => focusSubject(f.subject);
    const fixes = S.editable ? fixActionsFor(f) : [];
    const canAsk = S.assist?.enabled && S.path;
    if (fixes.length || canAsk) {
      const row = document.createElement('div');
      row.className = 'fix-row';
      for (const fx of fixes) {
        const b = document.createElement('button');
        b.textContent = fx.label;
        if (fx.title) b.title = fx.title;
        if (fx.danger) b.className = 'danger';
        b.onclick = (ev) => { ev.stopPropagation(); fx.run(); };
        row.append(b);
      }
      if (canAsk) {
        const b = document.createElement('button');
        b.textContent = 'Ask Claude';
        b.title = `explain this finding and propose a fix (${S.assist.model})`;
        b.onclick = (ev) => { ev.stopPropagation(); askClaude(f, d, b); };
        row.append(b);
      }
      d.append(row);
    }
    pane.append(d);
  }
  if (S.assist && !S.assist.enabled) {
    const note = document.createElement('div');
    note.className = 'form-sub';
    note.style.marginTop = '10px';
    note.textContent = 'AI assist is off — start the server with ANTHROPIC_API_KEY set to get "Ask Claude" fix suggestions here.';
    pane.append(note);
  }
}

/* ------------------------------------------------ finding → one-click fixes -- */
/** Deterministic resolutions per finding code. Every action routes through
 * applyPatch, so all of them are undoable and conflict-guarded. */
function fixActionsFor(f) {
  const acts = [];
  const pin = (S.model?.pins || []).find((p) => p.id === f.subject);
  const routeParent = String(f.subject || '').replace(/^route:/, '');
  const route = (S.model?.routes || []).find((r) => r.parent === routeParent);
  const code = f.code || '';
  if (code === 'pin-off-row' || code === 'pin-off-col') {
    if (f.fix) acts.push({ label: 'Snap into line', title: `adjust the pin by (${f.fix.dx}, ${f.fix.dy})`,
      run: () => applyPins([f.subject], f.fix.dx || 0, f.fix.dy || 0) });
    if (pin) acts.push({ label: 'Clear pin', danger: true,
      run: () => applyPatch({ remove_pins: [f.subject] }, `pin cleared on ${f.subject}`) });
  } else if (code === 'stale-pin' && pin) {
    acts.push({ label: 'Re-take pin', title: 'record the pin against the current model revision',
      run: () => applyPatch({ pins: [{ ...pin, model_hash: S.modelHash }] }, `re-took pin on ${pin.id}`) });
    acts.push({ label: 'Clear pin', danger: true,
      run: () => applyPatch({ remove_pins: [pin.id] }, `pin cleared on ${pin.id}`) });
  } else if (code.startsWith('pin-') && pin) {
    acts.push({ label: 'Clear pin', danger: true, title: 'the layout goes back to automatic placement',
      run: () => applyPatch({ remove_pins: [pin.id] }, `pin cleared on ${pin.id}`) });
    acts.push({ label: 'Undo', title: 'Ctrl+Z — restore the model as it was before the pin', run: () => undo() });
  } else if (code === 'stale-route' && route) {
    acts.push({ label: 'Re-take route',
      run: () => applyPatch({ routes: [{ ...route, model_hash: S.modelHash }] }, `re-took route on ${route.parent}`) });
    acts.push({ label: 'Clear route', danger: true,
      run: () => applyPatch({ remove_routes: [{ parent: route.parent, row: route.row ?? 0 }] }, `route cleared on ${route.parent}`) });
  } else if (code.startsWith('route-') && route) {
    acts.push({ label: 'Clear route', danger: true,
      run: () => applyPatch({ remove_routes: [{ parent: route.parent, row: route.row ?? 0 }] }, `route cleared on ${route.parent}`) });
  } else if ((code === 'stale-layout-hint' || code === 'layout-hint-unsatisfiable') && S.model?.layout_hint) {
    if (code === 'stale-layout-hint') acts.push({ label: 'Re-take hint',
      run: () => applyPatch({ layout_hint: { ...S.model.layout_hint, model_hash: S.modelHash } }, 're-took the layout hint') });
    acts.push({ label: 'Clear hint', danger: true,
      run: () => applyPatch({ layout_hint: null }, 'layout hint cleared — auto layout') });
  } else if (code === 'unlabeled-edge') {
    acts.push({ label: 'Set %…', title: 'select the arrow and put the cursor in its pct field',
      run: () => {
        S.sel = [{ type: 'edge', id: f.subject }];
        buildOverlay(); renderInspector(); activateTab('inspector');
        setTimeout(() => $('holdPct')?.focus(), 0);
      } });
  } else if (code === 'orphan-entity') {
    acts.push({ label: 'Connect…', title: 'add-arrow mode: click the parent, then this entity (or the other way round)',
      run: () => { S.sel = [{ type: 'node', id: f.subject }]; if (!S.addEdge) toggleAddEdge(); focusSubject(f.subject); } });
    acts.push({ label: 'Delete entity', danger: true,
      run: () => applyPatch({ remove_entities: [f.subject] }, `deleted ${f.subject} (Ctrl+Z undoes)`) });
  } else if (code === 'uncited-footnote') {
    const id = Number(f.subject);
    if (!Number.isNaN(id)) acts.push({ label: 'Remove footnote', danger: true,
      run: () => applyPatch({ remove_footnotes: [id] }, `removed footnote ${id}`) });
  }
  return acts;
}

/** Ask the server's /api/assist (Claude) to explain the finding and propose a
 * patch. The suggestion lands inline under the finding, with the patch behind
 * an explicit Apply — never auto-applied. */
async function askClaude(f, findingEl, btn) {
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = 'asking…';
  const box = document.createElement('div');
  box.className = 'fix-explain';
  box.textContent = 'Claude is looking at the model…';
  box.onclick = (ev) => ev.stopPropagation();
  findingEl.append(box);
  try {
    const r = await api('/api/assist', { path: S.path,
      finding: { code: f.code, severity: f.severity, subject: f.subject, message: f.message } });
    box.replaceChildren();
    const who = document.createElement('span');
    who.className = 'who';
    if (!r.ok) {
      who.textContent = 'AI assist';
      const t = document.createElement('span');
      t.textContent = `${r.code}: ${r.reason || 'no answer'}`;
      box.append(who, t);
      return;
    }
    who.textContent = r.model || 'Claude';
    const t = document.createElement('span');
    t.textContent = r.explanation;
    box.append(who, t);
    if (r.patch && S.editable) {
      const row = document.createElement('div');
      row.className = 'fix-row';
      const apply = document.createElement('button');
      apply.className = 'primary';
      apply.textContent = 'Apply suggested fix';
      apply.title = JSON.stringify(r.patch);
      apply.onclick = async (ev) => {
        ev.stopPropagation();
        apply.disabled = true;
        await applyPatch(r.patch, `applied Claude's fix for ${f.code}`);
      };
      row.append(apply);
      box.append(row);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

function focusSubject(subject) {
  const box = subjectBox(subject);
  if (!box) return;
  const g = S.geometry;
  const node = g.nodes.find((n) => n.id === subject);
  const isGroup = [...(g.groups || []), ...(g.braces || []), ...(g.rules || [])].some((x) => x.id === subject);
  if (node) S.sel = [{ type: 'node', id: subject }];
  else if (subject?.includes('->')) S.sel = [{ type: 'edge', id: subject }];
  else if (isGroup) S.sel = [{ type: 'group', id: subject }];
  const t = g.canvas.transform || { scale: 1, dx: 0, dy: 0 };
  const cx = (t.dx + (box.x + box.w / 2) * t.scale) * PT;
  const cy = (t.dy + (box.y + box.h / 2) * t.scale) * PT;
  S.view.x = viewport.clientWidth / 2 - cx * S.view.k;
  S.view.y = viewport.clientHeight / 2 - cy * S.view.k;
  applyView();
  buildOverlay();
  renderInspector();
}

/* -------------------------------------------------------------------- pins -- */
function renderPins() {
  const pane = $('tab-pins');
  pane.replaceChildren();
  const pins = S.model?.pins || [];
  const routes = S.model?.routes || [];
  const layoutHint = S.model?.layout_hint || null;
  const staleIds = new Set((S.geometry?.nodes || []).filter((n) => n.pin_stale).map((n) => n.id));
  $('pinsCount').textContent = (pins.length + routes.length + (layoutHint ? 1 : 0)) || '';
  if (!pins.length && !routes.length && !layoutHint) {
    pane.innerHTML = '<div class="empty">No pins, no route hints, no layout hint. Drag a card to pin it; select an arrow to route its bus; pick a layout in Alternatives — all are deltas stored in the model, re-applied on every layout, and excluded from the model hash.</div>';
    return;
  }
  for (const p of pins) {
    const row = document.createElement('div');
    row.className = 'pin-row';
    const pid = document.createElement('span'); pid.className = 'pid'; pid.textContent = p.id;
    const dl = document.createElement('span'); dl.className = 'delta';
    dl.textContent = `(${p.dx >= 0 ? '+' : ''}${p.dx || 0}, ${p.dy >= 0 ? '+' : ''}${p.dy || 0})`;
    row.append(pid, dl);
    if (staleIds.has(p.id)) {
      const st = document.createElement('span');
      st.className = 'stale-tag';
      st.title = 'the pin\'s model_hash is not this model\'s revision; it is still applied (stale-pin)';
      st.textContent = 'stale';
      row.append(st);
      const rt = document.createElement('button');
      rt.textContent = 'Re-take';
      rt.title = 'record the pin against the current model revision';
      rt.onclick = () => applyPatch({ pins: [{ ...p, model_hash: S.modelHash }] }, `re-took pin on ${p.id}`);
      row.append(rt);
    }
    const clear = document.createElement('button');
    clear.className = 'danger';
    clear.textContent = 'Clear';
    clear.onclick = () => applyPatch({ remove_pins: [p.id] }, `pin cleared on ${p.id}`);
    row.append(clear);
    pane.append(row);
  }
  // Route hints, in the same row style. Stale = the bus says so (route_stale)
  // or the stale-route finding names it.
  const staleRoutes = new Set([
    ...(S.geometry?.buses || []).filter((b) => b.route_stale).map((b) => `${b.parent}:${b.row ?? 0}`),
    ...allFindings().filter((f) => f.code === 'stale-route')
      .map((f) => String(f.subject || '').replace(/^route:/, '') + ':0'),
  ]);
  for (const r of routes) {
    const key = `${r.parent}:${r.row ?? 0}`;
    const row = document.createElement('div');
    row.className = 'pin-row route-row';
    const pid = document.createElement('span'); pid.className = 'pid'; pid.textContent = key;
    const dl = document.createElement('span'); dl.className = 'delta';
    dl.textContent = `(shift ${(r.bar_shift ?? 0) >= 0 ? '+' : ''}${r.bar_shift ?? 0}${r.corridor ? `, corridor ${r.corridor}` : ''})`;
    row.append(pid, dl);
    if (staleRoutes.has(key)) {
      const st = document.createElement('span');
      st.className = 'stale-tag';
      st.title = 'the route\'s model_hash is not this model\'s revision; it is still applied (stale-route)';
      st.textContent = 'stale';
      row.append(st);
      const rt = document.createElement('button');
      rt.textContent = 'Re-take';
      rt.title = 'record the route against the current model revision';
      rt.onclick = () => applyPatch({ routes: [{ ...r, model_hash: S.modelHash }] }, `re-took route on ${key}`);
      row.append(rt);
    }
    const clear = document.createElement('button');
    clear.className = 'danger';
    clear.textContent = 'Clear';
    clear.onclick = () => applyPatch({ remove_routes: [{ parent: r.parent, row: r.row ?? 0 }] }, `route cleared on ${key}`);
    row.append(clear);
    pane.append(row);
  }
  // The layout hint, one row in the same style. Stale mirrors stale-pin.
  if (layoutHint) {
    const row = document.createElement('div');
    row.className = 'pin-row hint-row';
    const pid = document.createElement('span'); pid.className = 'pid'; pid.textContent = 'layout';
    const dl = document.createElement('span'); dl.className = 'delta';
    dl.textContent = `(${Object.entries(layoutHint).filter(([k]) => k !== 'model_hash')
      .map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`).join(', ')})`;
    row.append(pid, dl);
    if (allFindings().some((f) => f.code === 'stale-layout-hint')) {
      const st = document.createElement('span');
      st.className = 'stale-tag';
      st.title = 'the hint\'s model_hash is not this model\'s revision; it is still applied (stale-layout-hint)';
      st.textContent = 'stale';
      row.append(st);
      const rt = document.createElement('button');
      rt.textContent = 'Re-take';
      rt.title = 'record the layout hint against the current model revision';
      rt.onclick = () => applyPatch({ layout_hint: { ...layoutHint, model_hash: S.modelHash } }, 're-took the layout hint');
      row.append(rt);
    }
    const clear = document.createElement('button');
    clear.className = 'danger';
    clear.textContent = 'Clear';
    clear.onclick = () => applyPatch({ layout_hint: null }, 'layout hint cleared — auto layout');
    row.append(clear);
    pane.append(row);
  }
}

/* ---------------------------------------------------------- alternatives -- */
/* The layout search's top candidates (geometry.diagnostics.search.top), each
 * rendered as a REAL thumbnail: an ephemeral `--layout-hint` run through the
 * engine, painted by the same imported reference renderer — never a client
 * approximation. Picking one writes `layout_hint` (hash-excluded, like pins)
 * through the normal applyPatch path, so undo and the conflict guard hold. */
const HINT_KEYS = {
  rowTarget: 'row_target', boxWidth: 'box_width', rankGap: 'rank_gap',
  sibGap: 'sib_gap', combRowGap: 'comb_row_gap', externalGap: 'external_gap',
};
const cfgToHint = (cfg) => Object.fromEntries(Object.entries(HINT_KEYS).map(([c, s]) => [s, cfg[c]]));
const sameCfg = (a, b) => a && b && Object.keys(HINT_KEYS).every((k) => a[k] === b[k]);

/** Thumbnails cache on the model's identity PLUS its hash-excluded layout
 * inputs (pins/routes move ink without moving the hash), plus the forced cfg. */
const altCache = new Map();
const altKey = (cfg) => `${S.path}|${S.modelHash}|${JSON.stringify(S.model?.pins || 0)}|${JSON.stringify(S.model?.routes || 0)}|${JSON.stringify(cfgToHint(cfg))}`;

async function mountThumb(box, cfg) {
  const key = altKey(cfg);
  let entry = altCache.get(key);
  if (!entry) {
    box.textContent = 'rendering…';
    const r = await api('/api/geometry', { path: S.path, layout_hint: cfgToHint(cfg) });
    // Honesty rule: the thumb is renderSVG of the engine's geometry for this
    // candidate, or it is a stated failure — never a blank, never a sketch.
    entry = r.geometry
      ? { svg: renderSVG(r.geometry), note: r.payload?.ok ? '' : (r.payload?.code || 'failed') }
      : { svg: null, note: `${r.payload?.code || 'failed'}: ${String(r.payload?.reason || 'no geometry came back').slice(0, 140)}` };
    altCache.set(key, entry);
  }
  if (!box.isConnected) return; // the panel re-rendered while we fetched
  if (entry.svg) {
    box.innerHTML = entry.svg;
    const svg = box.querySelector('svg');
    if (svg) { svg.removeAttribute('height'); svg.setAttribute('width', '100%'); svg.style.height = 'auto'; svg.style.display = 'block'; }
    if (entry.note) {
      const n = document.createElement('div');
      n.className = 'alt-fail-note';
      n.textContent = entry.note;
      box.append(n);
    }
  } else {
    box.classList.add('alt-fail');
    box.textContent = entry.note;
  }
}

function renderAlts() {
  const pane = $('tab-alts');
  pane.replaceChildren();
  if (!S.geometry || !S.model) {
    pane.innerHTML = '<div class="empty">Open a model to browse layout alternatives.</div>';
    return;
  }
  const h = document.createElement('div');
  h.className = 'form-title';
  h.textContent = 'Layout alternatives';
  const sub = document.createElement('div');
  sub.className = 'form-sub';
  sub.textContent = 'The search\'s top candidates, each rendered by the engine for real (an ephemeral --layout-hint run). Picking one writes layout_hint — excluded from the model hash, like pins.';
  pane.append(h, sub);
  for (const f of allFindings().filter((x) => x.code === 'layout-hint-unsatisfiable' || x.code === 'stale-layout-hint')) {
    pane.append(limitNote(`${f.code}: ${f.message}`));
  }
  if (S.model.layout_hint) {
    const clear = document.createElement('button');
    clear.id = 'altClear';
    clear.textContent = 'Clear (auto layout)';
    clear.onclick = () => applyPatch({ layout_hint: null }, 'layout hint cleared — auto layout');
    const row = document.createElement('div');
    row.className = 'form-actions';
    row.style.marginTop = '0';
    row.append(clear);
    pane.append(row);
  }
  const top = S.geometry.diagnostics?.search?.top || [];
  if (!top.length) {
    pane.append(Object.assign(document.createElement('div'), {
      className: 'empty', textContent: 'This geometry carries no search candidates.' }));
    return;
  }
  const chosen = S.geometry.diagnostics?.compaction?.chosen;
  const active = pane.classList.contains('active'); // fetch thumbs only when the tab shows
  top.forEach((cand, i) => {
    const isChosen = sameCfg(cand.cfg, chosen);
    const card = document.createElement('div');
    card.className = 'alt-card' + (isChosen ? ' chosen' : '');
    const thumb = document.createElement('div');
    thumb.className = 'alt-thumb';
    thumb.textContent = '…';
    const meta = document.createElement('div');
    meta.className = 'alt-meta';
    const head = document.createElement('strong');
    head.textContent = `${cand.cfg.rowTarget} row${cand.cfg.rowTarget > 1 ? 's' : ''} · box ${cand.cfg.boxWidth}pt`;
    const cfgLine = document.createElement('span');
    cfgLine.className = 'cfg-line';
    cfgLine.textContent = `gaps ${cand.cfg.rankGap}/${cand.cfg.sibGap}/${cand.cfg.combRowGap}`;
    const score = document.createElement('span');
    score.textContent = `fill ${cand.fill} · score ${cand.score}`;
    const leg = document.createElement('span');
    leg.textContent = cand.legible ? 'legible ✓' : 'NOT legible';
    if (!cand.legible) leg.style.color = 'var(--error)';
    meta.append(head, cfgLine, score, leg);
    if (isChosen) {
      const chip = document.createElement('span');
      chip.className = 'chosen-chip';
      chip.textContent = '✓ current';
      meta.append(chip);
    }
    const use = document.createElement('button');
    use.className = 'alt-use';
    use.dataset.alt = String(i);
    use.textContent = isChosen ? 'Pin this layout' : 'Use this layout';
    use.disabled = !S.editable;
    use.onclick = () => applyPatch(
      { layout_hint: { ...cfgToHint(cand.cfg), model_hash: S.modelHash } },
      `layout → ${cand.cfg.rowTarget} row${cand.cfg.rowTarget > 1 ? 's' : ''}, box ${cand.cfg.boxWidth}pt`);
    meta.append(use);
    card.append(thumb, meta);
    pane.append(card);
    if (active) mountThumb(thumb, cand.cfg);
  });
}

/* --------------------------------------------------- new model / new entity -- */
/** A minimal valid model (two entities, one 100% holding) written to
 * out/editor/ and opened — from zero to an editable chart in one click. */
const STARTER_YAML = (title) => [
  'diagram:',
  `  title: ${title}`,
  '',
  'entities:',
  '  - { id: parent, name: Parent Entity }',
  '  - { id: child, name: Child Entity }',
  '',
  'holdings:',
  '  - { parent: parent, child: child, pct: 100 }',
  '',
].join('\n');

async function newModel() {
  const name = prompt('File name for the new model (saved under out/editor/):', 'my-structure');
  if (!name) return;
  const slug = name.trim().toLowerCase().replace(/\.(ya?ml|json)$/, '')
    .replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  if (!slug) { toast('that name has no usable characters', 'warn', 4500); return; }
  const path = `out/editor/${slug}.yaml`;
  const existing = await api('/api/open', { path });
  if (existing.ok) { toast(`${path} already exists — pick another name, or open it from the picker`, 'warn', 6000); return; }
  const title = slug.replace(/[-_.]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  const w = await api('/api/write', { path, text: STARTER_YAML(title) });
  if (!w.ok) { toast(`${w.code}: ${w.reason || 'could not create the file'}`, 'error', 6000); return; }
  await loadFileList();
  const opened = await openModel(path);
  if (opened) toast('new model created — rename the starter entities in the Inspector, press n to add entities, a to draw arrows', '', 8000);
}

function nextEntityId() {
  const taken = new Set([
    ...(S.model.entities || []).map((e) => e.id),
    ...(S.model.groups || []).map((g) => g.id),
  ]);
  let n = 1;
  while (taken.has(`ent-${n}`)) n++;
  return `ent-${n}`;
}

/** With exactly one card selected the new entity arrives as its 100% child
 * (already wired, no orphan warning); otherwise it lands as a new root. Either
 * way it is selected with the name field focused, so typing renames it. */
async function addEntity() {
  if (!(S.model && S.editable)) { toast('open an editable model first (or click New)', 'warn', 4500); return; }
  const parent = (S.sel.length === 1 && S.sel[0].type === 'node') ? S.sel[0].id : null;
  const id = nextEntityId();
  const patch = parent
    ? { entities: [{ id, name: 'New Entity' }], holdings: [{ parent, child: id, pct: 100 }] }
    : { entities: [{ id, name: 'New Entity' }] };
  const ok = await applyPatch(patch, parent
    ? `added ${id} under ${parent}`
    : `added ${id} — press a to draw its arrow`);
  if (ok) {
    S.sel = [{ type: 'node', id }];
    buildOverlay();
    renderInspector();
    activateTab('inspector');
    setTimeout(() => { const i = $('entName'); if (i) { i.focus(); i.select(); } }, 0);
  }
}

/* ----------------------------------------------------------------- toolbar -- */
async function loadFileList() {
  const r = await api('/api/files');
  const sel = $('filePicker');
  sel.replaceChildren();
  for (const f of (r.files || [])) sel.append(new Option(f, f));
}
$('btnOpen').onclick = () => openModel($('filePicker').value);
$('btnNew').onclick = newModel;
$('btnAddEntity').onclick = () => addEntity();
$('btnUndo').onclick = undo;
$('btnRedo').onclick = redo;
$('btnExport').onclick = async () => {
  toast('exporting…', '', 60000);
  const r = await api('/api/export', { path: S.path });
  if (r.payload?.ok) {
    const ex = r.payload.exporter || {};
    toast(`exported ${r.payload.out || r.out_path}: ${ex.shapes ?? '?'} shapes, ${ex.connectors ?? '?'} glued connectors`, '', 6000);
  } else {
    const f = (r.payload?.findings || [])[0];
    toast(`export refused — ${r.payload?.code}: ${f ? `${f.code} ${f.message}` : r.payload?.reason || ''}`.slice(0, 220), 'error', 8000);
  }
};
function activateTab(name) {
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x.id === `tab-${name}`));
  if (name === 'alts') renderAlts(); // becoming visible starts the thumbnail fetches
}
for (const b of document.querySelectorAll('#tabs button')) {
  b.onclick = () => activateTab(b.dataset.tab);
}
$('btnAddEdge').onclick = toggleAddEdge;
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    (e.shiftKey ? redo : undo)();
    return;
  }
  // The rest are canvas shortcuts — never while typing in a form field.
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
    // Select every entity card (the marquee's keyboard twin).
    if (!S.geometry) return;
    e.preventDefault();
    S.sel = (S.geometry.nodes || []).map((n) => ({ type: 'node', id: n.id }));
    buildOverlay();
    renderInspector();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'g') {
    e.preventDefault();
    if (S.model && S.editable) groupSelection();
    return;
  }
  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (S.sel.some((s) => s.type === 'edge')) { e.preventDefault(); deleteSelectedEdges(); }
    else if (S.sel.length && S.sel.every((s) => s.type === 'node')) { e.preventDefault(); deleteSelectedEntities(); }
  } else if (e.key === 'a' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    toggleAddEdge();
  } else if (e.key === 'n' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    addEntity();
  } else if (e.key === 'Escape') {
    if (S.addEdge) { exitAddEdge(); toast('add arrow cancelled', '', 1600); }
    else if (S.sel.length) { S.sel = []; buildOverlay(); renderInspector(); }
  }
});

/* -------------------------------------------------------------------- boot -- */
window.addEventListener('hashchange', () => {
  const p = decodeURIComponent(location.hash.slice(1));
  if (p && p !== S.path) openModel(p);
});
// Learn whether AI assist is available (non-blocking; findings re-render when known).
api('/api/assist').then((r) => {
  S.assist = { enabled: !!(r && r.enabled), model: r?.model || '' };
  if (S.payload) renderFindings();
});
await loadFileList();
const fromHash = decodeURIComponent(location.hash.slice(1));
if (fromHash) {
  $('filePicker').value = fromHash;
  await openModel(fromHash);
}
