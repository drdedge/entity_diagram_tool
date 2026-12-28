// The start screen: begin a chart, or go back to a recent one.
import { renderSVG } from '/engine/render/svg.mjs';
import { S, emit } from './state.mjs';
import { summary } from './checks.mjs';
import { $, h, render, icon, iconButton, menu, dialog, promptBox, toast, parseSVG, plural } from './dom.mjs';
import { get, post, saveBlob, toBase64 } from './api.mjs';
import { fileFrom, here } from './export.mjs';
import { versionsOf } from './versions.mjs';
import { parseCells, readColumns, toRegister, COLUMNS, COLUMN_TITLES, EXAMPLE_CSV } from './rows.mjs';

let go = () => {}; // (view, options) → the editor
let find = '', all = false;
const FEW = 8;

/* ------------------------------------------------------------- thumbnails -- */
const drawings = new Map(), waiting = [];
let working = 0, watcher;
async function work() {
  if (working >= 2 || !waiting.length) return;
  working++;
  const { box, chart } = waiting.shift();
  if (box.isConnected) {
    const key = `${chart.path}|${chart.modified}`;
    if (!drawings.has(key)) {
      const v = await post('/api/open', { path: chart.path });
      drawings.set(key, v.geometry ? renderSVG(v.geometry) : '');
      if (drawings.size > 100) drawings.delete(drawings.keys().next().value);
    }
    const svg = drawings.get(key);
    if (svg) { const s = parseSVG(svg); s.removeAttribute('width'); s.removeAttribute('height'); box.replaceChildren(s); } else box.replaceChildren(icon('chart', 28));
    box.classList.add('drawn');
  }
  working--;
  work();
}
const thumb = (chart) => h('span.thumb', { key: `t:${chart.path}|${chart.modified}`, 'data-path': chart.path, 'aria-hidden': 'true' }, icon('chart', 28));
function lookForThumbs() {
  watcher?.disconnect();
  const all = new Map([...S.boot.charts, ...S.boot.samples].map((c) => [c.path, c]));
  watcher = new IntersectionObserver((seen) => {
    for (const e of seen) if (e.isIntersecting) { watcher.unobserve(e.target); waiting.push({ box: e.target, chart: all.get(e.target.dataset.path) }); work(); work(); }
  }, { rootMargin: '200px' });
  for (const t of $('start').querySelectorAll('.thumb:not(.drawn)')) watcher.observe(t);
}

/* -------------------------------------------------------------- beginning -- */
async function begin(request, options) {
  $('start').classList.add('busy');
  const v = await request;
  $('start').classList.remove('busy');
  if (v.ok) go(v, options); else toast(v.reason, { kind: 'error' });
}
export const blank = () => begin(post('/api/create', { title: 'Untitled structure',
  text: JSON.stringify({ diagram: { title: 'Untitled structure', as_at: new Date().toLocaleDateString('sv') }, entities: [{ id: 'company-1', name: 'New company' }], holdings: [] }) }), { nameFirst: true });
const useSample = (s) => begin(post('/api/duplicate', { path: s.path }));

const READS = /\.(xls[xm]|csv|tsv|yaml|yml|json)$/i;
/** Turn a file into a chart and open it, or say in words what is wrong with it. */
export async function importFile(file) {
  if (/\.xls$/i.test(file.name)) { toast('Old .xls files cannot be read. Save it as .xlsx in Excel and try again.', { kind: 'warn' }); return; }
  if (!READS.test(file.name)) { toast('Choose an Excel (.xlsx) or CSV file, or a chart file saved from here.', { kind: 'warn' }); return; }
  await importData(file.name, await toBase64(file));
}
async function importData(name, data, title) {
  toast('Reading…', { ms: 20_000 });
  const v = await post('/api/import', { name, data, title });
  $('toast').hidden = true;
  if (!v.ok) { cannotRead(v); return; }
  const { counts, findings = [] } = v.imported ?? {};
  const notes = findings.filter((f) => /^register-/.test(f.code ?? '') && !f.minor);
  go(v);
  toast(`Imported ${plural(counts?.entities ?? v.model.entities.length, 'company', 'companies')}.${notes.length ? ' Read the notes about it before you use the chart.' : ''}`, { kind: notes.length ? 'warn' : '' });
  if (summary().kind !== 'ok') emit('show', { tab: 'checks' }); // what to look at is the next thing wanted
}
function cannotRead(v) {
  const why = [...new Set((v.findings ?? []).filter((f) => f.severity !== 'warn').map((f) => f.message))];
  dialog('That could not be turned into a chart', (close) => [
    h('ul.plain', (why.length ? why : [v.reason]).slice(0, 6).map((m) => h('li', m)), why.length > 6 ? h('li', `…and ${why.length - 6} more.`) : null),
    h('div.dialog-actions', h('button', { type: 'button', onclick: example }, 'Download an example'), h('button.primary', { type: 'button', autofocus: true, onclick: () => { close(); browse(); } }, 'Choose another file'))]);
}
const example = () => saveBlob(new Blob([EXAMPLE_CSV], { type: 'text/csv' }), 'Structure chart example.csv');
const browse = () => { const f = h('input', { type: 'file', accept: '.xlsx,.xlsm,.csv,.tsv,.yaml,.yml,.json', onchange: () => f.files[0] && importFile(f.files[0]) }); f.click(); };

export function pasteBox(given = '') {
  return dialog('Paste from Excel', (close) => {
    const area = h('textarea.paste', { rows: 5, autofocus: true, 'aria-label': 'Rows copied from Excel', placeholder: 'Paste here', spellcheck: 'false' });
    const out = h('div.preview'), make = h('button.primary', { type: 'button', disabled: true }, 'Make the chart');
    let asked = 0;
    const look = async () => {
      const mine = ++asked, rows = parseCells(area.value);
      let { map, heading } = readColumns(rows), body = heading ? rows.slice(1) : rows;
      // Headings are read by the server, as they will be when the chart is made.
      const said = rows.length ? await post('/api/columns', { text: toRegister(rows) }) : {};
      if (mine !== asked) return;
      if (heading && said.columns) {
        const c = said.columns;
        map = Object.fromEntries(Object.entries({ name: c.name ?? c.id, owner: c.parent ?? c.parent_id, pct: c.pct, country: c.jurisdiction, role: c.tags ?? c.guarantor }).filter(([, i]) => i !== undefined));
        body = rows.slice(said.from);
      }
      const cols = COLUMNS.filter((c) => map[c] !== undefined), good = map.name !== undefined && body.length > 0;
      make.disabled = !good;
      render(out, !rows.length ? h('p.hint', 'One row for each company and owner: Company, Owned by, %. Country and Role are optional.')
        : !good ? h('p.warn-text', 'No company names found in that.')
          : [h('p.hint', `${plural(body.length, 'row')} found. Check the columns are right:`), h('table', h('thead', h('tr', cols.map((c) => h('th', COLUMN_TITLES[c])))),
            h('tbody', body.slice(0, 5).map((r) => h('tr', cols.map((c) => h('td', r[map[c]] ?? ''))))))]);
    };
    area.value = given;
    area.oninput = look;
    make.onclick = () => { const csv = toRegister(parseCells(area.value)); close(); importData('pasted.csv', btoa(unescape(encodeURIComponent(csv))), 'Untitled structure'); };
    look();
    return [area, out, h('div.dialog-actions', h('button', { type: 'button', onclick: example }, 'Download an example'), h('button', { type: 'button', onclick: () => close() }, 'Cancel'), make)];
  }, { size: 'wide' });
}

/* ----------------------------------------------------------------- recent -- */
const rel = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
export function ago(iso) {
  const s = (new Date(iso) - Date.now()) / 1000;
  for (const [unit, n] of [['day', 86400], ['hour', 3600], ['minute', 60]]) if (Math.abs(s) >= n) return Math.abs(s) > 86400 * 14 ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : rel.format(Math.round(s / n), unit);
  return 'just now';
}
const fileOf = (path) => path.split('/').at(-1).replace(/\.\w+$/, '');
/** Charts can share a title. Then their folders and file names, which cannot, tell them apart. */
export function twinsOf(charts) {
  const seen = new Map();
  for (const c of charts) seen.set(c.title, (seen.get(c.title) ?? 0) + 1);
  return (c) => {
    if (seen.get(c.title) < 2) return '';
    const no = / (\d{1,3})$/.exec(fileOf(c.path))?.[1], folder = c.path.split('/').slice(1, -1).join('/');
    return [folder, `No. ${no ?? 1}`].filter(Boolean).join(', ');
  };
}
async function refresh() { const b = await get('/api/bootstrap'); if (b.ok) S.boot = b; draw(); }
const manage = (c) => [
  { label: 'Rename…', icon: 'pencil', run: async () => {
    const title = await promptBox('Rename this chart', 'Title', c.title, 'Rename');
    if (!title || title === c.title) return;
    const v = await post('/api/open', { path: c.path });
    const r = v.ok ? await post('/api/edit', { path: c.path, rev: v.rev, patch: { diagram: { title } } }) : v;
    if (!r.ok) toast(r.reason, { kind: 'error' });
    refresh();
  } },
  { label: 'Duplicate', icon: 'copy', run: async () => { const r = await post('/api/duplicate', { path: c.path, title: `${c.title} (copy)` }); if (!r.ok) toast(r.reason, { kind: 'error' }); refresh(); } },
  { label: 'Compare with another version…', icon: 'compare', run: async () => (await import('./compare.mjs')).compareWith({ path: c.path, title: c.title }) },
  { label: `${here() ? 'Save' : 'Download'} PowerPoint`, icon: 'download', run: async () => { const r = await fileFrom({ path: c.path, format: 'pptx' }); if (r) toast(r.code === 'gate-failed' ? 'This chart has things to fix first. Open it to see them.' : r.reason, { kind: 'warn' }); } },
  { label: 'Earlier versions…', icon: 'undo', run: async () => { if (await versionsOf(c)) refresh(); } },
  here() ? { label: 'Show in folder', icon: 'file', run: () => post('/api/show', { path: c.path }) } : null,
  S.boot.person ? { label: c.path.startsWith('shared/') ? 'Move to my own charts' : 'Move to the shared charts', hint: c.path.startsWith('shared/') ? 'Others will no longer see it' : 'Everyone here can open and change it', icon: 'right', run: async () => {
    const r = await post('/api/move', { path: c.path, to: c.path.startsWith('shared/') ? 'charts' : 'shared' });
    toast(r.ok ? 'Moved.' : r.reason, { kind: r.ok ? '' : 'error' });
    refresh();
  } } : null,
  '-',
  { label: 'Delete', icon: 'trash', danger: true, run: async () => {
    const r = await post('/api/delete', { path: c.path });
    await refresh();
    if (r.ok) toast(`“${c.title}” is in the bin.`, { actions: [['Undo', async () => { await post('/api/bin/restore', r); refresh(); }]] }); else toast(r.reason, { kind: 'error' });
  } },
];
async function bin() {
  const r = await post('/api/bin', {});
  if (!r.ok) { toast(r.reason, { kind: 'error' }); return; }
  await dialog('Bin', (close) => {
    const list = h('ul.choices.rows');
    let left = r.charts;
    const act = async (c, what) => {
      const done = await post(`/api/bin/${what}`, c);
      if (!done.ok) { toast(done.reason, { kind: 'error' }); return; }
      left = left.filter((x) => x !== c);
      if (left.length) show(); else close();
    };
    const show = () => render(list, left.map((c) => h('li', { key: `${c.from}/${c.id}` }, h('span', c.title, h('small', `Deleted ${ago(c.deleted)}`)),
      h('button.small', { type: 'button', onclick: () => act(c, 'restore') }, 'Put back'), h('button.small.danger', { type: 'button', onclick: () => act(c, 'delete') }, 'Delete for good'))));
    show();
    return [h('p.hint', `Charts stay here for ${r.days} days.`), list];
  });
  refresh();
}
/** On the user's own computer: the folder charts are in, and how they are sorted into folders there. */
function whereSaved() {
  const { dir, filing, blocked } = S.boot.saving;
  return dialog('Where charts are saved', () => [
    h('p.path', dir), blocked ? h('p.warn-text', `Windows did not allow saving in ${blocked}. Ask whoever looks after this computer to allow it, then open structchart again.`) : null,
    h('fieldset.radios', h('legend', 'Put new charts in a folder for'), [['date', 'The day', 'Such as 2026-03-04'], ['company', 'The company at the top', 'With the date in the file name'], ['none', 'Nothing: all in one folder', '']].map(([v, words, eg]) =>
      h('label.tick', h('input', { type: 'radio', name: 'filing', checked: filing === v, onchange: async () => { const r = await post('/api/filing', { filing: v }); if (r.ok) S.boot.saving = r.saving; else toast(r.reason, { kind: 'error' }); } }), h('span', words, eg ? h('small', eg) : null)))),
    h('p.hint', 'PowerPoint files and PDFs are saved beside their chart. Charts you already have stay where they are.'),
    h('div.dialog-actions', h('button', { type: 'button', onclick: () => post('/api/show', {}) }, 'Open the folder'))]);
}
const card = (c, twin) => h('li', { key: c.path }, h('button.chart-card', { type: 'button', onclick: () => begin(post('/api/open', { path: c.path })) }, thumb(c), h('span.name', c.title), h('small', [c.path.startsWith('shared/') && 'Shared', twin, `Edited ${ago(c.modified)}`].filter(Boolean).join(' · '))),
  iconButton('dots', `More for ${c.title}`, (e) => menu(e.currentTarget, manage(c)), { 'aria-haspopup': 'menu' }));

/** The same example can ship in two formats; show it once. */
const samples = () => { const seen = new Set(); return [...S.boot.samples].sort((a, b) => Number(/\.csv$/.test(a.path)) - Number(/\.csv$/.test(b.path))).filter((s) => !seen.has(s.title) && seen.add(s.title)); };

/** What an example shows, without its made-up project name. */
const kindOf = (title) => title.replace(/^[^:]+: ./, (m) => m.at(-1).toUpperCase());

export function draw() {
  const { charts } = S.boot, twins = twinsOf(charts), q = find.trim().toLowerCase();
  const hits = q ? charts.filter((c) => c.title.toLowerCase().includes(q)) : charts, list = q || all ? hits : hits.slice(0, FEW);
  const way = (cls, pic, label, hint, run) => h(`button.way${cls}`, { type: 'button', onclick: run }, icon(pic, 22), h('span', label, hint ? h('small', hint) : null));
  render($('start'), h('header', icon('chart', 22), h('strong', 'structchart'), h('i.grow'), S.boot.person ? h('span.who', S.boot.person) : null,
    S.boot.saving ? h(`button.link${S.boot.saving.blocked ? '.warn-text' : ''}`, { type: 'button', key: 'where', onclick: whereSaved }, 'Where charts are saved') : null),
    h('div.start-body',
      h('h1', 'Make an ownership chart for PowerPoint'),
      h('div.ways', way('.primary', 'table', 'Import a spreadsheet', 'Excel or CSV, or drop it here', browse), way('', 'copy', 'Paste from Excel', null, () => pasteBox()), way('', 'plus', 'Blank chart', null, blank)),
      h('button.link', { type: 'button', onclick: example }, 'Download an example spreadsheet'),
      charts.length ? [h('div.start-head', { key: 'rh' }, h('h2', 'Recent charts'), charts.length > FEW ? h('label.search', icon('search'), h('input', { type: 'search', key: 'find', placeholder: 'Find a chart', 'aria-label': 'Find a chart', value: find, oninput: (e) => { find = e.target.value; draw(); } })) : null),
        h('ul.cards.recent', { key: 'rl' }, list.map((c) => card(c, twins(c)))),
        !hits.length ? h('p.hint', `No chart called “${find}”.`) : list.length < hits.length ? h('button.small', { type: 'button', key: 'all', onclick: () => { all = true; draw(); } }, `Show all ${hits.length} charts`) : null] : null,
      S.boot.binned ? h('button.link', { type: 'button', key: 'bin', onclick: bin }, icon('trash'), `Bin (${S.boot.binned})`) : null,
      h('div.start-head', { key: 'eh' }, h('h2', 'Examples')),
      h('ul.cards.templates', { key: 'el' }, samples().slice(0, 4).map((s) => h('li', { key: s.path }, h('button.chart-card', { type: 'button', title: s.title, onclick: () => useSample(s) }, thumb(s), h('span.name', kindOf(s.title))))))));
  lookForThumbs();
}
export async function show() { $('start').hidden = false; await refresh(); }

export function mount(open) {
  go = open;
  addEventListener('paste', (e) => {
    if ($('start').hidden || e.target.closest?.('input, textarea, dialog')) return;
    const file = e.clipboardData.files[0], text = e.clipboardData.getData('text/plain');
    if (text.trim()) pasteBox(text); else if (file) importFile(file);
  });
}
