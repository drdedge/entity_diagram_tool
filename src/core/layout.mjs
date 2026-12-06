// Entity layout layer — the core of the product (FR-4/5, DL-1..7, DL-10).
// ELK supplies rank/ordering skeleton; everything geometric below is ours:
// trunk-bus-drop bundling, comb wrapping, aspect-targeted compaction, grid snap.
import { buildGraph, resolveDensity } from './model.mjs';
import { elkOrder, contiguityKey } from './order.mjs';
import { fitText, measure, wrap } from './metrics.mjs';
import { resolveNodeStyle, resolveBadges } from './theme.mjs';

const CLUSTER = '~c:';
// Measurement tolerance on the rendered-font floor: 9.99pt is not a defect.
const LEG_TOL = 0.05;
// FR-28 R17.1: the density self-check below refuses to emit a compressed chart
// that breaches a floor, walking density up until it passes. This constant exists
// so the harness can prove the guard is what stands between a requested density
// and an illegal chart (harness/ext-r17.mjs patches a copy of this file to
// `false` and asserts the breach then arrives unreported — the R13.2 broken-copy
// pattern). It is not a runtime switch.
const DENSITY_GUARD = true;

const snapTo = (v, u) => Math.round(v / u) * u;
// Consecutive duplicate points in an edge polyline are a zero-length segment: the
// SVG never draws one, but the exporter would turn it into a hub, so they go here.
const dedupe = (pts) => pts.filter((p, i) => i === 0
  || Math.abs(p.x - pts[i - 1].x) > 1e-9 || Math.abs(p.y - pts[i - 1].y) > 1e-9);

/**
 * Reduce a closed rectilinear ring to its TURNS: drop duplicate vertices (cyclically)
 * and merge collinear runs. A band-union walk naturally emits both — the step point at
 * a junction is also the next band's start point, and two bands that share an x have no
 * turn between them at all — so the outline came out with twice the vertices it needed
 * and a zero-length segment at every junction (R7.3a ×6 on golden 3, ×2 on golden 4).
 * The ring is a cycle, so the last-to-first edge is checked the same as any other.
 */
export function cleanRectilinear(pts) {
  let P = pts.filter((p, i, L) => {
    const q = L[(i + L.length - 1) % L.length];
    return Math.abs(p.x - q.x) > 1e-9 || Math.abs(p.y - q.y) > 1e-9;
  });
  for (let guard = 0; guard < pts.length + 4 && P.length > 4; guard++) {
    const i = P.findIndex((b, k) => {
      const a = P[(k + P.length - 1) % P.length], c = P[(k + 1) % P.length];
      return (Math.abs(a.x - b.x) < 1e-9 && Math.abs(b.x - c.x) < 1e-9)
        || (Math.abs(a.y - b.y) < 1e-9 && Math.abs(b.y - c.y) < 1e-9);
    });
    if (i < 0) break;
    P.splice(i, 1);
  }
  return P;
}
const ceilTo = (v, u) => Math.ceil(v / u - 1e-9) * u;
const sum = (a) => a.reduce((x, y) => x + y, 0);

export function fmtPct(p) {
  if (p === null || p === undefined) return null;
  const r = Math.round(p * 10) / 10;
  return (Number.isInteger(r) ? String(r) : r.toFixed(1)) + '%';
}

/**
 * DL-4 label content for a holding, in one place so the on-line label, the FR-30
 * box-mode chip and the harness assertions can never disagree on text or policy.
 * Returns { text, muted } or null when the policy suppresses the label entirely.
 */
export function labelTextFor(hold, policy, dual) {
  const pct = hold?.pct ?? null;
  const override = hold?.label ? String(hold.label) : null;
  if (pct === null && !override) return null;
  if (policy === 'suppress-100' && pct === 100) return null;
  let text = override ?? fmtPct(pct);
  const votingPct = hold?.voting_pct;
  if (!override && dual && votingPct !== undefined && votingPct !== null && votingPct !== pct) text += ` (${fmtPct(votingPct)} voting)`;
  return { text, muted: policy === 'grey-100' && pct === 100 };
}

/**
 * FR-30 chip plan, a pure function of the model. In `pct_position: box` a
 * holding's % renders as a chip on the CHILD card instead of an on-line label —
 * except for a multi-parent child, where one card cannot carry two ambiguous
 * chips, so ALL of that child's holdings keep on-line labels (R17.5, warned as
 * `pct-box-fallback` by the lint). Exported so harness/assertions.mjs measures
 * box-mode geometry against exactly the plan the engine executed.
 */
export function pctChipPlan(raw) {
  const mode = raw?.diagram?.pct_position === 'box' ? 'box' : 'line';
  const policy = raw?.diagram?.label_policy || 'grey-100';
  const dual = !!raw?.diagram?.dual_pct;
  const fallback = new Set();
  const chips = new Map();
  if (mode !== 'box') return { mode, policy, dual, fallback, chips };
  const ids = new Set((raw.entities || []).map((e) => e.id));
  const parentsOf = new Map();
  for (const h of raw.holdings || []) {
    if (!ids.has(h.parent) || !ids.has(h.child)) continue;
    if (!parentsOf.has(h.child)) parentsOf.set(h.child, []);
    parentsOf.get(h.child).push(h);
  }
  for (const [id, hs] of parentsOf) if (hs.length >= 2) fallback.add(id);
  for (const [id, hs] of [...parentsOf.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (fallback.has(id)) continue;
    const lt = labelTextFor(hs[0], policy, dual);
    if (!lt) continue;
    chips.set(id, { edge: `${hs[0].parent}->${id}`, text: lt.text, muted: lt.muted });
  }
  return { mode, policy, dual, fallback, chips };
}

/* ------------------------------------------------------------------ *
 * DL-5 comb wrapping under the centre-spine rule                      *
 * ------------------------------------------------------------------ *
 * The parent's trunk continues DOWN THE CENTRE as a spine and every row's bar
 * branches off it (the wrap riser used to hang `bus.spine_offset` to the LEFT of the
 * whole block, which put ~180pt of bar on golden 2 — 31% of the chart width — with
 * nothing attached to it, and read as an open-sided table missing its right border).
 *
 * A centre spine has to pass through a gutter of every row it traverses, which is
 * rows 0..n-2; it stops on the last row's bar. A row centred on its parent (R2.7)
 * with equal gutters (R2.4) has a gutter ON its centre line exactly when its box
 * count is EVEN — with an odd count the middle box straddles the centre. So every
 * traversed row takes an even count and the remainder goes to the last row. The
 * corridor is a property of the split, by construction: there is no special case, no
 * nudge and no diagonal anywhere in the routing.
 *
 * The spine also has to stay on the parent's centre line rather than on some other
 * free gutter, because the exporter welds each row's riser into the drag chain at the
 * hub the previous row's bar already owns (Ruling 4) — and that hub is the trunk/bar
 * junction at the parent's centre. A riser landing anywhere else on the bar would
 * hang off a hub no other leg is glued to, which is exactly the FR-23 break that
 * checkpoint 3 fixed.
 *
 * Leading rows are all one size so the split stays balanced and R2.4's equal-gutter
 * bar is per row; ties prefer the squarest split, then the fuller leading rows.
 */
export function wrapRows(list, rowCount, maxPer) {
  const N = list.length;
  const cap = Math.max(1, Math.min(maxPer || N, N));
  const cut = (sizes) => {
    const out = [];
    let i = 0;
    for (const s of sizes) { out.push(list.slice(i, i + s)); i += s; }
    return out;
  };
  const cmp = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
  const bestAt = (R) => {
    let best = null;
    for (let e = 2; e <= Math.min(cap, N - 1); e += 2) {
      const last = N - (R - 1) * e;
      if (last < 1 || last > cap) continue;
      const key = [Math.max(e, last), Math.abs(e - last), -e];
      if (!best || cmp(key, best.key) < 0) best = { key, sizes: [...Array(R - 1).fill(e), last] };
    }
    return best;
  };
  for (let R = Math.max(1, Math.min(rowCount, N)); R > 1; R--) {
    const best = bestAt(R);
    if (best) return cut(best.sizes);
  }
  /* A declared cap that a single row would violate deserves a harder search
   * before the caller silently gets one over-wide row (the comb_max-5 defect:
   * 20 children at cap 5 admit no cut at <=4 rows, because leading rows must be
   * EVEN for the centre spine's corridor, so the run fell through to one row of
   * 20 with no finding). Allow MORE rows than the target — up to rows of two —
   * so the declared cap yields the nearest LEGAL wrap at or under it
   * (20@5 -> 4,4,4,4,4). Only for capped runs: an uncapped fallthrough is the
   * intended "no wrap" answer, and rowCount 1 is the caller saying this run
   * must not wrap at all (it carries subtrees). The emitted result is compared
   * against the declared cap after layout and any shortfall warns
   * `comb-max-adjusted` — honoured or named, never silent. */
  if (maxPer && cap < N && rowCount > 1) {
    for (let R = Math.max(2, Math.min(rowCount, N) + 1); R <= Math.ceil(N / 2); R++) {
      const best = bestAt(R);
      if (best) return cut(best.sizes);
    }
  }
  return [list.slice()];
}

/* ------------------------------------------------------------------ *
 * Stage 1 — structure: clusters, spanning tree, comb rows, levels     *
 * ------------------------------------------------------------------ */
function buildStructure(raw, g, order, ckey, theme) {
  // The analyst's declaration order is the intent; ELK only breaks ties. Sorting
  // by ELK x alone scrambles a declared run into deterministic nonsense.
  const declIndex = new Map((raw.entities || []).map((e, i) => [e.id, i]));
  const combMaxDeclared = raw.diagram?.comb_max;
  const nonExtParents = (id) => (g.parents.get(id) || []).filter((h) => !g.byId.get(h.parent)?.external);

  // Co-parent clusters (DL-1 shareholder strip): several parents whose ONLY
  // holding is the same child render as an adjacent run feeding one merge bus.
  const clusterOf = new Map();   // childId -> cluster record
  const clusterFor = new Map();  // parentId -> cluster record
  for (const id of [...g.byId.keys()].sort()) {
    const ps = nonExtParents(id);
    if (ps.length < 2) continue;
    const pure = ps.every((h) => (g.children.get(h.parent) || []).length === 1);
    if (!pure) continue;
    const roleRank = (id) => {
      const e = g.byId.get(id);
      if (e?.kind === 'sponsor' || (e?.tags || []).includes('Sponsor')) return 0;
      if (e?.kind === 'management' || (e?.tags || []).includes('Management')) return 2;
      return 1;
    };
    const members = ps.map((h) => h.parent)
      .sort((a, b) => roleRank(a) - roleRank(b)
        || (declIndex.get(a) ?? 0) - (declIndex.get(b) ?? 0)
        || (order.get(a) ?? 0) - (order.get(b) ?? 0) || a.localeCompare(b));
    const rec = { id: CLUSTER + id, child: id, members, isCluster: true };
    clusterOf.set(id, rec);
    for (const m of members) clusterFor.set(m, rec);
  }

  // Primary parent: deepest non-external parent (so the tree edge is the short one).
  const primary = new Map();
  for (const id of [...g.byId.keys()].sort()) {
    if (g.byId.get(id).external) continue;
    if (clusterOf.has(id)) { primary.set(id, clusterOf.get(id).id); continue; }
    const ps = nonExtParents(id);
    if (!ps.length) { primary.set(id, null); continue; }
    const best = ps.slice().sort((a, b) =>
      (g.rank.get(b.parent) - g.rank.get(a.parent)) ||
      ((order.get(a.parent) ?? 0) - (order.get(b.parent) ?? 0)) ||
      a.parent.localeCompare(b.parent))[0];
    primary.set(id, best.parent);
  }

  // Tree children, ordered by group/overlay contiguity then ELK order.
  const kids = new Map();
  const treeIds = [...g.byId.keys()].filter((id) => !g.byId.get(id).external);
  for (const id of treeIds) kids.set(id, []);
  for (const rec of clusterOf.values()) kids.set(rec.id, []); // filled by the primary pass below
  for (const id of treeIds) {
    const p = primary.get(id);
    if (p !== null && p !== undefined) {
      if (!kids.has(p)) kids.set(p, []);
      kids.get(p).push(id);
    }
  }
  // A node whose primary parent sits inside a containment box it is NOT a member
  // of cannot be placed in the stack without the box swallowing it (R7.1). Deck
  // practice hangs these — unrestricted subsidiaries, JVs — off to the side.
  const boxGroups = (raw.groups || []).filter((x) => (x.device || 'box') === 'box');
  const sideAnchored = new Set();
  for (const id of treeIds) {
    const p = primary.get(id);
    if (!p || p.startsWith(CLUSTER)) continue;
    for (const grp of boxGroups) {
      const mem = grp.members || [];
      if (mem.includes(p) && !mem.includes(id)) { sideAnchored.add(id); break; }
    }
  }
  for (const [k, list] of kids) kids.set(k, list.filter((x) => !sideAnchored.has(x)));

  // The branch that hangs a side-anchored entity, or that shares a child with an
  // external party, must sit at the outside edge of its sibling run — otherwise
  // the connector out to the side has to traverse a sibling's group box.
  const hasSide = new Set();
  const parentOf = (id) => primary.get(id);
  for (const sa of [...sideAnchored].sort()) {
    let cur = parentOf(sa);
    const seen = new Set();
    while (cur && !seen.has(cur)) { seen.add(cur); hasSide.add(cur); cur = parentOf(cur); }
  }
  for (const id of treeIds) {
    if (!(g.parents.get(id) || []).some((h) => g.byId.get(h.parent)?.external)) continue;
    let cur = id;
    const seen = new Set();
    while (cur && !seen.has(cur)) { seen.add(cur); hasSide.add(cur); cur = parentOf(cur); }
  }
  // A side brace can only bracket a contiguous run at the OUTER edge of its
  // siblings, so brace membership pulls its members to the declared side.
  const bracePull = new Map();
  for (const grp of raw.groups || []) {
    if (grp.device !== 'brace') continue;
    for (const m of grp.members || []) bracePull.set(m, (grp.side || 'right') === 'right' ? '2' : '0');
  }
  const sortKey = (id) => [
    hasSide.has(id) ? '1' : '0',
    bracePull.get(id) ?? '1',
    ckey(id),
    String(declIndex.get(id) ?? 999999).padStart(6, '0'),
    String(order.get(id) ?? 0).padStart(6, '0'),
    id,
  ].join('|');
  for (const [k, list] of kids) {
    if (k.startsWith(CLUSTER)) continue;
    list.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  }

  const roots = [];
  for (const id of treeIds) {
    if (clusterFor.has(id) || sideAnchored.has(id)) continue;
    if (primary.get(id) === null || primary.get(id) === undefined) roots.push(id);
  }
  for (const rec of clusterOf.values()) roots.push(rec.id);
  roots.sort((a, b) => sortKey(a.startsWith(CLUSTER) ? clusterOf.get(a.slice(CLUSTER.length))?.members[0] ?? a : a)
    .localeCompare(sortKey(b.startsWith(CLUSTER) ? clusterOf.get(b.slice(CLUSTER.length))?.members[0] ?? b : b)));

  // Comb rows (DL-5): only wrap runs of leaves, so a wrapped row never has to
  // carry a subtree beneath it.
  const rowsOf = new Map();
  const setRows = (parentId, rowCount) => {
    const list = kids.get(parentId) || [];
    if (!list.length) { rowsOf.set(parentId, []); return; }
    rowsOf.set(parentId, wrapRows(list, rowCount, combMaxDeclared));
  };
  const wrapEligible = new Map();
  for (const [parentId, list] of kids) {
    const leaves = list.every((k) => (kids.get(k) || []).length === 0);
    wrapEligible.set(parentId, leaves && list.length > 2);
  }

  return { clusterOf, clusterFor, primary, kids, roots, rowsOf, setRows, wrapEligible, combMaxDeclared, sideAnchored };
}

/* ------------------------------------------------------------------ *
 * Stage 2 — cards: text fit, box sizes, level heights                 *
 * ------------------------------------------------------------------ */
function buildCards(raw, g, theme, findings, boxWidth) {
  const cards = new Map();
  const base = boxWidth ?? theme.box.width;
  for (const e of g.entities) {
    const w = e.wide ? theme.box.width_wide : base;
    const hasJ = !!e.jurisdiction;
    const badgesPre = resolveBadges(e);
    // DL-12/DL-15: the role chip shares the jurisdiction line, so the non-colour
    // cue costs no vertical space.
    const badgeHPre = (badgesPre.length && !e.jurisdiction) ? theme.type.jurisdiction_size * theme.type.line_height : 0;
    const fit = fitText(e.name, e.short, { w, h: theme.box.height_max - badgeHPre, hasJurisdiction: hasJ }, theme);
    if (!fit.ok) {
      findings.push({
        code: 'name-does-not-fit', severity: 'error', subject: e.id,
        message: `"${e.name}" cannot be set at or above the ${theme.type.name_size_min}pt floor in a ${w}pt box and no usable \`short\` was provided`,
      });
    }
    const badges = badgesPre;
    const badgeH = badgeHPre;
    const textH = fit.lines.length * fit.size * theme.type.line_height;
    const jH = hasJ ? theme.type.jurisdiction_size * theme.type.line_height : 0;
    const h = Math.min(theme.box.height_max,
      Math.max(theme.box.height, ceilTo(textH + jH + badgeH + 2 * theme.box.padding_y, theme.grid.unit)));
    cards.set(e.id, { id: e.id, entity: e, w, h, fit, badges, hasJ });
  }
  return cards;
}

/* ------------------------------------------------------------------ *
 * Stage 3 — one geometry candidate for a given gap configuration      *
 * ------------------------------------------------------------------ */
function placeCandidate(ctx, cfg) {
  const { raw, g, theme, cards, st } = ctx;
  const U = theme.grid.unit;
  const { rankGap, sibGap, combRowGap, rowTarget } = cfg;
  const externalGap = cfg.externalGap ?? theme.gaps.external_gap;

  /* -- FR-28 density (R17.1-.3) ------------------------------------------- *
   * cfg.__density is set ONLY on the post-search density re-run: each gap then
   * interpolates between its legal floor and the value the compaction search
   * chose, while boxWidth and rowTarget stay frozen — so sibling order, row
   * wrapping and bus topology cannot change (R17.3). A level or sibling run
   * wholly inside a density-carrying group uses that group's density instead of
   * the global one, innermost group first (R17.2); a partially-covered level or
   * run keeps the global value, because R2.4 demands equal gutters within a row.
   * When cfg.__density is absent every expression below is the pre-density
   * arithmetic, bit for bit — a model that does not use density cannot drift.
   */
  const DZ = cfg.__density || null;
  // Ruling 2026-07-31: the interpolated gap rounds DOWN to the grid (floor, not
  // nearest) — compression rounds toward tighter, so a small density bites
  // instead of snapping back up to the chosen value (the dead-band where
  // d=0.75 changed nothing). The max(f, ·) guard keeps it at or above the
  // legal floor; monotonicity in d is preserved (floor of a monotone function).
  // Granted while the installed base of density charts is zero.
  const dgap = (chosen, floor, d) => {
    if (d >= 1) return chosen;
    const f = ceilTo(Math.min(floor, chosen), U);
    return Math.max(f, Math.min(chosen, Math.floor((f + (chosen - f) * d) / U) * U));
  };
  /* Attribution happens where a gap is actually CONSUMED, and it records effect,
   * not intent: `matched` = this scope's density was selected for at least one
   * gap site; `governed` = it CHANGED at least one gap in the emitted geometry.
   * The two differ exactly when every site is already at its snapped floor —
   * dgap then hands back the chosen value unchanged, and claiming governance
   * would be a lying diagnostic (the meridian-p2 defect: zero nodes moved,
   * `governed` named the group, nothing warned). Global sites (scope null)
   * record DZ.globalMoved the same way. */
  const applyD = (chosen, floor, scope) => {
    if (scope) DZ.matched.add(scope.id);
    const v = dgap(chosen, floor, scope ? scope.d : DZ.d);
    if (v !== chosen) { if (scope) DZ.governed.add(scope.id); else DZ.globalMoved = true; }
    return v;
  };

  // -- comb row decisions -------------------------------------------------
  for (const [parentId, list] of st.kids) {
    if (parentId.startsWith(CLUSTER)) { st.rowsOf.set(parentId, [list]); continue; }
    if (!st.wrapEligible.get(parentId)) { st.setRows(parentId, 1); continue; }
    const declared = st.combMaxDeclared;
    const rc = declared ? Math.ceil(list.length / declared) : Math.min(rowTarget, list.length);
    st.setRows(parentId, rc);
  }

  // Side-anchored children sit at the same level as their siblings, so they ride
  // the parent's existing bus as an extra drop with the bar extended out past the
  // group box (DL-2 bundling) rather than opening a second route.
  const outsideOf = new Map();
  for (const id of st.sideAnchored) {
    const p = st.primary.get(id);
    if (!p || p.startsWith(CLUSTER)) continue;
    if (!outsideOf.has(p)) outsideOf.set(p, []);
    outsideOf.get(p).push(id);
  }
  for (const [, l] of outsideOf) l.sort();

  // -- levels -------------------------------------------------------------
  const rankOf = (id) => (id.startsWith(CLUSTER)
    ? Math.min(...st.clusterOf.get(id.slice(CLUSTER.length)).members.map((m) => g.rank.get(m)))
    : g.rank.get(id));
  const maxRank = Math.max(0, ...[...g.byId.keys()].map((id) => g.rank.get(id) ?? 0));
  const rowsAtRank = new Array(maxRank + 1).fill(1);
  for (const [parentId, rows] of st.rowsOf) {
    if (!rows.length) continue;
    const childRank = rankOf(rows[0][0]);
    rowsAtRank[childRank] = Math.max(rowsAtRank[childRank], rows.length);
  }
  const levelStart = new Array(maxRank + 2).fill(0);
  for (let r = 1; r <= maxRank + 1; r++) levelStart[r] = levelStart[r - 1] + rowsAtRank[r - 1];
  const nLevels = levelStart[maxRank + 1];

  const rowIndex = new Map();
  for (const [, rows] of st.rowsOf) rows.forEach((row, j) => row.forEach((k) => rowIndex.set(k, j)));
  const levelOf = (id) => levelStart[rankOf(id)] + (rowIndex.get(id) ?? 0);

  // R17.2 scope: a level is in scope of group G iff EVERY node placed on that
  // level is in G's explicit member list; the innermost (deepest) density-carrying
  // group that fully contains it wins. Same rule for a sibling run's participants.
  let scopeOfLevel = null;
  let scopeOfRun = null;
  if (DZ) {
    const idsAtLevel = new Map();
    for (const id of g.byId.keys()) {
      const l = levelOf(id);
      if (!idsAtLevel.has(l)) idsAtLevel.set(l, []);
      idsAtLevel.get(l).push(id);
    }
    const levelMemo = new Map();
    scopeOfLevel = (l) => {
      if (levelMemo.has(l)) return levelMemo.get(l);
      const ids = idsAtLevel.get(l) || [];
      let hit = null;
      if (ids.length) for (const grp of DZ.groups) if (ids.every((id) => grp.members.has(id))) { hit = grp; break; }
      levelMemo.set(l, hit);
      return hit;
    };
    // pure scope resolution — attribution lives in applyD, at the consuming site
    scopeOfRun = (ids) => {
      if (ids.length) for (const grp of DZ.groups) if (ids.every((id) => grp.members.has(id))) return grp;
      return null;
    };
  }

  const levelH = new Array(nLevels).fill(0);
  const levelRank = new Array(nLevels).fill(0);
  for (const id of g.byId.keys()) {
    const l = levelOf(id);
    levelH[l] = Math.max(levelH[l], cards.get(id).h);
    levelRank[l] = rankOf(id);
  }
  for (let l = 0; l < nLevels; l++) if (!levelH[l]) levelH[l] = theme.box.height;
  const levelTop = new Array(nLevels).fill(0);
  for (let l = 1; l < nLevels; l++) {
    const isRowGap = levelRank[l] === levelRank[l - 1];
    let gap = isRowGap ? combRowGap : rankGap;
    if (DZ) {
      // the gap ABOVE level l scales by a group's density only when this level
      // and the previous one are both wholly in scope of the same group
      const a = scopeOfLevel(l - 1), b = scopeOfLevel(l);
      const scoped = a && b && a.id === b.id ? a : null;
      gap = applyD(gap, isRowGap ? DZ.floors.comb : DZ.floors.rank, scoped);
    }
    levelTop[l] = levelTop[l - 1] + levelH[l - 1] + gap;
  }

  /* -- containment-aware sibling gutters (DL-8a) --------------------------- *
   * A containment box takes exactly `group_box.padding` beyond its members on every
   * side (R7.1). Two adjacent sibling blocks that sit in DIFFERENT box groups therefore
   * need twice that padding between them, or the boxes overlap: on golden 4 `am`'s box
   * ran 16pt into `ap`'s box and 2pt into op-ca's card, which is also what pushed the
   * Americas guarantor ring across `ap`'s left border (R7.3d). The raised gutter applies
   * to the WHOLE sibling run, so R2.4's max-min = 0 bar still holds, and it applies only
   * where the covering group sets actually differ — a run inside one group, or inside
   * none, keeps `gaps.sibling`.
   */
  const boxGrps = (raw.groups || []).filter((x) => (x.device || 'box') === 'box');
  const coverMemo = new Map();
  const coverOf = (id) => {
    if (coverMemo.has(id)) return coverMemo.get(id);
    coverMemo.set(id, []); // cycle guard
    const own = boxGrps.filter((grp) => (grp.members || []).includes(id)).map((grp) => grp.id);
    const sub = (st.kids.get(id) || []).flatMap((k) => coverOf(k));
    const arr = [...new Set([...own, ...sub])].sort();
    coverMemo.set(id, arr);
    return arr;
  };
  const gutMemo = new Map();
  const gutterOf = (parentId) => {
    if (gutMemo.has(parentId)) return gutMemo.get(parentId);
    let need = sibGap;
    for (const r of st.rowsOf.get(parentId) || []) {
      for (let i = 1; i < r.length; i++) {
        const a = coverOf(r[i - 1]).join('|'), b = coverOf(r[i]).join('|');
        if (a !== b && (a || b)) need = Math.max(need, 2 * theme.group_box.padding);
      }
    }
    gutMemo.set(parentId, need);
    return need;
  };
  // R17.2: density scales a sibling-run gutter only when EVERY participant in the
  // row is in the scoping group; the raised containment gutter (2x group padding)
  // is a correctness floor, never compressed. One gutter per row keeps R2.4.
  const gutterFor = (parentId, rowIdx) => {
    const base = gutterOf(parentId);
    if (!DZ) return base;
    const r = (st.rowsOf.get(parentId) || [])[rowIdx] || [];
    if (r.length < 2) return base; // a single-child row consumes no gutter: no attribution
    return applyD(base, base > sibGap ? base : DZ.floors.sib, scopeOfRun(r));
  };
  const clusterGapOf = (rec) => (DZ && rec.members.length >= 2
    ? applyD(sibGap, DZ.floors.sib, scopeOfRun(rec.members))
    : sibGap);

  // -- x placement (subtree packing; equal gutters by construction) -------
  const nodes = new Map();
  const widthMemo = new Map();
  const ownW = (id) => {
    if (!id.startsWith(CLUSTER)) return cards.get(id).w;
    const rec = st.clusterOf.get(id.slice(CLUSTER.length));
    return sum(rec.members.map((m) => cards.get(m).w)) + clusterGapOf(rec) * (rec.members.length - 1);
  };
  const widthOf = (id) => {
    if (widthMemo.has(id)) return widthMemo.get(id);
    const rows = st.rowsOf.get(id) || [];
    let blockW = 0;
    if (rows.length === 1) {
      const r = rows[0];
      blockW = sum(r.map(widthOf)) + gutterFor(id, 0) * (r.length - 1);
    } else if (rows.length > 1) {
      // No riser allowance: the spine is INSIDE the block now, on the centre line.
      blockW = Math.max(...rows.map((r, j) => sum(r.map((k) => cards.get(k).w)) + gutterFor(id, j) * (r.length - 1)));
    }
    const w = Math.max(ownW(id), blockW);
    widthMemo.set(id, w);
    return w;
  };

  const blocks = new Map();
  const setBox = (id, x) => {
    const c = cards.get(id);
    const l = levelOf(id);
    nodes.set(id, { id, x, y: levelTop[l], w: c.w, h: levelH[l], level: l, rank: rankOf(id), row: rowIndex.get(id) ?? 0 });
  };

  const placeNode = (id, left) => {
    const W = widthOf(id);
    blocks.set(id, { x: left, w: W });
    if (id.startsWith(CLUSTER)) {
      const rec = st.clusterOf.get(id.slice(CLUSTER.length));
      const cgap = clusterGapOf(rec);
      let cur = snapTo(left + (W - ownW(id)) / 2, U);
      for (const m of rec.members) { setBox(m, cur); cur += cards.get(m).w + cgap; }
    } else {
      setBox(id, snapTo(left + (W - ownW(id)) / 2, U));
    }
    const rows = st.rowsOf.get(id) || [];
    if (rows.length === 1) {
      const r = rows[0];
      const gut = gutterFor(id, 0);
      const blockW = sum(r.map(widthOf)) + gut * (r.length - 1);
      let cur = snapTo(left + (W - blockW) / 2, U);
      for (const k of r) { placeNode(k, cur); cur += widthOf(k) + gut; }
    } else if (rows.length > 1) {
      rows.forEach((r, j) => {
        const gut = gutterFor(id, j);
        const rowW = sum(r.map((k) => cards.get(k).w)) + gut * (r.length - 1);
        let cur = snapTo(left + (W - rowW) / 2, U);
        for (const k of r) { setBox(k, cur); blocks.set(k, { x: cur, w: cards.get(k).w }); cur += cards.get(k).w + gut; }
      });
    }
  };

  let cursor = 0;
  const rootGap = DZ && st.roots.length > 1 ? applyD(sibGap, DZ.floors.sib, null) : sibGap;
  for (const root of st.roots) { placeNode(root, cursor); cursor += widthOf(root) + rootGap * 2; }

  /* -- FR-8 pins ---------------------------------------------------------- *
   * A pin is a manual delta applied on top of the derived position, stored in the
   * model and re-applied on every layout, so the nudge survives re-layout and the
   * derived geometry is never written back. It moves exactly one box and its own
   * subtree-block extent — not its descendants — because a pin is a nudge, not a
   * move. Whether the pinned result still satisfies R1 and R2 is checked once the
   * connectors exist (validatePins); a pin that breaks a bar is an error naming the
   * pin, never a silently broken chart.
   */
  const pinBy = new Map((raw.pins || []).filter((p) => p && typeof p.id === 'string').map((p) => [p.id, p]));
  const applyPins = (ids) => {
    for (const id of ids) {
      const p = pinBy.get(id);
      const n = nodes.get(id);
      if (!p || !n || n.pinned) continue;
      const dx = Number(p.dx || 0), dy = Number(p.dy || 0);
      n.x += dx; n.y += dy;
      n.pinned = true;
      const b = blocks.get(id);
      if (b) blocks.set(id, { x: b.x + dx, w: b.w });
    }
  };
  if (pinBy.size) applyPins([...nodes.keys()]);

  /* -- groups (DL-8a/b), needed before externals so they stay outside ---- */
  const rawGroups = (raw.groups || []).filter((x) => (x.device || 'box') === 'box');
  const groupDepth = new Map();
  const byGid = new Map((raw.groups || []).map((x) => [x.id, x]));
  for (const grp of raw.groups || []) {
    let d = 0, cur = grp; const seen = new Set();
    while (cur?.parent && byGid.has(cur.parent) && !seen.has(cur.id)) { seen.add(cur.id); d++; cur = byGid.get(cur.parent); }
    groupDepth.set(grp.id, d);
  }
  const groups = [];
  const childGroups = new Map();
  for (const grp of rawGroups) {
    if (grp.parent) { if (!childGroups.has(grp.parent)) childGroups.set(grp.parent, []); childGroups.get(grp.parent).push(grp.id); }
  }
  const gbox = new Map();
  const pad = theme.group_box.padding;
  const labelH = theme.type.group_label_size * 1.5 + theme.group_box.label_gap;
  const computeGroup = (grp) => {
    if (gbox.has(grp.id)) return gbox.get(grp.id);
    const rects = [];
    for (const m of grp.members || []) { const n = nodes.get(m); if (n && !g.byId.get(m)?.external) rects.push(n); }
    for (const cid of childGroups.get(grp.id) || []) {
      const cg = computeGroup(byGid.get(cid));
      if (cg) rects.push(cg);
    }
    if (!rects.length) { gbox.set(grp.id, null); return null; }
    const x0 = Math.min(...rects.map((r) => r.x)) - pad;
    const x1 = Math.max(...rects.map((r) => r.x + r.w)) + pad;
    const y1 = Math.max(...rects.map((r) => r.y + r.h)) + pad;
    const y0 = Math.min(...rects.map((r) => r.y)) - pad - labelH;
    // R7.1 asks for EXACTLY `group_box.padding` clearance on the tight side. Snapping
    // the box to the 4pt grid rounded 14pt of padding to 12 (and ceilTo compounded it
    // on the far side), which is the whole of g1's R7 failure and two of g3's: the
    // rubric puts no grid bar on a group box, only on node geometry (R2.5), so the box
    // takes the padding exactly and the members stay on the grid.
    const box = { id: grp.id, label: grp.label, x: x0, y: y0, w: x1 - x0, h: y1 - y0, depth: groupDepth.get(grp.id) || 0, members: grp.members || [] };
    gbox.set(grp.id, box);
    return box;
  };
  for (const grp of [...rawGroups].sort((a, b) => (groupDepth.get(b.id) || 0) - (groupDepth.get(a.id) || 0))) computeGroup(grp);
  for (const grp of rawGroups) { const b = gbox.get(grp.id); if (b) groups.push(b); }
  groups.sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id));

  /* -- side-anchored nodes: group exclusions, then externals (DL-10) ----- */
  // Deepest attachment point first, so a shallower node's side run never has to
  // pass over a node anchored from further up the stack.
  const attachRank = (id) => {
    const p = st.primary.get(id);
    if (p && !p.startsWith(CLUSTER) && g.rank.has(p)) return g.rank.get(p);
    const kin = (g.children.get(id) || []).map((h) => g.rank.get(h.child) ?? 0);
    return kin.length ? Math.max(...kin) : (g.rank.get(id) ?? 0);
  };
  // Group-excluded children first (deepest attachment nearest the stack), then
  // external parties furthest out. A side run then never passes over a box that
  // was anchored from a shallower point.
  const anchorOrder = [
    ...[...st.sideAnchored].sort((a, b) => attachRank(b) - attachRank(a) || a.localeCompare(b)),
    ...g.entities.filter((e) => e.external).map((e) => e.id)
      .sort((a, b) => attachRank(b) - attachRank(a) || a.localeCompare(b)),
  ];
  for (const id of anchorOrder) {
    const c = cards.get(id);
    if (!c) continue;
    const l = levelOf(id);
    const myKids = (g.children.get(id) || []).map((h) => h.child);

    // An external party whose holdings are all in an already-anchored side column
    // sits directly above that column rather than opening a new one — the way a
    // JV partner is drawn over its JV (DL-10). Costs no extra chart width.
    const placedKids = myKids.filter((k) => nodes.get(k)?.side_anchored);
    if (c.entity.external && myKids.length && placedKids.length === myKids.length) {
      const colX = Math.min(...placedKids.map((k) => nodes.get(k).x));
      const clash = [...nodes.values()].some((n) => n.level === l && n.x + n.w > colX - U && n.x < colX + c.w + U);
      if (!clash) {
        nodes.set(id, {
          id, x: snapTo(colX, U), y: levelTop[l], w: c.w, h: levelH[l] || c.h,
          level: l, rank: rankOf(id), row: 0, external: true, side_anchored: true,
        });
        continue;
      }
    }

    const kin = [...myKids, ...(g.parents.get(id) || []).map((h) => h.parent)];
    const relevantLevels = new Set([l, ...kin.filter((k) => nodes.has(k)).map((k) => nodes.get(k).level)]);
    let right = 0;
    for (const [, n] of nodes) if (relevantLevels.has(n.level)) right = Math.max(right, n.x + n.w);
    for (const gr of groups) {
      const hits = [...relevantLevels].some((lv) => levelTop[lv] < gr.y + gr.h && levelTop[lv] + levelH[lv] > gr.y);
      if (hits) right = Math.max(right, gr.x + gr.w);
    }
    // A right-side brace and its label occupy the same corridor as the side column
    for (const grp of raw.groups || []) {
      if (grp.device !== 'brace' || (grp.side || 'right') !== 'right') continue;
      const mem = (grp.members || []).map((m) => nodes.get(m)).filter(Boolean);
      if (!mem.length) continue;
      if (![...relevantLevels].some((lv) => mem.some((n) => n.level === lv))) continue;
      right = Math.max(right, Math.max(...mem.map((n) => n.x + n.w))
        + theme.brace.gap + theme.brace.depth + 6 + measure(grp.label, theme.type.group_label_size));
    }
    nodes.set(id, {
      id, x: snapTo(right + (DZ ? applyD(externalGap, DZ.floors.external, null) : externalGap), U), y: levelTop[l],
      w: c.w, h: levelH[l] || c.h, level: l, rank: rankOf(id), row: 0,
      external: !!c.entity.external, side_anchored: true,
    });
  }
  // Side-anchored and external boxes are placed after the group boxes, so their
  // pins are applied here rather than above.
  if (pinBy.size) applyPins(anchorOrder);

  return { nodes, groups, gbox, byGid, groupDepth, levelTop, levelH, levelRank, nLevels, levelOf, rankOf, rowIndex, blocks, outsideOf, cfg };
}

/* ------------------------------------------------------------------ *
 * Stage 4 — connectors: trunk / bus / drop (DL-2) and labels (DL-4)   *
 * ------------------------------------------------------------------ */
function buildConnectors(ctx, P) {
  const { raw, g, theme, st } = ctx;
  const U = theme.grid.unit;
  const { nodes, levelTop, levelOf, outsideOf, groups } = P;
  let infeasible = 0;
  // Lowest group-box top inside a given vertical corridor: a bar must stay above
  // it, or the connector cuts through a sibling group's box (R1.5).
  const groupTopIn = (y0, y1) => {
    let best = Infinity;
    for (const gr of groups) if (gr.y > y0 && gr.y < y1) best = Math.min(best, gr.y);
    return best;
  };
  const { rankGap, sibGap } = P.cfg;
  const buses = [];
  const edges = [];
  const labels = [];
  const policy = raw.diagram?.label_policy || 'grey-100';
  const dual = !!raw.diagram?.dual_pct;
  const line = theme.colour.line;
  const bstyle = { stroke: line, stroke_width: theme.bus.stroke_width, dash: 'none' };

  // FR-30 box mode: ctx.boxFallback is the set of children that KEEP on-line
  // labels (multi-parent children, plus any whose chip could not be placed).
  // Null/absent = line mode, every label behaves exactly as today.
  const boxFallback = ctx.boxFallback || null;

  /* -- bus route hints ------------------------------------------------------ *
   * A route is a manual nudge to a derived bus, keyed by parent+row, applied
   * AFTER the engine's own bar placement (so the hint is applied verbatim and
   * judged afterwards by validateRoutes, exactly the pins pattern). Applied here,
   * before labels are built, so % labels place against the shifted drops. A comb
   * bus consumes its route first; a secondary route only matches when no comb bus
   * for that parent+row exists. Last declaration wins (the upsert identity). A
   * non-integer bar_shift is never applied — lint and validateRoutes name it.
   */
  const routesBy = new Map();
  for (const r of raw.routes || []) {
    if (!r || typeof r.parent !== 'string') continue;
    routesBy.set(`${r.parent}|${r.row ?? 0}`, r);
  }
  const routeUsed = new Set();
  const takeRoute = (parentId, row) => {
    const k = `${parentId}|${row}`;
    const r = routesBy.get(k);
    if (!r || routeUsed.has(k)) return null;
    routeUsed.add(k);
    return r;
  };
  const applyRoute = (bus, rt) => {
    if (!rt) return 0;
    bus.routed = true;
    bus.route_stale = !!(rt.model_hash && rt.model_hash !== (ctx.opts?.modelHash || ''));
    const shift = rt.bar_shift ?? 0;
    return Number.isInteger(shift) ? shift * U : 0;
  };

  // Anchor allocation on a child's top edge for multi-parent children.
  const anchorsFor = new Map();
  for (const id of g.byId.keys()) {
    const ps = (g.parents.get(id) || []);
    const n = nodes.get(id);
    if (!n) continue;
    if (ps.length <= 1 || st.clusterOf.has(id)) { anchorsFor.set(id, new Map([[ps[0]?.parent, n.x + n.w / 2]])); continue; }
    const ordered = ps.slice().sort((a, b) => {
      const na = nodes.get(a.parent), nb = nodes.get(b.parent);
      return (na ? na.x + na.w / 2 : 0) - (nb ? nb.x + nb.w / 2 : 0) || a.parent.localeCompare(b.parent);
    });
    const m = new Map();
    ordered.forEach((h, i) => m.set(h.parent, snapTo(n.x + (n.w * (i + 1)) / (ordered.length + 1), 2)));
    anchorsFor.set(id, m);
  }
  const anchorX = (parentId, childId) => {
    const n = nodes.get(childId);
    const m = anchorsFor.get(childId);
    return m?.get(parentId) ?? n.x + n.w / 2;
  };

  // `h` is the holding record, so an explicit `label` override reaches the label
  // engine. It used to take pct alone, which meant holdings[].label was accepted by
  // the schema and never painted — and an edge carrying only a label got no label
  // and no lint either, because the unlabeled-edge lint saw the label and stayed
  // quiet. Presence still follows the DL-4 policy (R6.4); a policy that suppresses
  // an explicit override is reported by the label-override-suppressed lint.
  const addLabel = (edgeId, drop, hold, childId) => {
    const lt = labelTextFor(hold, policy, dual);
    if (!lt) return;
    // FR-30: in box mode the chip on the child card carries the %, so no
    // connector label is emitted — unless the child is in the fallback set.
    if (boxFallback && !boxFallback.has(childId)) return;
    const { text, muted } = lt;
    const fs = theme.type.label_size;
    const w = measure(text, fs) + 2 * theme.label.pad_x;
    const h = fs * 1.22 + 2 * theme.label.pad_y;
    const len = drop.y1 - drop.y0;
    // Last resort is the TOP of the drop (centre at y0 + 3, still inside the upper third
    // R6.2b asks for): golden 4's one R6 violation was a label with all five candidates
    // inside a group label's box and no sixth to fall back to. It sits last so no label
    // that resolves today moves.
    const fracs = [theme.label.drop_fraction, 0.28, 0.4, 0.24, 0.44, 0];
    const cands = fracs.map((f) => {
      const ay = drop.y0 + Math.max(len * f, Math.min(len - h / 2, 3));
      return { anchor: { x: drop.x, y: ay }, x: drop.x + theme.label.offset_x, y: ay - h / 2, w, h };
    });
    labels.push({
      id: `lab:${edgeId}`, edge: edgeId, text, font_size: fs,
      colour: muted ? theme.colour.ink_soft : theme.colour.ink,
      knockout: theme.colour.knockout, muted,
      ...cands[0], anchor: cands[0].anchor, __cands: cands,
    });
  };

  const pctOf = (parentId, childId) => (g.parents.get(childId) || []).find((h) => h.parent === parentId);

  // Cluster merge buses: parents drop onto one bar, one trunk into the child.
  for (const rec of st.clusterOf.values()) {
    const child = nodes.get(rec.child);
    const mem = rec.members.map((m) => nodes.get(m)).filter(Boolean);
    if (!child || !mem.length) continue;
    const parentBottom = Math.max(...mem.map((n) => n.y + n.h));
    const gap = child.y - parentBottom;
    const barY = snapTo(parentBottom + gap * theme.bus.bar_offset, 2);
    const cx = child.x + child.w / 2;
    const xs = [...mem.map((n) => n.x + n.w / 2), cx];
    const bus = {
      id: `bus:${rec.id}`, parent: rec.id, children: [rec.child], row: 0,
      trunk: { x: cx, y0: barY, y1: child.y },
      bar: { y: barY, x0: Math.min(...xs), x1: Math.max(...xs) },
      drops: mem.map((n) => ({ child: `~p:${n.id}`, x: n.x + n.w / 2, y0: n.y + n.h, y1: barY, style: 'solid' })),
      style: bstyle, kind: 'merge',
    };
    buses.push(bus);
    for (const n of mem) {
      const h = pctOf(n.id, rec.child);
      const drop = bus.drops.find((d) => d.child === `~p:${n.id}`);
      const eid = `${n.id}->${rec.child}`;
      edges.push({
        id: eid, parent: n.id, child: rec.child, bus: bus.id,
        pct: h?.pct ?? null, voting_pct: h?.voting_pct ?? null,
        points: [{ x: drop.x, y: drop.y0 }, { x: drop.x, y: barY }, { x: cx, y: barY }, { x: cx, y: child.y }],
        style: { ...bstyle, dash: h?.style === 'dashed' ? '4 3' : h?.style === 'dotted' ? '1 2' : 'none' },
      });
      addLabel(eid, drop, h, rec.child);
    }
  }

  // Primary comb buses, one per parent per row.
  for (const [parentId, rows0] of st.rowsOf) {
    if (parentId.startsWith(CLUSTER)) continue;
    const outside = (outsideOf.get(parentId) || []).filter((id) => nodes.has(id));
    const rows = rows0.map((r) => r.slice());
    if (outside.length) {
      const lvl = levelOf(outside[0]);
      const target = rows.findIndex((r) => r.length && levelOf(r[0]) === lvl);
      if (target >= 0) rows[target].push(...outside);
      else rows.push(outside);
    }
    if (!rows.length) continue;
    const p = nodes.get(parentId);
    if (!p) continue;
    const pBottom = p.y + p.h;
    const pcx = p.x + p.w / 2;
    let prevBarY = null;
    // DL-5 centre spine: the trunk continues down the parent's centre line and each
    // row's bar branches off it, so the riser is inside the row extent and no bar
    // segment runs beyond its outermost drop (R1.9). wrapRows() gives every traversed
    // row an even box count, which puts a gutter exactly on the centre line; the
    // corridor is checked here rather than assumed, and a config that cannot honour it
    // is scored as infeasible instead of quietly cutting through a box.
    const spineX = pcx;
    if (rows.length > 1) {
      for (let j = 0; j < rows.length - 1; j++) {
        const lvl = levelOf(rows[j][0]);
        for (const nd of nodes.values()) {
          if (nd.level !== lvl) continue;
          if (spineX > nd.x - 0.4 && spineX < nd.x + nd.w + 0.4) { infeasible++; break; }
        }
      }
    }
    let prevRowBottom = pBottom;
    rows.forEach((row, j) => {
      const childTop = Math.min(...row.map((k) => nodes.get(k).y));
      const drops = row.map((k) => {
        const n = nodes.get(k);
        return { child: k, x: anchorX(parentId, k), y0: 0, y1: n.y, style: (pctOf(parentId, k)?.style ?? 'solid') };
      });
      // The bar always sits in the corridor between the previous band and this
      // row's top — never inside the previous row's boxes.
      const corridorTop = prevRowBottom;
      let barY = j === 0
        ? snapTo(corridorTop + Math.max(theme.bus.min_segment, (childTop - corridorTop) * theme.bus.bar_offset), 2)
        : snapTo(corridorTop + (childTop - corridorTop) / 2, 2);
      const gTop = groupTopIn(corridorTop, childTop);
      if (Number.isFinite(gTop)) barY = Math.min(barY, gTop - 2);
      barY = Math.min(barY, childTop - theme.bus.drop_min);
      if (barY < corridorTop + theme.bus.min_segment) { infeasible++; barY = corridorTop + theme.bus.min_segment; }
      // Route hint (applied after every engine clamp, judged by validateRoutes).
      const rt = takeRoute(parentId, j);
      const rtFlags = {};
      if (rt) {
        barY += applyRoute(rtFlags, rt) || 0;
      }
      drops.forEach((d) => { d.y0 = barY; });
      const xs = drops.map((d) => d.x);
      // The bar spans its own drops and the spine it hangs from — nothing further.
      const barX0 = Math.min(...xs, spineX);
      const barX1 = Math.max(...xs, spineX);
      const bus = {
        id: `bus:${parentId}:${j}`, parent: parentId, children: row.slice(), row: j,
        trunk: j === 0 ? { x: pcx, y0: pBottom, y1: barY } : { x: spineX, y0: prevBarY, y1: barY },
        bar: { y: barY, x0: barX0, x1: barX1 },
        drops, style: bstyle, kind: 'comb',
        outside: outside.filter((id) => row.includes(id)),
        exits_groups: outside.filter((id) => row.includes(id)).length
          ? (raw.groups || []).filter((grp) => (grp.device || 'box') === 'box'
              && (grp.members || []).includes(parentId)
              && outside.some((o) => row.includes(o) && !(grp.members || []).includes(o))).map((grp) => grp.id)
          : [],
      };
      if (rt) { bus.routed = true; bus.route_stale = rtFlags.route_stale; }
      buses.push(bus);
      const rowPrevBar = prevBarY;
      prevBarY = barY;
      prevRowBottom = Math.max(...row.map((k) => nodes.get(k).y + nodes.get(k).h));
      for (const k of row) {
        const h = pctOf(parentId, k);
        const d = drops.find((x) => x.child === k);
        const eid = `${parentId}->${k}`;
        // A child sitting on the spine (the middle box of an odd last row) would
        // otherwise get a zero-length step in the middle of its polyline.
        const pts = dedupe(j === 0
          ? [{ x: pcx, y: pBottom }, { x: pcx, y: barY }, { x: d.x, y: barY }, { x: d.x, y: d.y1 }]
          : [{ x: spineX, y: rowPrevBar }, { x: spineX, y: barY }, { x: d.x, y: barY }, { x: d.x, y: d.y1 }]);
        edges.push({
          id: eid, parent: parentId, child: k, bus: bus.id,
          pct: h?.pct ?? null, voting_pct: h?.voting_pct ?? null, points: pts,
          style: { ...bstyle, dash: h?.style === 'dashed' ? '4 3' : h?.style === 'dotted' ? '1 2' : 'none' },
        });
        addLabel(eid, d, h, k);
      }
    });
  }

  // Everything not yet bundled: side-anchored children and secondary/external
  // parents. Two distinct routes, both pure trunk-bus-drop.
  const done = new Set(edges.map((e) => e.id));
  const leftovers = g.holdings.filter((h) => !done.has(`${h.parent}->${h.child}`))
    .sort((a, b) => `${a.parent}->${a.child}`.localeCompare(`${b.parent}->${b.child}`));
  for (const h of leftovers) {
    const eid = `${h.parent}->${h.child}`;
    const p = nodes.get(h.parent), c = nodes.get(h.child);
    if (!p || !c) continue;
    const ax = anchorX(h.parent, h.child);
    const dash = h.style === 'dashed' ? '4 3' : h.style === 'dotted' ? '1 2' : 'none';
    const style = { ...bstyle, dash };
    let bus, points;
    const isSideChild = false; // bundled onto the parent's bus above
    if (isSideChild) {
      // DL-8/DL-10: leave the parent's right edge at its own centre line, run out
      // past every containment box, then drop in. Never traverses another group.
      const y = snapTo(p.y + p.h / 2, 2);
      const drop = { child: h.child, x: ax, y0: y, y1: c.y, style: h.style || 'solid' };
      bus = {
        id: `bus:s:${h.parent}:${h.child}`, parent: h.parent, children: [h.child], row: 0, kind: 'side',
        trunk: { x: p.x + p.w, y0: y, y1: y },
        bar: { y, x0: p.x + p.w, x1: ax },
        drops: [drop], style,
      };
      points = [{ x: p.x + p.w, y }, { x: ax, y }, { x: ax, y: c.y }];
      bus.exits_groups = (raw.groups || []).filter((grp) => (grp.device || 'box') === 'box'
        && (grp.members || []).includes(h.parent) && !(grp.members || []).includes(h.child)).map((grp) => grp.id);
      buses.push(bus);
      addLabel(eid, drop, h, h.child);
    } else {
      const idx = (g.parents.get(h.child) || []).findIndex((x) => x.parent === h.parent);
      let barY = snapTo(c.y - (theme.bus.drop_min + 6 * Math.max(0, idx)), 2);
      // A route hint reaches a secondary bus only when the parent has no comb bus
      // on that row (the comb loop above consumed it otherwise).
      const rt = takeRoute(h.parent, 0);
      const rtFlags = {};
      if (rt) barY += applyRoute(rtFlags, rt) || 0;
      const pcx = p.x + p.w / 2;
      const drop = { child: h.child, x: ax, y0: barY, y1: c.y, style: h.style || 'solid' };
      bus = {
        // Leaves the parent's bottom-centre and drops into the child's top: a
        // secondary-parent route, NOT a side route. Mislabelling this as 'side'
        // told the exporter to glue to the child's left flank.
        id: `bus:x:${h.parent}:${h.child}`, parent: h.parent, children: [h.child], row: 0, kind: 'secondary',
        trunk: { x: pcx, y0: p.y + p.h, y1: barY },
        bar: { y: barY, x0: Math.min(pcx, ax), x1: Math.max(pcx, ax) },
        drops: [drop], style,
      };
      if (rt) { bus.routed = true; bus.route_stale = rtFlags.route_stale; }
      points = [{ x: pcx, y: p.y + p.h }, { x: pcx, y: barY }, { x: ax, y: barY }, { x: ax, y: c.y }];
      buses.push(bus);
      addLabel(eid, drop, h, h.child);
    }
    edges.push({
      id: eid, parent: h.parent, child: h.child, bus: bus.id,
      pct: h.pct ?? null, voting_pct: h.voting_pct ?? null, points,
      style,
      // true only when an endpoint really is side-anchored in the layout
      side_anchored: !!(nodes.get(h.parent)?.side_anchored || nodes.get(h.child)?.side_anchored),
    });
  }

  buses.sort((a, b) => a.id.localeCompare(b.id));
  edges.sort((a, b) => a.id.localeCompare(b.id));
  labels.sort((a, b) => a.id.localeCompare(b.id));
  return { buses, edges, labels, infeasible, routesMatched: routeUsed };
}

/* ------------------------------------------------------------------ *
 * Stage 4b — FR-30 box-mode % chips (R17.4)                           *
 * ------------------------------------------------------------------ *
 * The % rides the CHILD card as a chip, reusing the diff-chip machinery
 * (nodes[].badges — a real rect + text in both media, schemas/geometry
 * .schema.json badges): the chip straddles the card's top edge, right corner
 * first, and takes a position only when it collides with nothing — not the %
 * labels still on the chart (fallback entities), not any bus ink, not another
 * chip, and not the card's OWN text block, which is how text-fit accounts for
 * the chip: the name never has to move because the chip may not sit on it.
 * A chip that fits nowhere is not nudged and not dropped silently — the entity
 * falls back to an on-line label and the caller warns `pct-box-fallback`.
 * Chip type is the annotation tier (type.label_size, the same size as the label
 * it replaces), so R5.1b's 7pt rendered floor applies to it identically.
 */
function buildPctChips(ctx, P, conn, plan) {
  const { theme, cards } = ctx;
  const chips = new Map();
  const failed = [];
  if (!plan || plan.mode !== 'box' || !plan.chips.size) return { chips, failed };
  const { nodes } = P;
  const fs = theme.type.label_size;
  const lh = theme.type.line_height;
  const hit = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  const obstacles = conn.labels.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h }));
  for (const b of conn.buses) {
    obstacles.push({ x: b.trunk.x - 0.4, y: Math.min(b.trunk.y0, b.trunk.y1), w: 0.8, h: Math.abs(b.trunk.y1 - b.trunk.y0) });
    obstacles.push({ x: Math.min(b.bar.x0, b.bar.x1), y: b.bar.y - 0.4, w: Math.abs(b.bar.x1 - b.bar.x0), h: 0.8 });
    for (const d of b.drops) obstacles.push({ x: d.x - 0.4, y: Math.min(d.y0, d.y1), w: 0.8, h: Math.abs(d.y1 - d.y0) });
  }
  const topY = Math.min(...[...nodes.values()].map((n) => n.y));
  for (const [childId, chip] of [...plan.chips.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const nd = nodes.get(childId);
    const c = cards.get(childId);
    if (!nd || !c) continue;
    const w = round(measure(chip.text, fs, true) + 2 * theme.label.pad_x + 3, 3);
    const h = round(fs * 1.22 + 2 * theme.label.pad_y, 3);
    if (w > nd.w - 8) {
      failed.push({ id: childId, why: `the "${chip.text}" chip needs ${w}pt in a ${nd.w}pt card` });
      continue;
    }
    // the card's own rendered text block — the chip may never sit on the name
    const textW = Math.max(0, ...c.fit.lines.map((ln) => measure(ln, c.fit.size)));
    const jH = (c.hasJ || c.badges.length) ? theme.type.jurisdiction_size * lh : 0;
    const blockH = c.fit.lines.length * c.fit.size * lh + jH;
    const textRect = { x: nd.x + nd.w / 2 - textW / 2, y: nd.y + (nd.h - blockH) / 2, w: textW, h: blockH };
    const onTopRank = nd.y <= topY + 1e-6;
    const ys = onTopRank ? [nd.y + nd.h - h / 2, nd.y - h / 2] : [nd.y - h / 2, nd.y + nd.h - h / 2];
    const cands = [];
    for (const y of ys) for (const x of [nd.x + nd.w - w - 4, nd.x + 4]) cands.push({ x: round(x, 3), y: round(y, 3), w, h });
    const chosen = cands.find((box) => !hit(box, textRect) && !obstacles.some((o) => hit(box, o)));
    if (!chosen) {
      failed.push({ id: childId, why: `all ${cands.length} chip positions on the card edge collide` });
      continue;
    }
    obstacles.push(chosen);
    chips.set(childId, [{
      text: chip.text, ...chosen, font_size: fs,
      colour: chip.muted ? theme.colour.ink_soft : theme.colour.ink,
      fill: theme.colour.knockout, kind: 'pct', edge: chip.edge, muted: chip.muted,
    }]);
  }
  return { chips, failed };
}

/* ------------------------------------------------------------------ *
 * Stage 5 — overlays (DL-8c), braces (DL-8d), boundary rules (DL-9)   *
 * ------------------------------------------------------------------ */
function buildOverlays(ctx, P, conn) {
  const { raw, g, theme } = ctx;
  const { nodes, levelTop, levelH, nLevels } = P;
  const inf = theme.overlay_route.inflate;
  const eps = 1e-6;

  /* The perimeter's horizontal edges — the top, the bottom and the step at each band
   * junction — run through the corridor between two ranks, which is also where the %
   * labels sit. A label carries a knockout, so a perimeter drawn through one comes out
   * with a gap in it (R7.3e): on golden 3 the top edge ran straight through
   * `lab:topco->bidco`. The corridor is 16pt or more and a label is ~11pt, so there is
   * always room to pass above or below it; the edge is placed at the nearest clear y
   * inside the corridor instead of at the nominal inflate. Node boxes are avoided the
   * same way, and the corridor bounds keep inflate/2 clearance from the member cards so
   * a dodge can never leave the perimeter grazing one.
   */
  const labelRects = (conn?.labels || []).map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h }));
  const nodeRects = [...nodes.values()].map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h }));
  const hHit = (y, xa, xb, r, inset) => {
    const rx0 = r.x + inset, rx1 = r.x + r.w - inset, ry0 = r.y + inset, ry1 = r.y + r.h - inset;
    return rx1 > rx0 && ry1 > ry0
      && Math.min(xa, xb) < rx1 && Math.max(xa, xb) > rx0 && y > ry0 && y < ry1;
  };
  const clearY = (want, lo, hi, spans) => {
    const blocked = (y) => spans.some(([xa, xb]) => labelRects.some((r) => hHit(y, xa, xb, r, 0.05))
      || nodeRects.some((r) => hHit(y, xa, xb, r, 0.4)));
    if (want >= lo - eps && want <= hi + eps && !blocked(want)) return want;
    const cands = [];
    for (const r of [...labelRects, ...nodeRects]) cands.push(Math.floor(r.y - 1), Math.ceil(r.y + r.h + 1));
    const ok = cands.filter((y) => y >= lo - eps && y <= hi + eps && !blocked(y))
      .sort((a, b) => Math.abs(a - want) - Math.abs(b - want) || a - b);
    return ok.length ? ok[0] : want;
  };
  const bandBottom = (l) => levelTop[l] + levelH[l];

  const out = [];
  for (const ov of raw.overlays || []) {
    const mem = (ov.members || []).map((m) => nodes.get(m)).filter(Boolean);
    if (!mem.length) continue;
    const byLevel = new Map();
    for (const n of mem) {
      if (!byLevel.has(n.level)) byLevel.set(n.level, []);
      byLevel.get(n.level).push(n);
    }
    const levels = [...byLevel.keys()].sort((a, b) => a - b);
    /* One band per level swallowed every non-member sitting BETWEEN two members on
     * that level: on golden 4 the guarantor perimeter enclosed propco and four
     * Asian non-guarantors (R7.3), which does not read as untidy — it reads as a
     * credit chart claiming they are guarantors. So a level contributes one band per
     * CONTIGUOUS RUN of members, split by any non-member between them, and the
     * perimeter becomes one ring per cluster the way a deck draws it.
     */
    const bandsAt = (l) => {
      const memIds = new Set(byLevel.get(l).map((n) => n.id));
      const atL = [...nodes.values()].filter((n) => n.level === l)
        .sort((a, b) => a.x - b.x || a.id.localeCompare(b.id));
      const runs = [];
      let open = null;
      for (const n of atL) {
        if (!memIds.has(n.id)) { open = null; continue; }
        if (!open) { open = []; runs.push(open); }
        open.push(n);
      }
      return runs.map((ns) => ({
        level: l, ids: ns.map((n) => n.id),
        x0: Math.min(...ns.map((n) => n.x)) - inf,
        x1: Math.max(...ns.map((n) => n.x + n.w)) + inf,
        y0: levelTop[l] - inf,
        y1: levelTop[l] + levelH[l] + inf,
      }));
    };
    const allBands = levels.flatMap(bandsAt);
    /* Chain the bands vertically into rings. A band links to the band one level down
     * only when the pairing is unambiguous — exactly one overlapping candidate in each
     * direction — so every ring has exactly one band per level, which is what makes the
     * staircase outline below a valid simple polygon. Ambiguity (two clusters under one
     * parent cluster) starts new rings instead of being fudged into one shape.
     */
    const atLevel = new Map();
    for (const b of allBands) {
      if (!atLevel.has(b.level)) atLevel.set(b.level, []);
      atLevel.get(b.level).push(b);
    }
    const over = (a, b) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > 0.5;
    const down = new Map(), up = new Map();
    for (const b of allBands) {
      const below = (atLevel.get(b.level + 1) || []).filter((o) => over(b, o));
      if (below.length !== 1) continue;
      const c = below[0];
      if ((atLevel.get(b.level) || []).filter((o) => over(c, o)).length !== 1) continue;
      down.set(b, c); up.set(c, b);
    }
    const runs = allBands.filter((b) => !up.has(b)).map((h) => {
      const chain = [h];
      let cur = h;
      while (down.has(cur)) { cur = down.get(cur); chain.push(cur); }
      return chain;
    }).sort((a, b) => a[0].level - b[0].level || a[0].x0 - b[0].x0);
    runs.forEach((bands, ri) => {
      const run = bands.map((b) => b.level);
      // stitch vertical neighbours so the boundary is one closed staircase, and put
      // every horizontal edge on a clear y inside its corridor
      const first = run[0], last = run[run.length - 1];
      bands[0].y0 = clearY(bands[0].y0,
        first > 0 ? bandBottom(first - 1) + 0.5 : bands[0].y0 - 2 * inf,
        levelTop[first] - inf / 2,
        [[bands[0].x0, bands[0].x1]]);
      const lastB = bands[bands.length - 1];
      lastB.y1 = clearY(lastB.y1,
        bandBottom(last) + inf / 2,
        last + 1 < nLevels ? levelTop[last + 1] - 0.5 : lastB.y1 + 2 * inf,
        [[lastB.x0, lastB.x1]]);
      for (let i = 1; i < bands.length; i++) {
        const a = bands[i - 1], b = bands[i];
        const y = clearY((a.y1 + b.y0) / 2,
          bandBottom(run[i - 1]) + 0.5, levelTop[run[i]] - 0.5,
          [[a.x1, b.x1], [a.x0, b.x0]]);
        a.y1 = y; b.y0 = y;
      }
      // Right side top-to-bottom, then left side bottom-to-top: the raw walk emits the
      // step point twice at every junction (the step point IS the next band's start),
      // and emits a vertex where two bands share an x and there is no turn at all —
      // which is why an 8-corner shape came out with 16 points and 6 zero-length
      // segments on golden 3 (R7.3a). cleanRectilinear() reduces it to the turns.
      const pts = [];
      bands.forEach((b, i) => {
        pts.push({ x: b.x1, y: b.y0 }, { x: b.x1, y: b.y1 });
        if (i < bands.length - 1) pts.push({ x: bands[i + 1].x1, y: b.y1 });
      });
      for (let i = bands.length - 1; i >= 0; i--) {
        const b = bands[i];
        pts.push({ x: b.x0, y: b.y1 }, { x: b.x0, y: b.y0 });
        if (i > 0) pts.push({ x: bands[i - 1].x0, y: b.y0 });
      }
      const style = theme.colour.overlay[ov.style || 'dashed-accent'] || theme.colour.overlay['dashed-accent'];
      const top = bands[0];
      const fs = theme.type.group_label_size;
      const lw = measure(ov.label, fs, true) + 6;
      out.push({
        id: runs.length > 1 ? `${ov.id}#${ri + 1}` : ov.id,
        label: ov.label, members: bands.flatMap((b) => b.ids),
        points: cleanRectilinear(pts),
        label_box: { x: top.x1 + 4, y: top.y0 - 1, w: lw, h: fs * 1.5, font_size: fs, align: 'left' },
        style: { stroke: style.stroke, stroke_width: style.stroke_width, dash: style.dash, fill: 'none' },
      });
    });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));

  const braces = [];
  const rules = [];
  for (const grp of raw.groups || []) {
    const device = grp.device || 'box';
    if (device === 'box') continue;
    const mem = (grp.members || []).map((m) => nodes.get(m)).filter(Boolean);
    if (!mem.length) continue;
    const fs = theme.type.group_label_size;
    if (device === 'brace') {
      const side = grp.side || 'right';
      const y0 = Math.min(...mem.map((n) => n.y)) - 2;
      const y1 = Math.max(...mem.map((n) => n.y + n.h)) + 2;
      const x = side === 'right'
        ? Math.max(...mem.map((n) => n.x + n.w)) + theme.brace.gap
        : Math.min(...mem.map((n) => n.x)) - theme.brace.gap;
      const lw = measure(grp.label, fs, false) + 4;
      braces.push({
        id: grp.id, label: grp.label, x: snapTo(x, 2), y0, y1, depth: theme.brace.depth, side,
        members: mem.map((n) => n.id),
        label_box: { x: side === 'right' ? x + theme.brace.depth + 4 : x - theme.brace.depth - 4 - lw, y: (y0 + y1) / 2 - fs * 0.75, w: lw, h: fs * 1.5, font_size: fs, align: side === 'right' ? 'left' : 'right' },
        style: { stroke: theme.colour.ink_soft, stroke_width: theme.brace.stroke_width, dash: 'none' },
      });
    } else if (device === 'rule') {
      const y = Math.min(...mem.map((n) => n.y)) - theme.gaps.rank_min / 2;
      const lw = measure(grp.label, fs, true) + 4;
      rules.push({
        id: grp.id, label: grp.label, y: snapTo(y, 2), x0: 0, x1: 0,
        label_box: { x: 0, y: y - fs * 1.6, w: lw, h: fs * 1.5, font_size: fs, align: 'right' },
        style: { stroke: theme.colour.ink_soft, stroke_width: 0.9, dash: '5 3' },
      });
    }
  }
  return { overlays: out, braces, rules };
}

/* ------------------------------------------------------------------ *
 * Stage 5b — callouts (DL-13): side annotation box + thin leader line  *
 * ------------------------------------------------------------------ *
 * A callout is painted, not carried: `callouts` used to be emitted as a hardcoded
 * empty array, so an analyst's annotation reached the file and never reached the
 * slide. The box sits in an annotation column OUTSIDE the whole chart extent on one
 * flank — never inside an entity box — and a single horizontal leader joins the
 * target's flank to the box. Everything is composed from existing theme tokens
 * (type.label_size for the annotation tier, box.width for the column, brace.gap for
 * the annotation gap, bus.min_segment for the shortest legal leader,
 * bus.stroke_width for the thin line, colour.ink_soft / colour.knockout /
 * colour.ink); no token was added, because themes/ needs Dave's sign-off (Ruling 7).
 *
 * The placement is a deterministic ladder: preferred side first, then the other, and
 * within a side seven vertical offsets on the grid. A position is accepted only if
 * the box clears every node box, group box, % label, group / overlay / brace / rule
 * label and every callout already placed, and the leader crosses no node box, no
 * label, no connector segment and no other callout. Nothing is nudged silently: when
 * the ladder is exhausted the callout is an error naming the callout and the
 * obstacle it could not clear.
 *
 * Declared and documented: a leader MAY cross a group or overlay border, the way a
 * connector entering a group may (R1.5). It may not cross anything with ink of its
 * own.
 */
function buildCallouts(ctx, P, conn, ov) {
  const { raw, theme } = ctx;
  const list = raw.callouts || [];
  const findings = [];
  if (!list.length) return { callouts: [], findings };
  const U = theme.grid.unit;
  const { nodes, groups } = P;
  const fs = theme.type.label_size;
  const lh = theme.type.line_height;
  const gap = theme.brace.gap;
  const W = theme.box.width;
  const minSeg = theme.bus.min_segment;
  const eps = 1e-6;
  const style = {
    fill: theme.colour.knockout, stroke: theme.colour.ink_soft,
    stroke_width: theme.bus.stroke_width, dash: 'none',
    radius: theme.box.radius, colour: theme.colour.ink,
  };

  const rectHit = (a, b) => a.x < b.x + b.w - eps && a.x + a.w > b.x + eps
    && a.y < b.y + b.h - eps && a.y + a.h > b.y + eps;
  const hSegHitsRect = (y, xa, xb, r, inset = 0.4) => {
    const rx0 = r.x + inset, rx1 = r.x + r.w - inset, ry0 = r.y + inset, ry1 = r.y + r.h - inset;
    if (rx1 <= rx0 || ry1 <= ry0) return false;
    return Math.min(xa, xb) < rx1 && Math.max(xa, xb) > rx0 && y > ry0 && y < ry1;
  };
  const hSegHitsSeg = (y, xa, xb, s) => {
    const lo = Math.min(xa, xb), hi = Math.max(xa, xb);
    if (Math.abs(s.x1 - s.x2) < eps) {
      const sy0 = Math.min(s.y1, s.y2), sy1 = Math.max(s.y1, s.y2);
      return s.x1 > lo + eps && s.x1 < hi - eps && y > sy0 + eps && y < sy1 - eps;
    }
    if (Math.abs(s.y1 - s.y2) < eps) {
      if (Math.abs(s.y1 - y) > 0.05) return false;
      const sx0 = Math.min(s.x1, s.x2), sx1 = Math.max(s.x1, s.x2);
      return Math.min(hi, sx1) - Math.max(lo, sx0) > 0.05;
    }
    return false;
  };

  const inkSegs = [];
  for (const b of conn.buses) {
    if (Math.abs(b.trunk.y1 - b.trunk.y0) > eps) inkSegs.push({ what: `${b.id}/trunk`, x1: b.trunk.x, y1: b.trunk.y0, x2: b.trunk.x, y2: b.trunk.y1 });
    if (Math.abs(b.bar.x1 - b.bar.x0) > eps) inkSegs.push({ what: `${b.id}/bar`, x1: b.bar.x0, y1: b.bar.y, x2: b.bar.x1, y2: b.bar.y });
    for (const d of b.drops) inkSegs.push({ what: `${b.id}/drop:${d.child}`, x1: d.x, y1: d.y0, x2: d.x, y2: d.y1 });
  }
  for (const r of ov.rules) inkSegs.push({ what: `rule ${r.id}`, x1: r.x0, y1: r.y, x2: r.x1, y2: r.y });
  for (const o of ov.overlays) {
    for (let i = 1; i < o.points.length; i++) {
      inkSegs.push({ what: `overlay ${o.id} boundary`, x1: o.points[i - 1].x, y1: o.points[i - 1].y, x2: o.points[i].x, y2: o.points[i].y });
    }
  }

  const labelRects = [];
  for (const l of conn.labels) labelRects.push({ what: `% label ${l.id}`, x: l.x, y: l.y, w: l.w, h: l.h });
  for (const gr of groups) labelRects.push({ what: `group label ${gr.id}`, x: gr.x + theme.group_box.label_inset, y: gr.y + theme.group_box.label_gap, w: measure(gr.label, theme.type.group_label_size, true) + 4, h: theme.type.group_label_size * 1.5 });
  for (const o of ov.overlays) labelRects.push({ what: `overlay label ${o.id}`, ...o.label_box });
  for (const br of ov.braces) {
    labelRects.push({ what: `brace label ${br.id}`, ...br.label_box });
    labelRects.push({ what: `brace arm ${br.id}`, x: br.side === 'right' ? br.x : br.x - br.depth, y: br.y0, w: br.depth, h: br.y1 - br.y0 });
  }
  for (const r of ov.rules) labelRects.push({ what: `rule label ${r.id}`, ...r.label_box });
  const nodeRects = [...nodes.values()].map((n) => ({ what: `node ${n.id}`, x: n.x, y: n.y, w: n.w, h: n.h }));
  const groupRects = groups.map((gr) => ({ what: `group box ${gr.id}`, x: gr.x, y: gr.y, w: gr.w, h: gr.h }));

  const xs0 = [...nodeRects, ...groupRects].map((r) => r.x);
  const xs1 = [...nodeRects, ...groupRects].map((r) => r.x + r.w);
  const outer = [...labelRects.filter((r) => /overlay label|brace/.test(r.what))];
  const leftMost = Math.min(...xs0, ...outer.map((r) => r.x));
  const rightMost = Math.max(...xs1, ...outer.map((r) => r.x + r.w));

  const out = [];
  const placed = [];
  const nth = new Map();
  for (const c of list) {
    const T = nodes.get(c.target);
    if (!T) continue; // refused by the unknown-callout-target lint
    const k = (nth.get(c.target) || 0) + 1;
    nth.set(c.target, k);
    const id = k > 1 ? `callout:${c.target}#${k}` : `callout:${c.target}`;
    const lines = wrap(c.text, W - 2 * theme.box.padding_x, fs);
    if (!lines) {
      findings.push({
        code: 'callout-text-does-not-fit', severity: 'error', subject: id,
        message: `callout on "${c.target}" has a word that does not fit the ${W - 2 * theme.box.padding_x}pt `
          + `annotation column at ${fs}pt; shorten it or use a footnote`,
      });
      continue;
    }
    const H = ceilTo(lines.length * fs * lh + 2 * theme.box.padding_y, U);
    // `auto` picks the flank with the SHORTER leader — the annotation sits beside the
    // box it annotates, rather than trailing a 260pt line across the chart. Ties go
    // right, so the choice is deterministic.
    const explicit = c.side === 'left' || c.side === 'right';
    const prefer = explicit
      ? c.side
      : ((T.x - leftMost) < (rightMost - (T.x + T.w)) ? 'left' : 'right');
    const why = [];
    let chosen = null;
    for (const side of (prefer === 'left' ? ['left', 'right'] : ['right', 'left'])) {
      for (const dy of [0, -2 * U, 2 * U, -4 * U, 4 * U, -6 * U, 6 * U]) {
        const ly = snapTo(T.y + T.h / 2 + dy, 2);
        if (ly < T.y + 3 || ly > T.y + T.h - 3) { why.push(`${side}${dy >= 0 ? '+' : ''}${dy}: leader would leave the target's flank`); continue; }
        const bx = side === 'right'
          ? snapTo(Math.max(rightMost, T.x + T.w + minSeg) + gap, U)
          : snapTo(Math.min(leftMost, T.x - minSeg) - gap - W, U);
        const box = { x: bx, y: snapTo(ly - H / 2, U), w: W, h: H };
        const from = side === 'right' ? T.x + T.w : T.x;
        const to = side === 'right' ? box.x : box.x + box.w;
        if (Math.abs(to - from) < minSeg - 0.01) { why.push(`${side}${dy >= 0 ? '+' : ''}${dy}: leader is ${Math.abs(to - from).toFixed(1)}pt, below the ${minSeg}pt minimum`); continue; }
        let hit = null;
        for (const r of [...nodeRects, ...groupRects, ...labelRects, ...placed.map((p) => ({ what: `callout ${p.id}`, ...p.box }))]) {
          if (rectHit(box, r)) { hit = `annotation box overlaps ${r.what}`; break; }
        }
        if (!hit) {
          for (const r of [...nodeRects.filter((r) => r.what !== `node ${T.id}`), ...labelRects]) {
            if (hSegHitsRect(ly, from, to, r)) { hit = `leader crosses ${r.what}`; break; }
          }
        }
        if (!hit) for (const s of inkSegs) if (hSegHitsSeg(ly, from, to, s)) { hit = `leader crosses ${s.what}`; break; }
        if (!hit) {
          for (const p of placed) {
            if (hSegHitsRect(ly, from, to, p.box)) { hit = `leader crosses callout ${p.id}`; break; }
            if (hSegHitsSeg(ly, from, to, { x1: p.leader[0].x, y1: p.leader[0].y, x2: p.leader[1].x, y2: p.leader[1].y })) { hit = `leader overlaps the leader of ${p.id}`; break; }
            if (hSegHitsSeg(p.leader[0].y, p.leader[0].x, p.leader[1].x, { x1: from, y1: ly, x2: to, y2: ly })) { hit = `leader overlaps the leader of ${p.id}`; break; }
          }
        }
        if (hit) { why.push(`${side}${dy >= 0 ? '+' : ''}${dy}: ${hit}`); continue; }
        chosen = { side, box, leader: [{ x: from, y: ly }, { x: to, y: ly }] };
        break;
      }
      if (chosen) break;
    }
    if (!chosen) {
      findings.push({
        code: 'callout-cannot-be-placed', severity: 'error', subject: id,
        message: `callout on "${c.target}" ("${String(c.text).slice(0, 40)}") cannot be placed clear of the `
          + `chart: all ${why.length} candidate positions collide — ${why.slice(0, 5).join('; ')}. `
          + `Move the annotation to another entity, set an explicit side, or use a footnote`,
      });
      continue;
    }
    if (explicit && chosen.side !== c.side) {
      findings.push({
        code: 'callout-side-overridden', severity: 'warn', subject: id,
        message: `callout on "${c.target}" asked for the ${c.side} flank, but every position there `
          + `collides (${why.filter((w) => w.startsWith(c.side)).slice(0, 2).join('; ')}); it is placed on `
          + `the ${chosen.side} instead`,
      });
    }
    const rec = {
      id, target: c.target, side: chosen.side, box: chosen.box, leader: chosen.leader, lines,
      font_size: fs, line_height: lh,
      // absolute text origin, so the renderer does no layout arithmetic of its own
      text_x: chosen.box.x + theme.box.padding_x, text_top: chosen.box.y + theme.box.padding_y,
      style,
    };
    out.push(rec);
    placed.push(rec);
  }
  return { callouts: out, findings };
}

/* ------------------------------------------------------------------ *
 * FR-8 pin validation — a pinned box still owes R1, R2 and R7          *
 * ------------------------------------------------------------------ *
 * Measured on the assembled geometry, so it sees exactly what is emitted. Any bar a
 * pin can break is reported as an error NAMING THE PIN and the bar; the harness's
 * own R1/R2/R7 assertions still see the same violation independently, and
 * harness/ext-discards.mjs fails if they ever fire on a pinned node without a
 * pin-named error beside them.
 */
function validatePins(raw, geo, theme) {
  const F = [];
  const pinned = geo.nodes.filter((n) => n.pinned);
  if (!pinned.length) return F;
  const pinOf = new Map((raw.pins || []).filter((p) => p && typeof p.id === 'string').map((p) => [p.id, p]));
  const byId = new Map(geo.nodes.map((n) => [n.id, n]));
  const U = geo.canvas.grid;
  const eps = 1e-6;
  const err = (code, id, msg) => {
    const p = pinOf.get(id) || {};
    F.push({ code, severity: 'error', subject: id,
      message: `pin on "${id}" (dx ${p.dx || 0}, dy ${p.dy || 0}) ${msg}` });
  };
  const segs = [];
  for (const b of geo.buses) {
    if (Math.abs(b.trunk.y1 - b.trunk.y0) > eps) segs.push({ id: `${b.id}/trunk`, bus: b, x1: b.trunk.x, y1: b.trunk.y0, x2: b.trunk.x, y2: b.trunk.y1, nodes: [b.parent] });
    if (Math.abs(b.bar.x1 - b.bar.x0) > eps) segs.push({ id: `${b.id}/bar`, bus: b, x1: b.bar.x0, y1: b.bar.y, x2: b.bar.x1, y2: b.bar.y, nodes: [] });
    for (const d of b.drops) segs.push({ id: `${b.id}/drop:${d.child}`, bus: b, x1: d.x, y1: d.y0, x2: d.x, y2: d.y1, nodes: [d.child.replace(/^~p:/, '')] });
  }
  const isV = (s) => Math.abs(s.x1 - s.x2) < eps;
  const isH = (s) => Math.abs(s.y1 - s.y2) < eps;
  const len = (s) => Math.abs(s.x2 - s.x1) + Math.abs(s.y2 - s.y1);
  const touches = (s, id) => s.nodes.includes(id) || s.bus?.parent === id || (s.bus?.children || []).includes(id);
  const hitsRect = (s, r, inset = 0.4) => {
    const rx0 = r.x + inset, rx1 = r.x + r.w - inset, ry0 = r.y + inset, ry1 = r.y + r.h - inset;
    if (rx1 <= rx0 || ry1 <= ry0) return false;
    return Math.min(s.x1, s.x2) < rx1 && Math.max(s.x1, s.x2) > rx0
      && Math.min(s.y1, s.y2) < ry1 && Math.max(s.y1, s.y2) > ry0;
  };
  const overlapLen = (a, b) => {
    if (isV(a) && isV(b) && Math.abs(a.x1 - b.x1) < 0.05) {
      return Math.max(0, Math.min(Math.max(a.y1, a.y2), Math.max(b.y1, b.y2)) - Math.max(Math.min(a.y1, a.y2), Math.min(b.y1, b.y2)));
    }
    if (isH(a) && isH(b) && Math.abs(a.y1 - b.y1) < 0.05) {
      return Math.max(0, Math.min(Math.max(a.x1, a.x2), Math.max(b.x1, b.x2)) - Math.max(Math.min(a.x1, a.x2), Math.min(b.x1, b.x2)));
    }
    return 0;
  };
  const parallelGap = (a, b) => {
    if (isV(a) && isV(b)) {
      const lo = Math.max(Math.min(a.y1, a.y2), Math.min(b.y1, b.y2)), hi = Math.min(Math.max(a.y1, a.y2), Math.max(b.y1, b.y2));
      return hi - lo <= eps ? null : Math.abs(a.x1 - b.x1);
    }
    if (isH(a) && isH(b)) {
      const lo = Math.max(Math.min(a.x1, a.x2), Math.min(b.x1, b.x2)), hi = Math.min(Math.max(a.x1, a.x2), Math.max(b.x1, b.x2));
      return hi - lo <= eps ? null : Math.abs(a.y1 - b.y1);
    }
    return null;
  };
  const blk = (n) => n.block || { x: n.x, w: n.w };

  for (const n of pinned) {
    /* -- R2.5 grid ------------------------------------------------------- */
    for (const key of ['x', 'y']) {
      if (Math.abs(n[key] / U - Math.round(n[key] / U)) > 1e-9) {
        err('pin-off-grid', n.id, `puts ${key}=${n[key]} off the ${U}pt grid (R2.5). `
          + `A pin delta must be a whole multiple of grid.unit`);
      }
    }
    /* -- R2.1 / R2.2 rank alignment -------------------------------------- */
    for (const o of geo.nodes) {
      if (o.id === n.id || o.rank !== n.rank || (o.row || 0) !== (n.row || 0)) continue;
      if (Math.abs(o.y - n.y) > eps) {
        err('pin-breaks-alignment', n.id, `leaves it at y=${n.y} while "${o.id}" on the same rank/row `
          + `sits at y=${o.y}; R2.1 requires every node on a row to share y exactly. `
          + `Pin every box on the row, or drop the dy`);
        break;
      }
      if (Math.abs(o.h - n.h) > eps) { err('pin-breaks-alignment', n.id, `leaves h=${n.h} against "${o.id}" at h=${o.h} (R2.2)`); break; }
    }
    /* -- R2.4 / R2.7 sibling gutters and row centring -------------------- */
    for (const b of geo.buses) {
      if ((b.kind || 'comb') !== 'comb') continue;
      const outs = new Set(b.outside || []);
      const kids = b.children.filter((c) => !outs.has(c)).map((c) => byId.get(c)).filter(Boolean)
        .sort((p, q) => blk(p).x - blk(q).x);
      const involves = b.children.includes(n.id) || b.parent === n.id;
      if (!involves) continue;
      if (b.children.includes(n.id) && kids.length >= 3) {
        const gaps = [];
        for (let i = 1; i < kids.length; i++) gaps.push(Math.round((blk(kids[i]).x - (blk(kids[i - 1]).x + blk(kids[i - 1]).w)) * 1000) / 1000);
        const uniq = [...new Set(gaps)];
        if (uniq.length > 1) {
          err('pin-breaks-alignment', n.id, `makes the sibling block gutters under "${b.parent}" `
            + `row ${b.row} unequal (${uniq.join(', ')}pt); R2.4 requires max-min = 0`);
        }
      }
      const rows = geo.buses.filter((x) => x.parent === b.parent && (x.kind || 'comb') === 'comb').length;
      const p = byId.get(b.parent);
      if (rows > 1 && p && kids.length) {
        const left = Math.min(...kids.map((k) => blk(k).x)), right = Math.max(...kids.map((k) => blk(k).x + blk(k).w));
        const off = (left + right) / 2 - (p.x + p.w / 2);
        if (Math.abs(off) > U / 2 + 1e-9) {
          err('pin-breaks-alignment', n.id, `moves comb row ${b.row} under "${b.parent}" `
            + `${off.toFixed(2)}pt off centre; R2.7 allows grid.unit/2 = ${U / 2}pt`);
        }
      }
    }
    /* -- R1 connector discipline ----------------------------------------- */
    for (const e of geo.edges) {
      if (e.parent !== n.id && e.child !== n.id) continue;
      for (let i = 1; i < e.points.length; i++) {
        const a = e.points[i - 1], b2 = e.points[i];
        if (Math.abs(a.x - b2.x) > eps && Math.abs(a.y - b2.y) > eps) {
          err('pin-breaks-connectors', n.id, `makes edge ${e.id} segment ${i} diagonal (R1.1)`);
        }
      }
    }
    for (const b of geo.buses) {
      for (const d of b.drops) {
        const cid = d.child.replace(/^~p:/, '');
        if (cid !== n.id) continue;
        // `~p:<id>` is a co-parent's leg DOWN onto a merge bar, so it leaves the box
        // bottom; every other drop lands ON the child's top edge.
        const isParentLeg = d.child.startsWith('~p:');
        const meets = isParentLeg ? Math.abs(d.y0 - (n.y + n.h)) : Math.abs(d.y1 - n.y);
        if (meets > 0.001) {
          err('pin-breaks-connectors', n.id, `leaves the drop of ${b.id} at y=${isParentLeg ? d.y0 : d.y1} while the box `
            + `${isParentLeg ? 'bottom' : 'top'} is y=${isParentLeg ? n.y + n.h : n.y}: the connector no longer meets the box`);
        }
        const nParents = (raw.holdings || []).filter((h) => h.child === n.id).length;
        if (nParents <= 1 && !isParentLeg) {
          if (Math.abs(d.x - (n.x + n.w / 2)) > 0.001) {
            err('pin-breaks-connectors', n.id, `leaves the drop of ${b.id} at x=${d.x} while the box centre `
              + `is ${n.x + n.w / 2} (R1.7)`);
          }
        } else if (d.x <= n.x + eps || d.x >= n.x + n.w - eps) {
          err('pin-breaks-connectors', n.id, `moves the box out from under the drop of ${b.id} at x=${d.x} (R1.7b)`);
        }
      }
      if (b.parent === n.id && Math.abs(b.trunk.y0 - (n.y + n.h)) > 0.001 && (b.kind || 'comb') === 'comb' && b.row === 0) {
        err('pin-breaks-connectors', n.id, `leaves the trunk of ${b.id} starting at y=${b.trunk.y0} while the `
          + `box bottom is y=${n.y + n.h}`);
      }
    }
    for (const s of segs) {
      if (!touches(s, n.id) && hitsRect(s, n)) {
        err('pin-breaks-connectors', n.id, `moves the box under connector ${s.id}, which now crosses it (R1.3)`);
      }
      if (!touches(s, n.id)) continue;
      const L = len(s);
      if (L > eps && L < theme.bus.min_segment - 0.01) {
        err('pin-breaks-connectors', n.id, `shortens ${s.id} to ${L.toFixed(2)}pt, below the `
          + `${theme.bus.min_segment}pt bus.min_segment (R1.8)`);
      }
      for (const o of segs) {
        if (o === s || o.bus === s.bus) continue;
        const ol = overlapLen(s, o);
        if (ol > 0.05) err('pin-breaks-connectors', n.id, `makes ${s.id} and ${o.id} overlap collinearly over ${ol.toFixed(2)}pt (R1.6a)`);
        const gp = parallelGap(s, o);
        if (gp !== null && gp > 0.05 && gp < theme.bus.min_segment - 0.01) {
          err('pin-breaks-connectors', n.id, `brings ${s.id} within ${gp.toFixed(2)}pt of ${o.id}, below the `
            + `${theme.bus.min_segment}pt minimum (R1.6b)`);
        }
      }
    }
    /* -- R7.1 containment ------------------------------------------------- */
    for (const gr of geo.groups) {
      const member = gr.members.includes(n.id);
      const inside = n.x >= gr.x - eps && n.x + n.w <= gr.x + gr.w + eps
        && n.y >= gr.y - eps && n.y + n.h <= gr.y + gr.h + eps;
      const centreIn = n.x + n.w / 2 > gr.x && n.x + n.w / 2 < gr.x + gr.w
        && n.y + n.h / 2 > gr.y && n.y + n.h / 2 < gr.y + gr.h;
      if (member && !inside && !n.external) {
        err('pin-breaks-groups', n.id, `pushes it outside its own containment box "${gr.id}" (R7.1)`);
      }
      if (!member && centreIn) {
        err('pin-breaks-groups', n.id, `pushes it inside containment box "${gr.id}", which it is not a member of (R7.1)`);
      }
    }
    /* -- R6 % labels on the edges the pin moved --------------------------- *
     * The rubric names R1 and R2 for pins, but a pin that shortens a drop until its
     * own label cannot sit in the drop's upper third has still broken the chart, so
     * the label bars on edges touching the pin are reported against the pin too.
     */
    const busById = new Map(geo.buses.map((b) => [b.id, b]));
    const edgeById = new Map(geo.edges.map((e) => [e.id, e]));
    for (const l of geo.labels) {
      const e = edgeById.get(l.edge);
      if (!e || (e.parent !== n.id && e.child !== n.id)) continue;
      const b = busById.get(e.bus);
      const d = b && (b.drops.find((x) => x.child === e.child) || b.drops.find((x) => x.child === `~p:${e.parent}`));
      if (d) {
        const y0 = Math.min(d.y0, d.y1), y1 = Math.max(d.y0, d.y1);
        const third = y0 + (y1 - y0) / 3;
        const cy = l.y + l.h / 2;
        if (cy < y0 - 1e-6 || cy > third + 1e-6) {
          err('pin-breaks-labels', n.id, `leaves label ${l.id} centred at y=${cy.toFixed(2)}, outside the upper `
            + `third of its ${(y1 - y0).toFixed(1)}pt drop (${y0.toFixed(2)}..${third.toFixed(2)}) — the drop is `
            + `now too short to carry a label (R6.2b)`);
        }
        if (l.x < d.x + theme.label.offset_x - 1e-6) {
          err('pin-breaks-labels', n.id, `puts label ${l.id} at x=${l.x}, left of its drop at x=${d.x} plus the `
            + `${theme.label.offset_x}pt right-of-line offset (R6.2a)`);
        }
      }
      for (const o of geo.nodes) {
        if (l.x < o.x + o.w - eps && l.x + l.w > o.x + eps && l.y < o.y + o.h - eps && l.y + l.h > o.y + eps) {
          err('pin-breaks-labels', n.id, `makes label ${l.id} overlap node ${o.id} (R6.3)`);
        }
      }
    }
  }
  // One error per bar per pin: the same clause can trip on several segments.
  const seen = new Set();
  return F.filter((f) => { const k = `${f.code}|${f.subject}|${f.message}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/* ------------------------------------------------------------------ *
 * Bus route hints — validation, the pins pattern                      *
 * ------------------------------------------------------------------ *
 * A route hint does not buy an exemption: the shifted bus is measured on the
 * assembled geometry and any breach is an error naming `route:<parent>`. The
 * harness's own R1/R6 assertions still see the same violation independently.
 */
function validateRoutes(raw, geo, theme) {
  const F = [];
  const list = (raw.routes || []).filter((r) => r && typeof r.parent === 'string');
  if (!list.length) return F;
  const byId = new Map(geo.nodes.map((n) => [n.id, n]));
  const eps = 1e-6;
  const min = theme.bus.min_segment;
  // last declaration per parent+row wins — the upsert identity
  const byKey = new Map();
  for (const r of list) byKey.set(`${r.parent}|${r.row ?? 0}`, r);

  const segsOfBus = (b) => {
    const out = [];
    if (Math.abs(b.trunk.y1 - b.trunk.y0) > eps) out.push({ id: `${b.id}/trunk`, x1: b.trunk.x, y1: b.trunk.y0, x2: b.trunk.x, y2: b.trunk.y1 });
    if (Math.abs(b.bar.x1 - b.bar.x0) > eps) out.push({ id: `${b.id}/bar`, x1: b.bar.x0, y1: b.bar.y, x2: b.bar.x1, y2: b.bar.y });
    for (const d of b.drops) out.push({ id: `${b.id}/drop:${d.child}`, x1: d.x, y1: d.y0, x2: d.x, y2: d.y1 });
    return out;
  };
  const isV = (s) => Math.abs(s.x1 - s.x2) < eps;
  const isH = (s) => Math.abs(s.y1 - s.y2) < eps;
  const hitsRect = (s, r, inset = 0.4) => {
    const rx0 = r.x + inset, rx1 = r.x + r.w - inset, ry0 = r.y + inset, ry1 = r.y + r.h - inset;
    if (rx1 <= rx0 || ry1 <= ry0) return false;
    return Math.min(s.x1, s.x2) < rx1 && Math.max(s.x1, s.x2) > rx0
      && Math.min(s.y1, s.y2) < ry1 && Math.max(s.y1, s.y2) > ry0;
  };
  const overlapLen = (a, b) => {
    if (isV(a) && isV(b) && Math.abs(a.x1 - b.x1) < 0.05) {
      return Math.max(0, Math.min(Math.max(a.y1, a.y2), Math.max(b.y1, b.y2)) - Math.max(Math.min(a.y1, a.y2), Math.min(b.y1, b.y2)));
    }
    if (isH(a) && isH(b) && Math.abs(a.y1 - b.y1) < 0.05) {
      return Math.max(0, Math.min(Math.max(a.x1, a.x2), Math.max(b.x1, b.x2)) - Math.max(Math.min(a.x1, a.x2), Math.min(b.x1, b.x2)));
    }
    return 0;
  };
  const parallelGap = (a, b) => {
    if (isV(a) && isV(b)) {
      const lo = Math.max(Math.min(a.y1, a.y2), Math.min(b.y1, b.y2)), hi = Math.min(Math.max(a.y1, a.y2), Math.max(b.y1, b.y2));
      return hi - lo <= eps ? null : Math.abs(a.x1 - b.x1);
    }
    if (isH(a) && isH(b)) {
      const lo = Math.max(Math.min(a.x1, a.x2), Math.min(b.x1, b.x2)), hi = Math.min(Math.max(a.x1, a.x2), Math.max(b.x1, b.x2));
      return hi - lo <= eps ? null : Math.abs(a.y1 - b.y1);
    }
    return null;
  };

  for (const [, r] of [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const rowN = r.row ?? 0;
    const name = `route:${r.parent}`;
    const label = `route hint on "${r.parent}" row ${rowN}`;
    const err = (code, msg) => F.push({ code, severity: 'error', subject: name, message: `${label} ${msg}` });
    if (!byId.has(r.parent)) continue; // unknown-route-parent already named by the lint
    const bus = geo.buses.find((b) => b.routed && b.parent === r.parent && (b.row || 0) === rowN);
    if (!bus) {
      F.push({
        code: 'unknown-route-parent', severity: 'error', subject: name,
        message: `${label} addresses a bus that does not exist: "${r.parent}" has no `
          + `${rowN ? `row-${rowN} ` : ''}bus of its own (a leaf, or a co-parent whose merge bar `
          + `belongs to the cluster, is not addressable). Remove the hint, or name the bus's parent`,
      });
      continue;
    }
    if (r.bar_shift !== undefined && !Number.isInteger(r.bar_shift)) {
      err('route-off-grid', `has bar_shift ${r.bar_shift}, which is not a whole number of ${geo.canvas.grid}pt `
        + `grid units; the shift was not applied (R2.5's grid is the only place a bar may sit)`);
    }
    if (r.corridor) {
      F.push({
        code: 'route-corridor-ignored', severity: 'warn', subject: name,
        message: `${label} asks for the ${r.corridor} corridor, but the engine makes no left/right flank `
          + `choice for bus ${bus.id} (v1 routes secondary and side runs on one derived flank), so the `
          + `corridor hint has no effect; bar_shift still applies`,
      });
    }
    if (!(r.bar_shift ?? 0)) continue; // nothing moved, nothing to break

    // -- the legal window: parent bottom .. child top ----------------------
    const p = byId.get(bus.parent);
    for (const d of bus.drops) {
      const cid = d.child.replace(/^~p:/, '');
      const c = byId.get(cid);
      if (!c) continue;
      if (d.y1 - d.y0 < -eps || (p && bus.kind !== 'secondary' && bus.row === 0 && bus.bar.y <= p.y + p.h + eps)) {
        err('route-breaks-connectors', `moves the bar to y=${bus.bar.y}, outside the legal window between `
          + `the parent's bottom${p ? ` (y=${p.y + p.h})` : ''} and the child's top (y=${c.y}); the bus no `
          + `longer connects`);
        break;
      }
    }
    // -- R1.8 / R1.1: every segment of the shifted bus still legal ---------
    for (const s of segsOfBus(bus)) {
      const L = Math.abs(s.x2 - s.x1) + Math.abs(s.y2 - s.y1);
      if (L > eps && L < min - 0.01) {
        err('route-breaks-connectors', `shortens ${s.id} to ${L.toFixed(2)}pt, below the ${min}pt `
          + `bus.min_segment (R1.8)`);
      }
      // bar/trunk/drop may not cross a node box (R1.3)
      for (const nd of geo.nodes) {
        if (nd.id === bus.parent || bus.children.includes(nd.id)) continue;
        if (hitsRect(s, nd)) err('route-breaks-connectors', `puts ${s.id} through node box "${nd.id}" (R1.3)`);
      }
      // nor a % label's inked area (R1.4)
      for (const l of geo.labels) {
        const own = geo.edges.find((e) => e.id === l.edge);
        if (own && own.bus === bus.id) continue;
        if (hitsRect(s, l, 0.05)) err('route-breaks-connectors', `puts ${s.id} through label ${l.id} (R1.4)`);
      }
      // nor overlap / crowd another bus's run (R1.6)
      for (const ob of geo.buses) {
        if (ob.id === bus.id) continue;
        for (const os of segsOfBus(ob)) {
          const ol = overlapLen(s, os);
          if (ol > 0.05) err('route-breaks-connectors', `makes ${s.id} and ${os.id} overlap collinearly over ${ol.toFixed(2)}pt (R1.6a)`);
          const gp = parallelGap(s, os);
          if (gp !== null && gp > 0.05 && gp < min - 0.01) {
            err('route-breaks-connectors', `brings ${s.id} within ${gp.toFixed(2)}pt of ${os.id}, below the ${min}pt minimum (R1.6b)`);
          }
        }
      }
    }
    // -- R6: the labels riding this bus's drops --------------------------
    for (const e of geo.edges.filter((x) => x.bus === bus.id)) {
      const l = geo.labels.find((x) => x.edge === e.id);
      if (!l) continue;
      const d = bus.drops.find((x) => x.child === e.child) || bus.drops.find((x) => x.child === `~p:${e.parent}`);
      if (d) {
        const y0 = Math.min(d.y0, d.y1), y1 = Math.max(d.y0, d.y1);
        const third = y0 + (y1 - y0) / 3;
        const cy = l.y + l.h / 2;
        if (cy < y0 - 1e-6 || cy > third + 1e-6) {
          F.push({ code: 'route-breaks-labels', severity: 'error', subject: name,
            message: `${label} leaves label ${l.id} centred at y=${cy.toFixed(2)}, outside the upper third of `
              + `its ${(y1 - y0).toFixed(1)}pt drop (${y0.toFixed(2)}..${third.toFixed(2)}) — the drop is now `
              + `too short to carry a label (R6.2b)` });
        }
      }
      for (const nd of geo.nodes) {
        if (l.x < nd.x + nd.w - eps && l.x + l.w > nd.x + eps && l.y < nd.y + nd.h - eps && l.y + l.h > nd.y + eps) {
          F.push({ code: 'route-breaks-labels', severity: 'error', subject: name,
            message: `${label} makes label ${l.id} overlap node ${nd.id} (R6.3)` });
        }
      }
    }
  }
  const seenR = new Set();
  return F.filter((f) => { const k = `${f.code}|${f.subject}|${f.message}`; if (seenR.has(k)) return false; seenR.add(k); return true; });
}

/* ------------------------------------------------------------------ *
 * Label collision resolution (DL-4 / R6.3) — right-of-line always     *
 * ------------------------------------------------------------------ */
function resolveLabels(labels, nodes, groups, theme) {
  const rects = [...nodes.values()].map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h }));
  // The group label's OWN box, not a 14pt strip across the whole group width. The strip
  // was both too wide (it blocked positions where there is no label text) and too short
  // (label_gap 4 + 13.5pt of type reaches 17.5pt below the border, so a label placed at
  // gr.y+15 read as clear here and overlapped in R6.3 — golden 4's one R6 violation).
  for (const gr of groups) {
    rects.push({
      x: gr.x + theme.group_box.label_inset, y: gr.y + theme.group_box.label_gap,
      w: measure(gr.label, theme.type.group_label_size, true) + 4,
      h: theme.type.group_label_size * 1.5,
    });
  }
  const hits = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  const placed = [];
  let unresolved = 0;
  for (const lab of labels) {
    let chosen = null;
    for (const c of lab.__cands) {
      const box = { x: c.x, y: c.y, w: c.w, h: c.h };
      if (rects.some((r) => hits(box, r))) continue;
      if (placed.some((p) => hits(box, p))) continue;
      chosen = c; break;
    }
    if (!chosen) { chosen = lab.__cands[0]; unresolved++; }
    lab.x = chosen.x; lab.y = chosen.y; lab.w = chosen.w; lab.h = chosen.h; lab.anchor = chosen.anchor;
    placed.push({ x: lab.x, y: lab.y, w: lab.w, h: lab.h });
    delete lab.__cands;
  }
  return unresolved;
}

/* ------------------------------------------------------------------ *
 * Orchestration + aspect-targeted compaction (DL-7)                   *
 * ------------------------------------------------------------------ */
function bboxOf(P, extra) {
  const xs = [], ys = [], xe = [], ye = [];
  const add = (x, y, w, h) => { xs.push(x); ys.push(y); xe.push(x + w); ye.push(y + h); };
  for (const n of P.nodes.values()) add(n.x, n.y, n.w, n.h);
  for (const gr of P.groups) add(gr.x, gr.y, gr.w, gr.h);
  for (const ov of extra.overlays) for (const p of ov.points) add(p.x, p.y, 0, 0);
  for (const ov of extra.overlays) add(ov.label_box.x, ov.label_box.y, ov.label_box.w, ov.label_box.h);
  for (const br of extra.braces) { add(br.side === 'right' ? br.x : br.x - br.depth, br.y0, br.depth, br.y1 - br.y0); add(br.label_box.x, br.label_box.y, br.label_box.w, br.label_box.h); }
  for (const l of extra.labels) add(l.x, l.y, l.w, l.h);
  for (const c of extra.callouts || []) {
    add(c.box.x, c.box.y, c.box.w, c.box.h);
    for (const p of c.leader) add(p.x, p.y, 0, 0);
  }
  for (const ch of extra.chips || []) add(ch.x, ch.y, ch.w, ch.h);
  for (const b of extra.buses) { add(Math.min(b.bar.x0, b.trunk.x), b.trunk.y0, Math.max(b.bar.x1, b.trunk.x) - Math.min(b.bar.x0, b.trunk.x), 0); add(0, b.bar.y, 0, 0); }
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xe) - Math.min(...xs), h: Math.max(...ye) - Math.min(...ys) };
}

export async function computeLayout(raw, theme, opts = {}) {
  const t0 = process.hrtime.bigint();
  const findings = [];
  const g = buildGraph(raw);
  const order = opts.order ?? (await elkOrder(g));
  const ckey = contiguityKey(raw, g);
  const st = buildStructure(raw, g, order, ckey, theme);
  const ctx = { raw, g, theme, st };

  // legend reserves a strip so it can never collide with the chart (DL-14)
  const styleSet = new Set([...g.entities].map((e) => resolveNodeStyle(e, theme).role));
  const overlayStyles = new Set((raw.overlays || []).map((o) => o.style || 'dashed-accent'));
  const legendItems = [];
  const ROLE_LABEL = { borrower: 'Borrower', issuer: 'Issuer', guarantor: 'Guarantor', non_guarantor: 'Non-Guarantor', external: 'Third party', jv: 'Joint venture', default: 'Group company', sponsor: 'Group company', management: 'Group company' };
  for (const r of [...styleSet].sort()) {
    const label = ROLE_LABEL[r] || r;
    if (legendItems.some((i) => i.label === label)) continue;
    const proto = g.entities.find((e) => resolveNodeStyle(e, theme).role === r);
    const s = resolveNodeStyle(proto, theme);
    legendItems.push({ label, swatch: { fill: s.fill, stroke: s.stroke }, dash: s.dash });
  }
  for (const os of [...overlayStyles].sort()) {
    const ov = (raw.overlays || []).find((o) => (o.style || 'dashed-accent') === os);
    const s = theme.colour.overlay[os] || theme.colour.overlay['dashed-accent'];
    legendItems.push({ label: ov.label, swatch: { fill: 'none', stroke: s.stroke }, dash: s.dash });
  }
  // Fold entries whose swatch is visually identical: a legend that lists two
  // indistinguishable white boxes under different names is worse than no entry.
  const foldKey = (i) => `${i.swatch.fill}|${i.swatch.stroke}|${i.dash}`;
  const seenSw = new Set();
  const folded = [];
  for (const i of legendItems) {
    if (seenSw.has(foldKey(i))) continue;
    seenSw.add(foldKey(i));
    folded.push(i);
  }
  legendItems.length = 0;
  legendItems.push(...folded);
  const showLegend = legendItems.length >= (theme.furniture.legend_min_styles || 2);
  const legendH = showLegend ? theme.type.furniture_size * 2.1 : 0;

  const region = { ...(opts.region || theme.slide.region) };
  const chartRegion = { x: region.x, y: region.y, w: region.w, h: region.h - (legendH ? legendH + 6 : 0) };
  const regionAspect = chartRegion.w / chartRegion.h;

  // Candidate search — deterministic enumeration, first-best wins ties.
  const U = theme.grid.unit;
  const rankGaps = [];
  for (let v = ceilTo(theme.gaps.rank_min, U * 4); v <= theme.gaps.rank_max; v += U * 4) rankGaps.push(v);
  if (rankGaps[rankGaps.length - 1] !== theme.gaps.rank_max) rankGaps.push(Math.floor(theme.gaps.rank_max / U) * U);
  const sibGaps = [12, 16, 24, 32, 48].filter((v) => v >= theme.gaps.sibling_min - U && v <= theme.gaps.sibling_max && v % U === 0);
  const combRowGaps = [16, 28, 44].filter((v) => v >= U && v % U === 0);
  const rowTargets = [1, 2, 3];
  const externalGaps = [...new Set([20, 28, theme.gaps.external_gap])].sort((a, b) => a - b);

  // Compaction is a two-stage search (DL-7): a cheap geometric sweep over the
  // full configuration space, then the full connector/overlay/label pass on the
  // most promising candidates only. Enumeration order is fixed, ties go to the
  // first candidate, so the result is deterministic (FR-7).
  const ladder = (theme.box.width_ladder || [theme.box.width]).slice().sort((a, b) => b - a);
  const cardsByWidth = new Map();
  const cardFindings = new Map();
  for (const bw of ladder) {
    const f = [];
    cardsByWidth.set(bw, buildCards(raw, g, theme, f, bw));
    cardFindings.set(bw, f);
  }

  // Only type that is actually rendered counts toward the floor: the role chip
  // now shares the jurisdiction line, so badge_size is no longer a rendered size.
  const minSecondary = Math.min(theme.type.label_size, theme.type.jurisdiction_size);
  const secFloor = theme.type.legibility_floor_secondary ?? 7;
  const braceAllow = (raw.groups || []).filter((x) => x.device === 'brace')
    .reduce((a, x) => a + theme.brace.gap + theme.brace.depth + measure(x.label, theme.type.group_label_size) + 8, 0);
  const ovInflate = (raw.overlays || []).length ? theme.overlay_route.inflate * 2 + theme.type.group_label_size * 1.8 : 0;
  // DL-13: an annotation column costs a box width plus the gap and the shortest legal
  // leader, on each flank that carries a callout. `auto` is counted on the right here;
  // the exact pass measures whichever flank it actually chose, so this only affects
  // the ranking of candidates, never the emitted geometry.
  const calloutSides = new Set((raw.callouts || []).map((c) => (c.side === 'left' ? 'left' : 'right')));
  const calloutAllow = calloutSides.size * (theme.box.width + theme.brace.gap + theme.bus.min_segment);

  const cheap = [];
  for (const boxWidth of ladder) {
    for (const rowTarget of rowTargets) {
      for (const rankGap of rankGaps) {
        for (const sibGap of sibGaps) {
          for (const combRowGap of combRowGaps) {
           for (const externalGap of externalGaps) {
            const cfg = { rankGap, sibGap, combRowGap, rowTarget, boxWidth, externalGap };
            const cds = cardsByWidth.get(boxWidth);
            const P = placeCandidate({ ...ctx, cards: cds }, cfg);
            let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
            for (const n of P.nodes.values()) { x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x + n.w); y1 = Math.max(y1, n.y + n.h); }
            for (const gr of P.groups) { x0 = Math.min(x0, gr.x); y0 = Math.min(y0, gr.y); x1 = Math.max(x1, gr.x + gr.w); y1 = Math.max(y1, gr.y + gr.h); }
            const w = x1 - x0 + braceAllow + ovInflate + calloutAllow;
            const h = y1 - y0 + ovInflate;
            const scale = Math.min(chartRegion.w / w, chartRegion.h / h);
            const minPrimary = Math.min(...[...cds.values()].map((c) => c.fit.size));
            const legible = minPrimary * scale >= theme.type.legibility_floor - LEG_TOL && minSecondary * scale >= secFloor - LEG_TOL;
            const aspect = w / h;
            const aspectErr = Math.abs(Math.log(aspect / regionAspect));
            const fill = (w * scale * h * scale) / (chartRegion.w * chartRegion.h);
            const legFrac = Math.min(1, (minPrimary * scale) / theme.type.legibility_floor) * Math.min(1, (minSecondary * scale) / secFloor);
            // Tight gaps scaled up to fill the region — NOT gaps inflated until the
            // chart happens to fill it. Diluting sibling gaps raises fill_ratio while
            // making the chart worse, so gap growth is penalised outright (DL-7).
            const slack = (sibGap - sibGaps[0]) * 0.9 + (rankGap - rankGaps[0]) * 0.35 + (combRowGap - combRowGaps[0]) * 0.2 + (externalGap - externalGaps[0]) * 0.2;
            cheap.push({ cfg, est: (legible ? 1000 : 0) + legFrac * 400 - aspectErr * 130 - slack, legible });
           }
          }
        }
      }
    }
  }
  cheap.sort((a, b) => b.est - a.est);
  const cheapLegible = cheap.filter((c) => c.legible).length;
  const SHORTLIST = 14;

  /* -- layout hint (the Alternatives panel) -------------------------------- *
   * The hint CONSTRAINS the search: candidates not matching every specified
   * field are filtered out before scoring; the winner still runs the entire
   * exact pipeline and every assertion — nothing about validation relaxes, and
   * the R5 gate refuses an illegible pick exactly as it refuses anything else.
   * The field list is a fixed array (no map-order dependence, R11). A hint no
   * enumerated candidate satisfies warns `layout-hint-unsatisfiable` naming
   * the fields and falls back to the unconstrained search — never silent,
   * never a hard error. opts.layoutHint (the CLI's ephemeral --layout-hint)
   * takes precedence over the model's layout_hint; same code path.
   */
  const HINT_FIELDS = [
    ['row_target', 'rowTarget'], ['box_width', 'boxWidth'], ['rank_gap', 'rankGap'],
    ['sib_gap', 'sibGap'], ['comb_row_gap', 'combRowGap'], ['external_gap', 'externalGap'],
  ];
  const hintDoc = opts.layoutHint ?? raw.layout_hint ?? null;
  const hintActive = hintDoc
    ? HINT_FIELDS.filter(([k]) => hintDoc[k] !== undefined && hintDoc[k] !== null)
    : [];
  let shortlist;
  let hintDiag = null;
  if (hintActive.length) {
    const matching = cheap.filter((c) => hintActive.every(([k, ck]) => c.cfg[ck] === hintDoc[k]));
    const satisfied = matching.length > 0;
    if (!satisfied) {
      findings.push({
        code: 'layout-hint-unsatisfiable', severity: 'warn', subject: 'layout_hint',
        message: `layout_hint { ${hintActive.map(([k]) => `${k}: ${hintDoc[k]}`).join(', ')} } matches none of the `
          + `${cheap.length} configurations the search enumerates (box_width must be on the theme ladder `
          + `[${(theme.box.width_ladder || [theme.box.width]).join(', ')}]; gaps must be values the search can `
          + `reach); the unconstrained search result is used instead — the hint is ignored, not the model`,
      });
    }
    shortlist = (satisfied ? matching : cheap).slice(0, SHORTLIST);
    hintDiag = { requested: Object.fromEntries(hintActive.map(([k]) => [k, hintDoc[k]])), matched: matching.length, satisfied };
  } else {
    shortlist = cheap.slice(0, SHORTLIST);
  }

  // FR-30: the chip plan is a pure function of the model; 'line' mode leaves
  // every stage below exactly as it was.
  const plan = pctChipPlan(raw);

  /* One geometry pass for a gap configuration: placement, connectors, labels,
   * box-mode chips (with the per-entity fallback loop), overlays, callouts,
   * bbox. Used identically by the compaction search and the FR-28 density
   * re-run, so a density change can never take a different code path. */
  const runStages = (cfg, cds) => {
    const P = placeCandidate({ ...ctx, cards: cds }, cfg);
    const fallback = plan.mode === 'box' ? new Set(plan.fallback) : null;
    const chipFindings = [];
    let conn, unresolved, chipRes = { chips: new Map(), failed: [] };
    for (let iter = 0; ; iter++) {
      conn = buildConnectors({ ...ctx, cards: cds, opts, boxFallback: fallback }, P);
      // Labels are resolved BEFORE the overlays, because the perimeter dodges label
      // knockouts (R7.3e) and has to see the position each label actually keeps.
      unresolved = resolveLabels(conn.labels, P.nodes, P.groups, theme);
      if (plan.mode !== 'box') break;
      const effPlan = { ...plan, chips: new Map([...plan.chips].filter(([id]) => !fallback.has(id))) };
      chipRes = buildPctChips({ ...ctx, cards: cds }, P, conn, effPlan);
      if (!chipRes.failed.length || iter >= 5) break;
      // R17.4/R17.5: a chip that fits nowhere falls back to an on-line label for
      // that entity — warned, never silent, never drawn over something.
      for (const f of chipRes.failed) {
        fallback.add(f.id);
        chipFindings.push({
          code: 'pct-box-fallback', severity: 'warn', subject: f.id,
          message: `"${f.id}" cannot carry its % chip in pct_position: box (${f.why}); `
            + `its holding falls back to an on-line label`,
        });
      }
    }
    const ov = buildOverlays({ ...ctx, cards: cds }, P, conn);
    // Callouts are placed against final label positions and are part of the chart
    // bbox, so the compaction search sees the space the annotation column costs.
    const co = buildCallouts({ ...ctx, cards: cds }, P, conn, ov);
    const chipList = [...chipRes.chips.values()].flat();
    const bb = bboxOf(P, { ...conn, ...ov, callouts: co.callouts, chips: chipList });
    return { P, conn, unresolved, ov, co, chips: chipRes.chips, chipFindings, bb };
  };

  let best = null;
  const tried = [];
  for (const cand of shortlist) {
    const cfg = cand.cfg;
    const cds = cardsByWidth.get(cfg.boxWidth);
    const S = runStages(cfg, cds);
    const { conn, unresolved, co, bb } = S;
    const aspect = bb.w / bb.h;
    const scale = Math.min(chartRegion.w / bb.w, chartRegion.h / bb.h);
    const minPrimary = Math.min(...[...cds.values()].map((c) => c.fit.size));
    const renderedFloor = minPrimary * scale;
    const fill = (bb.w * scale * bb.h * scale) / (chartRegion.w * chartRegion.h);
    const aspectErr = Math.abs(Math.log(aspect / regionAspect));
    const legible = renderedFloor >= theme.type.legibility_floor - LEG_TOL && minSecondary * scale >= secFloor - LEG_TOL;
    const legFrac = Math.min(1, renderedFloor / theme.type.legibility_floor) * Math.min(1, (minSecondary * scale) / secFloor);
    const slack = (cfg.sibGap - sibGaps[0]) * 0.9 + (cfg.rankGap - rankGaps[0]) * 0.35 + (cfg.combRowGap - combRowGaps[0]) * 0.2 + (cfg.externalGap - externalGaps[0]) * 0.2;
    // An unplaceable callout is a real defect, not a tie-breaker: penalise it so the
    // search prefers a configuration where every annotation fits, and report it from
    // the winner if none does.
    const score = (legible ? 1000 : 0) + legFrac * 400 - (conn.infeasible || 0) * 200 - unresolved * 50
      - co.findings.length * 150 - aspectErr * 130 - slack;
    tried.push({ cfg, fill, aspect, scale, legible, unresolved, score });
    if (!best || score > best.score + 1e-9) best = { cfg, ...S, scale, fill, aspect, score, legible, renderedFloor, cards: cds };
  }
  const cards = best.cards;

  /* -- FR-28 density re-run (R17.1/R17.2) --------------------------------- *
   * The search above ran untouched and picked `best` at density 1. A model that
   * declares no density stops here: `final` IS `best`, same objects, same bytes.
   * For d < 1 the same stages re-run at gaps interpolated between their legal
   * floors and best's chosen values — boxWidth and rowTarget frozen, so a
   * density change can never reorder siblings or re-route buses (R17.3). Then
   * the self-check: legible floors after the new scale, no new unresolved
   * labels, no new infeasible connectors, no new callout errors, aspect still
   * inside the R3.3 band. If it fails, density walks UP in deterministic 0.1
   * steps until it passes (all-comfortable always passes, because that run IS
   * best), and `density-limited` names the requested and effective values. The
   * emitted geometry is always the legal one.
   */
  let final = best;
  let densityDiag = null;
  {
    const globalReq = resolveDensity(raw.diagram?.density);
    const groupReq = (raw.groups || [])
      .map((grp) => ({ grp, d: resolveDensity(grp.density) }))
      .filter((x) => x.d !== null);
    if (globalReq !== null || groupReq.length) {
      const floors = {
        rank: theme.gaps.rank_min,
        sib: theme.gaps.sibling_min,
        // the smallest comb corridor that still carries a legal bar and drop
        comb: Math.max(U, theme.bus.drop_min + theme.bus.min_segment),
        external: Math.min(20, 28, theme.gaps.external_gap),
      };
      const byGid = new Map((raw.groups || []).map((x) => [x.id, x]));
      const depthOf = (grp) => {
        let d = 0, cur = grp;
        const seen = new Set();
        while (cur?.parent && byGid.has(cur.parent) && !seen.has(cur.id)) { seen.add(cur.id); d++; cur = byGid.get(cur.parent); }
        return d;
      };
      const mkDz = (k) => {
        // step 0 is the requested value exactly; each further step walks up 0.1
        // on a rounded ladder, so the walk is deterministic and finite
        const eff = (v) => (k === 0 ? v : Math.min(1, Math.round((v + 0.1 * k) * 10) / 10));
        return {
          d: globalReq === null ? 1 : eff(globalReq),
          floors,
          // matched = the scope was selected for >=1 gap site; governed = it
          // CHANGED >=1 gap in the emitted geometry; globalMoved likewise for
          // the global density. Effect, not intent — attributed in applyD.
          matched: new Set(),
          governed: new Set(),
          globalMoved: false,
          groups: groupReq
            .map(({ grp, d }) => ({ id: grp.id, d: eff(d), depth: depthOf(grp), members: new Set(grp.members || []) }))
            .sort((a, b) => b.depth - a.depth || a.id.localeCompare(b.id)),
        };
      };
      const allComfortable = (dz) => dz.d >= 1 && dz.groups.every((x) => x.d >= 1);
      const bestCoErr = best.co.findings.filter((f) => f.severity === 'error').length;
      const bestRatio = best.aspect / regionAspect;
      let dz = null, S = null, limited = false;
      for (let k = 0; k <= 10; k++) {
        dz = mkDz(k);
        S = runStages({ ...best.cfg, __density: dz }, cards);
        const scale2 = Math.min(chartRegion.w / S.bb.w, chartRegion.h / S.bb.h);
        const minPrim = Math.min(...[...cards.values()].map((c) => c.fit.size));
        const legOK = minPrim * scale2 >= theme.type.legibility_floor - LEG_TOL
          && minSecondary * scale2 >= secFloor - LEG_TOL;
        const ratio = (S.bb.w / S.bb.h) / regionAspect;
        const aspectOK = (bestRatio < 0.65 || bestRatio > 1.35) ? true : (ratio >= 0.65 && ratio <= 1.35);
        const ok = legOK && aspectOK && S.unresolved <= best.unresolved
          && (S.conn.infeasible || 0) <= (best.conn.infeasible || 0)
          && S.co.findings.filter((f) => f.severity === 'error').length <= bestCoErr;
        if (!DENSITY_GUARD || ok || allComfortable(dz)) { limited = k > 0; break; }
      }
      const scaleF = Math.min(chartRegion.w / S.bb.w, chartRegion.h / S.bb.h);
      const minPrimF = Math.min(...[...cards.values()].map((c) => c.fit.size));
      final = {
        ...best, ...S,
        scale: scaleF,
        fill: (S.bb.w * scaleF * S.bb.h * scaleF) / (chartRegion.w * chartRegion.h),
        aspect: S.bb.w / S.bb.h,
        renderedFloor: minPrimF * scaleF,
        legible: minPrimF * scaleF >= theme.type.legibility_floor - LEG_TOL
          && minSecondary * scaleF >= secFloor - LEG_TOL,
      };
      const reqTxt = [
        ...(globalReq !== null ? [`diagram.density ${JSON.stringify(raw.diagram.density)} (${globalReq})`] : []),
        ...groupReq.map(({ grp, d }) => `group "${grp.id}" density ${JSON.stringify(grp.density)} (${d})`),
      ].join(', ');
      const effTxt = [
        ...(globalReq !== null ? [`${dz.d}`] : []),
        ...dz.groups.slice().sort((a, b) => a.id.localeCompare(b.id)).map((x) => `${x.id}: ${x.d}`),
      ].join(', ');
      if (limited) {
        findings.push({
          code: 'density-limited', severity: 'warn', subject: 'diagram.density',
          message: `requested ${reqTxt} cannot compress further without violating floors; `
            + `effective density ${effTxt}. The emitted geometry is the legal one`,
        });
      } else if (globalReq !== null && dz.d < 1 && !dz.globalMoved) {
        // The global density was applied "successfully" and changed nothing:
        // every gap it touches is already at the theme's minimum at this size.
        // Saying nothing here is the lying-diagnostic class — the user asked
        // for compression and must be told none was available.
        findings.push({
          code: 'density-limited', severity: 'warn', subject: 'diagram.density',
          message: `requested diagram.density ${JSON.stringify(raw.diagram.density)} (${globalReq}) cannot `
            + `compress further without violating floors: every gap it applies to is already at the theme's `
            + `minimum at this size, so nothing moved and the chart is identical to its comfortable form`,
        });
      }
      for (const { grp } of groupReq.slice().sort((a, b) => a.grp.id.localeCompare(b.grp.id))) {
        const effG = dz.groups.find((x) => x.id === grp.id)?.d ?? 1;
        if (!dz.matched.has(grp.id)) {
          findings.push({
            code: 'density-scope-ineffective', severity: 'warn', subject: grp.id,
            message: `group "${grp.id}" declares density ${JSON.stringify(grp.density)}, but no level and no `
              + `sibling run is wholly inside its member set, so the value scales no gap. A level or run that `
              + `contains any non-member keeps the global density (R2.4: partial rows must not compress)`,
          });
        } else if (!dz.governed.has(grp.id) && effG < 1) {
          findings.push({
            code: 'density-scope-ineffective', severity: 'warn', subject: grp.id,
            message: `group "${grp.id}" declares density ${JSON.stringify(grp.density)}, but every level and `
              + `sibling run its density applies to is already at the theme's minimum gaps at this size, so `
              + `the value changes nothing; the chart is identical to the model without it`,
          });
        }
      }
      densityDiag = {
        requested: {
          ...(globalReq !== null ? { diagram: globalReq } : {}),
          ...(groupReq.length ? { groups: Object.fromEntries(groupReq.map(({ grp, d }) => [grp.id, d]).sort((a, b) => a[0].localeCompare(b[0]))) } : {}),
        },
        effective: {
          diagram: dz.d,
          ...(dz.groups.length ? { groups: Object.fromEntries(dz.groups.map((x) => [x.id, x.d]).sort((a, b) => a[0].localeCompare(b[0]))) } : {}),
        },
        limited,
        // moved = density changed at least one gap in the emitted geometry;
        // matched = scopes that were selected somewhere; governed = scopes that
        // actually changed a gap. governed ⊆ matched, and an entry in matched
        // but not governed is exactly the at-floor no-op the warnings name.
        moved: dz.globalMoved || dz.governed.size > 0,
        matched: [...dz.matched].sort(),
        governed: [...dz.governed].sort(),
      };
    }
  }
  findings.push(...(cardFindings.get(best.cfg.boxWidth) || []));
  findings.push(...final.co.findings);
  findings.push(...(final.chipFindings || []));

  /* DL-5: a declared comb_max is honoured or NAMED, never silently degraded.
   * Measured on the EMITTED buses (side-anchored extras excluded — they ride the
   * bar outside the wrap): a row wider than the cap, or a wrap that needed more
   * rows than ceil(N/cap) because leading rows must be even for the centre
   * spine, is reported against the parent with the sizes actually used. */
  if (raw.diagram?.comb_max) {
    const cap = raw.diagram.comb_max;
    const byParent = new Map();
    for (const b of final.conn.buses) {
      if ((b.kind || 'comb') !== 'comb') continue;
      const outs = new Set(b.outside || []);
      if (!byParent.has(b.parent)) byParent.set(b.parent, []);
      byParent.get(b.parent)[b.row || 0] = b.children.filter((c) => !outs.has(c)).length;
    }
    for (const [parent, sizesArr] of [...byParent.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const sizes = sizesArr.filter((n) => n > 0);
      const N = sum(sizes);
      if (!N || (N <= cap && sizes.length === 1)) continue;
      const rc = Math.ceil(N / cap);
      const over = sizes.some((n) => n > cap);
      if (!over && sizes.length <= rc) continue;
      findings.push({
        code: 'comb-max-adjusted', severity: 'warn', subject: parent,
        message: over
          ? `comb_max ${cap} is not honoured under "${parent}": the run renders as ${sizes.join(', ')}${sizes.length === 1
            ? ' — only runs of leaves wrap (DL-5), and this run carries subtrees, so the cap cannot apply here'
            : ' — no legal wrap at or under the cap exists'}. The declared cap is exceeded, not silently dropped`
          : `comb_max ${cap} cannot be met exactly under "${parent}": every traversed comb row needs an EVEN box `
            + `count so the centre spine finds a corridor (DL-5), so the run wraps as ${sizes.join(', ')} `
            + `(${sizes.length} rows instead of ${rc}); no row exceeds the declared cap`,
      });
    }
  }

  if (!final.legible) {
    // §9 puts collapse/appendix in v1.1, so v1's contract is to refuse silently
    // degrading and instead name the split (golden 4's alternative pass bar).
    const hints = (raw.collapse || []).filter((c) => (c.when || 'page-overflow') !== 'never');
    const byRank = new Map();
    for (const [id, r] of g.rank) { if (!byRank.has(r)) byRank.set(r, []); byRank.get(r).push(id); }
    const widest = [...byRank.entries()].sort((a, b) => b[1].length - a[1].length)[0];
    findings.push({
      code: 'page-split-proposal', severity: 'warn', subject: raw.diagram.title,
      message: `No configuration fits the target region at the ${theme.type.legibility_floor}pt floor `
        + `(best rendered name size ${best.renderedFloor.toFixed(2)}pt at scale ${best.scale.toFixed(3)}). `
        + `Proposed split: ${hints.length
          ? hints.map((c) => `move "${c.label}" (${c.members.length} entities) to its own page`).join('; ')
          : `move rank ${widest[0]} (${widest[1].length} entities) to its own page`}`
        + `. Collapse-to-glyph with an auto-generated appendix page is scheduled for v1.1 (FR-14).`,
    });
  }
  // R11.4: emit every bus with the same key order regardless of which routing
  // path built it. Canonical form is part of the contract, not an accident of
  // construction order.
  const BUS_KEYS = ['id', 'parent', 'children', 'row', 'kind', 'trunk', 'bar', 'drops', 'style', 'outside', 'exits_groups', 'merge', 'routed', 'route_stale'];
  const canonBus = (b) => {
    const out = {};
    for (const k of BUS_KEYS) if (b[k] !== undefined) out[k] = b[k];
    for (const k of Object.keys(b).sort()) if (!(k in out)) out[k] = b[k];
    return out;
  };
  const { P, conn, ov, co, bb, scale } = final;
  const dx = chartRegion.x + (chartRegion.w - bb.w * scale) / 2 - bb.x * scale;
  const dy = chartRegion.y + (chartRegion.h - bb.h * scale) / 2 - bb.y * scale;
  for (const r of ov.rules) { r.x0 = bb.x; r.x1 = bb.x + bb.w; r.label_box.x = bb.x + bb.w - r.label_box.w; }

  // ---- assemble geometry ------------------------------------------------
  const pinOf = new Map((raw.pins || []).filter((p) => p && typeof p.id === 'string').map((p) => [p.id, p]));
  const nodesOut = [...P.nodes.values()].sort((a, b) => a.level - b.level || a.x - b.x || a.id.localeCompare(b.id))
    .map((n, i) => {
      const c = cards.get(n.id);
      const e = c.entity;
      const style = resolveNodeStyle(e, theme);
      const badges = c.badges;
      const jH = (c.hasJ || badges.length) ? theme.type.jurisdiction_size * theme.type.line_height : 0;
      const textH = c.fit.lines.length * c.fit.size * theme.type.line_height;
      const blockH = textH + jH;
      const top = n.y + (n.h - blockH) / 2;
      return {
        id: n.id, x: n.x, y: n.y, w: n.w, h: n.h, rank: n.rank, row: n.row, order: i,
        block: P.blocks.get(n.id) ? { x: P.blocks.get(n.id).x, w: P.blocks.get(n.id).w } : { x: n.x, w: n.w },
        kind: e.kind || 'entity', external: !!e.external, side_anchored: !!n.side_anchored,
        // FR-8: the chart says so where a box was placed by hand, and whether the pin
        // was taken against this revision of the model (schemas/geometry.schema.json).
        pinned: n.pinned ? true : undefined,
        pin_stale: n.pinned ? !!(pinOf.get(n.id)?.model_hash && pinOf.get(n.id).model_hash !== opts.modelHash) : undefined,
        style,
        text: {
          lines: c.fit.lines, font_size: c.fit.size, font: theme.type.font,
          colour: theme.colour.ink, line_height: theme.type.line_height,
          used_short: c.fit.usedShort, full_name: e.name,
          top,
          jurisdiction: (c.hasJ || badges.length)
            ? { text: [e.jurisdiction, ...badges].filter(Boolean).join('  \u00b7  '), font_size: theme.type.jurisdiction_size, colour: theme.colour.ink_soft }
            : undefined,
          footnote_marker: (e.footnotes || []).length ? (e.footnotes || []).join(',') : undefined,
        },
        badges: (final.chips && final.chips.get(n.id)) || [],
        roles: badges,
      };
    });

  const fs = theme.type.furniture_size;
  const margin = theme.furniture.margin;
  const furniture = {
    title: { text: raw.diagram.title, x: margin * 2, y: 24, w: theme.slide.width - 4 * margin, h: theme.type.title_size * 1.4, font_size: theme.type.title_size, colour: theme.colour.ink, align: 'left' },
    as_at: raw.diagram.as_at ? { text: `As at ${formatDate(raw.diagram.as_at)}`, x: theme.slide.width - margin * 2 - 160, y: 30, w: 160, h: fs * 1.5, font_size: fs, colour: theme.colour.ink_soft, align: 'right' } : undefined,
    footnotes: undefined,
    source: undefined,
    legend: showLegend ? (() => {
      const sw = 10, gapSw = 4, gapItem = 14;
      const items = legendItems.map((i) => ({ ...i, tw: measure(i.label, fs) }));
      const total = sum(items.map((i) => sw + gapSw + i.tw)) + gapItem * (items.length - 1);
      let cx = region.x + region.w - total;
      for (const i of items) {
        i.swatch_box = { x: cx, y: region.y + region.h - legendH / 2 - fs * 0.5, w: sw, h: fs * 0.95 };
        i.text_box = { x: cx + sw + gapSw, y: region.y + region.h - legendH / 2 - fs * 0.65, w: i.tw, h: fs * 1.3 };
        cx += sw + gapSw + i.tw + gapItem;
      }
      return { x: region.x + region.w - total, y: region.y + region.h - legendH, w: total, h: legendH, font_size: fs, items };
    })() : undefined,
  };

  // Footnote block and source line share the bottom band: source is pinned to the
  // baseline, footnotes stack upward from just above it.
  {
    const fnItems = (raw.footnotes || []).map((f) => ({ id: f.id, text: `${f.id}. ${f.text}` }));
    const fnSize = fs - 0.5;
    const lineH = fnSize * 1.35;
    const sourceY = theme.slide.height - margin - fnSize * 1.4;
    if (raw.diagram.source) {
      furniture.source = { text: `Source: ${raw.diagram.source}`, x: margin * 2, y: sourceY, w: theme.slide.width - 4 * margin, h: fnSize * 1.4, font_size: fnSize, colour: theme.colour.ink_soft, align: 'left' };
    }
    if (fnItems.length) {
      const blockH = fnItems.length * lineH;
      const top = (raw.diagram.source ? sourceY : theme.slide.height - margin) - blockH - 2;
      furniture.footnotes = { x: margin * 2, y: top, w: theme.slide.width * 0.72, h: blockH, line_height: lineH, font_size: fnSize, colour: theme.colour.ink_soft, items: fnItems };
    }
  }

  const geometry = {
    manifest: {
      engine: `structchart@${opts.engineVersion || '1.0.0'}`,
      geometry_version: '1.0',
      model_hash: opts.modelHash || 'sha256:' + '0'.repeat(64),
      theme: theme.__pin || `${theme.id}@${theme.version}`,
      label_policy: raw.diagram?.label_policy || 'grey-100',
      as_at: raw.diagram?.as_at ? String(raw.diagram.as_at) : undefined,
    },
    canvas: {
      w: theme.slide.width, h: theme.slide.height, grid: U,
      region: { x: region.x, y: region.y, w: region.w, h: region.h },
      transform: { scale: round(scale, 6), dx: round(dx, 4), dy: round(dy, 4) },
      fill_ratio: round(final.fill, 4),
      aspect: round(final.aspect, 4),
      region_aspect: round(regionAspect, 4),
    },
    ranks: P.levelTop.map((top, i) => ({ index: P.levelRank[i], level: i, top, height: P.levelH[i], row: i - P.levelTop.findIndex((_, j) => P.levelRank[j] === P.levelRank[i]) })),
    nodes: nodesOut,
    buses: conn.buses.map(canonBus),
    edges: conn.edges,
    labels: conn.labels,
    groups: P.groups.map((gr) => ({
      ...gr,
      label_box: { x: gr.x + theme.group_box.label_inset, y: gr.y + theme.group_box.label_gap, w: measure(gr.label, theme.type.group_label_size, true) + 4, h: theme.type.group_label_size * 1.5, font_size: theme.type.group_label_size },
      style: {
        fill: theme.colour.group.fill[Math.min(gr.depth, theme.colour.group.fill.length - 1)],
        stroke: theme.colour.group.stroke[Math.min(gr.depth, theme.colour.group.stroke.length - 1)],
        stroke_width: theme.colour.group.stroke_width, dash: 'none', radius: theme.colour.group.radius,
      },
    })),
    overlays: ov.overlays,
    braces: ov.braces,
    rules: ov.rules,
    callouts: co.callouts,
    furniture,
    appendix: [],
    diagnostics: {
      // No wall-clock in the geometry document: it must be byte-reproducible (R11).
      // Timings are measured by the caller instead.
      candidates_evaluated: { cheap: cheap.length, exact: tried.length },
      // `top` is the editor's Alternatives feed: full cfg + score, legible,
      // fill, aspect, scale per candidate is enough to offer and re-render one
      // (render any via `geometry --layout-hint`).
      search: { cheap_candidates: cheap.length, cheap_legible: cheapLegible, shortlist: shortlist.length, ...(hintDiag ? { hint: hintDiag } : {}), top: tried.slice().sort((a,b)=>b.score-a.score).slice(0,6).map((t)=>({ cfg: t.cfg, legible: t.legible, fill: round(t.fill,4), scale: round(t.scale,4), aspect: round(t.aspect,3), score: round(t.score,2) })) },
      compaction: { chosen: best.cfg, fill_ratio: round(final.fill, 4), aspect: round(final.aspect, 4), scale: round(scale, 6), rendered_font_floor: round(final.renderedFloor, 3), legible: final.legible, unresolved_labels: final.unresolved },
      ...(densityDiag ? { density: densityDiag } : {}),
      findings,
      bbox: { x: round(bb.x, 3), y: round(bb.y, 3), w: round(bb.w, 3), h: round(bb.h, 3) },
    },
  };
  // FR-8: a pin is validated against the geometry it produced, not against the intent
  // that requested it. `findings` is the array carried in diagnostics.findings, so the
  // pin errors travel with the document that contains the offending geometry.
  findings.push(...validatePins(raw, geometry, theme));
  // Bus route hints owe the same debts (the pins pattern): a shift that breaks a
  // bar is an error NAMING THE ROUTE, never a silently broken chart.
  findings.push(...validateRoutes(raw, geometry, theme));
  return geometry;
}

function round(v, d) { const m = 10 ** d; return Math.round(v * m) / m; }
function formatDate(d) {
  const s = String(d);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return s;
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return `${Number(m[3])} ${months[Number(m[2]) - 1]} ${m[1]}`;
}
