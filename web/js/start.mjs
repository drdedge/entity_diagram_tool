// The start screen: begin a chart three ways, or go back to a recent one.
import { renderSVG } from '/engine/render/svg.mjs';
import { S, emit } from './state.mjs';
import { summary } from './checks.mjs';
import { $, h, render, icon, iconButton, menu, dialog, confirmBox, promptBox, toast, parseSVG, plural } from './dom.mjs';
import { get, post, postForFile, saveBlob, toBase64 } from './api.mjs';
import { parseCells, readColumns, toRegister, COLUMNS, COLUMN_TITLES, EXAMPLE_CSV } from './rows.mjs';

let go = () => {}; // (view, options) → the editor
let find = '';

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
    }
    const svg = drawings.get(key);
    if (svg) { const s = parseSVG(svg); s.removeAttribute('width'); s.removeAttribute('height'); box.replaceChildren(s); } else box.replaceChildren(icon('chart', 28));
    box.classList.add('drawn');
  }
  working--;
  work();
}
const thumb = (chart) => h('span.thumb', { key: `t:${chart.path}|${chart.modified}`, 'data-path': chart.path }, icon('chart', 28));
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

const READS = /\.(xlsx|csv|tsv|yaml|yml|json)$/i;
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
  const notes = findings.filter((f) => /^register-/.test(f.code ?? ''));
  go(v);
  const { kind, text } = summary();
  if (kind !== 'ok') emit('show', { tab: 'checks' }); // a list of what to correct is the next thing wanted
  toast(`Imported ${plural(counts?.entities ?? v.model.entities.length, 'company', 'companies')}${kind === 'ok' ? '' : `, with ${text}`}.${notes.length ? ` ${notes[0].message}` : ''}`, { kind: notes.length ? 'warn' : '' });
}
function cannotRead(v) {
  const why = [...new Set((v.findings ?? []).filter((f) => f.severity !== 'warn').map((f) => f.message))];
  dialog('That could not be turned into a chart', (close) => [
    h('ul.plain', (why.length ? why : [v.reason]).slice(0, 6).map((m) => h('li', m)), why.length > 6 ? h('li', `…and ${why.length - 6} more.`) : null),
    h('p.hint', 'The sheet needs a heading row with at least “Company” and “Owned by”, and one row for each company and owner. “%”, “Country” and “Role” are optional.'),
    h('div.dialog-actions', h('button', { type: 'button', onclick: example }, 'Download an example'), h('button.primary', { type: 'button', autofocus: true, onclick: () => close() }, 'OK'))]);
}
const example = () => saveBlob(new Blob([EXAMPLE_CSV], { type: 'text/csv' }), 'Structure chart example.csv');
const browse = () => { const f = h('input', { type: 'file', accept: '.xlsx,.csv,.tsv,.yaml,.yml,.json', onchange: () => f.files[0] && importFile(f.files[0]) }); f.click(); };

export function pasteBox(given = '') {
  return dialog('Paste from Excel', (close) => {
    const area = h('textarea.paste', { rows: 5, autofocus: true, 'aria-label': 'Rows copied from Excel', placeholder: 'Click here and press Ctrl+V', spellcheck: 'false' });
    const out = h('div.preview'), make = h('button.primary', { type: 'button', disabled: true }, 'Make the chart');
    const look = () => {
      const rows = parseCells(area.value), { map, heading } = readColumns(rows), body = heading ? rows.slice(1) : rows;
      const cols = COLUMNS.filter((c) => map[c] !== undefined), good = map.name !== undefined && body.length > 0;
      make.disabled = !good;
      render(out, !rows.length ? h('p.hint', 'Copy one row for each company and owner: Company, Owned by, %. Country and Role are optional.')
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
/** Charts can share a title. Then their file names, which cannot, tell them apart. */
export function twinsOf(charts) {
  const seen = new Map();
  for (const c of charts) seen.set(c.title, (seen.get(c.title) ?? 0) + 1);
  return (c) => (seen.get(c.title) > 1 ? `No. ${/ (\d+)\.\w+$/.exec(c.path)?.[1] ?? 1}` : '');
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
  { label: 'Compare with…', icon: 'compare', run: async () => (await import('./compare.mjs')).compareWith({ path: c.path, title: c.title }) },
  { label: 'Download PowerPoint', icon: 'download', run: async () => { const r = await postForFile('/api/export', { path: c.path, format: 'pptx' }); if (r.ok && r.blob) saveBlob(r.blob, r.name); else toast('This chart has things to fix first. Open it to see them.', { kind: 'warn' }); } },
  '-',
  { label: 'Delete…', icon: 'trash', danger: true, run: async () => {
    if (!await confirmBox('Delete this chart?', `“${c.title}” will be deleted for good.`, 'Delete')) return;
    const r = await post('/api/delete', { path: c.path });
    if (r.ok) toast('Chart deleted.'); else toast(r.reason, { kind: 'error' });
    refresh();
  } },
];
const card = (c, twin) => h('li', { key: c.path }, h('button.chart-card', { type: 'button', onclick: () => begin(post('/api/open', { path: c.path })) }, thumb(c), h('span.name', c.title), h('small', [twin, `Edited ${ago(c.modified)}`].filter(Boolean).join(' · '))),
  iconButton('dots', `More for ${c.title}`, (e) => menu(e.currentTarget, manage(c)), { 'aria-haspopup': 'menu' }));

/** The same example can ship in two formats; show it once. */
const samples = () => { const seen = new Set(); return [...S.boot.samples].sort((a, b) => Number(/\.csv$/.test(a.path)) - Number(/\.csv$/.test(b.path))).filter((s) => !seen.has(s.title) && seen.add(s.title)); };

export function draw() {
  const { charts } = S.boot, twins = twinsOf(charts), q = find.trim().toLowerCase();
  const list = q ? charts.filter((c) => c.title.toLowerCase().includes(q)) : charts;
  render($('start'), h('header', icon('chart', 22), h('strong', 'structchart')),
    h('div.start-body',
      h('h1', 'Ownership charts for your deck'),
      h('p.lead', 'List who owns what. The chart is laid out for you and downloads as a PowerPoint slide you can edit.'),
      h('div.ways',
        h('section.way', icon('table', 26), h('h2', 'Import a spreadsheet'), h('p', 'Excel or CSV, one row for each company and owner. Drop a file anywhere on this page.'),
          h('div.way-actions', h('button.primary', { type: 'button', onclick: browse }, 'Choose a file'), h('button', { type: 'button', onclick: () => pasteBox() }, 'Paste from Excel')),
          h('button.link', { type: 'button', onclick: example }, 'Download an example')),
        h('section.way', icon('plus', 26), h('h2', 'Start blank'), h('p', 'Type the top company, press Enter, and keep adding. No drawing needed.'),
          h('div.way-actions', h('button.primary', { type: 'button', onclick: blank }, 'New chart'))),
        h('section.way.templates', h('h2', 'Start from an example'), h('ul', samples().slice(0, 4).map((s) => h('li', { key: s.path }, h('button.chart-card', { type: 'button', onclick: () => useSample(s) }, thumb(s), h('span.name', s.title))))))),
      charts.length ? h('div.recent-head', { key: 'rh' }, h('h2', 'Recent charts'), charts.length > 8 ? h('label.search', icon('search'), h('input', { type: 'search', key: 'find', placeholder: 'Find a chart', 'aria-label': 'Find a chart', value: find, oninput: (e) => { find = e.target.value; draw(); } })) : null) : null,
      charts.length ? h('ul.recent', { key: 'rl' }, list.map((c) => card(c, twins(c)))) : null,
      charts.length && !list.length ? h('p.hint', `No chart called “${find}”.`) : null));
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
