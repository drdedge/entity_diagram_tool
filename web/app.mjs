// structchart in the browser. This file starts things and connects the screens; each
// part of the page has its own module in js/.
import { S, on, emit } from './js/state.mjs';
import { $, h, icon, render, toast, dialog, announce } from './js/dom.mjs';
import { get, post } from './js/api.mjs';
import * as edits from './js/edits.mjs';
import * as canvas from './js/canvas.mjs';
import * as handles from './js/handles.mjs';
import * as details from './js/details.mjs';
import * as table from './js/table.mjs';
import * as layouts from './js/layouts.mjs';
import * as checks from './js/checks.mjs';
import * as exporting from './js/export.mjs';
import * as start from './js/start.mjs';
import * as keyboard from './js/keyboard.mjs';
import { newCompany, editName, closeInline } from './js/inline.mjs';

const narrow = matchMedia('(max-width: 899px)');
const pathInUrl = () => { try { return /^#\/((?:charts|shared)\/.+)$/.exec(decodeURIComponent(location.hash))?.[1] ?? null; } catch { return null; } };

/* --------------------------------------------------------------- screens -- */
/** Open a chart the server has returned. */
function openEditor(view, { nameFirst } = {}) {
  $('start').hidden = true; $('editor').hidden = false;
  document.body.className = 'editing';
  if (pathInUrl() !== view.path) history.pushState(null, '', `#/${encodeURI(view.path)}`);
  $('banner').hidden = true;
  showPanel(!narrow.matches);
  setTab('details');
  edits.load(view);
  if (nameFirst) editName(view.model.entities[0].id, { starter: true });
  else announce(`${view.model?.diagram?.title ?? 'Chart'} opened`);
}
async function openStart() {
  closeInline(); emit('leaving');
  if (S.doc && !await edits.settled()) { toast('The last changes are not saved yet.', { kind: 'warn' }); return; }
  if (S.doc) edits.unload();
  $('editor').hidden = true;
  document.body.className = 'starting';
  document.title = 'structchart';
  if (location.hash && location.hash !== '#/') history.pushState(null, '', '#/');
  await start.show();
}
const fetchChart = (path) => post('/api/open', { path });
/** Show what the address says. `coming` is the chart it names, if that was asked for already. */
async function route(coming) {
  const path = pathInUrl();
  if (!path) { await openStart(); return; }
  if (S.doc?.path === path) return;
  if (S.doc) await edits.settled();
  const view = await (coming ?? fetchChart(path));
  if (view.ok) openEditor(view); else { await openStart(); toast(view.status === 404 ? 'That chart no longer exists.' : view.reason, { kind: 'warn' }); }
}

/* ----------------------------------------------------------------- panel -- */
const TABS = ['details', 'table', 'layouts', 'checks'];
function setTab(tab) {
  if (S.tab !== tab) emit('leaving');
  S.tab = tab;
  document.body.dataset.tab = tab;
  for (const t of TABS) {
    const b = $(`tab-${t}`), here = t === tab;
    b.setAttribute('aria-selected', String(here)); b.tabIndex = here ? 0 : -1;
    $(`pane-${t}`).hidden = !here;
  }
  emit('tab');
}
function showPanel(open) {
  document.body.classList.toggle('panel-open', open);
  $('btnPanel').setAttribute('aria-expanded', String(open));
  $('panel').inert = !open;
}

/* --------------------------------------------------------------- top bar -- */
const STATES = { saved: ['Saved', 'check'], saving: ['Saving…', null], offline: ['Not saved. Trying again…', 'alert'], conflict: ['Not saved', 'alert'] };
let savingTimer;
function showStatus() {
  const put = () => { const [words, i] = STATES[S.status]; $('saveState').className = S.status; render($('saveState'), i ? icon(i, 14) : null, h('span', words)); };
  $('saveState').dataset.state = S.status; // at once, unlike the words
  clearTimeout(savingTimer);
  if (S.status === 'saving') savingTimer = setTimeout(put, 500); else put(); // a quick save is not worth a flicker
}
function drawTitle() {
  if (!S.model) return;
  const t = S.model.diagram.title;
  document.title = `${t} – structchart`;
  render($('titleBox'), details.text('top:title', t, (v) => { if (!v) return 'The chart needs a title.'; edits.commit({ diagram: { title: v } }); return null; }, { 'aria-label': 'Chart title', title: 'Rename this chart', spellcheck: 'false' }));
}

/* ------------------------------------------------------------- conflicts -- */
const latest = async () => { $('banner').hidden = true; if (await edits.loadLatest()) toast('This is the latest version.'); };
const mine = async () => { const v = await edits.keepAsCopy(); if (v.ok) { openEditor(v); toast('Your version is now a chart of its own.'); } else toast(v.reason, { kind: 'error' }); };
function banner(text, gone) {
  $('banner').hidden = false;
  render($('banner'), h('span', text), gone ? null : h('button', { type: 'button', onclick: latest }, 'Load latest'), h('button', { type: 'button', onclick: mine }, 'Keep mine as a copy'));
}

/* ----------------------------------------------------------- files dropped -- */
function dropping() {
  let depth = 0;
  const files = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  const show = (yes) => { $('dropHere').hidden = !yes; };
  addEventListener('dragenter', (e) => { if (files(e)) { e.preventDefault(); depth++; show(true); } });
  addEventListener('dragover', (e) => { if (files(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  addEventListener('dragleave', (e) => { if (files(e) && --depth <= 0) { depth = 0; show(false); } });
  addEventListener('drop', async (e) => {
    if (!files(e)) return;
    e.preventDefault(); depth = 0; show(false);
    const f = e.dataTransfer.files[0];
    if (!f) return;
    if (/\.pptx$/i.test(f.name) && S.doc) { exporting.updateDeck(f); return; }
    if (S.doc && !await edits.settled()) return;
    start.importFile(f);
  });
}

/* ---------------------------------------------------------------- wiring -- */
const put = (id, ...kids) => $(id).prepend(...kids);
put('btnHome', icon('home')); put('btnUndo', icon('undo')); put('btnRedo', icon('redo'));
put('btnAdd', icon('plus'), h('span', 'Company')); put('btnPanel', icon('panel')); put('btnClosePanel', icon('close'));
put('btnExport', icon('download')); put('btnExportMore', icon('down'));
put('zoomOut', icon('minus')); put('zoomIn', icon('plus')); put('zoomFit', icon('fit')); put('btnHelp', icon('help'));
$('btnHome').onclick = openStart;
$('btnUndo').onclick = edits.undo; $('btnRedo').onclick = edits.redo;
$('btnAdd').onclick = newCompany;
$('btnHelp').onclick = keyboard.showHelp;
$('btnPanel').onclick = () => showPanel(!document.body.classList.contains('panel-open'));
$('btnClosePanel').onclick = () => showPanel(false);
$('statusChip').onclick = () => emit('show', { tab: 'checks' });
for (const t of TABS) $(`tab-${t}`).onclick = () => setTab(t);
$('tabs').addEventListener('keydown', (e) => {
  const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (!d) return;
  const shown = TABS.filter((x) => !$(`tab-${x}`).hidden), t = shown[(shown.indexOf(S.tab) + d + shown.length) % shown.length];
  setTab(t); $(`tab-${t}`).focus(); e.preventDefault();
});

on('show', ({ tab }) => { showPanel(true); if (tab !== S.tab) setTab(tab); });
on('status', showStatus);
on('history', () => { $('btnUndo').disabled = !edits.canUndo(); $('btnRedo').disabled = !edits.canRedo(); });
on('doc', drawTitle);
on('doc', () => { $('tableCount').textContent = S.model?.entities.length || ''; });
on('doc', async () => {
  const pin = S.geometry?.manifest?.theme ?? S.model?.diagram?.theme ?? 'house-default@1.0';
  if (S.theme?.pin === pin || !S.model) return;
  S.theme = { ...S.theme, pin };
  const r = await get(`/api/theme?pin=${encodeURIComponent(pin)}`);
  if (r.ok && S.theme.pin === pin) { S.theme = { ...r.theme, pin }; emit('theme'); }
});
on('moved', () => history.replaceState(null, '', `#/${encodeURI(S.doc.path)}`));
on('elsewhere', () => banner('This chart was just changed somewhere else.'));
on('conflict', async (r) => {
  const gone = r.status === 404;
  const text = gone ? 'This chart has been deleted somewhere else. You can keep what is on this screen as a chart of its own.' : 'This chart was changed in another tab or by someone else, so your last change was not saved.';
  $('banner').hidden = true;
  const pick = await dialog(gone ? 'This chart was deleted' : 'This chart changed somewhere else', (close) => [h('p', text),
    h('div.dialog-actions', gone ? null : h('button', { type: 'button', onclick: () => close('latest') }, 'Load latest'), h('button.primary', { type: 'button', autofocus: true, onclick: () => close('mine') }, 'Keep mine as a copy'))]);
  if (pick === 'latest') latest(); else if (pick === 'mine') mine(); else banner(text, gone); // closed without choosing: the choice stays in view
});

details.mount(); canvas.mount(); handles.mount(); table.mount(); layouts.mount(); checks.mount(); exporting.mount(); keyboard.mount();
start.mount(openEditor);
dropping();
showStatus();
addEventListener('popstate', () => route());
narrow.addEventListener('change', () => { if (!$('editor').hidden) showPanel(!narrow.matches); });

const wanted = pathInUrl(), coming = wanted && fetchChart(wanted); // both at once: neither needs the other
const boot = await get('/api/bootstrap');
if (boot.ok) { S.boot = boot; exporting.label(); await route(coming); } else render($('start'), h('p.lead', 'The server cannot be reached. Reload the page to try again.')), $('start').hidden = false;
