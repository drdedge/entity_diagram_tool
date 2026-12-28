// A deterministic structural patch over a model: rename, upsert by identity, move, remove
// by identity, then tidy up whatever referred to something removed. Order is otherwise
// preserved, and the same model with the same patch gives the same bytes. The page runs this
// file too, so that the screen can change before the server answers.

/** Identity of a route hint: one per parent and wrapped row. */
const routeKey = (r) => `${r.parent}:${r.row ?? 0}`;

const holdingKey = (h) => `${h.parent}->${h.child}`;
const byId = (x) => x.id;
const IDENTITY = {
  entities: byId, holdings: holdingKey, groups: byId, overlays: byId, footnotes: byId,
  callouts: (c) => c.target, collapse: (c) => (c.below ? `below:${c.below}` : `box:${c.members?.[0]}`), links: (l) => `${l.from}->${l.to}:${l.type}`, pins: byId, routes: routeKey,
  annotations: (a) => `${a.target}\n${a.text}`,
};
const LISTS = Object.keys(IDENTITY);
const REQUIRED = ['entities', 'holdings'];
const KNOWN = new Set(['diagram', 'layout_hint', 'rename_entities', 'move_entities', ...LISTS, ...LISTS.map((k) => `remove_${k}`)]);

export class PatchError extends Error {}
const bad = (reason) => { throw new PatchError(reason); };
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** `patch` over `base`, field by field; null removes a field. */
function merge(base, patch) {
  const out = { ...base, ...patch };
  for (const [k, v] of Object.entries(patch)) if (v === null) delete out[k];
  return out;
}

/** The change that makes `collapse` be `next` and nothing else. */
export function groupingPatch(model, next) {
  const kept = new Set(next.map(IDENTITY.collapse)), gone = (model.collapse ?? []).map(IDENTITY.collapse).filter((k) => !kept.has(k));
  return { ...(next.length && { collapse: next }), ...(gone.length && { remove_collapse: gone }) };
}

/** In a remove list an item may be the object or its key; a bare route parent means row 0. */
function removalKey(list, x) {
  if (isObj(x)) return IDENTITY[list](x);
  return list === 'routes' && !String(x).includes(':') ? `${x}:0` : x;
}

function check(patch) {
  const unknown = Object.keys(patch).filter((k) => !KNOWN.has(k));
  if (unknown.length) bad(`the change contains ${unknown.map((k) => `"${k}"`).join(', ')}, which is not something that can be changed (expected: ${[...KNOWN].join(', ')})`);
  for (const [k, v] of Object.entries(patch)) {
    if (v === null && !REQUIRED.includes(k)) continue;
    if (k === 'diagram' || k === 'layout_hint') { if (!isObj(v)) bad(`"${k}" must be a set of fields`); continue; }
    if (!Array.isArray(v)) bad(`"${k}" must be a list`);
    if (!k.startsWith('remove_') && !v.every(isObj)) bad(`every entry in "${k}" must be a set of fields`);
  }
}

/** Change entity ids everywhere they are used. All renames happen at once, so ids can be swapped. */
function rename(model, renames) {
  const to = new Map();
  const ids = new Set(model.entities.map(byId));
  for (const r of renames) {
    if (typeof r.from !== 'string' || typeof r.to !== 'string' || !r.to) bad('each entry in "rename_entities" needs "from" and "to"');
    if (!ids.has(r.from)) bad(`cannot rename "${r.from}": no company has that id`);
    if (to.has(r.from)) bad(`"${r.from}" is renamed twice`);
    to.set(r.from, r.to);
  }
  const after = [...ids].map((id) => to.get(id) ?? id);
  const clash = after.find((id, i) => after.indexOf(id) !== i);
  if (clash) bad(`cannot rename to "${clash}": another company already has that id`);

  const id = (x) => to.get(x) ?? x;
  const each = (key, fn) => { if (model[key]) model[key] = model[key].map(fn); };
  each('entities', (e) => ({ ...e, id: id(e.id) }));
  each('holdings', (h) => ({ ...h, parent: id(h.parent), child: id(h.child) }));
  for (const key of ['groups', 'overlays', 'collapse']) each(key, (x) => ({ ...x, ...(x.below ? { below: id(x.below) } : { members: (x.members || []).map(id) }) }));
  each('links', (l) => ({ ...l, from: id(l.from), to: id(l.to) }));
  if (to.has(model.diagram?.effective)) model.diagram.effective = id(model.diagram.effective);
  each('pins', (p) => ({ ...p, id: id(p.id) }));
  each('routes', (r) => ({ ...r, parent: id(r.parent) }));
  for (const key of ['callouts', 'annotations']) each(key, (c) => ({ ...c, target: id(c.target) }));
  return [...to].map(([a, b]) => `entities: renamed ${a} to ${b}`);
}

/** Take companies to a new place in the list, which is the order the layout reads siblings
 * in. Each move is { id, before } or { id, after }; they happen one after another. */
function moveEntities(entities, moves) {
  const list = entities.slice(), notes = [];
  for (const m of moves) {
    const side = m.before !== undefined ? 'before' : 'after', to = m[side];
    if (typeof m.id !== 'string' || typeof to !== 'string' || (m.before !== undefined && m.after !== undefined)) bad('each entry in "move_entities" needs "id" and either "before" or "after"');
    for (const x of [m.id, to]) if (!list.some((e) => e.id === x)) bad(`cannot move "${m.id}" ${side} "${to}": no company has the id "${x}"`);
    if (m.id === to) bad(`cannot move "${m.id}" ${side} itself`);
    const [item] = list.splice(list.findIndex((e) => e.id === m.id), 1);
    list.splice(list.findIndex((e) => e.id === to) + (side === 'after' ? 1 : 0), 0, item);
    notes.push(`entities: moved ${m.id} ${side} ${to}`);
  }
  return { entities: list, notes };
}

/** Drop everything that only made sense while the removed companies were there. */
function prune(model, gone, notes) {
  const keep = (key, fn) => {
    if (!model[key]) return;
    const kept = model[key].filter(fn), dropped = model[key].length - kept.length;
    if (!dropped) return;
    model[key] = kept;
    notes.push(`${key}: dropped ${dropped} that referred to removed companies`);
  };
  keep('holdings', (h) => !gone.has(h.parent) && !gone.has(h.child));
  keep('pins', (p) => !gone.has(p.id));
  keep('routes', (r) => !gone.has(r.parent) && model.holdings.some((h) => h.parent === r.parent));
  keep('callouts', (c) => !gone.has(c.target));
  keep('links', (l) => !gone.has(l.from) && !gone.has(l.to));
  keep('collapse', (c) => !gone.has(c.below));
  if (gone.has(model.diagram?.effective)) { delete model.diagram.effective; notes.push('diagram: effective ownership turned off, because the company it was measured from is gone'); }
  keep('annotations', (a) => !gone.has(a.target));
  for (const [key, least] of [['groups', 1], ['overlays', 1], ['collapse', 2]]) {
    if (!model[key]) continue;
    const touched = new Set();
    model[key] = model[key].map((x) => {
      if (x.below) return x;
      const members = (x.members || []).filter((m) => !gone.has(m));
      if (members.length === (x.members || []).length) return x;
      const cut = { ...x, members };
      touched.add(cut);
      return cut;
    });
    keep(key, (x) => !touched.has(x) || x.members.length >= least);
  }
}

export function applyPatch(model, patch = {}) {
  check(patch);
  const next = structuredClone(model);
  const notes = [];

  if (patch.rename_entities?.length) notes.push(...rename(next, patch.rename_entities));

  if (patch.diagram) {
    const { target, ...fields } = patch.diagram;
    next.diagram = merge(next.diagram ?? {}, fields);
    if (target !== undefined) {
      const merged = target === null ? {} : merge(next.diagram.target ?? {}, target);
      if (Object.keys(merged).length) next.diagram.target = merged; else delete next.diagram.target;
    }
    notes.push(`diagram: ${Object.keys(patch.diagram).join(', ')}`);
  }
  if (patch.layout_hint !== undefined) {
    const merged = patch.layout_hint === null ? {} : merge(next.layout_hint ?? {}, patch.layout_hint);
    if (Object.keys(merged).length) next.layout_hint = merged; else delete next.layout_hint;
    notes.push(patch.layout_hint === null ? 'layout_hint: removed' : `layout_hint: ${Object.keys(patch.layout_hint).join(', ')}`);
  }

  for (const key of LISTS) {
    if (patch[key] === null) { delete next[key]; notes.push(`${key}: removed`); continue; }
    if (!patch[key]?.length) continue;
    const keyOf = IDENTITY[key];
    const items = next[key] ?? [];
    for (const item of patch[key]) {
      const at = items.findIndex((x) => keyOf(x) === keyOf(item));
      if (at >= 0) items[at] = merge(items[at], item); else items.push(merge({}, item));
      notes.push(`${key}: ${at >= 0 ? 'updated' : 'added'} ${keyOf(item)}`);
    }
    next[key] = items;
  }

  if (patch.move_entities?.length) {
    const moved = moveEntities(next.entities, patch.move_entities);
    next.entities = moved.entities;
    notes.push(...moved.notes);
  }

  const citedBefore = new Set(next.entities.flatMap((e) => e.footnotes ?? []));
  const parentsBefore = new Map((next.groups ?? []).map((g) => [g.id, g.parent]));
  for (const key of LISTS) {
    const kill = patch[`remove_${key}`];
    if (!kill?.length) continue;
    const keys = new Set(kill.map((x) => removalKey(key, x)));
    const before = next[key] ?? [];
    next[key] = before.filter((x) => !keys.has(IDENTITY[key](x)));
    notes.push(`${key}: removed ${before.length - next[key].length} of ${keys.size} requested`);
  }

  if (patch.remove_entities?.length) {
    prune(next, new Set(patch.remove_entities.map((x) => removalKey('entities', x))), notes);
    // A footnote written for a company that has gone has nothing left to explain.
    const cited = new Set(next.entities.flatMap((e) => e.footnotes ?? []));
    const spent = (next.footnotes ?? []).filter((f) => citedBefore.has(f.id) && !cited.has(f.id));
    if (spent.length) {
      next.footnotes = next.footnotes.filter((f) => !spent.includes(f));
      notes.push(`footnotes: dropped ${spent.map((f) => f.id).join(', ')}, no longer cited`);
    }
  }
  if (patch.remove_footnotes?.length) {
    const gone = new Set(patch.remove_footnotes.map((x) => removalKey('footnotes', x)));
    for (const e of next.entities) {
      if (!e.footnotes?.some((n) => gone.has(n))) continue;
      e.footnotes = e.footnotes.filter((n) => !gone.has(n));
      if (!e.footnotes.length) delete e.footnotes;
    }
  }
  // A group whose enclosing group has gone moves out to the next one that is left.
  const left = new Set((next.groups ?? []).map((g) => g.id));
  for (const g of next.groups ?? []) {
    if (g.parent === undefined || left.has(g.parent) || !parentsBefore.has(g.parent)) continue;
    const seen = new Set();
    let up = g.parent;
    while (up !== undefined && !left.has(up) && !seen.has(up)) { seen.add(up); up = parentsBefore.get(up); }
    if (up !== undefined && left.has(up)) g.parent = up; else delete g.parent;
  }

  for (const key of LISTS) if (!REQUIRED.includes(key) && next[key]?.length === 0) delete next[key];
  return { model: next, notes };
}

/** Do two patches only set values on the same things, like one % typed twice? */
export function sameThings(a, b) {
  const about = (p) => Object.entries(p).map(([k, v]) => `${k}:${IDENTITY[k] && Array.isArray(v) ? v.map(IDENTITY[k]).sort() : k === 'diagram' ? Object.keys(v).sort() : JSON.stringify(v)}`).sort().join('|');
  return about(a) === about(b);
}
