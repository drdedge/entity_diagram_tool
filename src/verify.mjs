// Does the finished slide say what the data says? The slide is read back from the file
// itself, with none of the layout's own results, so a mistake anywhere between the data and
// the saved deck shows up here. So does anything changed by hand in PowerPoint afterwards.
import { readPackage, readRels, related } from './export/package.mjs';
import { parseXml } from './export/xml.mjs';
import { labelTextFor, smallPrint } from './core/layout.mjs';
import { otherShare } from './core/layout/percent.mjs';
import { linkStyle } from './core/layout/links.mjs';
import { buildGraph } from './core/model.mjs';
import { effectiveFrom } from './core/tree.mjs';
import { asDrawn, everyCompany } from './engine.mjs';

const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NAME = /^structchart:(node|badge|label|edge|linklabel|link|draft):?(.*?)$/;
const squash = (s) => String(s ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
/** Without spaces and hyphens: a long word is broken with one at the end of a line. */
const tight = (s) => squash(s).replace(/[ \u00AD\u2010-\u2013-]/g, '');

/** A shape's words, one string per line, without superscript footnote marks. */
function words(shape) {
  const body = shape.child(P, 'txBody');
  return (body?.childrenNamed(A, 'p') ?? []).map((p) => squash([...p.descendants()].filter((r) => r.is(A, 'r') && !(Number(r.child(A, 'rPr')?.attr('baseline')) > 0))
    .map((r) => r.child(A, 't')?.text ?? '').join(''))).filter(Boolean);
}

/** What the chart slides in a deck say: { slides: [{ slide, title, draft, companies, percentages, lines, other }] }. */
function readDeck(bytes) {
  const parts = readPackage(bytes);
  const deck = related(parts, '', 'officeDocument') ?? 'ppt/presentation.xml';
  const targets = new Map(readRels(parts, deck).filter((r) => r.type === 'slide').map((r) => [r.id, r.target]));
  const order = [...parseXml(parts.get(deck)).root.descendants()].filter((e) => e.is(P, 'sldId')).map((e) => targets.get(e.attrs.find((a) => /:id$/.test(a.name))?.value));
  const slides = [];
  order.forEach((part, i) => {
    const tree = part && parts.get(part) && parseXml(parts.get(part)).root.path(P, 'cSld', 'spTree');
    if (!tree) return;
    const page = { slide: i + 1, title: undefined, draft: false, companies: new Map(), tags: new Map(), percentages: new Map(), lines: new Set(), links: new Set(), linkWords: new Map(), other: [] };
    let charts = 0;
    for (const el of tree.descendants()) {
      if (!el.is(P, 'sp') && !el.is(P, 'cxnSp') && !el.is(P, 'grpSp')) continue;
      const kind = { sp: 'nvSpPr', cxnSp: 'nvCxnSpPr', grpSp: 'nvGrpSpPr' }[el.local];
      const name = el.path(P, kind, 'cNvPr')?.attr('name') ?? '';
      if (name.startsWith('structchart:chart:')) { charts++; continue; }
      const [, what, id] = NAME.exec(name) ?? [];
      if (what === 'node') page.companies.set(id, words(el));
      else if (what === 'badge') { const of = id.replace(/:\d+$/, ''); page.tags.set(of, [...page.tags.get(of) ?? [], words(el).join(' ')]); }
      else if (what === 'label') page.percentages.set(id, words(el).join(' '));
      else if (what === 'edge') for (const one of id.split(' ')) page.lines.add(one);
      else if (what === 'link') page.links.add(id);
      else if (what === 'linklabel') page.linkWords.set(id, words(el).join(' '));
      else if (what === 'draft') page.draft = true;
      else if (el.local === 'sp' && !name.startsWith('structchart:')) {
        const ph = el.path(P, 'nvSpPr', 'nvPr', 'ph'), text = words(el).join(' ');
        if (/^(title|ctrTitle)$/.test(ph?.attr('type') ?? '')) page.title = text;
        else if (!ph && text) page.other.push(text);
      }
    }
    if (charts) slides.push(page);
  });
  return { slides };
}

/**
 * Compare a deck with the model it should show. `differences` is empty when they agree.
 * `only` limits it to one slide, for a chart kept in a deck beside others.
 */
export function verifyDeck(raw, bytes, { slide: only } = {}) {
  const slides = readDeck(bytes).slides.filter((s) => !only || s.slide === only);
  // The pages of a split deck show companies that one page has grouped.
  const whole = everyCompany(raw), folded = asDrawn(raw), kept = new Set(folded.entities.map((e) => e.id));
  const hidden = whole.entities.filter((e) => !kept.has(e.id)), isSplit = hidden.length > 0 && slides.some((s) => hidden.some((e) => s.companies.has(e.id)));
  const model = isSplit ? whole : folded, print = smallPrint(model);
  const differences = [], add = (code, subject, message, more) => differences.push({ code, subject, message, ...more });
  const entities = model.entities ?? [], holdings = model.holdings ?? [];
  const names = new Map(entities.map((e) => [e.id, e.name]));
  if (!slides.length) add('no-chart', '', 'There is no chart made by structchart in this deck.');
  const shown = new Set(), stated = new Set();
  const owners = new Map();
  for (const h of holdings) owners.set(h.child, [...owners.get(h.child) ?? [], h.parent]);
  const alike = (a, b) => owners.get(a).length > 1 && owners.get(a).slice().sort().join() === owners.get(b).slice().sort().join();
  for (const s of slides) {
    const where = { slide: s.slide };
    // A card can say who else owns its company, "+ 25% Heron plc", in place of a line.
    const cards = new Map([...s.companies].map(([id, lines]) => [id, tight(lines.join(' '))])), told = new Map();
    // On a split deck a card can stand for companies that are on another page.
    const summary = new Set([...s.companies].filter(([, lines]) => /\d+ (more )?compan(?:y|ies),? see p/.test(lines.join(' '))).map(([id]) => id));
    for (const [id, lines] of s.companies) {
      if (summary.has(id)) { if (names.has(id)) shown.add(id); continue; }
      if (!names.has(id)) { add('company-not-in-data', id, `Slide ${s.slide} shows "${lines[0] ?? id}", which is not in the data.`, where); continue; }
      shown.add(id);
      const e = entities.find((x) => x.id === id), says = cards.get(id);
      if (![e.name, e.short].filter(Boolean).some((n) => says.startsWith(tight(n)))) add('name-differs', id, `Slide ${s.slide} says "${lines.join(' ')}" where the data says "${e.name}".`, where);
      if (!lines.join(' ').includes('see page')) for (const text of print.get(id) ?? []) if (!says.includes(tight(text))) add('detail-missing', id, `Slide ${s.slide} does not say "${text}" for ${e.name}.`, where);
    }
    const known = new Set();
    for (const h of holdings) {
      const key = `${h.parent}->${h.child}`;
      known.add(key);
      if (!s.companies.has(h.child) || summary.has(h.child)) { if (summary.has(h.child)) stated.add(key); continue; }
      const card = cards.get(h.child), owner = tight(names.get(h.parent)), mark = card.indexOf(owner, 1) > 0 && !s.lines.has(key) ? /\+([^+]*)$/.exec(card.slice(0, card.indexOf(owner, tight(names.get(h.child)).length)))?.[1] : undefined;
      if (mark !== undefined) {
        const want = otherShare(h, !!model.diagram?.dual_pct);
        stated.add(key); shown.add(h.parent); told.set(h.child, (told.get(h.child) ?? 0) + 1);
        if (mark !== tight(want)) add('percentage-differs', key, `Slide ${s.slide} says ${mark} for ${names.get(h.parent)} → ${names.get(h.child)}; the data says ${want}.`, where);
        continue;
      }
      if (!s.companies.has(h.parent)) continue;
      const who = `${names.get(h.parent)} → ${names.get(h.child)}`;
      stated.add(key);
      // Companies with the same owners hang from one line, where each owner's share is written once.
      const twin = holdings.find((x) => x.parent === h.parent && x !== h && s.percentages.has(`${x.parent}->${x.child}`) && alike(x.child, h.child));
      const says = s.percentages.get(key) ?? (twin && s.percentages.get(`${twin.parent}->${twin.child}`)), want = labelTextFor(h, model.diagram?.label_policy || 'grey-100', !!model.diagram?.dual_pct)?.text;
      if (!s.lines.has(key)) add('line-missing', key, `Slide ${s.slide} has no line for ${who}.`, where);
      if (want && says === undefined && !card.includes(tight(`Held ${want}`)) && !(s.tags.get(h.child) ?? []).some((l) => tight(l) === tight(want))) add('percentage-missing', key, `Slide ${s.slide} does not show ${want} for ${who}.`, where);
      else if (says !== undefined && tight(says) !== tight(want)) add('percentage-differs', key, `Slide ${s.slide} says ${says} for ${who}; the data says ${want ?? 'nothing'}.`, where);
    }
    for (const key of new Set([...s.lines, ...s.percentages.keys()])) if (!known.has(key) && !summary.has(key.split('->')[1])) add('holding-not-in-data', key, `Slide ${s.slide} shows a holding (${key}) that is not in the data.`, where);
    for (const l of model.links ?? []) {
      if (!s.companies.has(l.from) || !s.companies.has(l.to)) continue;
      const key = `${l.from}->${l.to}:${l.type}`, who = `${linkStyle(l.type).name.toLowerCase()} from ${names.get(l.from)} to ${names.get(l.to)}`;
      if (!s.links.has(key)) add('link-missing', key, `Slide ${s.slide} has no line for the ${who}.`, where);
      else if (tight(s.linkWords.get(key)) !== tight(l.label)) add('link-differs', key, `Slide ${s.slide} says "${s.linkWords.get(key) ?? ''}" for the ${who}; the data says "${l.label ?? ''}".`, where);
    }
    for (const key of s.links) if (!(model.links ?? []).some((l) => `${l.from}->${l.to}:${l.type}` === key)) add('link-not-in-data', key, `Slide ${s.slide} shows a loan or other link (${key}) that is not in the data.`, where);
    for (const text of s.other) add('added-by-hand', '', `Slide ${s.slide} has text that structchart did not write: "${text.slice(0, 120)}".`, where);
  }
  if (slides.length) {
    for (const e of entities) if (!shown.has(e.id)) add('company-missing', e.id, `${e.name} is in the data but on none of the slides.`);
    for (const h of holdings) {
      const key = `${h.parent}->${h.child}`;
      if (!stated.has(key) && shown.has(h.parent) && shown.has(h.child)) add('holding-missing', key, `${names.get(h.parent)} → ${names.get(h.child)} is in the data but on none of the slides.`);
    }
  }
  return { slides: slides.map((s) => ({ slide: s.slide, title: s.title, draft: s.draft, companies: s.companies.size })), differences,
    checked: { companies: entities.length, holdings: holdings.length, links: model.links?.length ?? 0 },
    // Grouped companies are not on the slide, so nothing there can be compared with them.
    ...(!isSplit && hidden.length && { not_shown: hidden.length }) };
}

const round = (x) => Math.round(x * 1e6) / 1e6;
/**
 * The data as statements that can be read against its source: each company, who holds it
 * directly, and what each owner at the top of the chart holds through every route.
 * `through` is null where a percentage on the way up is missing, or where companies own each
 * other and nobody owns them.
 */
export function facts(model) {
  const g = buildGraph(model), names = new Map([...g.byId.values()].map((e) => [e.id, e.name])), through = new Map([...names.keys()].map((id) => [id, []]));
  for (const top of names.keys()) if (!g.parents.get(top).length) for (const [id, pct] of effectiveFrom(top, g)) through.get(id).push({ name: names.get(top), pct: pct && round(pct) });
  return [...g.byId.values()].map((e) => {
    const direct = g.parents.get(e.id), all = through.get(e.id);
    return { id: e.id, name: e.name, jurisdiction: e.jurisdiction, roles: e.tags?.length ? e.tags : undefined,
      owners: direct.map((h) => ({ name: names.get(h.parent), pct: h.pct ?? null, voting_pct: h.voting_pct })),
      through: all.some((x) => x.pct === null) || (direct.length && !all.length) ? null : all };
  });
}
