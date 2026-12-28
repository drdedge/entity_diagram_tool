// Left to right. Companies under one owner are drawn in the order the chart lists them, so
// moving one along its row is a change to that list. Pure functions over a model and its
// drawing: no page, no network.
const card = (geo, id) => geo.nodes.find((n) => n.id === id);

/** The owners a company is drawn under: the lowest of them. */
function hangsFrom(model, geo, id) {
  const cards = model.holdings.filter((h) => h.child === id).map((h) => card(geo, h.parent)).filter(Boolean);
  const low = Math.max(...cards.map((n) => n.y));
  return cards.filter((n) => n.y === low).map((n) => n.id);
}
/** The companies `id` can change places with, itself included, in reading order. */
export function siblings(model, geo, id) {
  const from = hangsFrom(model, geo, id), roots = !model.holdings.some((h) => h.child === id);
  const beside = (x) => (roots ? !model.holdings.some((h) => h.child === x) : hangsFrom(model, geo, x).some((o) => from.includes(o)));
  return reading(model, geo, geo.nodes.map((n) => n.id).filter(beside));
}
export const ownerInCommon = (model, geo, a, b) => hangsFrom(model, geo, a).find((o) => !b || hangsFrom(model, geo, b).includes(o));

/** Row by row, left to right, as laid out: a card moved by hand counts where it would be. */
export function reading(model, geo, ids) {
  const pin = new Map((model.pins ?? []).map((p) => [p.id, p]));
  const at = (id) => { const n = card(geo, id), p = n.pinned ? pin.get(id) : null; return { id, x: n.x - (p?.dx ?? 0), y: n.y - (p?.dy ?? 0), h: n.h }; };
  return ids.filter((id) => card(geo, id)).map(at).sort((a, b) => (Math.abs(a.y - b.y) > a.h / 2 ? a.y - b.y : a.x - b.x)).map((x) => x.id);
}

const outlines = (model) => [...(model.groups ?? []).filter((g) => (g.device ?? 'box') !== 'rule'), ...(model.overlays ?? [])];
const setsOf = (model, id) => outlines(model).filter((g) => g.members.includes(id)).map((g) => g.id).join('\n');

/** Where `ids` land in `list` when put between `left` and `right` (either may be missing). */
export function placed(list, ids, { left, right }) {
  const rest = list.filter((x) => !ids.includes(x)), at = right !== undefined ? rest.indexOf(right) : left !== undefined ? rest.indexOf(left) + 1 : rest.length;
  return [...rest.slice(0, at), ...list.filter((x) => ids.includes(x)), ...rest.slice(at)];
}
/** The change to the list. The neighbour with the same outlines is the one to stand next
 * to: companies in an outline are gathered, so the other may be drawn far from its place. */
export function movesFor(model, ids, { left, right }) {
  const own = setsOf(model, ids[0]), byLeft = left !== undefined && (right === undefined || (setsOf(model, left) === own && setsOf(model, right) !== own));
  return ids.map((id, i) => (i ? { id, after: ids[i - 1] } : byLeft ? { id, after: left } : { id, before: right }));
}
/** Did they end up where they were put? */
export const landed = (list, ids, { left, right }) => ids.every((id) => (left === undefined || list.indexOf(left) < list.indexOf(id)) && (right === undefined || list.indexOf(right) > list.indexOf(id)));

/** The outline that would be torn apart by putting `ids` there, if any, and whether they
 * are the ones that would leave it. The engine keeps the companies of an outline together. */
export function keptBy(model, list, ids, { left, right }) {
  const inside = (g, x) => x !== undefined && g.members.includes(x);
  for (const g of outlines(model)) {
    const mine = ids.every((x) => inside(g, x)), rest = list.filter((x) => !ids.includes(x) && inside(g, x));
    if (mine && rest.length && !inside(g, left) && !inside(g, right)) return { outline: g, leaving: true, together: list.filter((x) => inside(g, x)) };
    if (!mine && inside(g, left) && inside(g, right)) return { outline: g, leaving: false };
  }
  return null;
}
/** The next place along in a direction that tears nothing apart. */
export function stepSpot(model, list, ids, dir) {
  const rest = list.filter((x) => !ids.includes(x)), first = list.indexOf(ids[0]);
  const now = rest.filter((x) => list.indexOf(x) < first).length;
  let blocked = null;
  for (let at = now + dir; at >= 0 && at <= rest.length; at += dir) {
    const spot = { left: rest[at - 1], right: rest[at] }, kept = keptBy(model, list, ids, spot);
    if (!kept) return { spot };
    blocked ??= { ...kept, spot };
  }
  return { blocked };
}
