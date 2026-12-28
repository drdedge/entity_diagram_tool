// The Details panel: a form for whatever is selected, or for the chart's own words. Every
// field saves when it is left or Enter is pressed; there is no Apply.
import { S, on, emit, select, onlySelected, selectedCompanies, company, companies, nameOf, ownersOf, ownedBy, holding, groups, perimeters, edgeId, links, linkId, linkOf, cardOf, pickOf, groupingOf } from './state.mjs';
import { $, h, render, icon, iconButton, toast, plural } from './dom.mjs';
import { commit } from './edits.mjs';
import * as act from './actions.mjs';
import { reveal } from './canvas.mjs';
import { finder } from './finder.mjs';
import { compareThis } from './export.mjs';
import { versionsOfThis } from './versions.mjs';
import { factsOf } from './facts.mjs';
import { ROLES, KINDS, STATUSES, LINK_TYPES, LINK_ENDS, COUNTRIES, roleOf, roleWord, roleSwatch, countryName, statusWord, parsePct } from './words.mjs';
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
/** The label stands beside its field, or above it if it is long. */
export const field = (label, input, hint) => h(`label.field${label.length > 22 ? '.tall' : ''}`, { key: `f:${input.dataset?.key ?? label}` }, h('span', label), input, hint ? h('small', hint) : null);
export const pick = (key, value, options, save, attrs = {}) => h('select', { key, value: value ?? '', onchange: (e) => save(e.target.value), ...attrs }, options.map(([v, l]) => h('option', { value: v }, l)));
export const tick = (key, label, checked, save, hint) => h('label.tick', { key }, h('input', { type: 'checkbox', checked, onchange: (e) => save(e.target.checked) }), h('span', label, hint ? h('small', hint) : null));
export const pills = (key, label, options, value, save) => h(`div.field${options.reduce((n, [, l]) => n + l.length + 3, 0) > 34 ? '.tall' : ''}`, { key }, h('span', label), h('div.pills', { role: 'radiogroup', 'aria-label': label }, options.map(([v, l, sw]) =>
  h('button', { type: 'button', role: 'radio', 'aria-checked': String(value === v), onclick: () => save(v) }, sw ? h('i.swatch', { style: `background:${sw[0]};border-color:${sw[1]}` }) : null, l))));
/** Settings few charts need, folded away under a line saying what they are. `items` are
 * [what is set, control]: whatever is set is named on that line, so folding hides nothing. */
export const more = (key, label, items) => { const on = items.map(([set]) => set).filter(Boolean); return h('details', { key }, h('summary', label, on.length ? h('small', on.join(', ')) : null), items.map(([, control]) => control)); };
const share = (key, x, save) => h('span.pct', { key }, text(`${key}:pct`, x.pct ?? '', (t) => { const n = parsePct(t); if (n === undefined) return 'Enter a number from 0 to 100.'; save(n); return null; }, { inputmode: 'decimal', 'aria-label': `Share held by ${nameOf(x.parent)} in ${nameOf(x.child)}, %` }), '%');
const link = (id) => h('button.link', { type: 'button', onclick: () => { select({ type: 'node', id }); reveal('node', id); } }, nameOf(id));
const same = (list) => (new Set(list).size === 1 ? list[0] : null);

/* --------------------------------------------------------------- company -- */
let adding = null; // 'add-note', 'callout' or 'add-link', once asked for: none has a field until then
/** Which group boxes and outlines `ids` are in, if the chart has any. */
const partOf = (ids, toggle) => {
  const sets = [...groups().map((g) => ['group', g]), ...perimeters().map((g) => ['overlay', g])];
  return sets.length ? [h('h3', 'Part of'), sets.map(([type, g]) => tick(`in:${type}:${g.id}:${ids.join()}`, g.label, ids.every((x) => g.members.includes(x)), (on) => toggle(type, g, on)))] : null;
};
function companyForm(id) {
  const e = company(id), k = (f) => `${id}:${f}`, owners = ownersOf(id), owned = ownedBy(id), notes = act.notesOf(id);
  const mine = links().filter((l) => l.from === id || l.to === id), hidden = groupingOf(id), num = !!e.number && !S.model.diagram.show_numbers;
  const sum = Math.round(owners.reduce((a, x) => a + (x.pct ?? 0), 0) * 1e4) / 1e4;
  const set = (f, v) => { act.setCompany(id, { [f]: v === '' ? null : v }); return null; };
  const call = (S.model.callouts ?? []).find((c) => c.target === id), side = call?.side ?? 'auto', kind = e.kind === 'entity' ? '' : e.kind ?? '';
  const add = (label, pic, run) => h('button.quiet', { type: 'button', key: k(`+${label}`), onclick: run }, icon(pic), label);
  const paint = roleSwatch(roleOf(e), S.theme), outline = (type) => () => { act.createOutline(type, [id]); emit('show', { tab: 'details', field: 'label' }); };
  return [h('h2', h('i.swatch', { style: `background:${paint[0]};border-color:${paint[1]}` }), 'Company'),
    field('Name', text(k('name'), e.name, (t) => (t ? set('name', t) : 'A company needs a name.'), { 'data-field': 'name' })),
    h('div.two', field('Country', text(k('country'), e.jurisdiction, (t) => set('jurisdiction', countryCode(t)), { list: 'countries', placeholder: 'e.g. LU' })),
      field('Role', pick(k('role'), roleOf(e), ROLES, (v) => act.setRole([id], v)))),

    h('h3', 'Owned by', owners.length > 1 ? h(`span.sum${sum === 100 ? '' : '.off'}`, `${sum}%`) : null),
    h('ul.holders', owners.map((x) => h('li', { key: `own:${edgeId(x.parent, id)}` }, link(x.parent), share(`share:${edgeId(x.parent, id)}`, x, (n) => act.setShare(x.parent, id, n)),
      iconButton('close', `Remove ${nameOf(x.parent)} as an owner`, () => commit({ remove_holdings: [{ parent: x.parent, child: id }] }))))),
    owners.length > 1 && sum !== 100 ? h('button.small', { type: 'button', onclick: () => act.splitEqually(id) }, 'Split equally') : null,
    finder(k('add-owner'), owners.length ? '+ Add another owner' : '+ Add an owner', { fresh: true, may: (x) => act.canOwn(x, id) && !owners.some((o) => o.parent === x),
      choose: (hit, name) => { act.addOwner(id, hit ? { owner: hit } : { name }); },
      refuse: (name) => (owners.some((o) => nameOf(o.parent) === name) ? `${name} is already an owner.` : `${name} cannot own ${e.name}, because it is owned by it.`) }),

    owned.length ? [h('h3', 'Owns'),
      h('ul.holders', owned.map((x) => h('li', { key: `sub:${edgeId(id, x.child)}` }, link(x.child), share(`share:${edgeId(id, x.child)}`, x, (n) => act.setShare(id, x.child, n)))))] : null,
    hidden ? h('button.small', { type: 'button', key: k('unhide'), onclick: () => act.showAll(id) }, 'Show the companies below it') : null,

    mine.length || adding === 'add-link' ? [h('h3', 'Loans and security'),
      h('ul.holders', mine.map((l) => h('li', { key: `link:${linkId(l)}` }, h('button.link', { type: 'button', onclick: () => select({ type: 'link', id: linkId(l) }) }, `${l.label ?? LINK_TYPES.find(([v]) => v === l.type)[1]} ${l.from === id ? 'to' : 'from'} ${nameOf(l.from === id ? l.to : l.from)}`)))),
      adding === 'add-link' ? finder(k('add-link'), 'Who is it with?', { may: (x) => x !== id, choose: (hit) => act.addLink(id, hit) }) : null] : null,

    partOf([id], (type, g) => act.toggleMember(type, g.id, id)),

    notes.length || adding === 'add-note' ? [h('h3', 'Footnotes'),
      notes.map((f) => h('div.note', { key: `note:${id}:${f.id}` }, h('sup', String(f.id)), text(`note:${id}:${f.id}:t`, f.text, (t) => { act.setNote(id, f.id, t); return null; }, { multiline: true, 'aria-label': `Footnote ${f.id}` }),
        iconButton('close', `Remove footnote ${f.id}`, () => act.setNote(id, f.id, '')))),
      adding === 'add-note' ? text(k('add-note'), '', (t, el) => { if (t) { el.value = ''; act.setNote(id, null, t); } return null; }, { placeholder: 'New footnote', 'aria-label': 'New footnote' }) : null] : null,
    call || adding === 'callout' ? field('Callout beside the card', text(k('callout'), call?.text, (t) => { act.setCallout(id, { text: t }); return null; }, { multiline: true, placeholder: 'e.g. To be sold in Q3' })) : null,

    h('h3', 'Add'), h('div.adds', add('Footnote', 'note', () => emit('show', { tab: 'details', field: 'add-note' })), call ? null : add('Callout', 'callout', () => emit('show', { tab: 'details', field: 'callout' })),
      add('Loan or security', 'link', () => emit('show', { tab: 'details', field: 'add-link' })), add('Group box', 'group', outline('group')), add('Guarantor outline', 'ring', outline('overlay'))),

    more(k('more'), 'Type, status, number and position', [
      [[kind && KINDS.find(([v]) => v === kind)?.[1], e.status && e.status !== 'active' && statusWord(e.status).toLowerCase()].filter(Boolean).join(', '), h('div.two', field('Type', pick(k('kind'), kind, KINDS, (v) => set('kind', v))),
        field('Status', pick(k('status'), e.status === 'active' ? '' : e.status, STATUSES, (v) => set('status', v))))],
      [e.number && `no. ${e.number}`, field('Registration number', text(k('number'), e.number, (t) => (t.length > 40 ? 'That is too long.' : set('number', t))))],
      num ? [null, h('button.small', { type: 'button', key: k('numbers'), onclick: () => commit({ diagram: { show_numbers: true } }) }, 'Show registration numbers on the chart')] : [],
      [e.short, field('Short name', text(k('short'), e.short, (t) => set('short', t)), 'Used only if the full name does not fit')],
      [e.other_holders, field('Rest is held by', text(k('other_holders'), e.other_holders, (t) => set('other_holders', t), { placeholder: 'e.g. 25% held by minorities' }))],
      [e.external && 'outside the group', tick(k('external'), 'Outside the group', !!e.external, (v) => act.setCompany(id, { external: v || null }), 'Drawn to the side, like a JV partner')],
      [e.wide && 'wider card', tick(k('wide'), 'Wider card', !!e.wide, (v) => act.setCompany(id, { wide: v || null }))],
      [e.rank_hint && `level ${e.rank_hint}`, field('Level from the top', text(k('rank_hint'), e.rank_hint, (t) => { if (t && !/^\d+$/.test(t)) return 'Enter a whole number, or leave it empty.'; act.setCompany(id, { rank_hint: t ? Number(t) : null }); return null; }, { inputmode: 'numeric', placeholder: 'Automatic' }))],
      call ? [side !== 'auto' && `callout on the ${side}`, pills(k('callout-side'), 'Callout side', [['auto', 'Either'], ['left', 'Left'], ['right', 'Right']], side, (v) => act.setCallout(id, { side: v === 'auto' ? null : v }))] : [],
      owned.length && !hidden ? [null, h('button.small', { type: 'button', key: k('hide'), onclick: () => act.hideBelow(id) }, 'Hide the companies below it')] : [],
      act.isMoved(id) ? ['moved by hand', h('button.small', { type: 'button', onclick: () => act.resetPosition([id]) }, 'Reset position')] : []])];
}
function manyForm(ids) {
  const role = same(ids.map((x) => roleOf(company(x)))), country = same(ids.map((x) => company(x).jurisdiction ?? ''));
  const set = (type, g, on) => { const members = on ? [...new Set([...g.members, ...ids])] : g.members.filter((m) => !ids.includes(m));
    if (members.length) act.setOutline(type, g.id, { members }); else commit({ [type === 'group' ? 'remove_groups' : 'remove_overlays']: [g.id] }); };
  return [h('h2', plural(ids.length, 'company', 'companies')),
    h('div.two', field('Country', text(`many:country:${ids.join()}`, country, (t) => { if (t) commit({ entities: ids.map((id) => ({ id, jurisdiction: countryCode(t) })) }); return null; }, { list: 'countries', placeholder: country === null ? 'Various' : 'e.g. LU' })),
      field('Role', pick(`many:role:${ids.join()}`, role ?? 'various', [...(role === null ? [['various', 'Various']] : []), ...ROLES], (v) => { if (v !== 'various') act.setRole(ids, v); }))),
    act.canGroup(ids) ? h('button.small', { type: 'button', onclick: () => act.groupAsOne(ids) }, 'Show them as one box') : null,
    field('Move under', finder(`many:owner:${ids.join()}`, 'Choose an owner', { may: (x) => ids.every((c) => act.canOwn(x, c)), choose: (hit) => act.reparent(ids, hit), refuse: (name) => `${name} cannot own all of these.` })),
    partOf(ids, set)];
}

/** One card that stands for several companies. */
function boxForm(id) {
  const ids = cardOf(id).stands_for;
  return [h('h2', 'Several companies in one box'),
    field('Name', text(`${id}:label`, groupingOf(id).label, (t) => { if (!t) return 'It needs a name.'; act.setGrouping(id, { label: t }); return null; })),
    h('button.small', { type: 'button', onclick: () => act.showAll(id) }, 'Show each company'),
    h('h3', plural(ids.length, 'company', 'companies')),
    h('ul.plain', ids.slice(0, 200).map((x) => h('li', nameOf(x))), ids.length > 200 ? h('li', `…and ${ids.length - 200} more.`) : null)];
}

/* ------------------------------------------- loan, security, guarantee -- */
function linkForm(id) {
  const l = linkOf(id), k = (f) => `link:${id}:${f}`, [from, to] = LINK_ENDS[l.type];
  const end = (label, side, other) => field(label, pick(k(side), l[side], companies().filter((e) => e.id !== l[other]).map((e) => [e.id, e.name]), (v) => act.setLink(id, { [side]: v })));
  return [h('h2', 'Loan or security'),
    pills(k('type'), 'What it is', LINK_TYPES, l.type, (v) => act.setLink(id, { type: v })),
    end(from, 'from', 'to'), end(to, 'to', 'from'),
    h('button.small', { type: 'button', onclick: () => act.setLink(id, { from: l.to, to: l.from }) }, 'Swap the two'),
    field('Text on the line', text(k('label'), l.label, (t) => { if (t.length > 80) return 'Keep it under 80 characters.'; act.setLink(id, { label: t || null }); return null; }, { placeholder: 'e.g. £25m shareholder loan' })),
    h('button.small.danger', { type: 'button', onclick: act.removeSelected }, icon('trash'), 'Remove it')];
}

/* -------------------------------------------------------- ownership line -- */
function lineForm(id) {
  const x = holding(id), k = (f) => `${id}:${f}`, line = act.lineOf(id), style = x.style ?? 'solid';
  const set = (fields) => { commit({ holdings: [{ parent: x.parent, child: x.child, ...fields }] }); return null; };
  const percent = (label, f, value, save, attrs) => field(label, text(k(f), value, (t) => { const n = parsePct(t); return n === undefined ? 'Enter a number from 0 to 100.' : save(n); }, { inputmode: 'decimal', ...attrs }));
  return [h('h2.names', link(x.parent), icon('right', 14), link(x.child)),
    percent('Share, %', 'pct', x.pct, (n) => { act.setShare(x.parent, x.child, n); return null; }),
    field('Owner', pick(k('owner'), x.parent, companies().filter((e) => e.id === x.parent || (act.canOwn(e.id, x.child) && !ownersOf(x.child).some((o) => o.parent === e.id))).map((e) => [e.id, e.name]),
      (v) => { if (act.reparent([x.child], v, x.parent)) select({ type: 'edge', id: edgeId(v, x.child) }); })),
    more(k('more'), 'Voting, wording and line style', [
      [x.voting_pct !== undefined && `${x.voting_pct}% of votes`, percent('Voting, %', 'voting', x.voting_pct, (n) => { if (n !== null && !S.model.diagram.dual_pct) commit({ diagram: { dual_pct: true } }); return set({ voting_pct: n }); }, { placeholder: 'Same as the share' })],
      [x.label && `“${x.label}”`, field('Text instead of the %', text(k('label'), x.label, (t) => set({ label: t || null }), { placeholder: 'e.g. GP interest' }))],
      [style !== 'solid' && style, pills(k('style'), 'Line', [['solid', 'Solid'], ['dashed', 'Dashed'], ['dotted', 'Dotted']], style, (v) => set({ style: v === 'solid' ? null : v }))],
      line ? [line.shift && 'line moved', h('div.field', { key: k('shift') }, h('span', 'Line position'), h('div.row', h('button.small', { type: 'button', onclick: () => act.shiftLine(line, -1) }, icon('up'), 'Higher'), h('button.small', { type: 'button', onclick: () => act.shiftLine(line, 1) }, icon('down'), 'Lower'),
        line.shift ? h('button.small', { type: 'button', onclick: () => act.shiftLine(line, null) }, 'Reset') : null))] : []]),
    h('button.small.danger', { type: 'button', onclick: act.removeSelected }, icon('trash'), 'Remove this ownership')];
}

/* ----------------------------------------------------- group, perimeter -- */
export const SPACING = [[1, 'Comfortable'], [0.6, 'Compact'], [0.25, 'Dense']];
export const spacingOf = (v) => (v === undefined ? null : typeof v === 'number' ? v : { comfortable: 1, compact: 0.6, dense: 0.25 }[v]);
const SHAPES = [['box', 'Box'], ['brace', 'Side bracket'], ['rule', 'Dividing line']];
function outlineForm(type, id) {
  const g = (type === 'group' ? groups() : perimeters()).find((x) => x.id === id), k = (f) => `${type}:${id}:${f}`;
  const set = (fields) => { act.setOutline(type, id, fields); return null; };
  const device = g.device ?? 'box', space = spacingOf(g.density);
  const styles = Object.entries(S.theme?.colour?.overlay ?? {});
  const obligors = type === 'overlay' ? companies().filter((e) => ['Borrower', 'Issuer', 'Guarantor'].includes(roleOf(e)) && !g.members.includes(e.id)) : [];
  return [h('h2', type === 'group' ? 'Group box' : 'Outline'),
    field('Name', text(k('label'), g.label, (t) => (t ? set({ label: t }) : 'It needs a name.'))),
    type === 'overlay' && styles.length > 1 ? pills(k('style'), 'Colour', styles.map(([v, s]) => [v, { 'dashed-green': 'Green', 'dashed-accent': 'Blue' }[v] ?? v.replace(/-/g, ' '), ['transparent', s.stroke]]), g.style ?? 'dashed-accent', (v) => set({ style: v })) : null,
    h('h3', 'Companies'),
    h('ul.holders', g.members.filter(company).map((m) => h('li', { key: k(m) }, link(m), iconButton('close', `Take ${nameOf(m)} out`, () => act.toggleMember(type, id, m))))),
    finder(k('add'), '+ Add a company', { may: (x) => !g.members.includes(x), choose: (hit) => act.toggleMember(type, id, hit), refuse: (name) => `${name} is already in it.` }),
    obligors.length ? h('button.small', { type: 'button', onclick: () => set({ members: [...g.members, ...obligors.map((e) => e.id)] }) }, icon('plus'), obligors.length > 1 ? `Add the ${obligors.length} other borrowers and guarantors` : `Add ${obligors[0].name}`) : null,
    type === 'group' ? more(k('more'), 'Shape, nesting and spacing', [
      [device !== 'box' && SHAPES.find(([v]) => v === device)?.[1], pills(k('device'), 'Shown as', SHAPES, device, (v) => set({ device: v === 'box' ? null : v, ...(v !== 'brace' && g.side ? { side: null } : {}) }))],
      device === 'brace' ? [null, pills(k('side'), 'Side', [['left', 'Left'], ['right', 'Right']], g.side ?? 'right', (v) => set({ side: v }))] : [],
      [g.parent && `inside ${groups().find((x) => x.id === g.parent)?.label}`, field('Inside', pick(k('parent'), g.parent, [['', 'Nothing'], ...groups().filter((x) => x.id !== id && x.parent !== id).map((x) => [x.id, x.label])], (v) => set({ parent: v || null })))],
      [space !== null && SPACING.find(([v]) => v === space)?.[1], pills(k('density'), 'Spacing inside', [[null, 'Same as chart'], ...SPACING], space, (v) => set({ density: v }))]]) : null,
    h('button.small.danger', { type: 'button', onclick: act.removeSelected }, icon('trash'), type === 'group' ? 'Remove this group box' : 'Remove this outline')];
}

/* ----------------------------------------------------------------- chart -- */
/** How many of each there are, as bars. Each one selects its companies on the chart. */
const bars = (title, total, rows) => (rows.length ? [h('h3', title), h('ul.bars', rows.map(([label, ids, paint]) => h('li', { key: `bar:${title}:${label}` }, h('button', { type: 'button', title: `Select ${plural(ids.length, 'company', 'companies')}`, onclick: () => pickAll(ids) },
  h('span', label), h('i.track', h('i', { style: `width:${100 * ids.length / total}%${paint ? `;background:${paint}` : ''}` })), h('b', String(ids.length))))))] : null);
/** A company drawn inside a box is selected as that box. */
const pickAll = (ids) => select([...new Map(ids.map((id) => cardOf(id) ?? S.geometry?.nodes.find((n) => n.stands_for?.includes(id))).filter(Boolean).map((c) => [c.id, pickOf(c)])).values()]);
function chartForm() {
  const f = factsOf(S.model), most = f.countries.slice(0, f.countries.length > 7 ? 6 : 7), rest = f.countries.slice(most.length);
  const d = S.model.diagram, set = (fields) => { commit({ diagram: fields }); return null; };
  return [h('h2', 'Chart'),
    field('Title', text('chart:title', d.title, (t) => (t ? set({ title: t }) : 'The chart needs a title.'), { multiline: true })),
    field('As at', h('input', { type: 'date', key: 'chart:as_at', value: d.as_at ?? '', 'data-shown': d.as_at ?? '', onchange: (e) => set({ as_at: e.target.value || null }) })),
    field('Source', text('chart:source', d.source, (t) => set({ source: t || null }), { multiline: true, placeholder: 'e.g. Company information' })),
    f.companies > 1 ? [h('dl.figures', [[f.companies, 'Companies'], [f.levels, 'Levels'], [f.countries.length, 'Countries']].map(([n, l]) => h('div', h('dt', l), h('dd', String(n))))),
      bars('Roles', f.companies, f.roles.map(([r, ids]) => [roleWord(r), ids, roleSwatch(r, S.theme)[1]])),
      bars('Countries', f.companies, [...most.map(([c, ids]) => [countryName(c), ids]), ...(rest.length ? [[`${rest.length} others`, rest.flatMap(([, ids]) => ids)]] : [])])] : null,
    h('h3', 'History'), h('div.adds', h('button.quiet', { type: 'button', key: 'chart:compare', onclick: compareThis }, icon('compare'), 'Compare…'),
      h('button.quiet', { type: 'button', key: 'chart:versions', onclick: versionsOfThis }, icon('undo'), 'Earlier versions…'))];
}

/* ------------------------------------------------------------------ wiring -- */
function draw() {
  if (!S.model || S.tab !== 'details') return;
  const node = onlySelected('node'), edge = onlySelected('edge'), group = onlySelected('group'), ring = onlySelected('overlay'), box = onlySelected('box'), link = onlySelected('link'), many = selectedCompanies();
  render($('pane-details'), node && company(node) ? companyForm(node) : edge && holding(edge) ? lineForm(edge) : group && groups().some((g) => g.id === group) ? outlineForm('group', group)
    : box && groupingOf(box) ? boxForm(box) : link && linkOf(link) ? linkForm(link) : ring && perimeters().some((g) => g.id === ring) ? outlineForm('overlay', ring) : many.length > 1 ? manyForm(many)
      : S.sel.length ? [h('h2', plural(S.sel.length, 'item')), h('button.small.danger', { type: 'button', onclick: act.removeSelected }, icon('trash'), 'Delete them')] : chartForm());
}
/** Save whatever is half typed in the panel. The table keeps its place when the selection
 * changes, because moving between its rows is what changes it. */
export const flush = (why) => { const a = document.activeElement; if (a?.closest?.(why === 'select' ? '#pane-details' : '#panel') && a.dataset.shown !== undefined) a.blur(); };
const ALIAS = { as_at: 'chart:as_at', source: 'chart:source', notes: 'chart:source' };

export function mount() {
  $('countries').append(...COUNTRIES.map(([c, n]) => h('option', { value: c }, n)));
  on('leaving', flush);
  // The first company needs a name and nothing else, so its form waits for that.
  on('editing', (now) => { $('pane-details').classList.toggle('waiting', now && S.model.entities.length < 2); });
  let was;
  on('select', () => { const now = JSON.stringify(S.sel); if (now !== was) { adding = null; $('pane-details').scrollTop = 0; } was = now; });
  on('doc', draw); on('select', draw); on('tab', draw); on('theme', draw);
  on('show', ({ tab, field: f }) => {
    if (tab !== 'details' || !f) return;
    if (f === 'add-note' || f === 'callout' || f === 'add-link') { adding = f; draw(); }
    const el = $('pane-details').querySelector(`[data-key="${CSS.escape(ALIAS[f] ?? '')}"]`) ?? $('pane-details').querySelector(`input[data-key$=":${f}"], textarea[data-key$=":${f}"]`);
    if (!el) return;
    el.closest('details')?.setAttribute('open', '');
    el.focus(); el.select?.();
  });
}
