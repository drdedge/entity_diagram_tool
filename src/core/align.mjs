// Getting two versions of a chart ready to be compared. The engine compares by id. People
// compare by name: the same group typed twice, or imported from a spreadsheet, has different
// ids for the same company. So the later version first takes on the earlier one's ids
// wherever the names agree.
import { applyPatch } from './patch.mjs';

const plain = (s) => String(s ?? '').normalize('NFKD').toLowerCase().replace(/\blimited\b/g, 'ltd').replace(/[^\p{L}\p{N}]+/gu, '');

/** For each item of `to`, the id of the same thing in `from`: by name if that settles it,
 * otherwise by id. Ids the editor numbered itself prove nothing between unrelated charts. */
function matches(from, to, nameOf) {
  const count = (list) => { const n = new Map(); for (const x of list) { const k = plain(nameOf(x)); n.set(k, (n.get(k) ?? 0) + 1); } return n; };
  const inFrom = count(from), inTo = count(to), byName = new Map(from.map((x) => [plain(nameOf(x)), x.id]));
  const out = new Map(), used = new Set();
  const take = (id, was) => { out.set(id, was); used.add(was); };
  for (const x of to) { const same = from.find((y) => y.id === x.id); if (same && plain(nameOf(same)) === plain(nameOf(x))) take(x.id, x.id); }
  const related = out.size > 0;
  for (const x of to) {
    const k = plain(nameOf(x));
    if (!out.has(x.id) && k && inFrom.get(k) === 1 && inTo.get(k) === 1 && !used.has(byName.get(k))) take(x.id, byName.get(k));
  }
  for (const x of to) {
    if (!out.has(x.id) && !used.has(x.id) && from.some((y) => y.id === x.id) && (related || !/^(company|group|perimeter)-\d+$/.test(x.id))) take(x.id, x.id);
  }
  const taken = new Set([...from, ...to].map((x) => x.id));
  for (const x of to) {
    if (out.has(x.id)) continue;
    let id = x.id;
    if (from.some((y) => y.id === id)) for (let i = 2; taken.has(id); i++) id = `${x.id}-${i}`;
    taken.add(id); out.set(x.id, id);
  }
  return out;
}

/** `to`, using the ids `from` uses for the same companies, groups and perimeters. */
function alignIds(from, to) {
  const renames = [...matches(from.entities, to.entities, (e) => e.name)].filter(([a, b]) => a !== b).map(([a, b]) => ({ from: a, to: b }));
  const next = renames.length ? applyPatch(to, { rename_entities: renames }).model : structuredClone(to);
  for (const key of ['groups', 'overlays']) {
    if (!next[key]) continue;
    const ids = matches(from[key] ?? [], next[key], (g) => g.label);
    next[key] = next[key].map((g) => ({ ...g, id: ids.get(g.id), ...(g.parent !== undefined && { parent: ids.get(g.parent) ?? g.parent }) }));
  }
  return next;
}

/** A spreadsheet has nowhere to put outlines, notes and the like. What it cannot say is
 * taken from the other version, so that it does not read as having been removed. */
function fillIn(sheet, other) {
  const next = structuredClone(sheet), was = new Map(other.entities.map((e) => [e.id, e])), here = new Set(next.entities.map((e) => e.id));
  const silent = ['jurisdiction', 'tags', 'footnotes', 'other_holders', 'number', 'status', 'kind', 'external', 'short', 'wide'].filter((k) => !next.entities.some((e) => e[k] !== undefined));
  for (const e of next.entities) for (const k of silent) if (was.get(e.id)?.[k] !== undefined) e[k] = structuredClone(was.get(e.id)[k]);
  for (const key of ['groups', 'overlays']) {
    if (next[key] || !other[key]) continue;
    const kept = other[key].map((g) => ({ ...g, members: g.members.filter((m) => here.has(m)) })).filter((g) => g.members.length);
    if (kept.length) next[key] = kept;
  }
  if (!next.footnotes && silent.includes('footnotes') && other.footnotes) next.footnotes = structuredClone(other.footnotes);
  const { theme, density, label_policy: labels, target } = other.diagram ?? {};
  next.diagram = { ...JSON.parse(JSON.stringify({ theme, density, label_policy: labels, target })), ...next.diagram };
  return next;
}

/** Two versions as models that can be compared; `sheet` says which came from a spreadsheet. */
export function align([a, b], sheet) {
  const before = a, after = alignIds(a, b);
  if (sheet[0] && !sheet[1]) return [fillIn(before, after), after];
  if (sheet[1] && !sheet[0]) return [before, fillIn(after, before)];
  return [before, after];
}
