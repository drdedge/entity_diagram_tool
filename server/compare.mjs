// Getting two versions of a chart ready to be compared, and saying in words what changed.
// The engine compares by id. People compare by name: the same group typed twice, or
// imported from a spreadsheet, has different ids for the same company. So the later
// version first takes on the earlier one's ids wherever the names agree.
import { applyPatch } from '../src/core/patch.mjs';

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
export function alignIds(from, to) {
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
export function fillIn(sheet, other) {
  const next = structuredClone(sheet), was = new Map(other.entities.map((e) => [e.id, e])), here = new Set(next.entities.map((e) => e.id));
  const silent = ['jurisdiction', 'tags', 'footnotes', 'other_holders', 'kind', 'external', 'short', 'wide'].filter((k) => !next.entities.some((e) => e[k] !== undefined));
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

/* ------------------------------------------------------------- in words -- */
const regions = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
const country = (c) => { try { return regions.of(c) ?? c; } catch { return c; } };
const join = (names) => names.join(', ').replace(/, ([^,]*)$/, ' and $1');
const shown = (h) => h.label ?? (typeof h.pct === 'number' ? `${h.pct}%` : null);

/**
 * What a person would say changed: one row per company or outline, as
 * { type: 'added' | 'removed' | 'changed', id, title, lines }. Without `outlines`, only companies.
 */
export function describe(from, to, { outlines = true } = {}) {
  const was = new Map(from.entities.map((e) => [e.id, e])), now = new Map(to.entities.map((e) => [e.id, e]));
  const name = (id) => (now.get(id) ?? was.get(id))?.name ?? id;
  const holders = (m, id) => m.holdings.filter((h) => h.child === id);
  const heldBy = (list) => list.map((h) => `${name(h.parent)}${shown(h) ? ` (${shown(h)})` : ''}`);
  const rows = [];
  for (const e of to.entities) {
    if (was.has(e.id)) continue;
    const held = holders(to, e.id);
    rows.push({ type: 'added', id: e.id, title: e.name, lines: held.length ? [`Owned by ${join(heldBy(held))}`] : [] });
  }
  for (const e of from.entities) {
    if (now.has(e.id)) continue;
    const held = holders(from, e.id);
    rows.push({ type: 'removed', id: e.id, title: e.name, lines: held.length ? [`Was owned by ${join(heldBy(held))}`] : [] });
  }
  for (const e of to.entities) {
    const o = was.get(e.id);
    if (!o) continue;
    const lines = [], a = holders(from, e.id), b = holders(to, e.id);
    if (o.name !== e.name) lines.push(`Renamed from ${o.name}`);
    const gone = a.filter((h) => !b.some((x) => x.parent === h.parent)), fresh = b.filter((h) => !a.some((x) => x.parent === h.parent));
    if (gone.length === 1 && fresh.length === 1 && shown(gone[0]) === shown(fresh[0])) lines.push(`Moved from ${name(gone[0].parent)} to ${name(fresh[0].parent)}${shown(fresh[0]) ? ` (${shown(fresh[0])})` : ''}`);
    else {
      for (const h of gone) lines.push(`No longer owned by ${name(h.parent)}${shown(h) ? ` (was ${shown(h)})` : ''}`);
      for (const h of fresh) lines.push(`Now owned by ${name(h.parent)}${shown(h) ? ` (${shown(h)})` : ''}`);
    }
    for (const h of b) {
      const old = a.find((x) => x.parent === h.parent);
      if (!old) continue;
      if (shown(old) !== shown(h)) lines.push(`${name(h.parent)}: ${shown(old) ?? 'no %'} → ${shown(h) ?? 'no %'}`);
      if (old.voting_pct !== h.voting_pct) lines.push(`${name(h.parent)}, votes: ${old.voting_pct ?? '–'}% → ${h.voting_pct ?? '–'}%`);
    }
    const word = (label, x, y) => { if ((x ?? '') !== (y ?? '')) lines.push(`${label}: ${x || 'none'} → ${y || 'none'}`); };
    word('Country', o.jurisdiction && country(o.jurisdiction), e.jurisdiction && country(e.jurisdiction));
    word('Role', (o.tags ?? []).join(', '), (e.tags ?? []).join(', '));
    word('Rest held by', o.other_holders, e.other_holders);
    const notes = (m, x) => (x.footnotes ?? []).map((n) => (m.footnotes ?? []).find((f) => f.id === n)?.text).filter(Boolean).join(' / ');
    word('Note', notes(from, o), notes(to, e));
    if (lines.length) rows.push({ type: 'changed', id: e.id, title: e.name, lines });
  }
  for (const key of outlines ? ['groups', 'overlays'] : []) {
    const old = from[key] ?? [], cur = to[key] ?? [];
    for (const g of cur) {
      const o = old.find((x) => x.id === g.id);
      if (!o) { rows.push({ type: 'added', id: g.id, outline: true, title: g.label, lines: [`Around ${join(g.members.map(name))}`] }); continue; }
      const joined = g.members.filter((m) => !o.members.includes(m)), left = o.members.filter((m) => !g.members.includes(m) && now.has(m));
      const lines = [o.label !== g.label && `Renamed from ${o.label}`, joined.length && `Joined: ${join(joined.map(name))}`, left.length && `Left: ${join(left.map(name))}`].filter(Boolean);
      if (lines.length) rows.push({ type: 'changed', id: g.id, outline: true, title: g.label, lines });
    }
    for (const o of old) if (!cur.some((g) => g.id === o.id)) rows.push({ type: 'removed', id: o.id, outline: true, title: o.label, lines: [`Was around ${join(o.members.map(name))}`] });
  }
  const order = ['added', 'removed', 'changed'];
  return rows.sort((x, y) => order.indexOf(x.type) - order.indexOf(y.type));
}
