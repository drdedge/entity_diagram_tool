// Splits a chart that is too big for one slide into an overview and a page per sub-group.
//
// Every company has one home page, where it is drawn in full with all of its owners, so
// every company and every holding appears at least once. Around the home companies a page
// repeats what the reader needs to place them:
//   - the owner of the sub-group, on top;
//   - a sub-group shown elsewhere, as one box: "Falcon Iberia group, 14 companies, see page 3";
//   - an owner whose home is another page, as a box marked "see page N".
//
// The cut is estimated from box counts first; `fits` (a real layout) then confirms each
// page, and a page that does not fit is cut again. Same model, same pages.
import { buildGraph } from './model.mjs';

const DEFAULTS = { maxEntities: 20, maxLevels: 6, maxLayouts: 40 };
const SMALLEST_GROUP = 4; // boxes below which a sub-group is not worth a page of its own
const SHARED = 0.7; // how full a page may get by putting two sub-groups on it
const LEGAL_FORM = /[\s,]+(designated activity company|limited|ltd\.?|plc|llp|l\.?l\.?c\.?|l\.?p\.?|inc\.?|corp\.?|corporation|gmbh( & co\.? kg)?|ag|kg|se|s\.?a\.?s\.?|s\.?a\.?|s\.?[àa]\.? ?r\.?l\.?|scsp|sca|b\.?v\.?|n\.?v\.?|s\.?r\.?l\.?|s\.?p\.?a\.?|s\.?l\.?u?\.?|a\/?s|ab|oy|dac|pte\.?( ltd\.?)?|pty\.?( ltd\.?)?|sp\. z o\.?o\.?)$/i;

const sum = (xs, f) => xs.reduce((n, x) => n + f(x), 0);
const companies = (n) => `${n} ${n === 1 ? 'company' : 'companies'}`;

/** Split a list, in order, into `n` runs of roughly equal weight. */
function runs(items, n, weight) {
  const out = Array.from({ length: n }, () => []);
  const total = sum(items, weight);
  let done = 0;
  for (const x of items) {
    out[Math.min(n - 1, Math.floor(((done + weight(x) / 2) / total) * n))].push(x);
    done += weight(x);
  }
  return out.filter((r) => r.length);
}

/** Who sits under whom, as a tree: each company under its main owner. */
function ownershipTree(model) {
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

/** `fits(model)` says, by laying it out, whether a model works as one page. Returns pages as
 * { title, model, notes }, where notes are findings about what a page leaves out. */
export async function paginate(model, fits, opts = {}) {
  const { maxEntities, maxLevels, maxLayouts } = { ...DEFAULTS, ...opts };
  const { title } = model.diagram;
  if (model.entities.length <= 2 * maxEntities && await fits(model)) return [{ title, model, notes: [] }];

  const { g, owners, main, kids, beside, roots } = ownershipTree(model);
  const place = new Map([...g.byId.keys()].map((id, i) => [id, i]));

  /* A page is { owner, roots, rest }: the branches in `roots`, less any branch cut away to
   * another page. `rest` is set on pages that continue a wide row, and shared by them: the
   * companies in it are summarised in one box on their owner's page, not in one each. */
  const cutTo = new Map(); // id -> the page its branch was moved to
  const boxes = (id) => 1 + beside.get(id).length + Math.max(0, owners.get(id).filter((h) => !beside.get(id).includes(h.parent)).length - 1);

  function survey(page) {
    const home = [], heads = [], rests = [];
    const elsewhere = (id) => {
      const to = cutTo.get(id);
      if (!to.rest) heads.push(id); else if (!rests.includes(to.rest)) rests.push(to.rest);
    };
    const size = new Map(), levels = new Map(), depth = new Map();
    const visit = (id, d) => {
      home.push(id);
      depth.set(id, d);
      let n = boxes(id), deep = 1;
      for (const c of kids.get(id)) {
        const to = cutTo.get(c);
        if (to && to !== page && !page.roots.includes(c)) {
          const before = heads.length + rests.length;
          elsewhere(c);
          n += heads.length + rests.length - before;
          deep = Math.max(deep, 2);
        } else {
          visit(c, d + 1);
          n += size.get(c);
          deep = Math.max(deep, 1 + levels.get(c));
        }
      }
      size.set(id, n);
      levels.set(id, deep);
    };
    const inside = page.roots.filter((id) => !page.moved?.has(id));
    for (const id of inside) visit(id, page.owner ? 1 : 0);
    const boxesBelow = heads.length + rests.length;
    for (const id of page.roots) if (page.moved?.has(id)) elsewhere(id);
    const inlineKids = (id) => kids.get(id).filter((c) => size.has(c));
    return { home, heads, rests, size, levels, depth, inside, inlineKids,
      total: (page.owner ? 1 : 0) + sum(inside, (id) => size.get(id)) + heads.length + rests.length - boxesBelow,
      height: (page.owner ? 1 : 0) + Math.max(1, ...inside.map((id) => levels.get(id))) };
  }

  const move = (from, ids, to) => {
    for (const id of ids) {
      cutTo.set(id, to);
      if (from.roots.includes(id)) (from.moved ??= new Set()).add(id);
    }
    return to;
  };

  /** Move part of a page to new pages. Returns those pages, or null if nothing can move. */
  function cut(page, cap, tooDeep) {
    const s = survey(page);
    const movable = s.home.filter((id) => kids.get(id).length && (!s.inside.includes(id) || s.inside.length > 1));
    const ownerOf = (id) => (page.roots.includes(id) ? page.owner : main.get(id));
    const siblings = (id) => (page.roots.includes(id) ? s.inside : s.inlineKids(main.get(id)));
    const least = Math.min(SMALLEST_GROUP, Math.max(2, Math.floor(cap / 2)));

    // A page of several sub-groups divides between them, with nothing left behind.
    if (page.owner && page.roots.length > 1) {
      const [first, ids] = runs(page.roots, 2, (id) => s.size.get(id));
      page.roots = first;
      return [move(page, ids, { owner: page.owner, roots: ids, rest: page.rest })];
    }

    let candidates = movable.filter((id) => s.size.get(id) >= least && s.size.get(id) < maxEntities);
    if (tooDeep) {
      const lowest = Math.max(...s.home.map((id) => s.depth.get(id)));
      const reaches = (id) => s.depth.get(id) + s.levels.get(id) - 1 >= lowest;
      const deep = movable.filter((id) => reaches(id) && s.levels.get(id) < maxLevels && s.size.get(id) < maxEntities);
      if (deep.length) candidates = deep;
    }
    const rest = (id) => s.total - s.size.get(id) + 1;
    // Moving nearly everything off a page only moves the problem; a wide row can be shared out.
    const row = widestRow(page, s);
    if (row && !tooDeep) candidates = candidates.filter((id) => rest(id) >= 6);
    if (candidates.length) {
      const enough = candidates.filter((id) => rest(id) <= cap);
      const worth = enough.length ? (id) => Math.min(s.size.get(id), rest(id)) : (id) => s.size.get(id);
      const pick = (enough.length ? enough : candidates).reduce((a, id) => (worth(id) > worth(a) ? id : a));
      // Brothers of similar size go too, so that divisions are all summarised or all shown.
      const alike = tooDeep ? [pick] : siblings(pick).filter((id) => id === pick
        || (kids.get(id).length && s.size.get(id) >= Math.max(least, s.size.get(pick) / 2) && s.size.get(id) < maxEntities));
      const made = [];
      for (const id of alike) {
        const last = made[made.length - 1];
        if (last && sum(last.roots, (x) => s.size.get(x)) + s.size.get(id) <= maxEntities * SHARED) { last.roots.push(id); move(page, [id], last); }
        else made.push(move(page, [id], { owner: ownerOf(id), roots: [id] }));
      }
      return made;
    }
    if (row) {
      // Keep the first part here and continue the row on further pages.
      const width = sum(row.ids, (id) => s.size.get(id)), other = s.total - width;
      const room = Math.max(0, cap - other - 1), more = Math.max(1, Math.ceil((width - room) / (maxEntities - 2)));
      const stay = Math.min(room, width / (more + 1));
      let used = 0;
      const later = row.ids.filter((id) => { used += s.size.get(id); return used > stay; });
      const all = { owner: row.owner, roots: later };
      return runs(later, more, (id) => s.size.get(id)).map((ids) => move(page, ids, { owner: row.owner, roots: ids, rest: all }));
    }
    const tooBig = movable.filter((id) => s.size.get(id) >= cap).sort((a, b) => s.size.get(a) - s.size.get(b))[0];
    return tooBig ? [move(page, [tooBig], { owner: ownerOf(tooBig), roots: [tooBig] })] : null;
  }

  /** The longest run of brothers with nothing much below them: { owner, ids }, or null. */
  function widestRow(page, s) {
    const small = (ids) => ids.filter((id) => s.size.get(id) < SMALLEST_GROUP);
    const rows = [...(page.owner ? [] : [{ ids: small(s.inside) }]), ...s.home.map((id) => ({ owner: id, ids: small(s.inlineKids(id)) }))];
    const best = rows.reduce((a, b) => (b.ids.length > a.ids.length ? b : a));
    return best.ids.length > 3 ? best : null;
  }

  let layouts = 1;
  const pages = [];
  async function settle(page) {
    pages.push(page);
    const at = pages.length;
    const next = [];
    for (let cap = maxEntities; ;) {
      let s = survey(page);
      while (s.total > cap || s.height > maxLevels) {
        const made = cut(page, cap, s.total <= cap);
        if (!made) break;
        next.push(...made);
        s = survey(page);
      }
      if (s.total <= 3 || layouts >= maxLayouts) break;
      layouts++;
      if (await fits(draw(page, () => at + 1).model)) break;
      const smaller = Math.floor(Math.min(cap, s.total) * 0.75);
      if (smaller < 4) break;
      cap = smaller;
    }
    return next.sort((a, b) => place.get(a.roots[0]) - place.get(b.roots[0]));
  }

  /* ------------------------------------------------------------ drawing -- */

  const nameCount = new Map();
  const plainName = (id) => {
    const { name } = g.byId.get(id);
    const short = name.replace(LEGAL_FORM, '').replace(/[\s,]+(holdings?|holdco)$/i, '').trim();
    return short || name;
  };
  for (const id of g.byId.keys()) nameCount.set(plainName(id), (nameCount.get(plainName(id)) ?? 0) + 1);
  const groupName = (id) => {
    const name = nameCount.get(plainName(id)) > 1 ? g.byId.get(id).name : plainName(id);
    return /\bgroup$/i.test(name) ? name : `${name} group`;
  };
  const branch = (id) => [id, ...kids.get(id).flatMap(branch)];

  function draw(page, numberOf, pageTitle = title) {
    const { home, heads, rests } = survey(page);
    const full = new Set(home.flatMap((id) => [id, ...beside.get(id)]));
    const out = new Map(); // id -> entity as drawn here
    const strip = ({ rank_hint, ...e }) => e;
    const seePage = (id) => {
      const { rank_hint, footnotes, ...e } = g.byId.get(id);
      return { ...e, jurisdiction: `${e.jurisdiction ? `${e.jurisdiction}, ` : ''}see page ${numberOf(id)}` };
    };

    if (page.owner && !full.has(page.owner)) out.set(page.owner, seePage(page.owner));
    for (const id of g.byId.keys()) if (full.has(id)) out.set(id, strip(g.byId.get(id)));
    for (const id of heads) {
      out.set(id, { id, name: groupName(id), jurisdiction: `${companies(branch(id).length)}, see page ${numberOf(id)}` });
    }
    const holdings = [];
    const headSet = new Set(heads);
    for (const { __i, id: _, ...h } of g.holdings) {
      if (h.parent === h.child || !g.byId.has(h.parent) || !g.byId.has(h.child)) continue;
      if (full.has(h.child)) {
        if (!out.has(h.parent)) {
          // An investor with no page to turn to is simply drawn again.
          const { rank_hint, footnotes, ...investor } = g.byId.get(h.parent);
          out.set(h.parent, owners.get(h.parent).length || kids.get(h.parent).length ? seePage(h.parent) : investor);
        }
        holdings.push(h);
      } else if (headSet.has(h.child) && (full.has(h.parent) || h.parent === page.owner)) holdings.push(h);
    }
    const pagesOf = (ids) => {
      const at = [...new Set(ids.map(numberOf))].sort((a, b) => a - b);
      return at.length === 1 ? `page ${at[0]}` : at.length === 2 ? `pages ${at[0]} and ${at[1]}` : `pages ${at[0]} to ${at[at.length - 1]}`;
    };
    const restIds = [];
    rests.forEach((to, i) => {
      const members = to.roots.flatMap(branch);
      let id = `more-${i + 1}`;
      while (g.byId.has(id)) id += '-x';
      restIds.push(id);
      out.set(id, { id, name: `${members.length} more ${members.length === 1 ? 'company' : 'companies'}`, jurisdiction: `see ${pagesOf(to.roots)}` });
      if (!to.owner) return;
      const stakes = to.roots.map((c) => owners.get(c).find((h) => h.parent === to.owner));
      const pcts = stakes.map((h) => h.pct);
      const same = new Set(pcts).size === 1;
      holdings.push({ parent: to.owner, child: id, ...(same && pcts[0] !== undefined ? { pct: pcts[0] }
        : pcts.some((p) => p === undefined) ? { label: 'various' } : { label: `${Math.min(...pcts)}% to ${Math.max(...pcts)}%` }) });
    });

    // A summary box joins a group when all its companies are in it, and stays out when none
    // are. In between, either would misstate who is in the group, so the group is left off
    // this page and drawn on the pages where its companies are.
    const summaries = [...heads.map((id) => [id, branch(id)]), ...rests.map((to, i) => [restIds[i], to.roots.flatMap(branch)])];
    const hidden = [];
    const shownIn = (items) => (items ?? []).flatMap((x) => {
      const all = new Set(x.members);
      const inside = summaries.filter(([, ids]) => ids.some((id) => all.has(id)));
      if (inside.some(([, ids]) => !ids.every((id) => all.has(id)))) { hidden.push(x); return []; }
      const members = [...x.members.filter((id) => full.has(id)), ...inside.map(([id]) => id)];
      if (!members.length) return [];
      return [{ ...x, members: page.owner && all.has(page.owner) && !full.has(page.owner) ? [page.owner, ...members] : members }];
    });
    const { diagram, entities, holdings: _h, groups, overlays, callouts, footnotes, annotations, pins, routes, layout_hint, collapse, ...others } = model;
    const { slide, ...target } = diagram.target ?? {};
    const result = { diagram: { ...diagram, title: pageTitle, ...(diagram.target ? { target } : {}) }, entities: [...out.values()], holdings, ...others };

    const keptGroups = shownIn(groups);
    const left = new Set(keptGroups.map((x) => x.id)), enclosing = new Map((groups ?? []).map((x) => [x.id, x.parent]));
    for (const x of keptGroups) {
      const seen = new Set();
      let up = x.parent;
      while (up !== undefined && !left.has(up) && !seen.has(up)) { seen.add(up); up = enclosing.get(up); }
      if (up !== undefined && left.has(up)) x.parent = up; else delete x.parent;
    }
    if (keptGroups.length) result.groups = keptGroups;
    const keptOverlays = shownIn(overlays);
    if (keptOverlays.length) result.overlays = keptOverlays;
    const keptCallouts = (callouts ?? []).filter((c) => full.has(c.target));
    if (keptCallouts.length) result.callouts = keptCallouts;
    const cited = new Set(result.entities.flatMap((e) => e.footnotes ?? []));
    const keptNotes = (footnotes ?? []).filter((f) => cited.has(f.id));
    if (keptNotes.length) result.footnotes = keptNotes;
    return { model: result, hidden };
  }

  for (const queue = [{ owner: undefined, roots }]; queue.length;) queue.unshift(...await settle(queue.shift()));
  if (pages.length === 1) return [{ title, model, notes: [] }];

  // Reading order: each page is followed by the pages that go into more detail on it.
  const found = pages.map((page) => ({ page, home: new Set(survey(page).home) }));
  const [overview, ...rest] = found;
  rest.sort((a, b) => place.get(a.page.roots[0]) - place.get(b.page.roots[0]));
  const ordered = [];
  const follow = (at) => {
    ordered.push(at.page);
    for (const x of rest) if (x !== at && (x.page.owner ? at.home.has(x.page.owner) : at === overview)) follow(x);
  };
  follow(overview);
  pages.splice(0, pages.length, ...ordered);

  const homeOf = new Map();
  pages.forEach((page, i) => { for (const id of survey(page).home) for (const x of [id, ...beside.get(id)]) homeOf.set(x, i + 1); });
  const caption = (page, i) => {
    if (i === 0) return 'overview';
    if (page.rest || page.roots.length > 2) return page.owner ? `companies owned by ${g.byId.get(page.owner).name}` : 'other companies';
    return page.roots.map(groupName).join(' and ');
  };
  return pages.map((page, i) => {
    const where = `(page ${i + 1} of ${pages.length})`;
    const long = `${title} — ${caption(page, i)} ${where}`;
    const pageTitle = long.length <= 120 ? long : i === 0 ? `${title} ${where}` : `${caption(page, i)} ${where}`.replace(/^./, (c) => c.toUpperCase());
    const { model: drawn, hidden } = draw(page, (id) => homeOf.get(id), pageTitle);
    return { title: pageTitle, model: drawn, notes: hidden.map((x) => ({ code: 'group-not-on-page', severity: 'warn', subject: x.id,
      message: `"${x.label}" is not marked on page ${i + 1}, because a summary box there stands for companies both inside and outside it. It is marked on the pages that show those companies.` })) };
  });
}
