// A patch applied to the browser's own copy, so the screen can change before the server
// answers. The server's answer always replaces it. The engine's src/core/patch.mjs is the
// authority; test/web.test.mjs checks that the two agree on what this page sends.
const id = (x) => x.id;
const KEY = { entities: id, holdings: (x) => `${x.parent}->${x.child}`, groups: id, overlays: id, footnotes: id, callouts: (x) => x.target,
  collapse: (x) => x.id ?? x.label, pins: id, routes: (x) => `${x.parent}:${x.row ?? 0}`, annotations: (x) => `${x.target}\n${x.text}` };

function merge(base, patch) {
  const out = { ...base, ...patch };
  for (const k of Object.keys(patch)) if (patch[k] === null) delete out[k];
  return out;
}

export function applyPatch(model, patch) {
  const next = structuredClone(model);
  if (patch.diagram) {
    const { target, ...fields } = patch.diagram;
    next.diagram = merge(next.diagram, fields);
    if (target) next.diagram.target = merge(next.diagram.target ?? {}, target);
    if (next.diagram.target && !Object.keys(next.diagram.target).length) delete next.diagram.target;
  }
  if (patch.layout_hint !== undefined) {
    next.layout_hint = patch.layout_hint ? merge(next.layout_hint ?? {}, patch.layout_hint) : {};
    if (!Object.keys(next.layout_hint).length) delete next.layout_hint;
  }
  for (const [list, key] of Object.entries(KEY)) {
    for (const item of patch[list] ?? []) {
      const items = next[list] ??= [], at = items.findIndex((x) => key(x) === key(item));
      if (at < 0) items.push(merge({}, item)); else items[at] = merge(items[at], item);
    }
  }
  for (const { id: moved, before, after } of patch.move_entities ?? []) {
    const list = next.entities, from = list.findIndex((x) => x.id === moved), to = before ?? after;
    if (from < 0 || moved === to || !list.some((x) => x.id === to)) continue;
    const [item] = list.splice(from, 1);
    list.splice(list.findIndex((x) => x.id === to) + (before === undefined ? 1 : 0), 0, item);
  }
  for (const [list, key] of Object.entries(KEY)) {
    const gone = new Set((patch[`remove_${list}`] ?? []).map((x) => (typeof x === 'object' ? key(x) : x)));
    if (gone.size && next[list]) next[list] = next[list].filter((x) => !gone.has(key(x)));
  }
  if (patch.remove_entities?.length) {
    const here = new Set(next.entities.map(id));
    next.holdings = next.holdings.filter((x) => here.has(x.parent) && here.has(x.child));
    for (const list of ['groups', 'overlays', 'collapse']) if (next[list]) next[list] = next[list].map((x) => ({ ...x, members: x.members.filter((m) => here.has(m)) })).filter((x) => x.members.length);
    if (next.pins) next.pins = next.pins.filter((x) => here.has(x.id));
    if (next.annotations) next.annotations = next.annotations.filter((x) => !patch.remove_entities.includes(x.target));
    if (next.callouts) next.callouts = next.callouts.filter((x) => here.has(x.target));
  }
  for (const list of Object.keys(KEY)) if (list !== 'entities' && list !== 'holdings' && !next[list]?.length) delete next[list];
  return { model: next };
}

/** Do two patches only set values on the same things, like one % typed twice? */
export function sameThings(a, b) {
  const about = (p) => Object.entries(p).map(([k, v]) => `${k}:${KEY[k] ? v.map(KEY[k]).sort() : k === 'diagram' ? Object.keys(v).sort() : JSON.stringify(v)}`).sort().join('|');
  return about(a) === about(b);
}
