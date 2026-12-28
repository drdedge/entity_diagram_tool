// What the page knows, and lookups over it. `doc` is the chart as last saved;
// `model` and `geometry` are what is on screen, which may be a moment ahead of it.
export const S = {
  boot: null,       // { charts, samples, themes, templates, assist }
  doc: null,        // { path, rev, text, model, geometry, payload }
  model: null,
  geometry: null,
  payload: null,
  undrawn: null,    // why the saved chart has no drawing, if it has none
  theme: null,
  sel: [],          // [{ type: 'node' | 'edge' | 'group' | 'overlay' | 'link' | 'box', id }]
  status: 'saved',  // saved | saving | offline | conflict
  tab: 'details',
};

const listeners = new Map();
/** Events: open, doc, select, leaving, status, history, tab, show, view, hover, dragging,
 * editing, theme, split, moved, elsewhere, conflict. */
export const on = (event, fn) => { (listeners.get(event) ?? listeners.set(event, []).get(event)).push(fn); };
export const emit = (event, arg) => { for (const fn of listeners.get(event) ?? []) fn(arg); };

export const edgeId = (parent, child) => `${parent}->${child}`;
export const companies = () => S.model?.entities ?? [];
export const holdings = () => S.model?.holdings ?? [];
export const groups = () => S.model?.groups ?? [];
export const perimeters = () => S.model?.overlays ?? [];
export const company = (id) => companies().find((e) => e.id === id);
export const nameOf = (id) => company(id)?.name ?? cardOf(id)?.text.full_name ?? 'a missing company';
export const ownersOf = (id) => holdings().filter((x) => x.child === id);
export const ownedBy = (id) => holdings().filter((x) => x.parent === id);
export const holding = (id) => holdings().find((x) => edgeId(x.parent, x.child) === id);
export const cardOf = (id) => S.geometry?.nodes.find((n) => n.id === id);
/** Loans, security and guarantees. */
export const links = () => S.model?.links ?? [];
export const linkId = (l) => `${l.from}->${l.to}:${l.type}`;
export const linkOf = (id) => links().find((l) => linkId(l) === id);
/** A card can stand for several companies: 'box' is that, 'node' is one company. */
export const pickOf = (card) => ({ type: card.stands_for ? 'box' : 'node', id: card.id });
/** The setting that hides companies inside this box, or below this company. */
export const groupingOf = (id) => { const card = cardOf(id); return (S.model?.collapse ?? []).find((c) => (card?.stands_for ? c.members?.includes(card.stands_for[0]) : c.below === id)); };
export const groupingKey = (c) => (c.below ? `below:${c.below}` : `box:${c.members[0]}`);

/** Is `id` at or below `top` in the ownership tree? */
export function isBelow(id, top) {
  const seen = new Set(), stack = [top];
  while (stack.length) {
    const x = stack.pop();
    if (x === id) return true;
    if (!seen.has(x)) { seen.add(x); for (const o of ownedBy(x)) stack.push(o.child); }
  }
  return false;
}

/* ------------------------------------------------------------- selection -- */
export const isSelected = (type, id) => S.sel.some((s) => s.type === type && s.id === id);
export const selectedCompanies = () => S.sel.filter((s) => s.type === 'node').map((s) => s.id);
export const onlySelected = (type) => (S.sel.length === 1 && S.sel[0].type === type ? S.sel[0].id : null);
export function select(items, { toggle = false } = {}) {
  const list = [items].flat().filter(Boolean);
  emit('leaving', 'select'); // fields save themselves before the panel moves on
  if (toggle) for (const it of list) S.sel = isSelected(it.type, it.id) ? S.sel.filter((s) => !(s.type === it.type && s.id === it.id)) : [...S.sel, it];
  else S.sel = list;
  emit('select');
}
const exists = {
  node: company, edge: holding,
  group: (id) => groups().some((g) => g.id === id), overlay: (id) => perimeters().some((g) => g.id === id),
  link: linkOf, box: (id) => !!cardOf(id)?.stands_for,
};
export function pruneSelection() { S.sel = S.sel.filter((s) => exists[s.type](s.id)); }
