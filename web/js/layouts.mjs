// The Design panel: how the chart looks, then other arrangements of it, each drawn by the
// engine. Looking is free: nothing is saved until one is chosen, and leaving stops the search.
import { renderSVG } from '/engine/render/svg.mjs';
import { S, on, companies, ownedBy } from './state.mjs';
import { $, h, render, parseSVG, icon, toast } from './dom.mjs';
import { post, toBase64 } from './api.mjs';
import { commit, settled } from './edits.mjs';
import { text, field, pick, pills, tick, more, SPACING, spacingOf } from './details.mjs';
import { problems } from './checks.mjs';
import { makeItFit } from './fit.mjs';
import { PAGES } from './words.mjs';

const FIELDS = ['row_target', 'box_width', 'rank_gap', 'sib_gap', 'comb_row_gap', 'external_gap'];
const CFG = { rowTarget: 'row_target', boxWidth: 'box_width', rankGap: 'rank_gap', sibGap: 'sib_gap', combRowGap: 'comb_row_gap', externalGap: 'external_gap' };
const MAX = 3; // with the one in use, four to choose from
let run = 0, found = [], looking = false, forRev = null;

/** Where every card is on the slide, and which row it is in. */
function look(geo) {
  const t = geo.canvas.transform ?? { scale: 1, dx: 0, dy: 0 }, rows = [...new Set(geo.nodes.map((n) => Math.round(n.y)))].sort((a, b) => a - b);
  return geo.nodes.map((n) => ({ id: n.id, row: rows.indexOf(Math.round(n.y)), x: t.dx + n.x * t.scale, y: t.dy + n.y * t.scale, w: n.w * t.scale }));
}
/** Too close to be worth offering as a choice: same rows, and no card far from its twin. */
const alike = (a, b) => a.length === b.length && a.every((m, i) => m.id === b[i].id && m.row === b[i].row && ['x', 'y', 'w'].every((k) => Math.abs(m[k] - b[i][k]) < 44));

function ideas() {
  const top = (S.geometry.diagnostics?.search?.top ?? []).map((c) => Object.fromEntries(Object.entries(CFG).filter(([k]) => c.cfg?.[k] !== undefined).map(([k, v]) => [v, c.cfg[k]])));
  const widths = S.theme?.box?.width_ladder ?? [], wide = widths.at(-1), narrow = widths[0];
  const rows = [1, 2, 3].map((n) => ({ row_target: n }));
  return [...rows, ...(narrow ? [{ box_width: narrow }, { box_width: wide }, { row_target: 2, box_width: narrow }] : []), { rank_gap: 60, sib_gap: 28 }, { rank_gap: 32, sib_gap: 12 }, ...top.slice(1)];
}
const shape = (geo) => {
  const rows = new Map();
  for (const c of look(geo)) rows.set(c.row, (rows.get(c.row) ?? 0) + 1);
  return { rows: rows.size, across: Math.max(...rows.values()), card: look(geo)[0].w };
};
/** How a layout differs from the one in use, in a few words. */
function wordsFor(geo) {
  const a = shape(S.geometry), b = shape(geo);
  if (b.rows !== a.rows) return `${b.rows > a.rows ? 'Taller' : 'Flatter'}: ${b.rows} rows, up to ${b.across} across`;
  if (b.across !== a.across) return `${b.across > a.across ? 'Wider' : 'Narrower'}: up to ${b.across} across`;
  if (Math.abs(b.card - a.card) > 5) return b.card > a.card ? 'Larger cards' : 'Smaller cards';
  return 'Different spacing';
}

/** Columns have one layout, and a chart of hundreds would take too long to try. */
const choosable = () => S.geometry && S.geometry.diagnostics?.arrangement !== 'columns' && S.geometry.nodes.length <= 150;

async function search() {
  const me = ++run;
  if (!choosable()) { found = []; looking = false; draw(); return; }
  found = []; looking = true; forRev = S.doc?.rev;
  draw();
  if (!await settled() || me !== run || !S.geometry) { if (me === run) stop(); return; }
  forRev = S.doc.rev;
  const seen = [look(S.geometry)], errors = (p) => [...(p.findings ?? []), ...(p.assertions ?? [])].filter((f) => (f.severity ?? 'error') === 'error').length;
  const now = errors(S.payload);
  for (const hint of ideas()) {
    const r = await post('/api/preview', { path: S.doc.path, layout_hint: hint });
    if (me !== run) return;
    if (!r.ok || !r.geometry || errors(r.payload) > now) continue;
    const l = look(r.geometry);
    // Two that would carry the same words are the same choice to a reader.
    if (seen.some((s) => alike(s, l)) || found.some((f) => wordsFor(f.geometry) === wordsFor(r.geometry))) continue;
    seen.push(l);
    found.push({ hint, geometry: r.geometry });
    draw();
    if (found.length >= MAX) break;
  }
  looking = false;
  draw();
}
const stop = () => { run++; looking = false; };

const thumb = (geo) => { const s = parseSVG(renderSVG(geo)); s.removeAttribute('width'); s.removeAttribute('height'); return h('div.thumb', s); };
const thumbs = new WeakMap();
const picture = (geo) => { if (!thumbs.has(geo)) thumbs.set(geo, thumb(geo)); return thumbs.get(geo).cloneNode(true); };

/* -------------------------------------------------------------- settings -- */
async function useTemplate(file) {
  toast('Reading the template…');
  const r = await post('/api/template', { name: file.name, data: await toBase64(file) });
  if (!r.ok) { toast(`That template could not be used. ${r.reason}`, { kind: 'error' }); return; }
  if (!S.boot.themes.includes(r.theme)) S.boot.themes.push(r.theme);
  if (await commit({ diagram: { theme: r.theme, target: { template: r.template } } })) toast('Your template’s colours and fonts are now used here and in the PowerPoint download.');
}
const themeName = (t) => { const n = t.split('@')[0]; return n === 'house-default' ? 'Standard' : n.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()); };
const LABELS = [['show', 'Show'], ['grey-100', 'Grey'], ['suppress-100', 'Hide']];
function settings() {
  const d = S.model.diagram, set = (fields) => { commit({ diagram: fields }); return null; };
  const widths = S.theme?.box?.width_ladder ?? [], size = S.model.layout_hint?.box_width, label = d.label_policy ?? 'grey-100', inCard = d.pct_position === 'box';
  const upload = h('input', { type: 'file', accept: '.potx,.pptx', hidden: true, key: 'chart:file', onchange: (e) => { if (e.target.files[0]) useTemplate(e.target.files[0]); e.target.value = ''; } });
  const grouped = S.model.collapse?.length, full = problems().some((p) => p.code === 'too-dense');
  return [h('div.two', field('Page', pick('chart:page', d.page ?? 'slide', PAGES, (v) => set({ page: v === 'slide' ? null : v }))),
    field('Arrangement', pick('chart:arrangement', d.arrangement ?? 'auto', [['auto', 'Automatic'], ['tree', 'Tree'], ['columns', 'Columns']], (v) => set({ arrangement: v === 'auto' ? null : v })))),
    full || grouped || companies().length > 40 ? h('div.row', { key: 'chart:fit' }, full || companies().length > 40 ? h(`button.small${full ? '.primary' : ''}`, { type: 'button', onclick: makeItFit }, 'Make it fit…') : null,
      grouped ? h('button.small', { type: 'button', onclick: () => commit({ collapse: null }) }, 'Show every company') : null) : null,
    pills('chart:spacing', 'Spacing', SPACING, spacingOf(d.density) ?? 1, (v) => set({ density: v === 1 ? null : v })),
    S.boot.themes.length > 1 ? field('Colours and fonts', pick('chart:theme', d.theme ?? 'house-default@1.0', S.boot.themes.map((t) => [t, themeName(t)]), (v) => {
      const own = S.boot.templates.find((t) => t === `${v.split('@')[0]}.potx`);
      set({ theme: v, target: { template: own ?? null } });
    })) : null,
    h('button.small', { type: 'button', key: 'chart:upload', onclick: () => $('pane-layouts').querySelector('[data-key="chart:file"]').click() }, icon('upload'), 'Use my PowerPoint template…'), upload,
    more('chart:more', 'Percentages, numbers and card size', [
      [label !== 'grey-100' && `100% labels: ${LABELS.find(([v]) => v === label)?.[1].toLowerCase()}`, pills('chart:labels', '100% labels', LABELS, label, (v) => set({ label_policy: v }))],
      [inCard && '% in the card', pills('chart:pos', 'Show the %', [['line', 'On the line'], ['box', 'In the card']], inCard ? 'box' : 'line', (v) => set({ pct_position: v === 'line' ? null : v }))],
      [d.dual_pct && 'voting %', tick('chart:dual', 'Show voting % beside the share', !!d.dual_pct, (v) => set({ dual_pct: v || null }))],
      [d.effective && 'effective shares', field('Effective share, through every chain, held by', pick('chart:effective', d.effective ?? '', [['', 'Not shown'], ...companies().filter((e) => ownedBy(e.id).length).map((e) => [e.id, e.name])], (v) => set({ effective: v || null })))],
      [d.show_numbers && 'registration numbers', tick('chart:numbers', 'Show registration numbers', !!d.show_numbers, (v) => set({ show_numbers: v || null }))],
      [[d.comb_max && `${d.comb_max} per row`, size && 'card width set'].filter(Boolean).join(', '), h('div.two', field('Most cards in a row', text('chart:max', d.comb_max, (t) => { if (t && !(Number.isInteger(+t) && +t >= 2)) return 'Enter a whole number, 2 or more.'; return set({ comb_max: t ? Number(t) : null }); }, { inputmode: 'numeric', placeholder: '6' })),
        widths.length > 1 ? field('Card width', pick('chart:width', size ?? '', [['', 'Automatic'], ...widths.map((w, i) => [w, i === 0 ? 'Narrowest' : i === widths.length - 1 ? 'Widest' : `Size ${i + 1} of ${widths.length}`])], (v) => commit({ layout_hint: { box_width: v ? Number(v) : null, model_hash: null } }))) : null)]])];
}

/* ----------------------------------------------------------------- panel -- */
function draw() {
  if (S.tab !== 'layouts' || !S.model) return;
  const hint = S.model.layout_hint, chosen = hint && FIELDS.some((f) => hint[f] !== undefined);
  render($('pane-layouts'), settings(), choosable() ? [h('h3', 'Layout'),
    chosen ? h('button.small', { type: 'button', key: 'auto', onclick: () => commit({ layout_hint: null }) }, 'Go back to the automatic layout') : null,
    h('ul.layouts', h('li', { key: 'now' }, h('div.layout.now', picture(S.geometry), h('span', icon('check'), 'In use now'))),
      found.map((f) => h('li', { key: JSON.stringify(f.hint) }, h('button.layout', { type: 'button', onclick: () => {
        stop();
        commit({ layout_hint: { ...Object.fromEntries(FIELDS.map((k) => [k, null])), model_hash: null, ...f.hint } });
      } }, picture(f.geometry), h('span', wordsFor(f.geometry)))))),
    looking ? h('p.looking', { key: 'busy' }, h('i.spinner'), 'Looking for others…', h('button.link', { type: 'button', onclick: () => { stop(); draw(); } }, 'Stop'))
      : !found.length ? h('p.hint', { key: 'none' }, 'No other layout suits this chart.') : null] : null);
}
export function mount() {
  on('tab', () => { if (S.tab === 'layouts' && S.doc) { if (forRev !== S.doc.rev || !found.length) search(); else draw(); } else stop(); });
  on('doc', (e) => { if (S.tab === 'layouts' && !e?.optimistic && S.doc && forRev !== S.doc.rev) search(); else draw(); });
  on('theme', draw);
  on('open', () => { stop(); found = []; forRev = null; });
}
