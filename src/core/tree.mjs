// Ownership as a plain tree, and what a chain of holdings comes to.
import { buildGraph } from './model.mjs';

/** Who sits under whom, as a tree: each company under its main owner. */
export function ownershipTree(model) {
  const g = buildGraph(model);
  const ids = [...g.byId.keys()];
  const owners = new Map(ids.map((id) => [id, g.parents.get(id).filter((h) => h.parent !== id)]));
  const lines = new Map(ids.map((id) => [id, owners.get(id).filter((h) => !g.back.has(h))]));
  const inGroup = (id) => lines.get(id).length > 0 || g.children.get(id).length > 1;
  // Main owner: one inside the group before an outside investor, then the larger stake.
  const weight = (h) => (g.byId.get(h.parent).external ? 0 : 1000) + (inGroup(h.parent) ? 500 : 0) + (h.pct ?? 0);
  const main = new Map(ids.map((id) => [id, lines.get(id).reduce((a, h) => (!a || weight(h) > weight(a) ? h : a), null)?.parent]));
  const kids = new Map(ids.map((id) => [id, []]));
  for (const h of g.holdings) if (main.get(h.child) === h.parent && !kids.get(h.parent).includes(h.child)) kids.get(h.parent).push(h.child);
  // An investor that heads no branch of its own is drawn beside the first company it owns.
  const beside = new Map(ids.map((id) => [id, []]));
  const roots = [];
  for (const id of ids) {
    if (main.get(id)) continue;
    const first = kids.get(id).length ? null : g.children.get(id).find((h) => h.child !== id);
    if (first) beside.get(first.child).push(id); else roots.push(id);
  }
  return { g, owners, main, kids, beside, roots };
}

/**
 * The share of every company that `top` holds through all the chains between them, in per
 * cent: 60% of a company that owns 50% of another is 30%, and two chains add up. A chain
 * with a holding of unknown size has no answer, so those companies map to null. Circles of
 * cross-holdings are followed until what they add is too small to matter.
 */
export function effectiveFrom(top, g) {
  const share = new Map([[top, 100]]), unknown = new Set();
  let step = new Map([[top, 100]]);
  for (let round = 0; step.size && round < 400; round++) {
    const next = new Map();
    for (const [id, pct] of step) {
      for (const h of g.children.get(id) ?? []) {
        if (h.child === id || h.child === top) continue;
        const held = h.pct ?? (g.byId.get(h.child).kind === 'branch' ? 100 : null); // a branch is part of its company
        if (typeof held !== 'number') { unknown.add(h.child); continue; }
        const add = (pct * held) / 100;
        if (add > 1e-7) next.set(h.child, (next.get(h.child) ?? 0) + add);
      }
    }
    for (const [id, add] of next) share.set(id, (share.get(id) ?? 0) + add);
    step = next;
  }
  const lost = [...unknown];
  for (const id of unknown) for (const h of g.children.get(id) ?? []) if (!unknown.has(h.child) && h.child !== top) { unknown.add(h.child); lost.push(h.child); }
  share.delete(top);
  for (const id of lost) share.set(id, null);
  return share;
}

/**
 * A model with the share `diagram.effective` holds in each company written on the company.
 * It is worked out on the whole group, so that it stays right when part of it is drawn.
 */
export function withEffective(raw) {
  const { effective, ...diagram } = raw.diagram ?? {};
  if (!effective) return raw;
  const g = buildGraph(raw);
  if (!g.byId.has(effective)) return { ...raw, diagram };
  const share = effectiveFrom(effective, g);
  return { ...raw, diagram: { ...diagram, effective_of: g.byId.get(effective).name }, entities: raw.entities.map((e) => (share.has(e.id) ? { ...e, effective: share.get(e.id) } : e)) };
}
