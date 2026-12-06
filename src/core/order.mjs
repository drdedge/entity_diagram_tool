// Sibling ordering. ELK layered supplies crossing minimisation on the ownership
// DAG (the skeleton we inherit); the entity layer then enforces the deck
// convention that group and overlay members must be contiguous, because a
// perimeter can only be a clean orthogonal band if its members sit together.
import ELK from 'elkjs/lib/elk.bundled.js';

/**
 * Returns Map<id, orderIndex> — a global left-to-right preference per rank.
 * Deterministic: nodes and edges are fed in sorted id order, layer sweep with a
 * fixed seed, and the result is only ever used as a sort key.
 */
export async function elkOrder(g) {
  const ids = [...g.byId.keys()].sort();
  const elk = new ELK();
  const graph = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'DOWN',
      'elk.layered.layering.strategy': 'LONGEST_PATH',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.layered.crossingMinimization.semiInteractive': 'false',
      'elk.randomSeed': '1',
      'elk.layered.thoroughness': '10',
      'elk.spacing.nodeNode': '20',
      'elk.layered.spacing.nodeNodeBetweenLayers': '40',
    },
    children: ids.map((id) => ({ id, width: 100, height: 40 })),
    edges: g.holdings
      .filter((h) => g.byId.has(h.parent) && g.byId.has(h.child))
      .map((h, i) => ({ id: `e${i}`, sources: [h.parent], targets: [h.child] }))
      .sort((a, b) => (a.sources[0] + a.targets[0]).localeCompare(b.sources[0] + b.targets[0])),
  };
  let res;
  try {
    res = await elk.layout(graph);
  } catch {
    return new Map(ids.map((id, i) => [id, i])); // deterministic fallback
  }
  const xs = new Map();
  for (const c of res.children || []) xs.set(c.id, c.x ?? 0);
  const sorted = ids.slice().sort((a, b) => (xs.get(a) ?? 0) - (xs.get(b) ?? 0) || a.localeCompare(b));
  return new Map(sorted.map((id, i) => [id, i]));
}

/**
 * Contiguity key: entities in the same group (deepest-first) and the same
 * overlay membership set sort together, so bands and boxes stay rectangular.
 */
export function contiguityKey(raw, g) {
  const groupOf = new Map();
  const depthOf = new Map();
  const groups = raw.groups || [];
  const byId = new Map(groups.map((x) => [x.id, x]));
  const depth = (grp) => {
    let d = 0, cur = grp;
    const seen = new Set();
    while (cur?.parent && byId.has(cur.parent) && !seen.has(cur.id)) { seen.add(cur.id); d++; cur = byId.get(cur.parent); }
    return d;
  };
  for (const grp of groups) depthOf.set(grp.id, depth(grp));
  // Signature of EVERY grouping a node belongs to — including brace and rule
  // devices — so that each distinct membership set forms its own contiguous run.
  // A single "deepest group wins" key would merge a brace's members back into
  // their enclosing box and leave the brace spanning a broken run.
  const ordered = [...groups].sort((a, b) => depthOf.get(a.id) - depthOf.get(b.id) || a.id.localeCompare(b.id));
  for (const id of g.byId.keys()) {
    groupOf.set(id, ordered.filter((grp) => (grp.members || []).includes(id)).map((grp) => grp.id).join('+') || '~');
  }
  const overlayIds = (raw.overlays || []).map((o) => o.id).sort();
  const overlayMask = new Map();
  for (const id of g.byId.keys()) {
    let mask = '';
    for (const oid of overlayIds) {
      const ov = (raw.overlays || []).find((o) => o.id === oid);
      mask += (ov.members || []).includes(id) ? '1' : '0';
    }
    overlayMask.set(id, mask);
  }
  return (id) => `${groupOf.get(id) ?? '~'}|${overlayMask.get(id)}`;
}
