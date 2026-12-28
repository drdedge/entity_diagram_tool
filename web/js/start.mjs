// The start screen: the charts there are, what is in each of them, and the ways to begin one.
import { renderSVG } from '/engine/render/svg.mjs';
import { S, emit } from './state.mjs';
import { summary, problemsIn } from './checks.mjs';
import { factsOf, countryList } from './facts.mjs';
import { $, h, render, icon, iconButton, menu, dialog, promptBox, toast, parseSVG, plural } from './dom.mjs';
import { get, post, saveBlob, toBase64 } from './api.mjs';
import { fileFrom, here } from './export.mjs';
import { versionsOf } from './versions.mjs';
import { parseCells, readColumns, toRegister, COLUMNS, COLUMN_TITLES, EXAMPLE_CSV } from './rows.mjs';

let go = () => {}; // (view, options) → the editor
let find = '', all = false, place = 'all', sort = { by: 'modified', down: true };
const MANY = 100;

/* -------------------------------------------- what is only known once opened -- */
// Each chart in view is opened, two at a time, for its picture and what is in it.
const known = new Map(), waiting = [], keyOf = (c) => `${c.path}|${c.modified}`;
let working = 0, watcher;
async function work() {
  if (working >= 2 || !waiting.length) return;
  working++;
  const { row, chart } = waiting.shift(), key = keyOf(chart);
  if (row.isConnected) {
    if (!known.has(key)) {
      const v = await post('/api/open', { path: chart.path });
      known.set(key, { svg: v.geometry ? renderSVG(v.geometry) : '', view: v.geometry && extent(v.geometry), facts: v.model && { ...factsOf(v.model), as_at: v.model.diagram.as_at, state: summary(problemsIn(v.payload, v.model, v.geometry ? null : v.reason ?? 'It cannot be drawn')) } });
      if (known.size > 300) known.delete(known.keys().next().value);
    }
    fill(row, known.get(key));
  }
  working--;
  work();
}
/** The part of the page the cards are on: a small picture has no room for the title and the notes. */
function extent({ nodes, canvas }) {
  const { scale, dx, dy } = canvas.transform ?? { scale: 1, dx: 0, dy: 0 }, edge = (f, of) => f(...nodes.map(of));
  const x = edge(Math.min, (n) => n.x), y = edge(Math.min, (n) => n.y), w = edge(Math.max, (n) => n.x + n.w) - x, high = edge(Math.max, (n) => n.y + n.h) - y;
  return [dx + x * scale - 12, dy + y * scale - 12, w * scale + 24, high * scale + 24];
}
function fill(row, { svg, view, facts }) {
  const box = row.querySelector('.thumb');
  if (svg) {
    const s = parseSVG(svg);
    s.removeAttribute('width'); s.removeAttribute('height');
    s.dataset.page = s.getAttribute('viewBox'); s.setAttribute('viewBox', view.join(' '));
    const f = view[2] / view[3] / (58 / 30), cut = (part) => `${Math.max(0, 50 * (1 - part))}%`; // what lies outside the cards would show in the space beside them
    s.style.clipPath = `inset(${cut(1 / f)} ${cut(f)}) content-box`;
    box.replaceChildren(s);
  }
  box.classList.add('drawn');
  render(row.querySelector('.facts'), cells(facts));
}
function lookIntoRows() {
  watcher?.disconnect();
  const charts = new Map([...S.boot.charts, ...S.boot.samples].map((c) => [c.path, c]));
  watcher = new IntersectionObserver((seen) => {
    for (const e of seen) if (e.isIntersecting) { watcher.unobserve(e.target); waiting.push({ row: e.target, chart: charts.get(e.target.dataset.key) }); work(); work(); }
  }, { rootMargin: '200px' });
  for (const row of $('start').querySelectorAll('.charts > li')) {
    if (row.querySelector('.thumb.drawn')) continue;
    const got = known.get(keyOf(charts.get(row.dataset.key)));
    if (got) fill(row, got); else watcher.observe(row);
  }
}
/** The picture in a row is small: resting on it shows it at a size that can be read. */
let peekTimer;
function peek(e) {
  const svg = e.currentTarget.querySelector('svg:not(.icon)');
  clearTimeout(peekTimer);
  if (!svg || e.pointerType !== 'mouse') return;
  const r = e.currentTarget.getBoundingClientRect();
  peekTimer = setTimeout(() => {
    const page = svg.cloneNode(true), big = h('div', { id: 'peek' }, page), high = 480 * 9 / 16;
    page.setAttribute('viewBox', svg.dataset.page); page.style.clipPath = '';
    big.style.left = `${r.right + 8}px`; big.style.top = `${Math.max(8, Math.min(r.top - 8, innerHeight - high - 16))}px`;
    unpeek(); document.body.append(big);
  }, 300);
}
function unpeek() { clearTimeout(peekTimer); $('peek')?.remove(); }

/* -------------------------------------------------------------- beginning -- */
async function begin(request, options) {
  $('start').classList.add('busy');
  const v = await request;
  $('start').classList.remove('busy');
  unpeek();
  if (v.ok && place === 'examples') place = 'all'; // which is where the new chart will be
  if (v.ok) { go(v, options); if (options?.checks) emit('show', { tab: 'checks' }); } else toast(v.reason, { kind: 'error' });
}
export const blank = () => begin(post('/api/create', { title: 'Untitled structure',
  text: JSON.stringify({ diagram: { title: 'Untitled structure', as_at: new Date().toLocaleDateString('sv') }, entities: [{ id: 'company-1', name: 'New company' }], holdings: [] }) }), { nameFirst: true });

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

function pasteBox(given = '') {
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
/** A date as people write it; anything else stays as it is. */
const day = (iso) => { const d = /^\d{4}-\d\d-\d\d$/.test(iso) ? new Date(`${iso}T00:00:00Z`) : NaN; return Number.isNaN(+d) ? iso : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); };
const fileOf = (path) => path.split('/').at(-1).replace(/\.\w+$/, '');
/** Charts can share a title. Then their folders and file names, which cannot, tell them apart. */
export function twinsOf(charts) {
  const seen = new Map(), folder = (c) => c.path.split('/').slice(1, -1).join('/'), both = (c) => `${c.title}|${folder(c)}`;
  for (const c of charts) for (const k of [c.title, both(c)]) seen.set(k, (seen.get(k) ?? 0) + 1);
  return (c) => (seen.get(c.title) < 2 ? '' : [day(folder(c)), seen.get(both(c)) > 1 || !folder(c) ? `no. ${/ (\d{1,3})$/.exec(fileOf(c.path))?.[1] ?? 1}` : null].filter(Boolean).join(', '));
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
/* ----------------------------------------------------------------- places -- */
/** Charts are filed in folders, by day or by company. A year of days is a dozen months. */
function folderOf(c) {
  const [kind, folder] = c.path.split('/').slice(0, -1);
  if (kind !== 'charts' || !folder) return null;
  const month = /^(\d{4}-\d\d)-\d\d$/.exec(folder)?.[1];
  return month ? { id: `in:${month}`, label: new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }), month } : { id: `in:${folder}`, label: folder };
}
function placesOf(charts) {
  const folders = new Map();
  for (const c of charts) { const f = folderOf(c); if (f) (folders.get(f.id) ?? folders.set(f.id, { ...f, charts: [] }).get(f.id)).charts.push(c); }
  const sub = [...folders.values()].sort((a, b) => (a.month && b.month ? b.month.localeCompare(a.month) : !!b.month - !!a.month || a.label.localeCompare(b.label)));
  const shared = charts.filter((c) => c.path.startsWith('shared/'));
  return [{ id: 'all', label: 'All charts', icon: 'stack', charts }, ...(sub.length > 1 ? sub.map((f) => ({ ...f, icon: 'folder', sub: true })) : []),
    ...(S.boot.person || shared.length ? [{ id: 'shared', label: 'Shared', icon: 'people', charts: shared }] : []), { id: 'examples', label: 'Examples', icon: 'file', charts: samples() }];
}
/** The same example can ship in two formats; show it once. */
const samples = () => { const seen = new Set(); return [...S.boot.samples].sort((a, b) => Number(/\.csv$/.test(a.path)) - Number(/\.csv$/.test(b.path))).filter((s) => !seen.has(s.title) && seen.add(s.title)).slice(0, 5); };

/* ------------------------------------------------------------------- rows -- */
const none = () => h('span.none', '–');
/** The columns that come from inside a chart; blank until it has been looked into. */
function cells(f) {
  if (!f) return ['num', 'countries', 'obligors', 'state', 'date'].map((c) => h(`span.${c}`));
  const obligors = f.borrowers + f.guarantors, part = (n) => `width:${100 * n / f.companies}%`;
  return [h('span.num', String(f.companies)),
    h('span.countries', f.countries.length ? { title: countryList(f.countries) } : null, f.countries.length ? [f.countries.slice(0, 4).map(([c]) => c).join(' '), f.countries.length > 4 ? h('small', ` +${f.countries.length - 4}`) : null] : none()),
    h('span.obligors', obligors ? { title: `Borrowers and issuers ${f.borrowers}, guarantors ${f.guarantors}, of ${f.companies} companies` } : null,
      obligors ? [h('i.meter', h('i.lead', { style: part(f.borrowers) }), h('i', { style: part(f.guarantors) })), h('span', `${obligors} of ${f.companies}`)] : none()),
    h(`span.state.${f.state.kind}`, icon(f.state.kind === 'ok' ? 'check' : 'alert', 14), f.state.kind === 'ok' ? 'Ready' : f.state.text.replace(/ things?/, '')),
    h('span.date', f.as_at ? day(f.as_at) : none())];
}
const row = (c, { twin, sample } = {}) => h('li', { key: c.path }, h('button.chart-row', { type: 'button', title: c.title, 'aria-label': [c.title, twin].filter(Boolean).join(', '),
  onclick: (e) => (sample ? begin(post('/api/duplicate', { path: c.path })) : begin(post('/api/open', { path: c.path }), { checks: !!e.target.closest?.('.state:not(.ok)') })) },
h('span.thumb', { key: `t:${keyOf(c)}`, 'aria-hidden': 'true', onpointerenter: peek, onpointerleave: unpeek }, icon('chart')),
h('span.name', h('span', c.title), c.path.startsWith('shared/') || twin ? h('small', [c.path.startsWith('shared/') && 'Shared', twin].filter(Boolean).join(' · ')) : null),
h('span.facts', cells(known.get(keyOf(c))?.facts)), sample ? null : h('span.when', ago(c.modified))),
sample ? null : iconButton('dots', `More for ${c.title}`, (e) => menu(e.currentTarget, manage(c)), { 'aria-haspopup': 'menu' }));
function heads(sample) {
  const by = (key, label, cls = '') => h(`button.${cls || 'name'}`, { type: 'button', 'aria-pressed': String(sort.by === key), title: `Sort by ${label.toLowerCase()}`, onclick: () => { sort = { by: key, down: sort.by === key ? !sort.down : key === 'modified' }; draw(); } }, label, sort.by === key ? icon(sort.down ? 'down' : 'up', 12) : null);
  return h('div.heads', { key: 'heads' }, sample ? h('span.name', 'Example') : by('title', 'Name'), h('span.num', 'Companies'), h('span.countries', 'Countries'), h('span.obligors', 'Obligors'), sample ? null : [h('span.state', 'Checks'), h('span.date', 'As at'), by('modified', 'Edited', 'when')]);
}
const sorted = (list) => { const s = [...list].sort((a, b) => (sort.by === 'title' ? a.title.localeCompare(b.title, 'en', { numeric: true }) : a.modified.localeCompare(b.modified))); return sort.down ? s.reverse() : s; };
const examples = () => [heads(true), h('ul.charts.templates', { key: 'el' }, samples().map((s) => row(s, { sample: true })))];

export function draw() {
  const { charts, saving } = S.boot, places = placesOf(charts), here = places.find((p) => p.id === place) ?? places[0], sample = here.id === 'examples';
  const twins = twinsOf(charts), q = find.trim().toLowerCase(), hits = sorted(q ? here.charts.filter((c) => c.title.toLowerCase().includes(q)) : here.charts), list = all ? hits : hits.slice(0, MANY);
  const start = !charts.length && !sample, visit = (p) => () => { place = p.id; find = ''; draw(); };
  const ways = h('div.ways', { key: 'ways' }, h('button.primary', { type: 'button', onclick: browse }, icon('table'), 'Import a spreadsheet'), h('button', { type: 'button', onclick: () => pasteBox() }, icon('copy'), 'Paste from Excel'), h('button', { type: 'button', onclick: blank }, icon('plus'), 'Blank chart'));
  render($('start'),
    h('nav', { 'aria-label': 'Charts' }, h('div.brand', icon('chart', 18), h('strong', 'structchart')),
      places.map((p) => h(`button.place${p.sub ? '.sub' : ''}`, { type: 'button', key: p.id, 'aria-current': p === here ? 'page' : null, onclick: visit(p) }, icon(p.icon), h('span', p.label), h('small', String(p.charts.length)))),
      S.boot.binned ? h('button.place', { type: 'button', key: 'bin', onclick: bin }, icon('trash'), h('span', 'Bin'), h('small', String(S.boot.binned))) : null,
      h('i.grow'),
      saving ? h(`button.place${saving.blocked ? '.warn-text' : ''}`, { type: 'button', key: 'where', onclick: whereSaved }, icon(saving.blocked ? 'alert' : 'folder'), h('span', 'Where charts are saved')) : null,
      S.boot.person ? h('div.who', icon('people'), h('span', S.boot.person)) : null,
      S.boot.kept ? h('div.who', icon('folder'), h('span', S.boot.kept === 'browser' ? 'Kept in this browser only' : 'Kept until you close this page')) : null),
    h('div.listing', start
      ? h('div.first', { key: 'first' }, h('h1', 'Make an ownership chart for PowerPoint'), h('div.drop', icon('upload', 20), h('p', 'Drop an Excel or CSV file here, or'), ways, h('button.link', { type: 'button', onclick: example }, 'Download an example spreadsheet')), h('h2', 'Or start from an example'), examples())
      : [h('header', { key: 'head' }, h('h1', here.label),
        here.charts.length > 1 && !sample ? h('label.search', icon('search'), h('input', { type: 'search', key: 'find', placeholder: 'Find a chart', 'aria-label': 'Find a chart', value: find, oninput: (e) => { find = e.target.value; draw(); } })) : null,
        sample ? h('button.link', { type: 'button', onclick: example }, 'Download an example spreadsheet') : null, h('i.grow'), ways),
      sample ? examples() : [heads(), h('ul.charts.recent', { key: 'rl' }, list.map((c) => row(c, { twin: twins(c) }))),
        !hits.length ? h('p.nothing', q ? `No chart called “${find}”.` : 'No charts here yet.') : list.length < hits.length ? h('button.more', { type: 'button', key: 'all', onclick: () => { all = true; draw(); } }, `Show all ${hits.length} charts`) : null]]));
  lookIntoRows();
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
