// What hangs from what. Turns holdings into levels and a packing tree: every company
// has one place in the tree, and holdings the tree cannot express are drawn as extra
// lines by the router.
import { gather, wrapRows } from '../order.mjs';

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** One link per owner/owned pair. Repeated holdings (two share classes) are added up. */
function readLinks(raw, g) {
  const links = new Map();
  for (const h of raw.holdings || []) {
    if (h.parent === h.child || !g.byId.has(h.parent) || !g.byId.has(h.child)) continue;
    const id = `${h.parent}->${h.child}`;
    const seen = links.get(id);
    if (!seen) { links.set(id, { id, parent: h.parent, child: h.child, hold: { ...h } }); continue; }
    const add = (k) => {
      if (typeof seen.hold[k] === 'number' && typeof h[k] === 'number') seen.hold[k] = Math.min(100, Math.round((seen.hold[k] + h[k]) * 1e6) / 1e6);
    };
    add('pct'); add('voting_pct');
  }
  return [...links.values()];
}

/** The holdings to leave out of the ranking so that nobody sits above their own owner:
 * the smallest stake in each circle, which is the cross-holding a reader expects. */
function crossHoldings(ids, links) {
  const cut = new Set();
  const down = new Map(ids.map((id) => [id, []]));
  for (const l of links) down.get(l.parent).push(l);
  const circle = () => {
    const state = new Map(), path = [];
    const visit = (id) => {
      state.set(id, 1);
      for (const l of down.get(id)) {
        if (cut.has(l)) continue;
        path.push(l);
        if (state.get(l.child) === 1) return path.slice(path.findIndex((x) => x.parent === l.child));
        if (!state.has(l.child)) { const found = visit(l.child); if (found) return found; }
        path.pop();
      }
      state.set(id, 2);
      return null;
    };
    for (const id of ids) if (!state.has(id)) { const found = visit(id); if (found) return found; }
    return null;
  };
  for (let c = circle(); c; c = circle()) {
    cut.add(c.reduce((a, b) => ((b.hold.pct ?? 100) <= (a.hold.pct ?? 100) ? b : a)));
  }
  return cut;
}

/** Levels: a company sits one below its lowest owner; an owner with no owner of its own
 * sits just above the first thing it owns. Empty levels are closed up. */
function rankAll(ids, up, down, hint) {
  const rank = new Map(), left = new Map(ids.map((id) => [id, up.get(id).length]));
  const cap = (id) => Math.min(ids.length, Math.max(0, hint(id) ?? 0));
  const queue = ids.filter((id) => !left.get(id));
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    rank.set(id, up.get(id).reduce((r, l) => Math.max(r, rank.get(l.parent) + 1), cap(id)));
    for (const l of down.get(id)) { left.set(l.child, left.get(l.child) - 1); if (!left.get(l.child)) queue.push(l.child); }
  }
  for (const id of ids) {
    if (!up.get(id).length && down.get(id).length) rank.set(id, Math.min(...down.get(id).map((l) => rank.get(l.child))) - 1);
  }
  const used = [...new Set(rank.values())].sort((a, b) => a - b);
  const close = new Map(used.map((r, i) => [r, i]));
  for (const id of ids) rank.set(id, close.get(rank.get(id)));
  return rank;
}

/** Containers with a usable nesting: circular parents are ignored, and a container whose
 * members all sit in a larger one is nested in it even if nobody said so. */
function readGroups(raw, g) {
  const all = (raw.groups || []).filter((x) => (x.device || 'box') === 'box');
  const byId = new Map(all.map((x) => [x.id, x]));
  const out = all.map((x) => {
    const seen = new Set([x.id]);
    let p = byId.get(x.parent), circular = p?.id === x.id;
    for (let cur = p; cur && !circular; cur = byId.get(cur.parent)) { if (seen.has(cur.id)) circular = true; seen.add(cur.id); }
    if (circular) p = undefined;
    return { id: x.id, label: x.label, density: x.density, parent: p?.id, listed: x.members || [],
      members: new Set((x.members || []).filter((m) => g.byId.has(m))) };
  }).filter((x) => x.members.size);
  const at = new Map(out.map((x) => [x.id, x]));
  for (const x of out) for (let p = at.get(x.parent); p; p = at.get(p.parent)) for (const m of x.members) p.members.add(m);
  for (const x of out) {
    if (at.has(x.parent)) continue;
    x.parent = out.filter((o) => o !== x && o.members.size > x.members.size && [...x.members].every((m) => o.members.has(m)))
      .sort((a, b) => a.members.size - b.members.size || byText(a.id, b.id))[0]?.id;
  }
  for (const x of out) { x.depth = 0; for (let p = at.get(x.parent); p && x.depth < out.length; p = at.get(p.parent)) x.depth++; }
  for (const x of out) x.nested = out.filter((o) => o.parent === x.id);
  return out;
}

const treeNode = (id, type) => ({ id, type, parent: null, items: [], outside: [], beside: [] });
const ancestors = (t) => { const out = []; for (let x = t; x; x = x.parent) out.push(x); return out; };
function commonAncestor(ts) {
  let shared = ancestors(ts[0]);
  for (const t of ts.slice(1)) { const own = new Set(ancestors(t)); shared = shared.filter((x) => own.has(x)); }
  return shared[0];
}

export function buildStructure(raw, g) {
  const ids = [...g.byId.keys()];
  const place = new Map(ids.map((id, i) => [id, i]));
  const links = readLinks(raw, g);
  const cross = crossHoldings(ids, links);
  for (const l of cross) l.back = true;
  const up = new Map(ids.map((id) => [id, []])), down = new Map(ids.map((id) => [id, []]));
  for (const l of links) if (!l.back) { up.get(l.child).push(l); down.get(l.parent).push(l); }
  const rank = rankAll(ids, up, down, (id) => g.byId.get(id).rank_hint);
  const external = (id) => !!g.byId.get(id).external;
  const root = (id) => !up.get(id).length;
  const kidsOf = (id) => down.get(id).map((l) => l.child);

  /* -- which owner(s) each company hangs from ----------------------------- *
   * Owners of equal standing share the company: it is centred under all of them. An
   * owner that is only there for this company (a management vehicle, a partner, an
   * outside investor) stands beside the main line rather than bending it. */
  const groups = readGroups(raw, g);
  const nodes = new Map(ids.map((id) => [id, treeNode(id, 'node')]));
  const top = treeNode('~top', 'top');
  const hubs = new Map();
  const mainOwners = (id) => {
    const deepest = Math.max(...up.get(id).map((l) => rank.get(l.parent)));
    const all = up.get(id).map((l) => l.parent).filter((p) => rank.get(p) === deepest).sort((a, b) => place.get(a) - place.get(b));
    if (all.length === 1) return all;
    const within = (a, b) => kidsOf(a).every((k) => kidsOf(b).includes(k));
    // Except where the two of them share a container and the other owner is outside it.
    const paired = (p) => groups.some((x) => x.members.has(p) && x.members.has(id) && all.some((q) => !x.members.has(q)));
    const minor = (p) => root(p) && !paired(p) && (external(p) ? all.some((q) => !external(q))
      : all.some((q) => q !== p && !external(q) && within(p, q) && (!root(q) || kidsOf(q).length > kidsOf(p).length)));
    const main = all.filter((p) => !minor(p));
    return main.length ? main : all;
  };
  const attach = (t, parent) => { t.parent = parent; parent.items.push(t); };
  const byRank = ids.slice().sort((a, b) => rank.get(a) - rank.get(b) || place.get(a) - place.get(b));
  const inTree = new Set(), waiting = [];
  const owners = new Map(byRank.filter((id) => !root(id)).map((id) => [id, mainOwners(id)]));
  const leading = new Set([...owners.values()].flat());
  for (const id of byRank) {
    if (root(id)) {
      if (kidsOf(id).length && !leading.has(id)) waiting.push(id);
      else { attach(nodes.get(id), top); inTree.add(id); }
      continue;
    }
    const main = owners.get(id);
    let parent = nodes.get(main[0]);
    if (main.length > 1) {
      const key = main.slice().sort(byText).join('+');
      if (!hubs.has(key)) {
        const hub = Object.assign(treeNode(`~hub:${key}`, 'hub'), { owners: main });
        attach(hub, commonAncestor(main.map((m) => nodes.get(m).parent)));
        hubs.set(key, hub);
      }
      parent = hubs.get(key);
    }
    attach(nodes.get(id), parent);
    inTree.add(id);
  }

  /* -- containers and braces: where each one is complete ------------------ */
  const braces = (raw.groups || []).filter((x) => x.device === 'brace')
    .map((x) => ({ id: x.id, label: x.label, side: x.side || 'right', brace: true, nested: [], depth: 99,
      members: new Set((x.members || []).filter((m) => g.byId.has(m))) })).filter((x) => x.members.size);
  // A brace inside a container belongs to it, label and all.
  for (const b of braces) {
    groups.filter((x) => [...b.members].every((m) => x.members.has(m))).sort((p, q) => q.depth - p.depth)[0]?.nested.push(b);
  }
  const homeOf = (grp) => {
    const placed = [...grp.members].filter((m) => inTree.has(m)).map((m) => nodes.get(m));
    return placed.length ? commonAncestor(placed) : null;
  };
  const holds = (grp, t) => (t.type === 'node' ? grp.members.has(t.id) : t.type === 'hub' && t.owners.every((m) => grp.members.has(m)));
  const below = (t, fn) => { fn(t); for (const list of [t.items, t.outside, t.beside]) for (const k of list) below(k, fn); };
  const touches = (t, grp) => { let hit = false; below(t, (x) => { if (x.type === 'node' && grp.members.has(x.id)) hit = true; }); return hit; };

  // A subsidiary left out of its owner's container has to stand outside the box, so it
  // hangs from the point where the box is complete.
  const boxHome = new Map(groups.map((x) => [x, homeOf(x)]));
  const outer = (anchor, t) => groups.filter((x) => boxHome.get(x) && holds(x, anchor) && !touches(t, x))
    .map((x) => boxHome.get(x)).sort((a, b) => ancestors(a).length - ancestors(b).length)[0];
  for (const id of byRank) {
    const t = nodes.get(id);
    if (!t.parent || t.parent === top) continue;
    const home = outer(t.parent, t);
    if (!home) continue;
    t.parent.items.splice(t.parent.items.indexOf(t), 1);
    t.excluded = true;
    t.parent = home.type === 'hub' ? home.parent : home;
    t.parent.outside.push(t);
  }
  for (const hub of hubs.values()) if (!hub.items.length) hub.parent.items = hub.parent.items.filter((x) => x !== hub);
  const holdersOf = (kid) => { const t = nodes.get(kid).parent; return t.type === 'hub' ? t.owners.map((o) => nodes.get(o)) : [t]; };
  for (const id of waiting) {
    const t = nodes.get(id);
    const kids = kidsOf(id).filter((k) => inTree.has(k));
    let at = commonAncestor(kids.map((k) => (nodes.get(k).excluded ? nodes.get(k).parent : commonAncestor(holdersOf(k)))));
    if (at.type === 'hub') at = at.parent;
    const box = groups.filter((x) => boxHome.get(x) && !x.members.has(id) && (holds(x, at) || kids.every((k) => x.members.has(k))))
      .map((x) => boxHome.get(x)).sort((a, b) => ancestors(a).length - ancestors(b).length)[0];
    if (box && ancestors(at).includes(box)) at = box;
    t.kids = kids;
    t.parent = at;
    const boxed = at.type === 'node' && groups.some((x) => !x.members.has(id) && holds(x, at));
    if (boxed || (at.type === 'node' && rank.get(at.id) >= rank.get(id))) { t.side = 'right'; at.beside.push(t); } else {
      t.soft = true;
      at.items.push(t);
    }
    inTree.add(id);
  }

  /* -- sibling order ------------------------------------------------------ */
  const masks = (raw.overlays || []).map((o) => new Set(o.members || []));
  const boxesFrom = groups.slice().sort((a, b) => a.depth - b.depth);
  const perimeter = (id) => masks.map((m) => (m.has(id) ? '1' : '0')).join('');
  const keysOf = (t) => {
    const lead = t.type === 'hub' ? t.items[0] : t;
    if (!lead) return [];
    const mask = perimeter(lead.id);
    return [...boxesFrom.filter((x) => x.members.has(lead.id)).map((x) => `box:${x.id}`), ...(mask.includes('1') ? [`ring:${mask}`] : [])];
  };
  const pull = (t) => { for (const b of braces) if (b.members.has(t.id)) return b.side === 'left' ? 0 : 2; return 1; };
  const first = (t) => (t.type === 'node' ? place.get(t.id) : Math.min(...t.items.map(first), Infinity));
  below(top, (t) => {
    const plain = t.items.filter((x) => x.type === 'node' && !x.soft).sort((a, b) => pull(a) - pull(b) || first(a) - first(b));
    let list = gather(plain, keysOf);
    for (const hub of t.items.filter((x) => x.type === 'hub').sort((a, b) => first(a) - first(b))) {
      const feeders = list.filter((x) => { const all = new Set(); below(x, (y) => all.add(y.id)); return hub.owners.some((o) => all.has(o)); });
      if (!feeders.length) { list.push(hub); continue; }
      const at = list.indexOf(feeders[0]);
      const rest = list.filter((x) => !feeders.includes(x));
      feeders.splice(Math.ceil(feeders.length / 2), 0, hub);
      rest.splice(at, 0, ...feeders);
      list = rest;
    }
    for (const s of t.items.filter((x) => x.soft)) {
      let at = -1;
      list.forEach((x, i) => { below(x, (y) => { if (s.kids.includes(y.id)) at = i; }); });
      list.splice(at + 1, 0, s);
    }
    t.items = list;
  });
  const complete = new Map([...groups, ...braces].map((x) => [x, homeOf(x)]));
  below(top, (t) => {
    t.homeFor = [...groups, ...braces].filter((x) => complete.get(x) === t).sort((a, b) => b.depth - a.depth || byText(a.id, b.id));
    t.has = new Set();
    below(t, (x) => { if (x.type === 'node') t.has.add(x.id); });
    // Containers that take in only part of what is here, and are completed further up.
    t.partFor = groups.filter((x) => complete.get(x) !== t && !(t.type === 'node' && x.members.has(t.id)) && ancestors(t).includes(complete.get(x)) && [...x.members].some((m) => t.has.has(m)))
      .sort((a, b) => b.depth - a.depth || byText(a.id, b.id));
  });

  /* -- owners whose lines can share one bar into the same companies -------- */
  const shared = [];
  const sharedLink = new Set();
  const seenSets = new Set();
  for (const id of byRank) {
    const ps = up.get(id).map((l) => l.parent).sort((a, b) => place.get(a) - place.get(b));
    const key = ps.join('+');
    if (ps.length < 2 || seenSets.has(key)) continue;
    seenSets.add(key);
    const kids = kidsOf(ps[0]);
    const same = ps.every((p) => {
      const own = down.get(p);
      if (own.length !== kids.length || rank.get(p) !== rank.get(id) - 1) return false;
      const says = (l) => `${l.hold.pct}|${l.hold.voting_pct}|${l.hold.label}|${l.hold.style}`;
      return own.every((l) => kids.includes(l.child) && says(l) === says(own[0]) && up.get(l.child).length === ps.length);
    });
    if (!same) continue;
    shared.push({ owners: ps, kids });
    for (const p of ps) for (const l of down.get(p)) sharedLink.add(l.id);
  }

  // Only companies with nothing below them, and one line above, may be stacked in rows.
  const leaf = (t) => t.type === 'node' && !t.soft && !down.get(t.id).length && !links.some((l) => l.back && l.child === t.id)
    && !t.items.length && !t.outside.length && !t.beside.length && !links.some((l) => l.back && l.parent === t.id)
    && (up.get(t.id).length === 1 ? rank.get(up.get(t.id)[0].parent) === rank.get(t.id) - 1 : up.get(t.id).every((l) => sharedLink.has(l.id)));
  const stackKey = (t) => keysOf(t).join('/');
  const runs = [];
  below(top, (t) => {
    if (t.type === 'top') return;
    const by = new Map();
    for (const k of t.items) if (leaf(k)) { const s = `${pull(k)}|${stackKey(k)}`; if (!by.has(s)) by.set(s, []); by.get(s).push(k); }
    for (const list of by.values()) runs.push({ under: t, list });
  });

  const tangled = links.filter((l) => !l.back && !(nodes.get(l.child).parent === nodes.get(l.parent)));
  return { g, ids, links, up, down, rank, nodes, top, groups, braces, shared, sharedLink, runs, tangled, masks, perimeter, external, below };
}

/** Rows and levels for a widest-row limit. `limit` applies to every stack of leaves. */
export function arrange(st, limit) {
  const row = new Map(), stacks = new Map();
  for (const { under, list } of st.runs) {
    if (list.length <= limit || list.length < 3) continue;
    const rows = wrapRows(list, Math.ceil(list.length / limit), limit);
    if (rows.length < 2) continue;
    rows.forEach((r, j) => r.forEach((t) => row.set(t.id, j)));
    if (!stacks.has(under)) stacks.set(under, []);
    stacks.get(under).push({ list, rows });
  }
  const level = new Map(st.ids.map((id) => [id, st.rank.get(id) + (row.get(id) ?? 0)]));
  // One stack is one unit; it stands where its last member stood.
  const units = new Map();
  st.below(st.top, (t) => {
    const own = stacks.get(t) || [];
    const last = new Map(own.map((s) => [t.items.filter((x) => s.list.includes(x)).pop(), s]));
    const inStack = new Set(own.flatMap((s) => s.list));
    units.set(t, t.items.flatMap((x) => (last.has(x) ? [{ stack: last.get(x) }] : inStack.has(x) ? [] : [{ t: x }])));
  });
  return { row, level, stacks, units, levels: Math.max(0, ...level.values()) + 1 };
}
