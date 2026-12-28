// The Checks panel: what the engine says about the chart, in its own plain messages,
// with a button where a safe fix exists.
import { S, on, emit, select, company, companies, holding, ownersOf, nameOf, perimeters, cardOf, edgeId, groupingKey } from './state.mjs';
import { $, h, render, icon, dialog, plural } from './dom.mjs';
import { post } from './api.mjs';
import { commit, settled } from './edits.mjs';
import { splitEqually, addOwner, heldByOthers, resetPosition, toggleMember, setCompany, removeSelected } from './actions.mjs';
import { reveal } from './canvas.mjs';
import { editShare } from './inline.mjs';
import { makeItFit } from './fit.mjs';

let cached = { payload: null, model: null, list: [] };
/** Positions are re-applied on every change, so being "out of date" is not news. */
const NOISE = new Set(['stale-pin', 'stale-route', 'stale-layout-hint']);

/** What there is to look at in any chart, open or not. */
export function problemsIn(payload, model, undrawn) {
  const p = payload ?? {}, seen = new Set(), list = [], company = (id) => model?.entities.find((e) => e.id === id), aboutOf = about(company, model);
  for (const f of [...(p.findings ?? []), ...(p.assertions ?? []).map((a) => ({ severity: 'error', ...a }))]) {
    const code = String(f.code ?? ''), subject = String(f.subject ?? '');
    if (NOISE.has(code) || (code === 'orphan-entity' && model?.entities.length === 1)) continue;
    const key = `${code}|${subject}|${f.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const message = String(f.message ?? '').replace(/"([^"]+)"/g, (m, id) => (company(id) ? company(id).name : m)).replace(/\bperimeter/g, 'outline');
    list.push({ key, code, subject, message, error: f.severity === 'error', about: aboutOf(subject), position: /^pin-/.test(code), raw: f });
  }
  for (const a of model?.annotations ?? []) {
    if (a.author === 'import') list.push({ key: `import|${a.text}`, code: 'import-note', subject: a.target, message: a.text, error: false, about: aboutOf(a.target), raw: { code: 'import-note', severity: 'warn', subject: a.target, message: a.text }, note: a });
  }
  if (p.ok === false && !list.length && undrawn) list.push({ key: 'undrawn', code: '', subject: '', message: undrawn, error: true, about: [], raw: {} });
  return list.sort((a, b) => Number(b.error) - Number(a.error));
}
export function problems() {
  if (cached.payload !== S.payload || cached.model !== S.model) cached = { payload: S.payload, model: S.model, list: problemsIn(S.payload, S.model, S.undrawn) };
  return cached.list;
}
const about = (company, model) => (subject) => {
  if (company(subject)) return [subject];
  if (model?.holdings?.some((x) => edgeId(x.parent, x.child) === subject)) return [subject.split('->')[1]];
  const bare = subject.replace(/^(route|callout|lab):/, '').replace(/:\d+$/, '');
  if (company(bare)) return [bare];
  return subject.split(',').filter((x) => company(x));
};
export const problemsOn = (id) => problems().filter((p) => p.about.includes(id));
export function summary(list = problems()) {
  const must = list.filter((p) => p.error).length, may = list.length - must;
  if (must) return { kind: 'bad', text: `${plural(must, 'thing')} to fix`, count: must };
  if (may) return { kind: 'warn', text: `${plural(may, 'thing')} to check`, count: may };
  return { kind: 'ok', text: 'Ready to download', count: 0 };
}

/* ----------------------------------------------------------------- fixes -- */
const to = (id, field) => () => { select({ type: 'node', id }); emit('show', { tab: 'details', field }); };
function fixesFor(p) {
  const { code, subject: s } = p, id = p.about[0], owners = id ? ownersOf(id) : [];
  const sum = Math.round(owners.reduce((a, x) => a + (x.pct ?? 0), 0) * 10000) / 10000;
  const out = [];
  if (p.note) return [['Seen', () => commit({ remove_annotations: [p.note] })]];
  if (code === 'ownership-sum-over' || code === 'ownership-sum-under') {
    if (owners.length === 1) out.push(['Set to 100%', () => splitEqually(id)]);
    else out.push(['Edit the shares', to(id, 'pct')]); // which also offers an equal split
    if (code === 'ownership-sum-under') {
      const rest = Math.round((100 - sum) * 10000) / 10000;
      out.push([`Add “Other shareholders” (${rest}%)`, () => addOwner(id, { name: 'Other shareholders' })]);
      out.push(['It is meant to be under 100%', () => heldByOthers(id, rest)]);
    }
  } else if (code === 'orphan-entity') out.push(['Choose its owner', to(id, 'add-owner')], ['Delete it', () => { select({ type: 'node', id }); removeSelected(); }]);
  else if (code === 'unlabeled-edge') {
    if (owners.length === 1) out.push(['Set to 100%', () => splitEqually(id)]);
    out.push(['Enter the %', () => editShare(s)]);
  } else if (code === 'uncited-footnote') out.push(['Remove the note', () => commit({ remove_footnotes: [Number(s)] })]);
  else if (code === 'dangling-footnote') out.push(['Remove the reference', () => { const ids = (company(id).footnotes ?? []).filter((n) => (S.model.footnotes ?? []).some((f) => f.id === n)); return setCompany(id, { footnotes: ids.length ? ids : null }); }]);
  else if (code === 'guarantor-outside-perimeter') for (const o of perimeters().filter((x) => /guarant/i.test(x.label)).slice(0, 2)) out.push([`Add to ${o.label}`, () => toggleMember('overlay', o.id, id)]);
  else if (code === 'multiple-borrowers-no-facility-note') out.push(['Add a note', to(p.about.find((x) => !(company(x).footnotes ?? []).length) ?? id, 'add-note')]);
  else if (code === 'name-does-not-fit') out.push(['Give it a short name', to(id, 'short')]);
  else if (p.position && id) out.push(['Reset position', () => resetPosition([id])]);
  else if (/route/.test(code) && id) out.push(['Reset line position', () => commit({ remove_routes: (S.model.routes ?? []).filter((r) => r.parent === id).map(({ parent, row }) => ({ parent, row })) })]);
  else if (/^layout-hint/.test(code)) out.push(['Use the automatic layout', () => commit({ layout_hint: null })]);
  else if (/^density-limited/.test(code)) out.push(['Use standard spacing', () => commit({ diagram: { density: null } })]);
  else if (/^density-scope/.test(code)) out.push(['Use the chart’s spacing', () => commit({ groups: [{ id: s, density: null }] })]);
  else if (code === 'voting-pct-not-displayed') out.push(['Show voting %', () => commit({ diagram: { dual_pct: true } })]);
  else if (/^callout-/.test(code) && id) out.push(['Edit the callout', to(id, 'callout')]);
  else if (code === 'cannot-group' || code === 'nothing-to-group') {
    const c = (S.model.collapse ?? []).find((x) => x.below === s || x.members?.includes(s));
    if (c) out.push([c.below ? 'Remove the setting' : 'Show each company', () => commit({ remove_collapse: [groupingKey(c)] })]);
  } else if (code === 'columns-leave-out') out.push(['Draw it as a tree', () => commit({ diagram: { arrangement: 'tree' } })]);
  else if (code === 'unknown-effective') out.push(['Turn it off', () => commit({ diagram: { effective: null } })]);
  else if (code === 'subtitle-not-rendered') out.push(['Remove the subtitle', () => commit({ diagram: { subtitle: null } })]);
  else if (code === 'holding-note-not-rendered') out.push(['Remove it', () => { const x = holding(s); return commit({ holdings: [{ parent: x.parent, child: x.child, note: null }] }); }]);
  else if (code === 'too-dense') {
    out.push(['See what would fit', makeItFit]);
    if (S.payload?.split?.available) out.push(['Download as several slides', () => emit('split')]);
  } else if (/^R\d/.test(code)) { // something in the drawing itself clashes
    const moved = (S.model.pins ?? []).map((x) => x.id);
    if (moved.length) out.push(['Undo moves made by hand', () => resetPosition(moved)]);
    out.push(['See other layouts', () => emit('show', { tab: 'layouts' })]);
  }
  return out;
}

/* ------------------------------------------------------------ Ask Claude -- */
const answers = new Map();
async function ask(p) {
  if (!localStorage.getItem('assist-ok')) {
    const go = await dialog('Ask Claude about this?', (close) => [
      h('p', 'To answer, everything in this chart — names, percentages and notes — is sent to Anthropic, the company that runs Claude.'),
      h('p', 'Nothing is sent unless you press Ask Claude.'),
      h('div.dialog-actions', h('button', { type: 'button', onclick: () => close(false) }, 'Cancel'), h('button.primary', { type: 'button', autofocus: true, onclick: () => close(true) }, 'Send and ask'))]);
    if (!go) return;
    localStorage.setItem('assist-ok', '1');
  }
  answers.set(p.key, { waiting: true });
  draw();
  await settled();
  const { code, severity, subject, message } = p.raw;
  const r = await post('/api/assist', { path: S.doc.path, finding: { code, severity, subject, message } });
  answers.set(p.key, r.ok ? { text: r.explanation, patch: r.patch && Object.keys(r.patch).length ? r.patch : null } : { text: `No answer: ${r.reason}` });
  draw();
}

/* ----------------------------------------------------------------- panel -- */
let marked = null;
export function focusOn(p) {
  const edge = holding(p.subject);
  if (edge) { select({ type: 'edge', id: edgeId(edge.parent, edge.child) }); reveal('edge', p.subject); }
  else if (p.about.length) { select(p.about.map((id) => ({ type: 'node', id }))); if (cardOf(p.about[0])) reveal('node', p.about[0]); }
}
function row(p) {
  const fixes = fixesFor(p), a = answers.get(p.key);
  const run = (fn) => (e) => { e.stopPropagation(); fn(); };
  return h(`li.check.${p.error ? 'bad' : 'warn'}`, { key: p.key, class: marked && p.about.includes(marked) ? 'about' : null },
    h('button.check-text', { type: 'button', onclick: () => focusOn(p), disabled: !p.about.length },
      icon('alert'), h('span', p.about.length === 1 && !p.message.includes(nameOf(p.about[0])) ? h('strong', nameOf(p.about[0])) : null, p.message)),
    fixes.length || S.boot.assist.enabled ? h('div.fixes', fixes.map(([label, fn]) => h('button.small', { type: 'button', onclick: run(fn) }, label)),
      S.boot.assist.enabled ? h('button.small.ask', { type: 'button', disabled: !!a?.waiting, onclick: run(() => ask(p)) }, a?.waiting ? 'Asking…' : 'Ask Claude') : null) : null,
    a?.text ? h('div.answer', h('p', a.text), a.patch ? h('button.small', { type: 'button', onclick: run(() => { answers.delete(p.key); commit(a.patch); }) }, 'Make this change') : null) : null);
}
export function draw() {
  const host = $('pane-checks');
  if (S.tab !== 'checks' || !S.model) return;
  const list = problems(), must = list.filter((p) => p.error), may = list.filter((p) => !p.error && !p.note), read = list.filter((p) => p.note);
  const section = (title, items) => items.length > 0 && [h('h3', title, h('span.sum', String(items.length))), h('ul.checks', items.map(row))];
  render(host, list.length ? [section('Fix before downloading', must), section('About the import', read), section('Worth a look, but optional', may)]
    : h('div.empty', icon('check', 28), h('h3', 'Ready to download'), h('p', 'Ownership adds up and everything on the slide is readable.')));
}
export function mount() {
  const update = () => {
    if (!S.model) return;
    const s = summary(), chip = $('statusChip'), n = $('checksCount');
    chip.className = s.kind;
    chip.hidden = s.kind === 'ok' && S.model.entities.length < 2; // one company is not a chart yet
    const [, number, words] = /^(\d*)(.*)$/.exec(s.text); // a phone has room for the number only
    render(chip, icon(s.kind === 'ok' ? 'check' : 'alert'), h('span', number, h('span.words', words)));
    n.textContent = s.count || ''; n.className = `count ${s.kind}`;
    tab();
    draw();
  };
  // With nothing to check there is no tab for it: the chip in the top bar says so.
  const tab = () => { $('tab-checks').hidden = !problems().length && S.tab !== 'checks'; };
  on('doc', update);
  on('tab', () => { tab(); draw(); });
  on('show', ({ about: id }) => { marked = id ?? null; draw(); if (id) document.querySelector('.check.about')?.scrollIntoView({ block: 'nearest' }); });
}
