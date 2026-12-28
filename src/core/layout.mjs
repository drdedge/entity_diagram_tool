// Layout: model in, finished drawing coordinates out. The work is split by concern
// under layout/: structure (what hangs from what), place (x), route (lines), labels,
// boundaries, callouts. This file searches the possible arrangements for the one that
// reads best on the slide and assembles the geometry document.
//
// Everything is deterministic: candidates are enumerated in a fixed order, ties go to
// the first, and nothing depends on the clock or on object identity.
import { resolveDensity, buildGraph, some } from './model.mjs';
import { measure } from './metrics.mjs';
import { resolveNodeStyle } from './theme.mjs';
import { routeLinks, linkStyle } from './layout/links.mjs';
import { layColumns } from './layout/columns.mjs';
import { pctChipPlan, fmtPct } from './layout/percent.mjs';
import { buildStructure, arrange } from './layout/structure.mjs';
import { placeX, settleOrder } from './layout/place.mjs';
import { planRoutes, corridorNeeds, drawRoutes, strokes, crossingsOf } from './layout/route.mjs';
import { placeLabels, placeChips } from './layout/labels.mjs';
import { borderRoom, drawGroups, headGroups, drawBracesAndRules, braceRoom, headingSpread, groupSpan } from './layout/boundaries.mjs';
import { drawOutlines, nameOutlines, outlineRoom, outlineOffsets } from './layout/outlines.mjs';
import { placeCallouts } from './layout/callouts.mjs';
import { checkPins, checkRoutes } from './layout/hints.mjs';
import { buildCards } from './layout/cards.mjs';
import { layFurniture } from './layout/furniture.mjs';

export { fmtPct, labelTextFor, pctChipPlan } from './layout/percent.mjs';

const MAX_ROWS = 6;
const HINTS = [['row_target', 'rowTarget'], ['box_width', 'boxWidth'], ['rank_gap', 'rankGap'],
  ['sib_gap', 'sibGap'], ['comb_row_gap', 'combRowGap'], ['external_gap', 'externalGap']];
const X_HINTS = new Set(['row_target', 'box_width', 'sib_gap', 'external_gap']);
const round = (v, d) => { const m = 10 ** d; return Math.round(v * m) / m; };
const asBox = (l) => ({ x: Math.min(l.x1, l.x2), y: Math.min(l.y1, l.y2), w: Math.abs(l.x1 - l.x2), h: Math.abs(l.y1 - l.y2) });
const armOf = (b) => ({ x: b.side === 'right' ? b.x : b.x - b.depth, y: b.y0, w: b.depth, h: b.y1 - b.y0 });
/** Lines of small print the chart asks for on each box, beyond country, role and status. */
export function smallPrint(raw) {
  const g = buildGraph(raw);
  const notes = new Map(), d = raw.diagram ?? {};
  const say = (id, text) => notes.set(id, [...(notes.get(id) ?? []), text]);
  for (const e of g.byId.values()) if (e.hides) {
    say(e.id, `+ ${e.hides} ${e.hides === 1 ? 'company' : 'companies'} below`);
    if (e.hides_owners) say(e.id, `and ${e.hides_owners} outside owner${e.hides_owners === 1 ? '' : 's'}`);
  }
  if (d.show_numbers) for (const e of g.byId.values()) if (e.number) say(e.id, `No. ${e.number}`);
  for (const { id, effective: pct } of g.byId.values()) if (pct !== undefined) say(id, pct === null ? 'Effective: not known' : `Effective ${fmtPct(Math.round(pct * 100) / 100)}`);
  return notes;
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Type sizes as printed: `floor` is comfortable, `min` is the least that is allowed. */
export function legibility(theme) {
  const t = theme.type, floor = t.legibility_floor, second = t.legibility_floor_secondary ?? 7;
  return { floor, min: t.legibility_min ?? Math.min(7, floor), second, secondMin: t.legibility_min_secondary ?? Math.min(5, second), target: t.name_size_target ?? 14 };
}

/**
 * `opts`: modelHash and engineVersion for the manifest; layoutHint to pick an alternative;
 * region to place the chart elsewhere on the slide; labelTexts (Map of holding id to
 * text) and legend to replace what the percentages and the legend say.
 */
export async function computeLayout(raw, theme, opts = {}) {
  const findings = [];
  const byId = new Map();
  for (const e of raw.entities || []) if (!byId.has(e.id)) byId.set(e.id, e);
  const entities = [...byId.values()];
  const name = (id) => byId.get(id)?.name ?? id;
  const st = buildStructure(raw, { byId });
  const legible = legibility(theme);
  const { furniture, region } = layFurniture(raw, entities, theme, theme.slide.region, opts.legend);
  const pins = new Map((raw.pins || []).filter((p) => p && byId.has(p.id)).map((p) => [p.id, p]));
  const routes = (raw.routes || []).filter((r) => r && typeof r.parent === 'string');
  const chipPlan = pctChipPlan(raw);
  const density = densityOf(raw, theme);

  const notes = smallPrint(raw);

  /* ---- cards, per width and per tightness ---- */
  const ladder = [...new Set(theme.box.width_ladder || [theme.box.width])].sort((a, b) => b - a);
  const decks = new Map();
  const deck = (width, tight) => {
    const key = `${width}|${+tight}`;
    if (!decks.has(key)) decks.set(key, buildCards(entities, theme, width, tight, { extra: notes }));
    return decks.get(key);
  };

  const outlineReach = outlineOffsets(raw, theme);

  /* ---- horizontal arrangements ---- */
  const combMax = raw.diagram?.comb_max;
  const longest = Math.max(0, ...st.runs.map((r) => r.list.length));
  const arrangements = new Map();
  for (let rows = 1; rows <= MAX_ROWS && (rows === 1 || longest > 2); rows++) {
    let limit = rows === 1 ? Infinity : Math.ceil(longest / rows);
    if (rows > 1 && limit % 2) limit++;
    if (combMax) limit = Math.min(limit, Math.max(2, combMax));
    const arr = arrange(st, limit);
    const key = [...arr.row].map(([id, j]) => `${id}${j}`).join();
    if (![...arrangements.values()].some((a) => a.key === key)) arrangements.set(rows, { arr, limit, key });
  }
  // Loans and the like run between the cards, so they need the wider gaps.
  const sibGaps = [12, 20, 28].filter((v) => (v > 12 || !raw.links?.length) && v >= theme.gaps.sibling_min && v <= theme.gaps.sibling_max);
  // What stands in the way of a container's heading at a company on its first row: the
  // line coming in, or the whole card if an outline runs round it.
  const ringed = new Set((raw.overlays || []).flatMap((o) => o.members || []));
  // How far either side of its middle a card's lines come in: several owners, several lines.
  const split = new Set(st.ids.filter((id) => st.up.get(id).length > 1 && st.up.get(id).some((l) => !st.sharedLink.has(l.id))));
  const entry = (id, x, w) => { const r = ringed.has(id) ? w / 2 + outlineReach.widest + 4 : split.has(id) ? w * 0.2 : 0; return [x - r, x + r]; };
  const optionsFor = (width, sibGap, scope = null) => ({
    width: (id) => (byId.get(id).wide ? theme.box.width_wide : width),
    pad: theme.group_box.padding,
    braceRoom: (g) => braceRoom(theme, g),
    spread: (g, x0, x1, ids, at) => headingSpread(theme, g.label, x0, x1, ids.map((id, i) => entry(id, at[i], byId.get(id).wide ? theme.box.width_wide : width))),
    gaps: {
      sib: (ids) => (scope ? scope.gap('sib', sibGap, ids) : sibGap),
      side: () => (scope ? scope.gap('external', externalGap(sibGap), []) : externalGap(sibGap)),
    },
  });
  const externalGap = (sibGap) => (sibGap <= 12 ? Math.min(28, theme.gaps.external_gap) : theme.gaps.external_gap);

  const middle = arrangements.get(2) ?? arrangements.get(1);
  settleOrder(st, () => arrange(st, middle.limit), optionsFor(ladder[Math.floor(ladder.length / 2)], sibGaps[Math.min(1, sibGaps.length - 1)]));

  const hint = opts.layoutHint ?? raw.layout_hint ?? null;
  const asked = HINTS.filter(([k]) => hint?.[k] !== undefined && hint?.[k] !== null);
  const meets = (cfg, only) => asked.every(([k, c]) => (only && !only.has(k)) || cfg[c] === hint[k]);

  let wide = [];
  for (const [rows, { limit }] of arrangements) {
    const arr = arrange(st, limit);
    for (const boxWidth of ladder) for (const sibGap of sibGaps) wide.push({ rowTarget: rows, arr, boxWidth, sibGap, externalGap: externalGap(sibGap) });
  }
  const enumerated = wide.length;
  let satisfied = false, densityReport;
  const xMatches = wide.filter((c) => meets(c, X_HINTS));

  /* ---- vertical fit and score, by arithmetic ---- */
  const rankGaps = [28, 32, 40, 48, 56, 64, 80].filter((v) => v >= theme.gaps.rank_min && v <= theme.gaps.rank_max);
  const rowGaps = [20, 28, 40];
  const extraW = (raw.overlays || []).length ? 2 * outlineReach.widest : 0;
  const extraH = (raw.overlays || []).length ? 2 * outlineReach.widest + theme.type.group_label_size * 1.8 : 0;
  const calloutW = new Set((raw.callouts || []).map((c) => c.side === 'left')).size * (theme.box.width + theme.brace.gap + theme.bus.min_segment);

  const levelInfo = (arr) => {
    if (arr.info) return arr.info;
    const ids = Array.from({ length: arr.levels }, () => []);
    for (const id of st.ids) ids[arr.level.get(id)].push(id);
    // A level made only of further rows of a stack sits closer to the row above it.
    arr.info = { ids, rowOnly: ids.map((l) => l.length > 0 && l.every((id) => (arr.row.get(id) ?? 0) > 0)), mixed: mixedRows(arr, ids), room: { ...borderRoom(st, arr, theme), ...outlineRoom(raw, st, arr, theme) } };
    return arr.info;
  };
  // A stack's lower rows share their level with the next generation, which makes both
  // harder to read. Worth it for a chart that is short of room, not for the look of it.
  function mixedRows(arr, ids) {
    const both = ids.filter((l) => l.some((id) => (arr.row.get(id) ?? 0) > 0) && l.some((id) => !arr.row.get(id))).length;
    return both ? 24 + 2 * (both - 1) : 0;
  }
  const heightsOf = (arr, cards) => levelInfo(arr).ids.map((l) => Math.max(...l.map((id) => cards.get(id).h), 0));
  const corridorGap = (arr, k, cfg, scope) => {
    const { ids, rowOnly } = levelInfo(arr);
    const base = rowOnly[k] ? cfg.combRowGap : cfg.rankGap;
    return scope ? scope.gap(rowOnly[k] ? 'row' : 'rank', base, [...ids[k - 1], ...ids[k]]) : base;
  };
  const up4 = (v) => Math.ceil(v / 4 - 1e-9) * 4;
  const tallness = (arr, heights, needs, cfg, scope) => {
    let y = needs[0].need && needs[0].need > 8 ? needs[0].need : needs[0].bottomOnly ?? 0;
    for (let k = 0; k < arr.levels; k++) {
      if (k) y += Math.max(corridorGap(arr, k, cfg, scope), up4(needs[k].need));
      y += heights[k];
    }
    return y;
  };
  const assess = ({ w, h, d, cfg, mixed = 0, crossings = 0, unresolved = 0, faults = 0 }) => {
    const scale = Math.min(region.w / w, region.h / h, legible.target / Math.max(d.common, theme.type.name_size_max * 0.9));
    const main = d.name * scale, second = Math.min(d.small, d.label) * scale;
    const rows = Math.max(1, cfg.rowTarget);
    const score = 240 * Math.min(1, main / legible.floor) + 40 * Math.min(1, second / legible.second)
      + 34 * Math.min(1, Math.max(0, main - legible.floor) / (legible.target - legible.floor))
      + (main >= legible.min && second >= legible.secondMin ? 200 : 0)
      - 16 * d.deep - 9 * crossings - 14 * unresolved - 120 * faults - 3 * (rows - 1) - mixed
      - 0.35 * Math.max(0, 40 - cfg.rankGap) - 0.25 * Math.max(0, cfg.rankGap - 56)
      - 0.6 * Math.max(0, 20 - cfg.sibGap) - 0.4 * Math.max(0, cfg.sibGap - 20) - 0.1 * Math.max(0, 28 - cfg.combRowGap)
      + 14 * Math.min(1, (w * h * scale * scale) / (region.w * region.h)) - 5 * Math.abs(Math.log((w / h) / (region.w / region.h)));
    return { score, scale, main, second };
  };

  /** Best tightness and vertical gaps for one horizontal arrangement. */
  const bestY = (c, needs, crossings, filter) => {
    let best = null;
    const w = c.px.right - c.px.left + extraW + calloutW;
    for (const tight of [false, true]) {
      const d = deck(c.boxWidth, tight), heights = heightsOf(c.arr, d.cards);
      for (const rankGap of rankGaps) {
        for (const combRowGap of levelInfo(c.arr).rowOnly.some(Boolean) ? rowGaps : [rowGaps[1]]) {
          const cfg = { rankGap, sibGap: c.sibGap, combRowGap, rowTarget: c.rowTarget, boxWidth: c.boxWidth, externalGap: c.externalGap };
          if (filter && !meets(cfg)) continue;
          const got = assess({ w, h: tallness(c.arr, heights, needs, cfg) + extraH, d, cfg, crossings, mixed: levelInfo(c.arr).mixed });
          const s = got.score - (tight ? 4 : 0);
          if (!best || s > best.score + 1e-9) best = { ...got, score: s, cfg, tight, heights };
        }
      }
    }
    return best;
  };
  const roughNeeds = (arr) => {
    const { head, foot, over, under } = levelInfo(arr).room;
    return head.map((hd, k) => ({ need: (foot[k] ? foot[k] + 4 : under[k] ? under[k] - 2 : 0) + (k && !hd && over[k] ? 6 : 0) + (hd ? hd + 6 : 0) + (k && k < arr.levels ? (foot[k] || hd ? 4 : 20) : 0) }));
  };

  const search = (list, constrained) => {
    for (const c of list) {
      c.px ??= placeX(st, c.arr, optionsFor(c.boxWidth, c.sibGap));
      c.est = bestY(c, roughNeeds(c.arr), 0, constrained)?.score ?? -Infinity;
    }
    const sorted = list.filter((c) => c.est > -Infinity).sort((a, b) => b.est - a.est);
    // Look closely at the front runners, and at the best of each kind, so that the
    // alternatives offered are real alternatives.
    const close = new Set(sorted.slice(0, 4));
    for (const rows of arrangements.keys()) { const c = sorted.find((x) => x.rowTarget === rows); if (c && c.est > sorted[0].est - 260) close.add(c); }
    for (const w of [ladder[0], ladder[ladder.length - 1]]) { const c = sorted.find((x) => x.boxWidth === w); if (c) close.add(c); }
    const loose = sorted.find((x) => x.sibGap !== sorted[0].sibGap);
    if (loose) close.add(loose);
    return [...close].map((c) => draw(c, constrained)).filter(Boolean).sort((a, b) => b.score - a.score);
  };

  /* ---- one complete drawing ---- */
  function draw(c, constrained, fixed = null, scope = null) {
    const { arr } = c;
    const px = scope ? placeX(st, arr, optionsFor(c.boxWidth, c.sibGap, scope)) : c.px;
    const width = optionsFor(c.boxWidth, c.sibGap).width;
    const x = new Map(px.x);
    for (const [id, p] of pins) x.set(id, x.get(id) + Number(p.dx || 0));
    const plan = (!pins.size && !scope && c.plan) || planRoutes(st, arr, x, width, {
      braceSpace: (g) => braceRoom(theme, g), headingWidth: (g) => measure(g.label, theme.type.group_label_size, true) + theme.group_box.label_inset + 8,
      spanOf: (g) => groupSpan(g, theme, (id) => ({ x: x.get(id), w: width(id), level: arr.level.get(id) }), entry) });
    if (!scope) c.plan = plan;
    const needs = corridorNeeds(plan, levelInfo(arr).room);
    needs[0] = plan.corridors[0].length ? needs[0] : { ...needs[0], need: 0 };
    const y = fixed ?? bestY(c, needs, plan.crossings, constrained);
    if (!y) return null;
    const { cfg, tight } = y, d = deck(c.boxWidth, tight), heights = heightsOf(arr, d.cards);

    // A box nudged up or down keeps room for its lines; beyond a point the nudge is a
    // move, and is checked as one.
    const nudged = { up: heights.map(() => 0), down: heights.map(() => 0) };
    for (const [id, p] of pins) {
      const l = arr.level.get(id), dy = Number(p.dy || 0);
      if (dy > 0) nudged.down[l] = Math.max(nudged.down[l], Math.min(24, dy)); else nudged.up[l] = Math.max(nudged.up[l], Math.min(24, -dy));
    }
    const tops = [];
    for (let k = 0, at = 0; k < arr.levels; k++) {
      if (k) at = tops[k - 1] + heights[k - 1] + up4(nudged.down[k - 1] + nudged.up[k]) + Math.max(corridorGap(arr, k, cfg, scope), up4(needs[k].need));
      tops.push(at);
    }
    const nodes = new Map();
    for (const id of st.ids) {
      const l = arr.level.get(id), w = width(id);
      const pin = pins.get(id);
      nodes.set(id, { id, x: x.get(id) - w / 2, y: tops[l] + Number(pin?.dy || 0), w, h: heights[l], level: l, rank: st.rank.get(id), row: arr.row.get(id) ?? 0,
        pinned: !!pin });
    }
    const { buses, edges, drops } = drawRoutes(st, arr, plan, nodes, tops, heights, needs, theme, routes, theme.grid.unit, nudged);
    const lines = strokes(buses);
    const groups = drawGroups(st, nodes, theme, entry);
    headGroups(groups, lines.map(asBox), theme);
    const { braces, rules, turned } = drawBracesAndRules(raw, nodes, theme, groups);
    const borders = [...rules.map((r) => ({ x1: -1e5, x2: 1e5, y1: r.y, y2: r.y })), ...groups.flatMap((g) => [{ x1: g.x, x2: g.x + g.w, y1: g.y, y2: g.y }, { x1: g.x, x2: g.x + g.w, y1: g.y + g.h, y2: g.y + g.h }])];
    const inside = new Map(st.ids.map((id) => [id, Math.max(-Infinity, ...st.groups.map((g) => (g.members.has(id) ? groups.find((q) => q.id === g.id).y : -Infinity)))]));

    const fallback = new Set(chipPlan.fallback);
    let lab, chips = { chips: new Map(), failed: [] };
    for (let i = 0; i < 6; i++) {
      const plannedChips = new Map([...chipPlan.chips].filter(([id]) => !fallback.has(id)));
      lab = placeLabels({ st, theme, raw, texts: opts.labelTexts, fontSize: d.label, nodes, drops, buses, ceiling: (id) => inside.get(id), headings: groups.map((g) => g.label_box), borders, groups,
        skip: chipPlan.mode === 'box' ? new Set(plannedChips.keys()) : null });
      if (chipPlan.mode !== 'box') break;
      chips = placeChips({ plan: { chips: plannedChips }, theme, nodes, cards: d.cards, buses, labels: lab.labels, fontSize: d.label });
      if (!chips.failed.length) break;
      for (const id of chips.failed) fallback.add(id);
    }
    const moved = [...fallback].filter((id) => !chipPlan.fallback.has(id));
    const allChips = [...chips.chips.values()].flat();
    const marks = [...lab.labels, ...allChips, ...braces.flatMap((b) => [b.label_box, armOf(b)])];
    const overlays = drawOutlines({ raw, theme, nodes, tops, heights, texts: marks, lines, groups });
    if (overlays.length) {
      const rings = overlays.flatMap((o) => o.points.map((p, i) => { const q = o.points[(i + 1) % o.points.length]; return asBox({ x1: p.x, y1: p.y, x2: q.x, y2: q.y }); }));
      headGroups(groups, [...lines.map(asBox), ...lab.labels, ...rings], theme);
      nameOutlines({ outlines: overlays, theme, nodes, texts: [...marks, ...groups.map((g) => g.label_box)], lines, groups, top: tops[0], legend: new Set((furniture.legend?.items ?? []).map((i) => i.label)) });
      overlays.sort((a, b) => byText(a.id, b.id));
    }
    const boxes = [...nodes.values(), ...groups, ...lab.labels, ...allChips, ...braces.map(armOf), ...overlays.flatMap((o) => o.label_box ?? []), ...braces.map((b) => b.label_box),
      ...lines.map((l) => ({ x: Math.min(l.x1, l.x2), y: Math.min(l.y1, l.y2), w: Math.abs(l.x1 - l.x2), h: Math.abs(l.y1 - l.y2) })),
      ...overlays.flatMap((o) => o.points.map((p) => ({ x: p.x, y: p.y, w: 0, h: 0 }))), ...rules.map((r) => ({ x: x.values().next().value, y: r.label_box.y, w: 0, h: r.label_box.h }))];
    const around = (list) => {
      const x0 = Math.min(...list.map((r) => r.x)), y0 = Math.min(...list.map((r) => r.y));
      return { x: x0, y: y0, w: Math.max(...list.map((r) => r.x + r.w)) - x0, h: Math.max(...list.map((r) => r.y + r.h)) - y0 };
    };
    let bb = around(boxes);
    for (const r of rules) { r.x0 = bb.x; r.x1 = bb.x + bb.w; r.label_box.x = bb.x + bb.w - r.label_box.w; }
    const notes = placeCallouts({ raw, theme, nodes, groups, labels: lab.labels, overlays, braces, rules, lines, chips: allChips, fontSize: d.label, name });
    if (notes.callouts.length) bb = around([bb, ...notes.callouts.map((n) => n.box)]);
    const got = assess({ w: bb.w, h: bb.h, d, cfg, mixed: levelInfo(arr).mixed, crossings: plan.crossings, unresolved: lab.unresolved, faults: notes.findings.filter((f) => f.severity === 'error').length });
    return { ...got, score: got.score - (tight ? 4 : 0), c, cfg, tight, d, arr, tops, heights, nodes, buses, edges, labels: lab.labels, unresolved: lab.unresolved, groups, overlays, braces, rules,
      callouts: notes.callouts, calloutFindings: notes.findings, turned, chips: chips.chips, chipsMoved: moved, bb, y: { cfg, tight } };
  }

  /* ---- columns, for a group too large for a tree ---- */
  const way = raw.diagram?.arrangement ?? 'auto';
  // Only a tree can show these, so a chart that has them stays one unless columns are asked for.
  const drawnOnTree = ['groups', 'overlays', 'callouts', 'links'].filter((k) => raw[k]?.length);
  const mayList = way === 'columns' || (way === 'auto' && !drawnOnTree.length && !asked.length);
  const listing = () => layColumns(raw, theme, { region, legible, notes });
  // Past this many a tree cannot be read on the sheet, and looking for one takes seconds.
  const tooMany = 60 * (region.w * region.h) / 373_120;
  let best = mayList && (way === 'columns' || entities.length > tooMany) ? listing() : null;
  if (best) {
    if (way === 'columns' && drawnOnTree.length) {
      const WHAT = { groups: 'boxes round companies', overlays: 'perimeters', callouts: 'notes', links: 'loans and security' };
      findings.push({ code: 'columns-leave-out', severity: 'warn', subject: 'diagram.arrangement', message: `A chart in columns does not show ${drawnOnTree.map((k) => WHAT[k]).join(', ')}. Choose the tree arrangement if they matter here.` });
    }
    const { aside } = best;
    if (aside.length) findings.push({ code: 'columns-leave-out', severity: 'warn', subject: 'diagram.arrangement', message: `A chart in columns names a further owner in the box of the company it owns, so it does not show the role, status, number or footnotes of ${some(aside, 3)}. Choose the tree arrangement if they matter here.` });
    return finish();
  }

  let drawn = asked.length && xMatches.length ? search(xMatches, true) : [];
  satisfied = drawn.length > 0;
  if (asked.length && !satisfied) {
    findings.push({ code: 'layout-hint-unsatisfiable', severity: 'warn', subject: 'layout_hint',
      message: 'The saved layout does not suit this chart any more, so the automatic layout is used.' });
  }
  if (!satisfied) drawn = search(wide, false);
  best = drawn[0];
  if (mayList && !legibleAt(best)) {
    const listed = listing();
    if (listed.score > Math.min(best.main / legible.min, best.second / legible.secondMin)) { best = listed; return finish(); }
  }

  /* ---- density: the same drawing with its gaps drawn in ---- */
  if (density.asked) {
    let k = 0, scope, next;
    for (; k <= 10; k++) {
      scope = density.at(k);
      next = draw(best.c, false, best.y, scope);
      if (next.unresolved <= best.unresolved && next.main >= Math.min(best.main, legible.min) - 0.05 && next.calloutFindings.length <= best.calloutFindings.length) break;
    }
    if (k > 10) next = best;
    best = next;
    densityReport = density.report(scope, k, findings);
  }

  /* ---- what the reader should know ---- */
  findings.push(...best.calloutFindings);
  for (const b of best.turned) findings.push({ code: 'bracket-side-overridden', severity: 'warn', subject: b.id, message: `There is no clear space on the ${b.side === 'left' ? 'right' : 'left'} for the bracket “${b.label}”, so it is on the ${b.side}.` });
  for (const id of best.chipsMoved) {
    findings.push({ code: 'pct-box-fallback', severity: 'warn', subject: id, message: `There is no room for a percentage on the box of ${name(id)}, so it is shown on the line.` });
  }
  if (combMax) {
    for (const b of best.buses) {
      const row = b.children.filter((id) => !(b.outside || []).includes(id));
      if (b.kind === 'comb' && row.length > combMax) {
        findings.push({ code: 'comb-max-adjusted', severity: 'warn', subject: b.parent,
          message: `${name(b.parent)} has ${row.length} companies in one row, more than the ${combMax} asked for. Only companies that own nothing themselves can be stacked in rows.` });
      }
    }
  }
  return finish();

  function legibleAt(b) { return b.main >= legible.min - 0.05 && b.second >= legible.secondMin - 0.05; }

  /** Loans, security and guarantees, drawn round the finished chart. */
  function addLinks(b) {
    if (!b.c || !raw.links?.length) return { ...b, links: [] };
    const cards = [...b.nodes.values()], lines = strokes(b.buses).map((s) => ({ x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }));
    const ring = (ps, close = true) => ps.slice(close ? 0 : 1).map((p, i) => { const q = close ? ps[(i + 1) % ps.length] : ps[i]; return { x1: p.x, y1: p.y, x2: q.x, y2: q.y }; });
    const edges = [...b.groups.flatMap((g) => ring([{ x: g.x, y: g.y }, { x: g.x + g.w, y: g.y }, { x: g.x + g.w, y: g.y + g.h }, { x: g.x, y: g.y + g.h }])), ...b.overlays.flatMap((o) => ring(o.points)), ...b.rules.map((l) => ({ x1: l.x0, x2: l.x1, y1: l.y, y2: l.y }))];
    const solid = [...cards, ...b.labels, ...[...b.chips.values()].flat(), ...b.groups.map((g) => g.label_box), ...b.overlays.flatMap((o) => o.label_box ?? []), ...b.braces.flatMap((q) => [q.label_box, armOf(q)]), ...b.rules.map((q) => q.label_box),
      ...b.callouts.flatMap((q) => [q.box, ...ring(q.leader, false).map((s) => ({ x: Math.min(s.x1, s.x2), y: Math.min(s.y1, s.y2), w: Math.abs(s.x1 - s.x2), h: Math.abs(s.y1 - s.y2) }))])];
    const { links, missed } = routeLinks({ list: raw.links, nodes: b.nodes, kindOf: (id) => byId.get(id).kind, solid, lines: [...lines, ...edges], fontSize: b.d.label, bounds: b.bb });
    for (const l of missed) findings.push({ code: 'link-not-drawn', severity: 'error', subject: l.from, message: `There is no clear way to draw the ${linkStyle(l.type).name.toLowerCase()} from ${name(l.from)} to ${name(l.to)}. Take out another line, or show it on a chart of its own.` });
    for (const l of links) if (l.unlabelled) { delete l.unlabelled; findings.push({ code: 'link-label-left-out', severity: 'warn', subject: l.from, message: `There is no room on the line for the words on the ${linkStyle(l.type).name.toLowerCase()} from ${name(l.from)} to ${name(l.to)}. Shorten them.` }); }
    const all = [b.bb, ...links.flatMap((l) => [...l.points.map((p) => ({ ...p, w: 0, h: 0 })), ...(l.label_box ? [l.label_box] : [])])];
    const x = Math.min(...all.map((q) => q.x)), y = Math.min(...all.map((q) => q.y));
    const bb = { x, y, w: Math.max(...all.map((q) => q.x + q.w)) - x, h: Math.max(...all.map((q) => q.y + q.h)) - y };
    return { ...b, ...assess({ w: bb.w, h: bb.h, d: b.d, cfg: b.cfg }), links, bb };
  }

  function finish() {
    best = addLinks(best);
    const listed = !best.c, fits = legibleAt(best), { d } = best;
    for (const e of d.clipped) {
      findings.push({ code: 'name-does-not-fit', severity: 'warn', subject: e.id, message: `The name of ${e.name.slice(0, 60)}${e.name.length > 60 ? '…' : ''} is too long for its box and has been cut short. Give it a short name.` });
    }
    if (!fits) findings.push({ code: 'page-split-proposal', severity: 'warn', subject: '(chart)', message: `Names would print at about ${round(best.main, 1)}pt.` });
    const { bb, scale, cfg, nodes, arr } = best;
    const dx = region.x + (region.w - bb.w * scale) / 2 - bb.x * scale;
    // A chart that does not fill the height looks centred slightly above the middle.
    const dy = region.y + (region.h - bb.h * scale) * 0.44 - bb.y * scale;
    const fill = (bb.w * bb.h * scale * scale) / (region.w * region.h);
    const T = theme.type;
    const levelRank = levelInfo(arr).ids.map((ids) => { const own = ids.filter((id) => !arr.row.get(id)); return own.length ? st.rank.get(own[0]) : null; });
    levelRank.forEach((r, i) => { if (r === null) levelRank[i] = levelRank[i - 1] ?? 0; });
    const geometry = {
      manifest: {
        engine: `structchart@${opts.engineVersion || '1.0.0'}`,
        model_hash: opts.modelHash || `sha256:${'0'.repeat(64)}`,
        theme: theme.__pin || `${theme.id}@${theme.version}`,
        label_policy: raw.diagram?.label_policy || 'grey-100',
        as_at: raw.diagram?.as_at ? String(raw.diagram.as_at) : undefined,
      },
      canvas: {
        w: theme.slide.width, h: theme.slide.height, grid: theme.grid.unit, region: { ...region },
        transform: { scale: round(scale, 6), dx: round(dx, 4), dy: round(dy, 4) },
        fill_ratio: round(fill, 4),
      },
      ranks: best.tops.map((top, i) => ({ index: levelRank[i], level: i, top, height: best.heights[i], row: i - levelRank.indexOf(levelRank[i]) })),
      nodes: [...nodes.values()].sort((a, b) => a.level - b.level || a.x - b.x || byText(a.id, b.id)).map((n, i) => {
        const c = d.cards.get(n.id), e = c.entity, pin = pins.get(n.id);
        return {
          id: n.id, x: n.x, y: n.y, w: n.w, h: n.h, rank: n.rank, row: n.row, order: i,
          kind: e.kind || 'entity', ...(n.listed && { listed: true }), ...(e.stands_for && { stands_for: e.stands_for }), external: !!e.external,
          pinned: pin ? true : undefined,
          style: resolveNodeStyle(e, theme),
          text: {
            lines: c.lines, font_size: c.size, font: T.font, colour: theme.colour.ink, line_height: T.line_height,
            used_short: c.short, full_name: e.name, top: n.y + (n.h - c.textH) / 2,
            small: c.notes.map((text) => ({ text, font_size: c.small, colour: theme.colour.ink_soft })),
            footnote_marker: (e.footnotes || []).length ? e.footnotes.join(',') : undefined,
          },
          badges: best.chips.get(n.id) || [], roles: c.badges,
        };
      }),
      buses: best.buses,
      edges: best.edges, labels: best.labels, groups: best.groups, overlays: best.overlays.map(({ of, ...o }) => o), braces: best.braces, rules: best.rules,
      callouts: best.callouts, links: best.links,
      crossings: listed ? [] : crossingsOf(best.buses),
      furniture,
      diagnostics: {
        arrangement: listed ? 'columns' : 'tree',
        search: {
          tried: listed ? best.tried : enumerated,
          ...(asked.length ? { hint: { requested: Object.fromEntries(asked.map(([k]) => [k, hint[k]])), matched: xMatches.length, satisfied } } : {}),
          top: listed ? [] : distinct(drawn).map((t) => ({ cfg: t.cfg, legible: t.main >= legible.min - 0.05, fill: round((t.bb.w * t.bb.h * t.scale ** 2) / (region.w * region.h), 4), scale: round(t.scale, 4), aspect: round(t.bb.w / t.bb.h, 3), score: round(t.score, 2) })),
        },
        compaction: { chosen: cfg, fill_ratio: round(fill, 4), aspect: round(bb.w / bb.h, 4), scale: round(scale, 6), rendered_font_floor: round(best.main, 3), legible: fits, unresolved_labels: best.unresolved },
        ...(densityReport ? { density: densityReport } : {}),
        findings,
        bbox: { x: round(bb.x, 3), y: round(bb.y, 3), w: round(bb.w, 3), h: round(bb.h, 3) },
      },
    };
    if (!listed) findings.push(...checkPins(raw, geometry, name), ...checkRoutes(raw, geometry, name));
    return geometry;
  }

  /** Arrangements a person would call different: a company lands somewhere else on the
   * slide, or the cards are clearly larger or smaller. */
  function distinct(list) {
    const at = (t) => new Map([...t.nodes.values()].map((n) => [n.id, [(n.x + n.w / 2 - t.bb.x - t.bb.w / 2) * t.scale, (n.y - t.bb.y - t.bb.h * 0.44) * t.scale]]));
    const kept = [];
    for (const t of list) {
      if (kept.length && t.score < list[0].score - 320) continue;
      const spots = at(t);
      const same = kept.some((k) => {
        const far = [...spots].filter(([id, [x, y]]) => Math.hypot(x - k.spots.get(id)[0], y - k.spots.get(id)[1]) > 24).length;
        return far < Math.max(1, st.ids.length * 0.25) && Math.abs(Math.log((t.scale * t.cfg.boxWidth) / (k.t.scale * k.t.cfg.boxWidth))) < 0.2;
      });
      if (!same) kept.push({ t, spots });
      if (kept.length === 6) break;
    }
    return kept.map((k) => k.t);
  }
}

/* ------------------------------------------------------------------ *
 * Density: how far the gaps are drawn in, for the chart or a container *
 * ------------------------------------------------------------------ */
function densityOf(raw, theme) {
  const whole = resolveDensity(raw.diagram?.density);
  const scopes = (raw.groups || []).map((g) => ({ g, d: resolveDensity(g.density), members: new Set(g.members || []) })).filter((s) => s.d !== null);
  const least = { rank: Math.max(28, theme.gaps.rank_min), row: 20, sib: 12, external: 20 };
  // Smallest container first: the innermost one decides.
  scopes.sort((a, b) => a.members.size - b.members.size || byText(a.g.id, b.g.id));
  const at = (step) => {
    const eased = (v) => (step ? Math.min(1, Math.round((v + 0.1 * step) * 10) / 10) : v);
    const scope = { diagram: whole === null ? 1 : eased(whole), groups: new Map(scopes.map((s) => [s.g.id, eased(s.d)])), matched: new Set(), governed: new Set(), moved: false };
    scope.gap = (kind, value, ids) => {
      const s = ids.length > 1 ? scopes.find((q) => ids.every((id) => q.members.has(id))) : undefined;
      const f = s ? scope.groups.get(s.g.id) : scope.diagram;
      const low = Math.min(least[kind], value), out = Math.round((low + f * (value - low)) / 4) * 4;
      if (s) scope.matched.add(s.g.id);
      if (out !== value) { if (s) scope.governed.add(s.g.id); else scope.moved = true; }
      return out;
    };
    return scope;
  };
  const report = (scope, steps, findings) => {
    const limited = steps > 0;
    if (limited) {
      findings.push({ code: 'density-limited', severity: 'warn', subject: 'diagram.density', message: 'The chart is as compact as it can be while its percentages stay clear of the lines, which is a little looser than you asked for.' });
    } else if (whole !== null && whole < 1 && !scope.moved) {
      findings.push({ code: 'density-limited', severity: 'warn', subject: 'diagram.density', message: 'The chart is already as compact as it can be, so the spacing setting changes nothing.' });
    }
    for (const { g } of scopes.slice().sort((a, b) => byText(a.g.id, b.g.id))) {
      if (scope.governed.has(g.id) || scope.groups.get(g.id) >= 1) continue;
      findings.push({ code: 'density-scope-ineffective', severity: 'warn', subject: g.id,
        message: scope.matched.has(g.id) ? `“${g.label}” is already as compact as it can be, so its spacing setting changes nothing.`
          : `The spacing setting on “${g.label}” has no effect, because every row in it also holds companies from outside it.` });
    }
    const sorted = (entries) => Object.fromEntries([...entries].sort((a, b) => byText(a[0], b[0])));
    return {
      requested: { ...(whole !== null ? { diagram: whole } : {}), ...(scopes.length ? { groups: sorted(scopes.map((s) => [s.g.id, s.d])) } : {}) },
      effective: { diagram: scope.diagram, ...(scopes.length ? { groups: sorted(scope.groups) } : {}) },
      limited, moved: scope.moved || scope.governed.size > 0, matched: [...scope.matched].sort(byText), governed: [...scope.governed].sort(byText),
    };
  };
  return { asked: whole !== null || scopes.length > 0, at, report };
}
