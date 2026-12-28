// Drawing several companies as one box, so that a large group fits a page. Nothing is
// removed from the model: `collapse` says what is hidden, and every box that stands for
// others says how many. fold() applies it; suggestFolds() works out what to hide.
import { ownershipTree } from './tree.mjs';

const count = (n, what = 'companies') => `${n} ${n === 1 ? 'company' : what}`;
/** A name that is only a number of companies, which has to go on being right when some are added or deleted. */
const COUNTED = /^\d+ (dormant )?compan(?:y|ies)$/;
const memberOf = (raw, id) => ['groups', 'overlays'].map((k) => (raw[k] ?? []).filter((x) => x.members.includes(id)).map((x) => x.id).join()).join('|');

/** The share of an owner in several companies: theirs if it is the same in all, or a label for the range. */
function commonShare(holdings, dual) {
  const same = (key) => holdings.every((h) => h[key] === holdings[0][key]), pcts = holdings.map((h) => h.pct);
  const style = same('style') && holdings[0].style ? { style: holdings[0].style } : {};
  if (['pct', 'label', 'voting_pct'].every(same) && (holdings[0].label ?? holdings[0].pct) !== undefined) {
    const { pct, label, voting_pct } = holdings[0];
    return Object.fromEntries(Object.entries({ pct, label, voting_pct, ...style }).filter(([, v]) => v !== undefined));
  }
  if (!same('label') || holdings[0].label || pcts.some((p) => p === undefined) || (dual && !same('voting_pct'))) return { label: 'various', ...style };
  return same('pct') ? { pct: pcts[0], ...style } : { label: `${Math.min(...pcts)}% to ${Math.max(...pcts)}%`, ...style };
}

/** What a chart would say about these companies, and does not once they are out of sight. */
function unsaid(entities) {
  const some = (n, what) => (n ? [`${what} of ${count(n)}`] : []), having = (fn) => entities.filter(fn).length;
  return [...some(having((e) => e.tags?.length), 'the role'), ...some(having((e) => e.status && e.status !== 'dormant'), 'the status'),
    ...some(having((e) => e.footnotes?.length), 'the footnotes'), ...some(having((e) => e.other_holders), 'the other holders')];
}

function countries(entities) {
  const all = [...new Set(entities.map((e) => e.jurisdiction).filter(Boolean))].sort();
  return all.length > 3 ? `${all.length} countries` : all.join(', ') || undefined;
}

/** Everything under a company that can be hidden: a company that also has an owner, or owns
 * something, on the visible part of the chart has to stay, with those above it. */
function hiddenBelow(id, { g, owners, kids, main, beside }) {
  const hidden = new Set(), take = (x) => { for (const k of kids.get(x)) if (!hidden.has(k)) { hidden.add(k); take(k); } };
  take(id);
  const investors = new Set([...hidden].flatMap((x) => beside.get(x)));
  const inside = (x) => x === id || hidden.has(x) || investors.has(x);
  for (let changed = true; changed;) {
    changed = false;
    for (const x of [...investors]) if (g.children.get(x).some((h) => !hidden.has(h.child))) { investors.delete(x); changed = true; }
    for (const x of [...hidden]) {
      if (owners.get(x).every((h) => inside(h.parent)) && g.children.get(x).every((h) => hidden.has(h.child))) continue;
      for (let up = x; up !== id && hidden.has(up); up = main.get(up)) hidden.delete(up);
      changed = true;
    }
  }
  return { companies: hidden, investors };
}

/** { model, findings }: the model as drawn, and what in `collapse` cannot be done. */
export function fold(raw) {
  const findings = [];
  if (!raw.collapse?.length) return { model: raw, findings };
  const tree = ownershipTree(raw), { g, owners } = tree;
  const nm = (id) => g.byId.get(id)?.name ?? `"${id}"`;
  const wrong = (subject, message) => findings.push({ code: 'cannot-group', severity: 'error', subject, message });
  const hidden = new Set(), below = new Map(), boxes = [];
  for (const c of raw.collapse) {
    if (!c.below) continue;
    if (!g.byId.has(c.below)) { wrong(c.below, `The chart hides what is below "${c.below}", but no company has that id. Remove the setting.`); continue; }
    const { companies, investors } = hiddenBelow(c.below, tree);
    for (const id of [...companies, ...investors]) hidden.add(id);
    if (companies.size) below.set(c.below, { hides: companies.size, ...(investors.size && { hides_owners: investors.size }) });
    else findings.push({ code: 'nothing-to-group', severity: 'warn', subject: c.below, message: `Nothing below ${nm(c.below)} can be hidden${tree.kids.get(c.below).length ? ', because the companies there also have owners or holdings elsewhere on the chart' : ''}.` });
  }
  for (const c of raw.collapse) {
    if (c.below) continue;
    const ids = c.members.filter((id) => g.byId.has(id) && !hidden.has(id));
    const missing = c.members.find((id) => !g.byId.has(id));
    if (missing) { wrong(missing, `The box "${c.label}" includes "${missing}", but no company has that id. Remove it from the box.`); continue; }
    if (!ids.length) continue;
    const odd = ids.find((id) => g.children.get(id).length), owner = owners.get(ids[0])[0]?.parent;
    const other = ids.find((id) => owners.get(id).length !== (owner ? 1 : 0) || owners.get(id)[0]?.parent !== owner);
    const apart = ids.find((id) => memberOf(raw, id) !== memberOf(raw, ids[0]));
    if (odd) { wrong(odd, `${nm(odd)} cannot be part of the box "${c.label}", because it owns other companies. Take it out of the box.`); continue; }
    if (other) { wrong(other, `${nm(other)} cannot be part of the box "${c.label}", because its owners are not those of ${nm(ids[0])}. Take it out of the box.`); continue; }
    if (apart) { wrong(apart, `${nm(apart)} cannot be part of the box "${c.label}", because it is not in the same groups and perimeters as ${nm(ids[0])}. Take it out of the box.`); continue; }
    let id = `box-${ids[0]}`;
    while (g.byId.has(id)) id += '-x';
    const members = ids.map((x) => g.byId.get(x));
    for (const x of ids) hidden.add(x);
    boxes.push({ at: ids[0], ids, entity: { id, name: COUNTED.test(c.label) ? count(ids.length, c.label.includes('dormant') ? 'dormant companies' : 'companies') : c.label, jurisdiction: countries(members), stands_for: ids },
      holding: owner && { parent: owner, child: id, ...commonShare(ids.map((x) => owners.get(x)[0]), raw.diagram?.dual_pct) } });
  }
  if (!hidden.size) return { model: raw, findings };

  const first = new Map(boxes.map((b) => [b.at, b])), boxOf = new Map(boxes.flatMap((b) => b.ids.map((x) => [x, b.entity.id])));
  const entities = raw.entities.flatMap((e) => (first.has(e.id) ? [first.get(e.id).entity] : hidden.has(e.id) ? [] : [below.has(e.id) ? { ...e, ...below.get(e.id) } : e]));
  const here = new Set(entities.map((e) => e.id)), at = (id) => boxOf.get(id) ?? id;
  const holdings = [...raw.holdings.filter((h) => here.has(h.parent) && here.has(h.child)), ...boxes.flatMap((b) => b.holding ?? [])].filter((h) => here.has(h.parent));
  const missed = unsaid(raw.entities.filter((e) => hidden.has(e.id)));
  if (missed.length) findings.push({ code: 'details-hidden', severity: 'warn', subject: 'collapse', message: `Companies that are grouped do not show everything the chart knows: ${missed.join(', ')}. Show those companies if it matters here.` });
  const { collapse, ...model } = { ...raw, entities, holdings };
  for (const key of ['groups', 'overlays']) if (raw[key]) model[key] = raw[key].map((x) => ({ ...x, members: [...new Set(x.members.map(at))].filter((id) => here.has(id)) })).filter((x) => x.members.length);
  for (const c of raw.callouts ?? []) if (!here.has(c.target)) findings.push({ code: 'note-hidden', severity: 'warn', subject: c.target, message: `The note on ${nm(c.target)} is not shown, because that company is inside a box that stands for several.` });
  if (raw.callouts) model.callouts = raw.callouts.filter((c) => here.has(c.target));
  if (raw.pins) model.pins = raw.pins.filter((p) => here.has(p.id));
  if (raw.routes) model.routes = raw.routes.filter((r) => holdings.some((h) => h.parent === r.parent));
  if (raw.links) {
    model.links = raw.links.map((l) => ({ ...l, from: at(l.from), to: at(l.to) })).filter((l) => here.has(l.from) && here.has(l.to) && l.from !== l.to);
    if (model.links.length < raw.links.length) findings.push({ code: 'link-hidden', severity: 'warn', subject: 'links', message: `${raw.links.length - model.links.length} of the loans and other links are not shown, because they are with companies that are hidden.` });
  }
  if (raw.footnotes) { const cited = new Set(entities.flatMap((e) => e.footnotes ?? [])); model.footnotes = raw.footnotes.filter((f) => cited.has(f.id)); }
  return { model, findings };
}

/**
 * What to hide, for a branch size: branches of up to `size` companies are drawn as their
 * head alone, and three or more companies with the same owner and nothing beneath them as
 * one box. Companies that carry a role, a status, a note or a third party stay in sight. Size 0 only
 * does the second. Returns { collapse, boxes } with the number of boxes left.
 */
export function suggestFolds(raw, size) {
  const tree = ownershipTree(raw), { g, owners, kids, roots } = tree;
  const special = new Set([...(raw.callouts ?? []).map((c) => c.target), ...(raw.links ?? []).flatMap((l) => [l.from, l.to]), ...(raw.diagram.effective ? [raw.diagram.effective] : [])]);
  const plain = (e) => !special.has(e.id) && !e.external && !e.tags?.length && !e.footnotes?.length && (!e.status || e.status === 'dormant') && (e.kind ?? 'entity') === 'entity';
  const hides = new Map();
  const within = (id) => { let n = 0; for (const k of kids.get(id)) n += 1 + within(k); hides.set(id, n); return n; };
  roots.forEach(within);
  const notable = new Map();
  const look = (id) => { let any = false; for (const k of kids.get(id)) { const x = look(k); any ||= x || !plain(g.byId.get(k)); } notable.set(id, any); return any; };
  roots.forEach(look);
  const collapse = [];
  const visit = (id) => {
    if (hides.get(id) > 1 && hides.get(id) <= size && !notable.get(id)) {
      const { companies } = hiddenBelow(id, tree);
      if (companies.size > 1) { collapse.push({ below: id }); if (companies.size === hides.get(id)) return; }
    }
    const alike = new Map();
    for (const k of kids.get(id)) {
      const e = g.byId.get(k), h = owners.get(k);
      if (g.children.get(k).length || h.length !== 1 || !plain(e) || e.other_holders) { visit(k); continue; }
      const key = [size > 3 || h[0].pct, h[0].label, raw.diagram?.dual_pct && h[0].voting_pct, h[0].style, e.status, memberOf(raw, k)].join('|');
      alike.set(key, [...(alike.get(key) ?? []), k]);
    }
    for (const ids of alike.values()) {
      if (ids.length < 3) continue;
      const { status } = g.byId.get(ids[0]);
      collapse.push({ label: count(ids.length, status === 'dormant' ? 'dormant companies' : 'companies'), members: ids });
    }
  };
  roots.forEach(visit);
  return { collapse, boxes: fold({ ...raw, collapse }).model.entities.length };
}
