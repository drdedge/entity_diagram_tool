// The Details panel: a form for whatever is selected, or for the chart itself. Every
// field saves when it is left or Enter is pressed; there is no Apply.
import { S, on, emit, select, onlySelected, selectedCompanies, company, companies, nameOf, ownersOf, ownedBy, holding, groups, perimeters, edgeId } from './state.mjs';
import { $, h, render, icon, iconButton, toast, plural } from './dom.mjs';
import { post, toBase64 } from './api.mjs';
import { commit, undo } from './edits.mjs';
import * as act from './actions.mjs';
import { newSubsidiary } from './inline.mjs';
import { reveal } from './canvas.mjs';
import { finder } from './finder.mjs';
import { compareThis } from './export.mjs';
import { ROLES, KINDS, COUNTRIES, roleOf, roleSwatch, parsePct, longDate } from './words.mjs';
import { countryCode } from './rows.mjs';

/* ---------------------------------------------------------------- fields -- */
/** One text field. `save(text)` runs on leaving it or Enter, only if it changed; it may
 * return a message to show instead of saving. */
export function text(key, value, save, { multiline, ...attrs } = {}) {
  const shown = value === undefined || value === null ? '' : String(value);
  const done = (e) => {
    const el = e.target, typed = el.value.trim();
    if (typed === el.dataset.shown) { el.classList.remove('bad'); return; }
    const was = el.dataset.shown;
    el.dataset.shown = typed; // what is typed is now the value, so the re-render may tidy it
    const bad = save(typed, el);
    if (typeof bad === 'string') el.dataset.shown = was;
    el.classList.toggle('bad', typeof bad === 'string');
    if (typeof bad === 'string') { toast(bad, { kind: 'warn' }); if (e.type === 'blur') el.value = el.dataset.shown; }
  };
  return h(multiline ? 'textarea' : 'input', { type: multiline ? null : 'text', key, value: shown, 'data-shown': shown, autocomplete: 'off', rows: multiline ? 2 : null, ...attrs,
    onblur: done,
    onkeydown: (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); done(e); } else if (e.key === 'Escape') { e.target.value = e.target.dataset.shown; e.target.blur(); }
    } });
}
const field = (label, input, hint) => h('label.field', { key: `f:${input.dataset?.key ?? label}` }, h('span', label), input, hint ? h('small', hint) : null);
const pick = (key, value, options, save, attrs = {}) => h('select', { key, value: value ?? '', onchange: (e) => save(e.target.value), ...attrs }, options.map(([v, l]) => h('option', { value: v }, l)));
const tick = (key, label, checked, save, hint) => h('label.tick', { key }, h('input', { type: 'checkbox', checked, onchange: (e) => save(e.target.checked) }), h('span', label, hint ? h('small', hint) : null));
const pills = (key, label, options, value, save) => h('div.pills', { key, role: 'radiogroup', 'aria-label': label }, options.map(([v, l, sw]) =>
  h('button', { type: 'button', role: 'radio', 'aria-checked': String(value === v), onclick: () => save(v) }, sw ? h('i.swatch', { style: `background:${sw[0]};border-color:${sw[1]}` }) : null, l)));
const share = (key, x, save) => h('span.pct', { key }, text(`${key}:pct`, x.pct ?? '', (t) => { const n = parsePct(t); if (n === undefined) return 'Enter a number from 0 to 100.'; save(n); return null; }, { inputmode: 'decimal', 'aria-label': `Share held by ${nameOf(x.parent)} in ${nameOf(x.child)}, %` }), '%');
const link = (id) => h('button.link', { type: 'button', onclick: () => { select({ type: 'node', id }); reveal('node', id); } }, nameOf(id));
const head = (kind, name) => h('div.pane-head', h('small', kind), h('h2', name));

/* --------------------------------------------------------------- company -- */
function companyForm(id) {
  const e = company(id), k = (f) => `${id}:${f}`, owners = ownersOf(id), owned = ownedBy(id);
  const sum = Math.round(owners.reduce((a, x) => a + (x.pct ?? 0), 0) * 1e4) / 1e4;
  const set = (f, v) => { act.setCompany(id, { [f]: v === '' ? null : v }); return null; };
  const call = (S.model.callouts ?? []).find((c) => c.target === id);
  const sets = [...groups().map((g) => ['group', g]), ...perimeters().map((g) => ['overlay', g])];
  return [head('Company', e.name),
    field('Name', text(k('name'), e.name, (t) => (t ? set('name', t) : 'A company needs a name.'), { 'data-field': 'name' })),
    h('div.two', field('Country', text(k('country'), e.jurisdiction, (t) => set('jurisdiction', countryCode(t)), { list: 'countries', placeholder: 'e.g. LU' })),
      field('Type', pick(k('kind'), e.kind === 'entity' ? '' : e.kind, KINDS, (v) => set('kind', v)))),
    h('div.field', { key: k('role') }, h('span', 'Role'), pills(k('roles'), 'Role', ROLES.map(([v, l]) => [v, l, v ? roleSwatch(v, S.theme) : null]), roleOf(e), (v) => act.setRole([id], v))),

    h('h3', 'Owned by', owners.length > 1 ? h(`span.sum${sum === 100 ? '' : '.off'}`, `${sum}%`) : null),
    h('ul.holders', owners.map((x) => h('li', { key: `own:${edgeId(x.parent, id)}` }, link(x.parent), share(`share:${edgeId(x.parent, id)}`, x, (n) => act.setShare(x.parent, id, n)),
      iconButton('close', `Remove ${nameOf(x.parent)} as an owner`, () => commit({ remove_holdings: [{ parent: x.parent, child: id }] }))))),
    finder(k('add-owner'), owners.length ? '+ Add another owner' : '+ Add an owner', { fresh: true, may: (x) => act.canOwn(x, id) && !owners.some((o) => o.parent === x),
      choose: (hit, name) => { act.addOwner(id, hit ? { owner: hit } : { name }); if (!hit) toast(`Added ${name} as a new company.`, { actions: [['Undo', undo]] }); },
      refuse: (name) => (owners.some((o) => nameOf(o.parent) === name) ? `${name} is already an owner.` : `${name} cannot own ${e.name}, because it is owned by it.`) }),
    owners.length > 1 && sum !== 100 ? h('button.small', { type: 'button', onclick: () => act.splitEqually(id) }, 'Split equally') : null,

    h('h3', 'Owns'),
    h('ul.holders', owned.map((x) => h('li', { key: `sub:${edgeId(id, x.child)}` }, link(x.child), share(`share:${edgeId(id, x.child)}`, x, (n) => act.setShare(id, x.child, n))))),
    h('button.small', { type: 'button', key: k('add-sub'), onclick: () => newSubsidiary(id) }, icon('plus'), 'Add a subsidiary'),

    h('h3', 'Notes at the foot of the slide'),
    act.notesOf(id).map((f) => h('div.note', { key: `note:${id}:${f.id}` }, h('sup', String(f.id)), text(`note:${id}:${f.id}:t`, f.text, (t) => { act.setNote(id, f.id, t); return null; }, { multiline: true, 'aria-label': `Note ${f.id}` }),
      iconButton('close', `Remove note ${f.id}`, () => act.setNote(id, f.id, '')))),
    text(k('add-note'), '', (t, el) => { if (t) { el.value = ''; act.setNote(id, null, t); } return null; }, { placeholder: '+ Add a note', 'aria-label': 'Add a note' }),
    field('Callout beside the card', text(k('callout'), call?.text, (t) => { act.setCallout(id, { text: t }); return null; }, { multiline: true, placeholder: 'e.g. To be sold in Q3' })),
    call ? pills(k('callout-side'), 'Callout side', [['auto', 'Either side'], ['left', 'Left'], ['right', 'Right']], call.side ?? 'auto', (v) => act.setCallout(id, { side: v === 'auto' ? null : v })) : null,

    h('h3', 'Group boxes and outlines'),
    sets.map(([type, g]) => tick(`in:${type}:${g.id}:${id}`, g.label, g.members.includes(id), () => act.toggleMember(type, g.id, id))),
    h('div.row', { key: k('new-sets') }, h('button.small', { type: 'button', onclick: () => { act.createOutline('group', [id]); emit('show', { tab: 'details', field: 'label' }); } }, icon('plus'), 'Group box'),
      h('button.small', { type: 'button', onclick: () => { act.createOutline('overlay', [id]); emit('show', { tab: 'details', field: 'label' }); } }, icon('plus'), 'Guarantor outline')),

    h('details', { key: k('more') }, h('summary', 'Advanced'),
      tick(k('external'), 'Outside the group', !!e.external, (v) => act.setCompany(id, { external: v || null }), 'Drawn to the side with a dashed border, like a JV partner'),
      field('Short name', text(k('short'), e.short, (t) => set('short', t)), 'Used only if the full name does not fit'),
      field('Rest is held by', text(k('other_holders'), e.other_holders, (t) => set('other_holders', t), { placeholder: 'e.g. 25% held by minorities' }), 'When the owners shown do not add up to 100% on purpose'),
      tick(k('wide'), 'Wider card', !!e.wide, (v) => act.setCompany(id, { wide: v || null })),
      field('Level from the top', text(k('rank_hint'), e.rank_hint, (t) => { if (t && !/^\d+$/.test(t)) return 'Enter a whole number, or leave it empty.'; act.setCompany(id, { rank_hint: t ? Number(t) : null }); return null; }, { inputmode: 'numeric', placeholder: 'Automatic' })),
      act.isMoved(id) ? h('button.small', { type: 'button', onclick: () => act.resetPosition([id]) }, 'Reset position') : null)];
}
function manyForm(ids) {
  const roles = new Set(ids.map((x) => roleOf(company(x))));
  const all = (g) => ids.every((x) => g.members.includes(x));
  const set = (type, g, on) => { const members = on ? [...new Set([...g.members, ...ids])] : g.members.filter((m) => !ids.includes(m));
    if (members.length) act.setOutline(type, g.id, { members }); else commit({ [type === 'group' ? 'remove_groups' : 'remove_overlays']: [g.id] }); };
  return [head('Selected', plural(ids.length, 'company', 'companies')),
    h('div.field', { key: 'many:role' }, h('span', 'Role for all'), pills('many:roles', 'Role', ROLES.map(([v, l]) => [v, l, v ? roleSwatch(v, S.theme) : null]), roles.size === 1 ? [...roles][0] : null, (v) => act.setRole(ids, v))),
    field('Country for all', text(`many:country:${ids.join()}`, '', (t) => { if (t) commit({ entities: ids.map((id) => ({ id, jurisdiction: countryCode(t) })) }); return null; }, { list: 'countries' })),
    field('Move all under', finder(`many:owner:${ids.join()}`, 'Choose an owner', { may: (x) => ids.every((c) => act.canOwn(x, c)), choose: (hit) => act.reparent(ids, hit), refuse: (name) => `${name} cannot own all of these.` })),
    h('h3', 'Group boxes and outlines'),
    [...groups().map((g) => ['group', g]), ...perimeters().map((g) => ['overlay', g])].map(([type, g]) => tick(`many:${type}:${g.id}`, g.label, all(g), (on) => set(type, g, on))),
    h('div.row', h('button.small', { type: 'button', onclick: () => act.createOutline('group', ids) }, icon('plus'), 'Group box'), h('button.small', { type: 'button', onclick: () => act.createOutline('overlay', ids) }, icon('plus'), 'Guarantor outline')),
    h('ul.holders', ids.map((id) => h('li', { key: `many:${id}` }, link(id))))];
}

/* -------------------------------------------------------- ownership line -- */
function lineForm(id) {
  const x = holding(id), k = (f) => `${id}:${f}`, line = act.lineOf(id);
  const set = (fields) => { commit({ holdings: [{ parent: x.parent, child: x.child, ...fields }] }); return null; };
  return [head('Ownership', `${nameOf(x.parent)} → ${nameOf(x.child)}`),
    h('div.two', field('Share, %', text(k('pct'), x.pct, (t) => { const n = parsePct(t); if (n === undefined) return 'Enter a number from 0 to 100.'; act.setShare(x.parent, x.child, n); return null; }, { inputmode: 'decimal' })),
      field('Voting, %', text(k('voting'), x.voting_pct, (t) => { const n = parsePct(t); if (n === undefined) return 'Enter a number from 0 to 100.'; if (n !== null && !S.model.diagram.dual_pct) commit({ diagram: { dual_pct: true } }); return set({ voting_pct: n }); }, { inputmode: 'decimal', placeholder: 'Same' }))),
    field('Owner', pick(k('owner'), x.parent, companies().filter((e) => e.id === x.parent || (act.canOwn(e.id, x.child) && !ownersOf(x.child).some((o) => o.parent === e.id))).map((e) => [e.id, e.name]),
      (v) => { if (act.reparent([x.child], v, x.parent)) select({ type: 'edge', id: edgeId(v, x.child) }); })),
    field('Text instead of the %', text(k('label'), x.label, (t) => set({ label: t || null }), { placeholder: 'e.g. GP interest' })),
    h('div.field', { key: k('style') }, h('span', 'Line'), pills(k('styles'), 'Line', [['solid', 'Solid'], ['dashed', 'Dashed'], ['dotted', 'Dotted']], x.style ?? 'solid', (v) => set({ style: v === 'solid' ? null : v }))),
    line ? h('div.field', { key: k('shift') }, h('span', 'Line position'), h('div.row', h('button.small', { type: 'button', onclick: () => act.shiftLine(line, -1) }, icon('up'), 'Higher'), h('button.small', { type: 'button', onclick: () => act.shiftLine(line, 1) }, icon('down'), 'Lower'),
      line.shift ? h('button.small', { type: 'button', onclick: () => act.shiftLine(line, null) }, 'Reset') : null)) : null,
    h('div.row', h('button.small', { type: 'button', onclick: () => select({ type: 'node', id: x.parent }) }, 'Go to owner'), h('button.small', { type: 'button', onclick: () => select({ type: 'node', id: x.child }) }, 'Go to subsidiary')),
    h('button.small.danger', { type: 'button', onclick: act.removeSelected }, icon('trash'), 'Remove this ownership')];
}

/* ----------------------------------------------------- group, perimeter -- */
const SPACING = [[1, 'Comfortable'], [0.6, 'Compact'], [0.25, 'Dense']];
const spacingOf = (v) => (v === undefined ? null : typeof v === 'number' ? v : { comfortable: 1, compact: 0.6, dense: 0.25 }[v]);
function outlineForm(type, id) {
  const g = (type === 'group' ? groups() : perimeters()).find((x) => x.id === id), k = (f) => `${type}:${id}:${f}`;
  const set = (fields) => { act.setOutline(type, id, fields); return null; };
  const device = g.device ?? 'box';
  const styles = Object.entries(S.theme?.colour?.overlay ?? {});
  const obligors = type === 'overlay' ? companies().filter((e) => ['Borrower', 'Issuer', 'Guarantor'].includes(roleOf(e)) && !g.members.includes(e.id)) : [];
  return [head(type === 'group' ? 'Group box' : 'Outline', g.label),
    field('Name', text(k('label'), g.label, (t) => (t ? set({ label: t }) : 'It needs a name.'))),
    type === 'group' ? [
      h('div.field', { key: k('device') }, h('span', 'Shown as'), pills(k('devices'), 'Shown as', [['box', 'Box'], ['brace', 'Side bracket'], ['rule', 'Dividing line']], device, (v) => set({ device: v === 'box' ? null : v, ...(v !== 'brace' && g.side ? { side: null } : {}) }))),
      device === 'brace' ? h('div.field', { key: k('side') }, h('span', 'Side'), pills(k('sides'), 'Side', [['left', 'Left'], ['right', 'Right']], g.side ?? 'right', (v) => set({ side: v }))) : null,
      field('Inside', pick(k('parent'), g.parent, [['', 'Nothing — stands alone'], ...groups().filter((x) => x.id !== id && x.parent !== id).map((x) => [x.id, x.label])], (v) => set({ parent: v || null }))),
      h('div.field', { key: k('density') }, h('span', 'Spacing inside'), pills(k('densities'), 'Spacing inside', [[null, 'Same as chart'], ...SPACING], spacingOf(g.density), (v) => set({ density: v }))),
    ] : styles.length > 1 ? h('div.field', { key: k('style') }, h('span', 'Colour'), pills(k('styles'), 'Colour', styles.map(([v, s]) => [v, { 'dashed-green': 'Green', 'dashed-accent': 'Blue' }[v] ?? v.replace(/-/g, ' '), ['transparent', s.stroke]]), g.style ?? 'dashed-accent', (v) => set({ style: v }))) : null,
    h('h3', 'Companies', h('span.sum', String(g.members.length))),
    h('ul.holders', g.members.filter(company).map((m) => h('li', { key: k(m) }, link(m), iconButton('close', `Take ${nameOf(m)} out`, () => act.toggleMember(type, id, m))))),
    finder(k('add'), '+ Add a company', { may: (x) => !g.members.includes(x), choose: (hit) => act.toggleMember(type, id, hit), refuse: (name) => `${name} is already in it.` }),
    obligors.length ? h('button.small', { type: 'button', onclick: () => set({ members: [...g.members, ...obligors.map((e) => e.id)] }) }, icon('plus'), obligors.length > 1 ? `Add the ${obligors.length} other borrowers and guarantors` : `Add ${obligors[0].name}`) : null,
    h('button.small.danger', { type: 'button', onclick: act.removeSelected }, icon('trash'), type === 'group' ? 'Remove this group box' : 'Remove this outline')];
}

/* ----------------------------------------------------------------- chart -- */
async function useTemplate(file) {
  toast('Reading the template…');
  const r = await post('/api/template', { name: file.name, data: await toBase64(file) });
  if (!r.ok) { toast(`That template could not be used. ${r.reason}`, { kind: 'error' }); return; }
  if (!S.boot.themes.includes(r.theme)) S.boot.themes.push(r.theme);
  if (await commit({ diagram: { theme: r.theme, target: { template: r.template } } })) toast('Your template’s colours and fonts are now used here and in the PowerPoint download.');
}
const themeName = (t) => { const n = t.split('@')[0]; return n === 'house-default' ? 'Standard' : n.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()); };
function chartForm() {
  const d = S.model.diagram, set = (fields) => { commit({ diagram: fields }); return null; };
  const upload = h('input', { type: 'file', accept: '.potx,.pptx', hidden: true, key: 'chart:file', onchange: (e) => { if (e.target.files[0]) useTemplate(e.target.files[0]); e.target.value = ''; } });
  const widths = S.theme?.box?.width_ladder ?? [], size = S.model.layout_hint?.box_width;
  const theme = d.theme ?? 'house-default@1.0';
  return [head('Chart', d.title), h('p.hint', 'Select a company, a line or a box to edit it.'),
    field('Title', text('chart:title', d.title, (t) => (t ? set({ title: t }) : 'The chart needs a title.'), { multiline: true })),
    field('As at', h('input', { type: 'date', key: 'chart:as_at', value: d.as_at ?? '', 'data-shown': d.as_at ?? '', onchange: (e) => set({ as_at: e.target.value || null }) }), d.as_at ? `Shown as ${longDate(d.as_at)}` : 'No date is shown'),
    field('Source line', text('chart:source', d.source, (t) => set({ source: t || null }), { multiline: true, placeholder: 'e.g. Company information' })),
    h('h3', 'Look'),
    h('div.field', { key: 'chart:spacing' }, h('span', 'Spacing'), pills('chart:spacings', 'Spacing', SPACING, spacingOf(d.density) ?? 1, (v) => set({ density: v === 1 ? null : v }))),
    h('div.field', { key: 'chart:labels' }, h('span', '100% labels'), pills('chart:label', '100% labels', [['show', 'Show'], ['grey-100', 'Grey'], ['suppress-100', 'Hide']], d.label_policy ?? 'grey-100', (v) => set({ label_policy: v }))),
    h('div.field', { key: 'chart:pos' }, h('span', 'Show the % '), pills('chart:pctpos', 'Show the %', [['line', 'On the line'], ['box', 'In the card']], d.pct_position ?? 'line', (v) => set({ pct_position: v === 'line' ? null : v }))),
    h('div.two', field('Max per row', text('chart:max', d.comb_max, (t) => { if (t && !(Number.isInteger(+t) && +t >= 2)) return 'Enter a whole number, 2 or more.'; return set({ comb_max: t ? Number(t) : null }); }, { inputmode: 'numeric', placeholder: '6' })),
      widths.length > 1 ? field('Card width', pick('chart:width', size ?? '', [['', 'Automatic'], ...widths.map((w, i) => [w, i === 0 ? 'Narrowest' : i === widths.length - 1 ? 'Widest' : `Size ${i + 1} of ${widths.length}`])], (v) => commit({ layout_hint: { box_width: v ? Number(v) : null, model_hash: null } }))) : null),
    tick('chart:dual', 'Show voting % beside the share', !!d.dual_pct, (v) => set({ dual_pct: v || null })),
    h('h3', 'Versions'),
    h('button.small', { type: 'button', key: 'chart:compare', onclick: compareThis }, icon('compare'), 'Show what changed…'),
    h('h3', 'Your firm’s template'),
    S.boot.themes.length > 1 ? field('Colours and fonts', pick('chart:theme', theme, S.boot.themes.map((t) => [t, themeName(t)]), (v) => {
      const own = S.boot.templates.find((t) => t === `${v.split('@')[0]}.potx`);
      set({ theme: v, target: { template: own ?? null } });
    })) : h('p.hint', 'Colours, fonts and slide layout are read from it.'),
    h('button.small', { type: 'button', key: 'chart:upload', onclick: () => $('pane-details').querySelector('[data-key="chart:file"]').click() }, icon('upload'), 'Use a PowerPoint template…'), upload];
}

/* ------------------------------------------------------------------ wiring -- */
function draw() {
  if (!S.model || S.tab !== 'details') return;
  const node = onlySelected('node'), edge = onlySelected('edge'), group = onlySelected('group'), ring = onlySelected('overlay'), many = selectedCompanies();
  render($('pane-details'), node && company(node) ? companyForm(node) : edge && holding(edge) ? lineForm(edge) : group && groups().some((g) => g.id === group) ? outlineForm('group', group)
    : ring && perimeters().some((g) => g.id === ring) ? outlineForm('overlay', ring) : many.length > 1 ? manyForm(many)
      : S.sel.length ? [head('Selected', plural(S.sel.length, 'item')), h('button.small.danger', { type: 'button', onclick: act.removeSelected }, icon('trash'), 'Delete them')] : chartForm());
}
/** Save whatever is half typed in the panel. The table keeps its place when the selection
 * changes, because moving between its rows is what changes it. */
export const flush = (why) => { const a = document.activeElement; if (a?.closest?.(why === 'select' ? '#pane-details' : '#panel') && a.dataset.shown !== undefined) a.blur(); };
const ALIAS = { as_at: 'chart:as_at', source: 'chart:source', notes: 'chart:source' };

export function mount() {
  $('countries').append(...COUNTRIES.map(([c, n]) => h('option', { value: c }, n)));
  on('leaving', flush);
  on('doc', draw); on('select', draw); on('tab', draw); on('theme', draw);
  let was;
  on('select', () => { const now = JSON.stringify(S.sel); if (now !== was) $('pane-details').scrollTop = 0; was = now; });
  on('show', ({ tab, field: f }) => {
    if (tab !== 'details' || !f) return;
    const el = $('pane-details').querySelector(`[data-key="${CSS.escape(ALIAS[f] ?? '')}"]`) ?? $('pane-details').querySelector(`input[data-key$=":${f}"], textarea[data-key$=":${f}"]`);
    if (!el) return;
    el.closest('details')?.setAttribute('open', '');
    el.focus(); el.select?.();
  });
}
