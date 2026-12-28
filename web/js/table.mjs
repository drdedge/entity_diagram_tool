// The Table panel: the chart as a small spreadsheet. Cells save as you move on, and a
// block copied from Excel can be pasted anywhere in it.
import { S, on, select, company, ownersOf, companies } from './state.mjs';
import { $, h, render, iconButton, toast, plural, icon } from './dom.mjs';
import { commit, undo } from './edits.mjs';
import { removeSelected } from './actions.mjs';
import { COLUMNS, COLUMN_TITLES, rowsOf, rowsToPatch, parseCells, readColumns } from './rows.mjs';
import { ROLE_NAMES, listNames } from './words.mjs';
import { problemsOn } from './checks.mjs';
import { reveal, view } from './canvas.mjs';

const BLANK = () => ({ name: '', country: '', role: '', owner: '', pct: '' });
let draft = BLANK(); // the empty row at the foot, until it names a company
let last = null, arrived = null;

const cells = () => [...$('pane-table').querySelectorAll('input[data-r]')];
/** Columns hidden on a phone are stepped over. */
const focusCell = (r, c) => { const el = cells().filter((x) => +x.dataset.r === r && x.offsetParent).find((x) => +x.dataset.c >= c); if (el) { el.focus(); el.select(); el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } return el; };

function apply(edit) {
  const before = rowsOf(S.model), after = [...before.map((r) => ({ ...r })), { ...draft }];
  edit(after);
  const extra = after.slice(before.length).filter((r) => COLUMNS.some((c) => r[c]));
  const ready = extra.filter((r) => r.name.trim() || extra.length > 1);
  draft = ready.length === extra.length ? BLANK() : extra.at(-1);
  const { patch, problems } = rowsToPatch(S.model, before, [...after.slice(0, before.length), ...ready]);
  const named = new Set(ready.map((r) => r.name.trim())), extraOwners = (patch.entities ?? []).filter((e) => e.name && !company(e.id) && !named.has(e.name));
  if (Object.keys(patch).length) commit(patch); else draw();
  if (extraOwners.length) toast(`Added ${listNames(extraOwners.map((e) => e.name))} as ${extraOwners.length > 1 ? 'new companies' : 'a new company'}.`, { actions: [['Undo', undo]] });
  if (problems.length) toast(problems.length > 1 ? `${problems[0]} (${problems.length - 1} more like this)` : problems[0], { kind: 'warn' });
  return problems.length;
}

function save(el) {
  if (el.value === el.dataset.shown) return;
  const r = +el.dataset.r, c = COLUMNS[+el.dataset.c], value = el.value.trim();
  el.dataset.shown = el.value;
  apply((rows) => { rows[r][c] = value; });
}
function key(e) {
  const el = e.target, r = +el.dataset.r, c = +el.dataset.c, n = COLUMNS.length;
  if (e.isComposing) return;
  const go = (dr, dc) => { e.preventDefault(); save(el); focusCell(r + dr, c + dc); };
  const all = el.selectionStart === 0 && el.selectionEnd === el.value.length;
  if (e.key === 'Enter') go(e.shiftKey ? -1 : 1, 0);
  else if (e.key === 'ArrowDown' && !e.altKey) go(1, 0);
  else if (e.key === 'ArrowUp') go(-1, 0);
  else if (e.key === 'ArrowLeft' && (all || el.selectionEnd === 0) && c > 0) go(0, -1);
  else if (e.key === 'ArrowRight' && (all || el.selectionStart === el.value.length) && c < n - 1) go(0, 1);
  else if (e.key === 'Tab' && !e.shiftKey && !(c === n - 1 && !el.closest('tr').nextSibling)) { e.preventDefault(); save(el); if (c < n - 1) focusCell(r, c + 1); else focusCell(r + 1, 0); }
  else if (e.key === 'Tab' && e.shiftKey && (r || c)) { e.preventDefault(); save(el); if (c) focusCell(r, c - 1); else focusCell(r - 1, n - 1); }
  else if (e.key === 'Escape') { el.value = el.dataset.shown; el.select(); }
}
function paste(e) {
  const text = e.clipboardData.getData('text/plain');
  if (!/[\t\n]/.test(text.trimEnd())) return;
  e.preventDefault();
  const el = e.target, r0 = +el.dataset.r, c0 = +el.dataset.c, rows = parseCells(text), { map, heading } = readColumns(rows);
  el.value = el.dataset.shown;
  const count = companies().length;
  const wrong = apply((all) => {
    if (heading) { // a whole table: match its columns by name and add its rows
      for (const row of rows.slice(1)) { const out = BLANK(); for (const c of COLUMNS) if (map[c] !== undefined) out[c] = row[map[c]] ?? ''; all.push(out); }
      return;
    }
    rows.forEach((row, i) => { const at = all[r0 + i] ?? (all.push(BLANK()), all.at(-1)); row.forEach((v, j) => { const c = COLUMNS[c0 + j]; if (c) at[c] = v; }); });
  });
  const added = companies().length - count;
  if (!wrong) toast(`Pasted ${plural(heading ? rows.length - 1 : rows.length, 'row')}${added > 0 ? `, ${added} new ${added === 1 ? 'company' : 'companies'}` : ''}.`, { actions: [['Undo', undo]] });
  focusCell(r0, c0);
}

function rowEl(row, r, isNew) {
  const at = row.at, wrong = at ? problemsOn(at.id).find((p) => /^ownership-sum|^unlabeled/.test(p.code)) : null;
  const about = (c) => (c === 'pct' && wrong ? { class: wrong.error ? 'off' : 'odd', title: wrong.message } : {});
  return h('tr', { key: isNew ? 'new' : `r:${at.id}:${at.owner ?? ''}`, class: isNew ? 'new' : S.sel.some((s) => s.id === at.id) ? 'on' : at.first ? null : 'more' },
    COLUMNS.map((c, i) => h(`td.${c}`, about(c), h('input', { type: 'text', key: `${isNew ? 'new' : `${at.id}:${at.owner}`}:${c}`, value: row[c], 'data-shown': row[c], 'data-r': r, 'data-c': i, autocomplete: 'off', spellcheck: 'false',
      list: { owner: 'companyNames', role: 'roleNames', country: 'countries' }[c], placeholder: isNew && !i ? 'Add or paste rows…' : null, inputmode: c === 'pct' ? 'decimal' : null,
      'aria-label': `${COLUMN_TITLES[c]}, row ${r + 1}`, onkeydown: key, onpaste: paste, onblur: (e) => save(e.target),
      onclick: (e) => { if (arrived === e.target && e.target.selectionStart === e.target.selectionEnd) e.target.select(); arrived = null; }, // the first click takes the whole cell
      onfocus: (e) => { const el = e.target; el.select(); arrived = el; if (at && last !== at.id) { last = at.id; select({ type: 'node', id: at.id }); if (!view.fitted) reveal('node', at.id); } } }))),
    h('td.act', isNew ? null : iconButton('close', ownersOf(at.id).length > 1 ? 'Remove this owner' : `Delete ${row.name}`, () => {
      if (ownersOf(at.id).length > 1) commit({ remove_holdings: [{ parent: at.owner, child: at.id }] }); else { select({ type: 'node', id: at.id }); removeSelected(); }
    }, { tabindex: -1 })));
}

function draw() {
  if (S.tab !== 'table' || !S.model) return;
  const rows = rowsOf(S.model);
  render($('companyNames'), companies().map((e) => h('option', { key: e.id, value: e.name })));
  render($('pane-table'), h('div.grid', { key: 'grid' }, h('table', h('thead', h('tr', COLUMNS.map((c) => h(`th.${c}`, { scope: 'col' }, COLUMN_TITLES[c])), h('th.act', h('span.sr', 'Remove')))),
      h('tbody', rows.map((r, i) => rowEl(r, i, false)), rowEl(draft, rows.length, true)))),
    h('div.foot', { key: 'copy' }, h('span', `${plural(companies().length, 'company', 'companies')}, ${plural(S.model.holdings?.length ?? 0, 'shareholding')}`), h('button.quiet', { type: 'button', onclick: copyAll }, icon('copy'), 'Copy the table')));
}
async function copyAll() {
  const rows = [COLUMNS.map((c) => COLUMN_TITLES[c]), ...rowsOf(S.model).map((r) => COLUMNS.map((c) => r[c]))].map((r) => r.join('\t')).join('\n');
  try { await navigator.clipboard.writeText(rows); toast('Copied. Paste it into Excel.'); } catch { toast('The browser did not allow copying.', { kind: 'warn' }); }
}
export function mount() {
  $('roleNames').append(...ROLE_NAMES.map((r) => h('option', { value: r })));
  on('open', () => { draft = BLANK(); });
  on('doc', draw); on('tab', draw);
  on('select', () => { last = S.sel.length === 1 && company(S.sel[0].id) ? S.sel[0].id : null; draw(); });
}
