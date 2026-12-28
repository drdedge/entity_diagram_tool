// Does the finished slide say what the data says? The slide is read back from the file
// itself, with none of the layout's own results, so a mistake anywhere between the data and
// the saved deck shows up here. So does anything changed by hand in PowerPoint afterwards.
import { readPackage, readRels, related } from './export/package.mjs';
import { parseXml } from './export/xml.mjs';
import { labelTextFor } from './core/layout.mjs';

const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NAME = /^structchart:(node|badge|label|edge|draft):?(.*?)$/;
const squash = (s) => String(s ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
const tight = (s) => squash(s).replace(/ /g, '');

/** A shape's words, one string per line, without superscript footnote marks. */
function words(shape) {
  const body = shape.child(P, 'txBody');
  return (body?.childrenNamed(A, 'p') ?? []).map((p) => squash([...p.descendants()].filter((r) => r.is(A, 'r') && !(Number(r.child(A, 'rPr')?.attr('baseline')) > 0))
    .map((r) => r.child(A, 't')?.text ?? '').join(''))).filter(Boolean);
}

/** What the chart slides in a deck say: { slides: [{ slide, title, draft, companies, percentages, lines, other }] }. */
export function readDeck(bytes) {
  const parts = readPackage(bytes);
  const deck = related(parts, '', 'officeDocument') ?? 'ppt/presentation.xml';
  const targets = new Map(readRels(parts, deck).filter((r) => r.type === 'slide').map((r) => [r.id, r.target]));
  const order = [...parseXml(parts.get(deck)).root.descendants()].filter((e) => e.is(P, 'sldId')).map((e) => targets.get(e.attrs.find((a) => /:id$/.test(a.name))?.value));
  const slides = [];
  order.forEach((part, i) => {
    const tree = part && parts.get(part) && parseXml(parts.get(part)).root.path(P, 'cSld', 'spTree');
    if (!tree) return;
    const page = { slide: i + 1, title: undefined, draft: false, companies: new Map(), tags: new Map(), percentages: new Map(), lines: new Set(), other: [] };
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
      else if (what === 'edge') page.lines.add(id);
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

/** Compare a deck with the model it should show. `differences` is empty when they agree. */
export function verifyDeck(model, bytes) {
  const { slides } = readDeck(bytes);
  const differences = [], add = (code, subject, message, more) => differences.push({ code, subject, message, ...more });
  const entities = model.entities ?? [], holdings = model.holdings ?? [];
  const names = new Map(entities.map((e) => [e.id, e.name]));
  if (!slides.length) add('no-chart', '', 'There is no chart made by structchart in this deck.');
  const shown = new Set(), stated = new Set();
  for (const s of slides) {
    const where = { slide: s.slide };
    for (const [id, lines] of s.companies) {
      if (!names.has(id)) { add('company-not-in-data', id, `Slide ${s.slide} shows "${lines[0] ?? id}", which is not in the data.`, where); continue; }
      shown.add(id);
      const e = entities.find((x) => x.id === id), says = tight(lines.join(' '));
      // On the overview of a split deck a card can stand for a whole sub-group.
      if (/\d+ compan(?:y|ies), see p/.test(lines.join(' '))) continue;
      if (![e.name, e.short].filter(Boolean).some((n) => says.startsWith(tight(n)))) add('name-differs', id, `Slide ${s.slide} says "${lines.join(' ')}" where the data says "${e.name}".`, where);
    }
    const known = new Set();
    for (const h of holdings) {
      const key = `${h.parent}->${h.child}`;
      known.add(key);
      if (!s.companies.has(h.parent) || !s.companies.has(h.child)) continue;
      const who = `${names.get(h.parent)} → ${names.get(h.child)}`;
      stated.add(key);
      const says = s.percentages.get(key), want = labelTextFor(h, model.diagram?.label_policy || 'grey-100', !!model.diagram?.dual_pct)?.text;
      if (!s.lines.has(key)) add('line-missing', key, `Slide ${s.slide} has no line for ${who}.`, where);
      if (want && says === undefined && !(s.tags.get(h.child) ?? []).some((l) => tight(l) === tight(want))) add('percentage-missing', key, `Slide ${s.slide} does not show ${want} for ${who}.`, where);
      else if (says !== undefined && tight(says) !== tight(want)) add('percentage-differs', key, `Slide ${s.slide} says ${says} for ${who}; the data says ${want ?? 'nothing'}.`, where);
    }
    for (const key of new Set([...s.lines, ...s.percentages.keys()])) if (!known.has(key)) add('holding-not-in-data', key, `Slide ${s.slide} shows a holding (${key}) that is not in the data.`, where);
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
    checked: { companies: entities.length, holdings: holdings.length } };
}

const round = (x) => Math.round(x * 1e6) / 1e6;
/**
 * The data as statements that can be read against its source: each company, who holds it
 * directly, and what each owner at the top of the chart holds through every route.
 * `through` is null where a percentage on the way up is missing or ownership runs in a circle.
 */
export function facts(model) {
  const names = new Map((model.entities ?? []).map((e) => [e.id, e.name])), up = new Map([...names.keys()].map((id) => [id, []]));
  for (const h of model.holdings ?? []) up.get(h.child)?.push(h);
  const done = new Map(), open = new Set();
  const tops = (id) => {
    if (done.has(id)) return done.get(id);
    if (open.has(id)) return null;
    open.add(id);
    let sum = new Map();
    for (const h of up.get(id)) {
      const above = typeof h.pct === 'number' ? (up.get(h.parent)?.length ? tops(h.parent) : new Map([[h.parent, 100]])) : null;
      if (!above) { sum = null; break; }
      for (const [top, pct] of above) sum.set(top, (sum.get(top) ?? 0) + (pct * h.pct) / 100);
    }
    open.delete(id);
    done.set(id, sum);
    return sum;
  };
  return (model.entities ?? []).map((e) => {
    const direct = up.get(e.id), all = direct.length ? tops(e.id) : new Map();
    return { id: e.id, name: e.name, jurisdiction: e.jurisdiction, roles: e.tags?.length ? e.tags : undefined,
      owners: direct.map((h) => ({ name: names.get(h.parent) ?? h.parent, pct: h.pct ?? null, voting_pct: h.voting_pct })),
      through: all && [...all].map(([id, pct]) => ({ name: names.get(id) ?? id, pct: round(pct) })) };
  });
}
