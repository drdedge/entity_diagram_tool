// What a person can do to a chart, each as one patch. Nothing here positions anything:
// "position" changes are recorded nudges that the engine applies.
import { S, select, company, companies, groups, perimeters, nameOf, ownersOf, ownedBy, holding, isBelow, cardOf, selectedCompanies, links, linkId, linkOf, groupingOf, groupingKey } from './state.mjs';
import { commit, undo, settled } from './edits.mjs';
import { toast, plural, announce } from './dom.mjs';
import { post } from './api.mjs';
import { siblings, reading, movesFor, landed, keptBy, stepSpot } from './order.mjs';
import { ROLE_NAMES, equalShares, listNames, pctText } from './words.mjs';

/* -------------------------------------------------------------- companies -- */
function freeId(stem) {
  const taken = new Set([...companies(), ...groups(), ...perimeters()].map((x) => x.id));
  for (let i = 1; ; i++) if (!taken.has(`${stem}-${i}`)) return `${stem}-${i}`;
}
const NEW = 'New company';
/** Containers a new subsidiary joins because its owner is in them. */
const inherit = (from, id) => groups().filter((g) => g.members.includes(from)).map((g) => ({ id: g.id, members: [...g.members, id] }));

export function addCompany() {
  const id = freeId('company');
  commit({ entities: [{ id, name: NEW }] });
  return id;
}
export function addSubsidiary(owner, name) {
  const id = freeId('company');
  const joins = inherit(owner, id), folded = groupingOf(owner); // out of sight is no place for something new
  commit({ entities: [{ id, name: name || NEW }], holdings: [{ parent: owner, child: id, pct: 100 }], ...(joins.length && { groups: joins }), ...(folded && { remove_collapse: [groupingKey(folded)] }) });
  return id;
}
export function addSibling(of) {
  const first = ownersOf(of)[0];
  if (first) return addSubsidiary(first.parent);
  return addCompany();
}

/** The share of one more owner: what the others leave free. When they already hold 100% it
 * stays blank, because only the person knows who gave up what. */
function sharesWith(child) {
  const now = ownersOf(child);
  const sum = now.reduce((a, x) => a + (x.pct ?? 0), 0);
  if (!now.length) return 100;
  const gap = Math.round((100 - sum) * 10000) / 10000;
  return gap > 0 ? gap : null;
}
/** `owner` is an existing company's id or, with `name` (or nothing), a new one. */
export function addOwner(child, { owner, name } = {}) {
  if (owner && ownersOf(child).some((x) => x.parent === owner)) { toast(`${nameOf(owner)} already owns ${nameOf(child)}.`); return null; }
  if (owner && isBelow(owner, child)) { toast(`${nameOf(child)} owns ${nameOf(owner)}, so it cannot also be owned by it.`, { kind: 'warn' }); return null; }
  const id = owner ?? freeId('company');
  const now = ownersOf(child), pct = sharesWith(child);
  const patch = { holdings: [{ parent: id, child, ...(pct !== null && { pct }) }] };
  if (!owner) patch.entities = [{ id, name: name || NEW }];
  commit(patch);
  if (pct === null) toast(now.length === 1 ? `Now enter the share of ${name || nameOf(id)}. ${nameOf(now[0].parent)} will have the rest.` : `The other owners of ${nameOf(child)} already hold 100%. Set the new share.`, { kind: 'warn', actions: [['Undo', undo]] });
  else if (name) toast(`Added ${name} as a new company.`, { actions: [['Undo', undo]] });
  return id;
}
/** A holding that is meant to stay under 100% says so on the slide, not only here. */
export function heldByOthers(id, rest) {
  const n = Math.max(0, ...(S.model.footnotes ?? []).map((f) => f.id)) + 1;
  return commit({ entities: [{ id, other_holders: `${rest}% held by others`, footnotes: [...(company(id).footnotes ?? []), n] }], footnotes: [{ id: n, text: `The remaining ${rest}% of ${nameOf(id)} is held by others.` }] });
}
/** Change one share. With exactly two owners that made 100%, the other one follows. */
export function setShare(parent, child, pct, { balance = true } = {}) {
  const owners = ownersOf(child);
  const patch = { holdings: [{ parent, child, pct }] };
  let said = null;
  const other = owners.find((x) => x.parent !== parent);
  const mine = owners.find((x) => x.parent === parent);
  if (balance && pct !== null && owners.length === 2 && Math.abs((mine?.pct ?? 0) + (other.pct ?? 0) - 100) < 1e-6) {
    const rest = Math.round((100 - pct) * 10000) / 10000;
    patch.holdings.push({ parent: other.parent, child, pct: rest });
    said = `${nameOf(parent)} ${pctText(pct)}, ${nameOf(other.parent)} ${pctText(rest)}.`;
  }
  const done = commit(patch);
  if (said) toast(said, { actions: [['Undo', undo]] });
  return done;
}
export function splitEqually(child) {
  const owners = ownersOf(child), shares = equalShares(owners.length);
  return commit({ holdings: owners.map((x, i) => ({ parent: x.parent, child, pct: shares[i] })) });
}

export const canOwn = (owner, child) => owner !== child && !isBelow(owner, child);
/** Move companies under another owner, keeping each %. `replacing` names the owner that
 * gives way when a company has several. `spot` is a place among the new siblings. */
export function reparent(ids, owner, replacing, spot) {
  const moved = [], patch = { holdings: [], remove_holdings: [] };
  for (const child of ids) {
    if (!canOwn(owner, child)) continue;
    const now = ownersOf(child);
    if (now.some((x) => x.parent === owner)) continue;
    const old = now.find((x) => x.parent === (replacing ?? now[0]?.parent));
    if (old) {
      const { parent, child: c, ...keep } = old;
      patch.holdings.push({ ...keep, parent: owner, child });
      patch.remove_holdings.push({ parent, child });
    } else patch.holdings.push({ parent: owner, child, pct: 100 });
    moved.push(child);
  }
  // A hand-made position was for the old place in the tree.
  const pins = (S.model.pins ?? []).filter((p) => moved.includes(p.id)).map((p) => p.id);
  if (pins.length) patch.remove_pins = pins;
  if (!moved.length) return false;
  if (spot) patch.move_entities = movesFor(S.model, moved, spot);
  commit(patch);
  toast(`${listNames(moved.map(nameOf))} now ${moved.length > 1 ? 'sit' : 'sits'} under ${nameOf(owner)}.`, { actions: [['Undo', undo]] });
  return true;
}

/* ------------------------------------------------------------------ order -- */
/** The companies that can trade places with these, or none if they are not all in one row. */
export function rowOf(ids) {
  const list = S.geometry && cardOf(ids[0]) ? siblings(S.model, S.geometry, ids[0]) : [];
  return list.length > ids.length && ids.every((x) => list.includes(x)) ? list : [];
}
/** Put companies between two of their siblings. Resolves false, having said why, if the
 * layout has to keep them where they are. */
export async function reorder(ids, spot) {
  const list = rowOf(ids), kept = keptBy(S.model, list, ids, spot);
  const pins = ids.filter(isMoved);
  const patch = { move_entities: movesFor(S.model, list.filter((x) => ids.includes(x)), spot), ...(pins.length && { remove_pins: pins }) };
  const right = (geo) => landed(reading({ ...S.model, pins: S.model.pins?.filter((p) => !pins.includes(p.id)) }, geo, list), ids, spot);
  // The layout has reasons of its own to put a card somewhere, so look before leaping.
  if (await settled()) {
    const r = await post('/api/preview', { path: S.doc.path, patch });
    if (r.geometry && !right(r.geometry)) { if (kept) cannotGo(ids, kept, () => reorder(kept.together, spot)); else staysPut(ids, spot, list); return false; }
  }
  return commit(patch);
}
function cannotGo(ids, { outline, leaving, together }, all) {
  const who = listNames(ids.map(nameOf));
  toast(leaving ? `${who} stays beside the rest of “${outline.label}”, so that one outline fits round them.` : `“${outline.label}” is kept together so that its outline fits round it. ${who} cannot go in the middle.`,
    { kind: 'warn', ms: 9000, actions: leaving ? [[`Move all ${together.length} together`, all]] : [] });
}
function staysPut(ids, { left, right }, list) {
  const parents = (x) => ownersOf(x).map((o) => o.parent), shared = parents(list.find((x) => parents(x).length === 1) ?? ids[0]);
  const partner = (x) => x && parents(x).find((o) => !shared.includes(o));
  const why = [...ids, left, right].find(partner), hand = 'To place a card by hand, hold Alt while dragging it.';
  toast(why ? `${nameOf(why)} is drawn next to its other owner, ${nameOf(partner(why))}, so ${ids.includes(why) ? 'it stays there' : `${listNames(ids.map(nameOf))} cannot go on that side`}. ${hand}`
    : `The layout keeps ${listNames(ids.map(nameOf))} where it is. ${hand}`, { kind: 'warn', ms: 9000 });
}
let stepping = Promise.resolve();
/** Move companies one place left (-1) or right (1). Quick presses queue up. */
export const moveAlong = (ids, dir) => (stepping = stepping.then(async () => {
  if (!await settled()) return;
  const list = rowOf(ids);
  if (!list.length) { toast(ids.length > 1 ? 'Only companies under the same owner can be moved along together.' : `${nameOf(ids[0])} has nothing beside it to change places with.`); return; }
  const { spot, blocked } = stepSpot(S.model, list, ids, dir);
  if (spot) { if (await reorder(ids, spot)) announce(`${listNames(ids.map(nameOf))} moved ${spot.right ? `before ${nameOf(spot.right)}` : `after ${nameOf(spot.left)}`}`); }
  else if (blocked) cannotGo(ids, blocked, () => moveAlong(blocked.together, dir));
  else announce(`Already at the ${dir < 0 ? 'left' : 'right'}-hand end`);
}).catch(() => {}));

export const setCompany = (id, fields) => commit({ entities: [{ id, ...fields }] });
export function setRole(ids, role) {
  return commit({ entities: ids.map((id) => {
    const e = company(id);
    const tags = [...(role ? [role] : []), ...(e.tags ?? []).filter((t) => !ROLE_NAMES.includes(t))];
    const out = { id, tags: tags.length ? tags : null };
    if (role === 'JV Partner' && !ownersOf(id).length) out.external = true; // drawn to the side, as third parties are
    return out;
  }) });
}

/* --------------------------------------------------------------- deleting -- */
export function removeSelected() {
  const by = (t) => S.sel.filter((s) => s.type === t).map((s) => s.id);
  const nodes = [...by('node'), ...by('box').flatMap((id) => cardOf(id).stands_for)], edges = by('edge').map(holding).filter(Boolean), boxes = by('group'), rings = by('overlay'), lines = by('link').filter((id) => { const l = linkOf(id); return !nodes.includes(l.from) && !nodes.includes(l.to); });
  if (!S.sel.length) return;
  if (nodes.length === companies().length) { toast('A chart needs at least one company.', { kind: 'warn' }); return; }
  const patch = {};
  if (nodes.length) {
    patch.remove_entities = nodes;
    const pins = (S.model.pins ?? []).filter((p) => nodes.includes(p.id)).map((p) => p.id);
    if (pins.length) patch.remove_pins = pins;
    const calls = (S.model.callouts ?? []).filter((c) => nodes.includes(c.target)).map((c) => c.target);
    if (calls.length) patch.remove_callouts = calls;
    const routes = (S.model.routes ?? []).filter((r) => nodes.includes(r.parent));
    if (routes.length) patch.remove_routes = routes.map(({ parent, row }) => ({ parent, row }));
    Object.assign(patch, tidyNotes(companies().filter((e) => !nodes.includes(e.id)).map((e) => ({ id: e.id, footnotes: e.footnotes ?? [] })), S.model.footnotes ?? []));
  }
  if (edges.length) patch.remove_holdings = edges.map(({ parent, child }) => ({ parent, child }));
  if (boxes.length) {
    patch.remove_groups = boxes;
    const inner = groups().filter((g) => boxes.includes(g.parent) && !boxes.includes(g.id)).map((g) => ({ id: g.id, parent: null }));
    if (inner.length) patch.groups = inner;
  }
  if (rings.length) patch.remove_overlays = rings;
  if (lines.length) patch.remove_links = lines;
  const what = nodes.length === 1 && S.sel.length === 1 ? nameOf(nodes[0]) : edges.length === 1 && S.sel.length === 1 ? 'the ownership link'
    : S.sel.length === 1 ? lines.length ? 'the link' : nodes.length ? plural(nodes.length, 'company', 'companies') : 'the outline' : plural(S.sel.length, 'item');
  // Deleting a holding company usually means its owner now holds what it held.
  const up = nodes.length === 1 ? ownersOf(nodes[0]) : [], down = nodes.length === 1 ? ownedBy(nodes[0]) : [];
  const relink = up.length === 1 && down.length ? { holdings: down.filter((x) => !ownersOf(x.child).some((o) => o.parent === up[0].parent)).map((x) => ({ ...x, parent: up[0].parent })) } : null;
  const heir = relink && nameOf(up[0].parent);
  select([]);
  commit(patch);
  toast(`Deleted ${what}.`, { actions: [['Undo', undo], ...(relink?.holdings.length ? [[`Attach its subsidiaries to ${heir}`, () => commit(relink)]] : [])] });
}

/* ------------------------------------------------- groups and perimeters -- */
const kindOf = { group: { key: 'groups', list: groups, label: 'New group' }, overlay: { key: 'overlays', list: perimeters, label: 'Guarantor Group' } };
export function createOutline(type, ids) {
  const { key, list, label } = kindOf[type];
  const id = freeId(type === 'group' ? 'group' : 'perimeter');
  const styles = Object.keys(S.theme?.colour?.overlay ?? {});
  const extra = type === 'overlay' ? { style: styles.find((s) => /green/.test(s)) ?? styles[0] ?? 'dashed-accent' } : {};
  commit({ [key]: [{ id, label: list().some((x) => x.label === label) ? `${label} ${list().length + 1}` : label, members: ids, ...extra }] });
  select({ type, id });
  return id;
}
export const setOutline = (type, id, fields) => commit({ [kindOf[type].key]: [{ id, ...fields }] });
export function toggleMember(type, id, member) {
  const g = kindOf[type].list().find((x) => x.id === id);
  const members = g.members.includes(member) ? g.members.filter((m) => m !== member) : [...g.members, member];
  if (!members.length) return commit({ [`remove_${kindOf[type].key}`]: [id] });
  return setOutline(type, id, { members });
}

/* ----------------------------------------- several companies as one box -- */
/** Whether these can be drawn as one box: the same owner, in the same groups and outlines,
 * and nothing beneath them. src/core/fold.mjs has the last word. */
const boundsOf = (id) => [...groups(), ...perimeters()].filter((g) => g.members.includes(id)).map((g) => g.id).join();
export const canGroup = (ids) => ids.length > 1 && ids.every((id) => boundsOf(id) === boundsOf(ids[0])) && ids.every((id) => { const own = ownersOf(id); return !ownedBy(id).length && own.length === ownersOf(ids[0]).length && own.length < 2 && own[0]?.parent === ownersOf(ids[0])[0]?.parent; });
export function groupAsOne(ids) {
  // Any box that some of them are in already becomes part of the new one.
  const old = (S.model.collapse ?? []).filter((c) => c.members?.some((m) => ids.includes(m))), all = [...new Set([...ids, ...old.flatMap((c) => c.members)])];
  const made = { label: plural(all.length, 'company', 'companies'), members: all }, gone = old.map(groupingKey).filter((k) => k !== groupingKey(made));
  select([]);
  commit({ collapse: [made], ...(gone.length && { remove_collapse: gone }) }).then((ok) => { if (ok && cardOf(`box-${all[0]}`)) select({ type: 'box', id: `box-${all[0]}` }); });
}
export const hideBelow = (id) => commit({ collapse: [{ below: id }] });
export const showAll = (id) => commit({ remove_collapse: [groupingKey(groupingOf(id))] });
export const setGrouping = (id, fields) => commit({ collapse: [{ ...groupingOf(id), ...fields }] });

/* ------------------------------------------------------ loans and security -- */
export function addLink(from, to, type = 'loan') {
  if (links().some((l) => linkId(l) === linkId({ from, to, type }))) { toast('That link is already on the chart.'); return; }
  commit({ links: [{ from, to, type }] });
  select({ type: 'link', id: linkId({ from, to, type }) });
}
/** Its ends and its type are what tell one link from another, so changing them makes a new one. */
export function setLink(id, fields) {
  const was = linkOf(id), now = { ...was, ...fields }, key = linkId(now);
  if (key === id) { commit({ links: [{ from: was.from, to: was.to, type: was.type, ...fields }] }); return; }
  if (linkOf(key)) { toast('That link is already on the chart.'); return; }
  commit({ links: [now], remove_links: [id] });
  select({ type: 'link', id: key });
}

/* ------------------------------------------------------------------ notes -- */
/** Notes are numbered 1, 2, 3… in the order companies cite them, with no gaps. */
function tidyNotes(cites, notes) {
  const order = [];
  for (const c of cites) for (const n of c.footnotes) if (notes.some((x) => x.id === n) && !order.includes(n)) order.push(n);
  if (!notes.length) return {};
  const out = {};
  const footnotes = order.map((n, i) => ({ id: i + 1, text: notes.find((x) => x.id === n).text }));
  if (footnotes.length) out.footnotes = footnotes;
  const gone = notes.map((x) => x.id).filter((n) => n > order.length);
  if (gone.length) out.remove_footnotes = gone;
  const entities = cites.map((c) => {
    const f = c.footnotes.map((n) => order.indexOf(n) + 1).filter(Boolean).sort((a, b) => a - b);
    return { id: c.id, footnotes: f.length ? f : null, was: company(c.id)?.footnotes };
  }).filter((e) => JSON.stringify(e.footnotes ?? null) !== JSON.stringify(e.was ?? null)).map(({ was, ...e }) => e);
  if (entities.length) out.entities = entities;
  return out;
}
export const notesOf = (id) => (company(id)?.footnotes ?? []).map((n) => (S.model.footnotes ?? []).find((f) => f.id === n)).filter(Boolean);
/** Set the text of one of a company's notes; `n` null adds one, empty text removes it. */
export function setNote(id, n, text) {
  const notes = (S.model.footnotes ?? []).map((f) => ({ ...f }));
  const cites = companies().map((e) => ({ id: e.id, footnotes: [...(e.footnotes ?? [])] }));
  const mine = cites.find((c) => c.id === id);
  if (n === null) {
    if (!text) return false;
    const next = Math.max(0, ...notes.map((f) => f.id)) + 1;
    notes.push({ id: next, text });
    mine.footnotes.push(next);
  } else if (!text) mine.footnotes = mine.footnotes.filter((x) => x !== n);
  else return commit({ footnotes: [{ id: n, text }] });
  return commit(tidyNotes(cites, notes));
}
export const setCallout = (id, fields) => (fields.text === '' ? commit({ remove_callouts: [id] }) : commit({ callouts: [{ target: id, ...fields }] }));

/* ----------------------------------------------- position, by small nudges -- */
export function nudge(entries) {
  const pins = [], gone = [];
  for (const { id, dx = 0, dy = 0 } of entries) {
    const was = (S.model.pins ?? []).find((p) => p.id === id);
    const x = Math.round(((was?.dx ?? 0) + dx) * 100) / 100, y = Math.round(((was?.dy ?? 0) + dy) * 100) / 100;
    if (x || y) pins.push({ id, dx: x, dy: y, model_hash: null }); else if (was) gone.push(id);
  }
  if (!pins.length && !gone.length) return Promise.resolve(false);
  return commit({ ...(pins.length && { pins }), ...(gone.length && { remove_pins: gone }) });
}
export const isMoved = (id) => (S.model?.pins ?? []).some((p) => p.id === id);
export const resetPosition = (ids) => commit({ remove_pins: ids.filter(isMoved) });
/** Line the others up with the first one chosen, by the amounts the drawing shows. */
export function align(how) {
  const cards = selectedCompanies().map(cardOf).filter(Boolean), [first] = cards;
  const mid = (c) => c.x + c.w / 2;
  let moves;
  if (how === 'row') moves = cards.map((c) => ({ id: c.id, dy: first.y - c.y }));
  else if (how === 'centre') moves = cards.map((c) => ({ id: c.id, dx: mid(first) - mid(c) }));
  else {
    const s = [...cards].sort((a, b) => mid(a) - mid(b)), gap = (mid(s.at(-1)) - mid(s[0])) / (s.length - 1);
    moves = s.map((c, i) => ({ id: c.id, dx: mid(s[0]) + i * gap - mid(c) }));
  }
  moves = moves.filter((m) => Math.abs(m.dx ?? 0) >= 0.5 || Math.abs(m.dy ?? 0) >= 0.5);
  if (moves.length) nudge(moves); else toast('Already lined up.');
}
/** The shared line running from an owner to its subsidiaries, which can be raised or lowered. */
export function lineOf(id) {
  const e = S.geometry?.edges.find((x) => x.id === id);
  const bus = e && S.geometry.buses.find((b) => b.id === e.bus);
  if (!bus || !company(bus.parent)) return null;
  const row = bus.row ?? 0;
  return { parent: bus.parent, row, shift: (S.model.routes ?? []).find((r) => r.parent === bus.parent && (r.row ?? 0) === row)?.bar_shift ?? 0 };
}
export const shiftLine = ({ parent, row, shift }, by) => (by === null || shift + by === 0 ? commit({ remove_routes: [{ parent, row }] })
  : commit({ routes: [{ parent, row, bar_shift: shift + by, model_hash: null }] }));

