// The Layouts panel: other arrangements of the same chart, each drawn by the engine.
// Looking is free: nothing is saved until one is chosen, and leaving stops the search.
import { renderSVG } from '/engine/render/svg.mjs';
import { S, on } from './state.mjs';
import { $, h, render, parseSVG, icon } from './dom.mjs';
import { post } from './api.mjs';
import { commit, settled } from './edits.mjs';

const FIELDS = ['row_target', 'box_width', 'rank_gap', 'sib_gap', 'comb_row_gap', 'external_gap'];
const CFG = { rowTarget: 'row_target', boxWidth: 'box_width', rankGap: 'rank_gap', sibGap: 'sib_gap', combRowGap: 'comb_row_gap', externalGap: 'external_gap' };
const MAX = 6;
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

async function search() {
  const me = ++run;
  found = []; looking = true; forRev = S.doc?.rev;
  draw();
  if (!await settled() || me !== run) return;
  forRev = S.doc.rev;
  const seen = [look(S.geometry)], errors = (p) => [...(p.findings ?? []), ...(p.assertions ?? [])].filter((f) => (f.severity ?? 'error') === 'error').length;
  const now = errors(S.payload);
  for (const hint of ideas()) {
    const r = await post('/api/preview', { path: S.doc.path, layout_hint: hint });
    if (me !== run) return;
    if (!r.ok || !r.geometry || errors(r.payload) > now) continue;
    const l = look(r.geometry);
    if (seen.some((s) => alike(s, l))) continue;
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

function draw() {
  if (S.tab !== 'layouts' || !S.geometry) return;
  const hint = S.model.layout_hint, chosen = hint && FIELDS.some((f) => hint[f] !== undefined);
  render($('pane-layouts'), h('p.hint', 'The same chart, arranged differently. Click one to use it.'),
    chosen ? h('button.small', { type: 'button', key: 'auto', onclick: () => commit({ layout_hint: null }) }, 'Go back to the automatic layout') : null,
    h('ul.layouts', h('li', { key: 'now' }, h('div.layout.now', picture(S.geometry), h('span', icon('check'), 'In use now'))),
      found.map((f) => h('li', { key: JSON.stringify(f.hint) }, h('button.layout', { type: 'button', onclick: () => {
        stop();
        commit({ layout_hint: { ...Object.fromEntries(FIELDS.map((k) => [k, null])), model_hash: null, ...f.hint } });
      } }, picture(f.geometry), h('span', wordsFor(f.geometry)))))),
    looking ? h('p.looking', { key: 'busy' }, h('i.spinner'), 'Looking for other layouts…', h('button.link', { type: 'button', onclick: () => { stop(); draw(); } }, 'Stop'))
      : !found.length ? h('p.hint', { key: 'none' }, 'This is the only arrangement that suits this chart. Spacing and Max per row, under Details, give finer control.') : null);
}
export function mount() {
  on('tab', () => { if (S.tab === 'layouts' && S.doc) { if (forRev !== S.doc.rev || !found.length) search(); else draw(); } else stop(); });
  on('doc', (e) => { if (S.tab === 'layouts' && !e?.optimistic && S.doc && forRev !== S.doc.rev) search(); });
  on('open', () => { stop(); found = []; forRev = null; });
}
