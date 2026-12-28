// Saving. Every change is a patch: applied to the copy on screen at once, sent to the
// server in order, and replaced by the server's new drawing when it answers.
import { applyPatch, sameThings } from '/engine/core/patch.mjs';
import { wrap } from '/engine/core/metrics.mjs';
import { S, emit, pruneSelection, edgeId } from './state.mjs';
import { get, post } from './api.mjs';
import { toast, hideToast } from './dom.mjs';

const ops = [];
let running = null, paused = false, retryIn = 1000;
const history = { undo: [], redo: [] };
const tabs = 'BroadcastChannel' in globalThis ? new BroadcastChannel('structchart') : null;

export const canUndo = () => history.undo.length > 0 || ops.some((o) => o.kind === 'patch');
export const canRedo = () => history.redo.length > 0;

function setStatus(s) { if (S.status !== s) { S.status = s; emit('status'); } }

/* --------------------------------------------------------------- history -- */
// Kept for the browser tab's lifetime, so a refresh does not lose the way back.
const KEY = (path) => `history:${path}`;
let storeTimer;
function storeHistory() {
  emit('history');
  clearTimeout(storeTimer);
  storeTimer = setTimeout(writeHistory, 150);
}
function writeHistory() {
  if (!S.doc) return;
  const texts = (list) => list.slice(-40).map((e) => e.text);
  const entry = { rev: S.doc.rev, undo: texts(history.undo), redo: texts(history.redo) };
  while (JSON.stringify(entry).length > 1_500_000 && entry.undo.length) entry.undo.shift();
  try { sessionStorage.setItem(KEY(S.doc.path), JSON.stringify(entry)); } catch { sessionStorage.clear(); }
}
function loadHistory() {
  history.undo = []; history.redo = [];
  try {
    const e = JSON.parse(sessionStorage.getItem(KEY(S.doc.path)));
    if (e?.rev === S.doc.rev) { history.undo = e.undo.map((text) => ({ text })); history.redo = e.redo.map((text) => ({ text })); }
  } catch { /* nothing stored */ }
}
/** A new title gives the chart's file a new name, and with it a new address. */
function moved(was) {
  if (S.doc.path === was) return;
  try { sessionStorage.removeItem(KEY(was)); } catch { /* fine */ }
  emit('moved');
}
const snapshot = () => ({ text: S.doc.text, model: S.doc.model, geometry: S.doc.geometry, payload: S.doc.payload });

/* ---------------------------------------------------------------- loading -- */
function adopt(view) {
  S.doc = { path: view.path, rev: view.rev, text: view.text, model: view.model, geometry: view.geometry, payload: view.payload };
  S.model = view.model;
  S.payload = view.payload;
  S.undrawn = view.geometry ? null : (view.payload?.reason ?? 'This chart cannot be drawn.');
  if (view.geometry) S.geometry = view.geometry;
  replayWaiting();
  pruneSelection();
}
/** The model with a change made. One that cannot be made yet, because the chart changed
 * under it, is left for the server to answer. */
function ahead(patch) { try { return applyPatch(S.model, patch).model; } catch { return S.model; } }
/** Changes still queued stay visible over whatever the server last returned. */
function replayWaiting() {
  for (const op of ops) if (op !== running && op.kind === 'patch') {
    S.model = ahead(op.patch);
    S.geometry = foresee(S.geometry, op.patch);
  }
}
/** Show a chart the server has just returned. */
export function load(view) {
  ops.length = 0; running = null; paused = false;
  S.geometry = null; S.sel = [];
  adopt(view);
  loadHistory();
  setStatus('saved');
  emit('open');
  emit('doc', { animate: false });
  emit('history');
}
export function unload() { writeHistory(); S.doc = null; S.model = null; S.geometry = null; S.payload = null; S.sel = []; }
export async function reload() {
  const was = S.doc.path, view = await post('/api/open', { path: was });
  if (view.ok) { load(view); moved(was); } else toast(view.reason, { kind: 'error' });
  return view.ok;
}

/* ---------------------------------------------------------------- editing -- */
const removes = (p) => Object.keys(p).some((k) => k.startsWith('remove_'));
/** Two changes as one patch, if they can be. Only for changes that are one step to the
 * person making them, since a patch is also what Undo takes back. Nothing can follow a
 * removal in the same patch. */
function joined(a, b) {
  if (removes(a) || a.layout_hint !== undefined || b.layout_hint !== undefined) return null;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (k === 'diagram') out.diagram = { ...a.diagram, ...v, ...((a.diagram?.target || v.target) && { target: { ...a.diagram?.target, ...v.target } }) };
    else out[k] = v === null ? null : [...(a[k] ?? []), ...v];
  }
  return out;
}

/** Change the chart. `amend` folds the change into the previous undo step (naming a
 * company that was just added is one action, not two). Resolves true once saved. */
export function commit(patch, { amend = false } = {}) {
  if (!S.doc || !S.model) return Promise.resolve(false);
  if (!amend) hideToast(); // its Undo would now undo this instead
  S.model = ahead(patch);
  S.geometry = foresee(S.geometry, patch);
  pruneSelection();
  const last = ops.at(-1);
  const merged = last && last !== running && last.kind === 'patch' && (amend || sameThings(last.patch, patch)) ? joined(last.patch, patch) : null;
  const done = new Promise((resolve) => {
    if (merged) { last.patch = merged; last.waiting.push(resolve); } else ops.push({ kind: 'patch', patch, amend, waiting: [resolve] });
  });
  emit('doc', { animate: false, optimistic: true });
  emit('history');
  pump();
  return done;
}
const step = (kind) => { if (kind === 'undo' ? canUndo() : canRedo()) { hideToast(); ops.push({ kind, waiting: [] }); pump(); } };
export const undo = () => step('undo');
export const redo = () => step('redo');

/** Resolves true when everything typed so far is saved. */
export async function settled() {
  while (ops.length) {
    if (paused) return false;
    await new Promise((r) => { ops.at(-1).waiting.push(r); });
  }
  return true;
}

async function pump() {
  if (running || paused || !ops.length) return;
  const op = running = ops[0];
  setStatus('saving');
  const { path, rev } = S.doc;
  const before = snapshot();
  let r, entry;
  if (op.kind === 'patch') r = await post('/api/edit', { path, rev, patch: op.patch });
  else {
    const from = op.kind === 'undo' ? history.undo : history.redo;
    entry = from.at(-1);
    if (!entry) return finish(op, false);
    if (entry.geometry && ops.length === 1) { // already seen: show it now, save behind it
      S.model = entry.model; S.geometry = entry.geometry; S.payload = entry.payload;
      pruneSelection();
      emit('doc', { animate: true, optimistic: true });
    }
    r = await post('/api/save', { path, rev, text: entry.text });
  }
  if (S.doc?.path !== path) { running = null; return; }

  if (r.offline || r.code === 'busy' || r.status === 503) {
    running = null; paused = true;
    setStatus('offline');
    setTimeout(() => { paused = false; pump(); }, retryIn);
    retryIn = Math.min(retryIn * 2, 15_000);
    return;
  }
  retryIn = 1000;
  if (r.status === 409 || r.status === 404) {
    running = null; paused = true; setStatus('conflict');
    for (const o of ops) for (const w of o.waiting.splice(0)) w(false);
    emit('conflict', r);
    return;
  }
  if (!r.ok) {
    S.model = S.doc.model; S.geometry = S.doc.geometry ?? S.geometry; S.payload = S.doc.payload;
    replayWaiting();
    toast(`That change could not be made. ${refusal(r)}`, { kind: 'error' });
    finish(op, false);
    emit('doc', { animate: false });
    return;
  }
  if (op.kind === 'patch') {
    if (!(op.amend && history.undo.length)) history.undo.push(before);
    history.redo = [];
    if (history.undo.length > 60) history.undo.shift();
  } else if (op.kind === 'undo') { history.undo.pop(); history.redo.push(before); } else { history.redo.pop(); history.undo.push(before); }
  adopt(r);
  moved(path);
  finish(op, true);
  emit('doc', { animate: true });
  storeHistory();
  tabs?.postMessage({ path, now: r.path, rev: r.rev });
}
function finish(op, ok) {
  ops.shift(); running = null;
  for (const w of op.waiting) w(ok);
  if (!ops.length) setStatus('saved');
  emit('history');
  pump();
}
const refusal = (r) => (r.code === 'schema-invalid' ? 'Something in it is not allowed here.' : r.reason ?? '');

/* -------------------------------------------------------------- conflicts -- */
tabs?.addEventListener('message', ({ data }) => {
  if (S.doc && data.path === S.doc.path && data.rev !== S.doc.rev) emit('elsewhere', data);
});
/** An AI agent, or another browser, can change a chart that is open here. Look now and then,
 * while the page is in view and nothing is waiting to be saved. */
let told;
async function lookForChanges() {
  if (!S.doc || ops.length || S.status !== 'saved' || document.hidden) return;
  const { doc } = S, { rev } = doc, r = await get(`/api/rev?path=${encodeURIComponent(doc.path)}`);
  if (S.doc !== doc || doc.rev !== rev || ops.length) return;
  if (r.status === 404 && told !== doc.path) { told = doc.path; emit('conflict', r); }
  if (!r.ok || r.rev === rev || r.rev === told) return;
  told = r.rev;
  emit('elsewhere', { path: doc.path, rev: r.rev });
}
setInterval(lookForChanges, 4000);
addEventListener('focus', lookForChanges);

/** Drop what is waiting and show the version on the server. */
export async function loadLatest() {
  ops.length = 0; running = null;
  try { sessionStorage.removeItem(KEY(S.doc.path)); } catch { /* fine */ }
  return reload();
}
/** Save what is on this screen as a chart of its own. Returns the new chart. */
export async function keepAsCopy() {
  const title = `${S.model.diagram.title} (my copy)`;
  return post('/api/create', { title, text: JSON.stringify({ ...S.model, diagram: { ...S.model.diagram, title } }) });
}

/* --------------------------------------------------------------- foresight -- */
/** The current drawing with changed words and numbers put in, to show until the engine
 * has laid the chart out again. Nothing is moved. */
function foresee(geo, patch) {
  if (!geo) return geo;
  const names = new Map((patch.entities ?? []).map((e) => [e.id, e]));
  const shares = new Map((patch.holdings ?? []).filter((x) => typeof x.pct === 'number').map((x) => [edgeId(x.parent, x.child), x.pct]));
  const labels = new Map([...(patch.groups ?? []), ...(patch.overlays ?? [])].filter((g) => g.label).map((g) => [g.id, g.label]));
  const title = patch.diagram?.title;
  if (!names.size && !shares.size && !labels.size && !title) return geo;
  const relabel = (g) => { const l = labels.get(String(g.id).split('#')[0]); return l ? { ...g, label: l } : g; };
  return { ...geo,
    nodes: geo.nodes.map((n) => {
      const e = names.get(n.id);
      if (!e) return n;
      const text = { ...n.text };
      if (e.name) text.lines = wrap(e.name, n.w - 8, text.font_size) ?? [e.name];
      if (e.jurisdiction && text.small.length && S.doc.model.entities.find((x) => x.id === n.id)?.jurisdiction) text.small = [{ ...text.small[0], text: [e.jurisdiction, ...text.small[0].text.split(' \u00b7 ').slice(1)].join(' \u00b7 ') }, ...text.small.slice(1)];
      return { ...n, text };
    }),
    labels: geo.labels.map((l) => (shares.has(l.edge) && !/voting/.test(l.text) ? { ...l, text: `${shares.get(l.edge)}%` } : l)),
    groups: geo.groups.map(relabel), overlays: geo.overlays.map(relabel), braces: (geo.braces ?? []).map(relabel),
    furniture: title && geo.furniture?.title ? { ...geo.furniture, title: { ...geo.furniture.title, text: title } } : geo.furniture };
}

addEventListener('pagehide', writeHistory);
addEventListener('beforeunload', (e) => { if (ops.length) e.preventDefault(); });
