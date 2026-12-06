// FR-26 — "what changed" render.
//
// Two models in, one geometry document out, in the same frozen contract
// (schemas/geometry.schema.json) so every downstream consumer — SVG master,
// PPTX exporter, canvas — renders a diff without knowing it is one.
//
// The layout is NOT forked. A union model is built (every entity and every
// holding that exists in either revision), `computeLayout` runs on it exactly as
// for any chart, and the result is then restyled: added entities highlighted,
// removed entities ghosted, changed percentages relabelled `72.4% → 68.1%`.
// That is deliberate: the moment a diff has its own layout engine, the diff stops
// being evidence about the chart.
//
// Colour comes only from `theme.colour.diff` (added / removed / changed) and from
// colours already present in the theme token tree, so a diff export still passes
// the FR-18 brand lint (R9.6), which rejects any colour the theme does not name.
// Where a diff colour is too light to carry text at 4.5:1 (R5.2) it is used for
// the border and chip outline only, and the text falls back to theme ink — status
// is never carried by colour alone (R5.4): every changed card also gets a chip and
// removed geometry is dashed.

import { computeLayout } from '../core/layout.mjs';
import { modelHash } from '../core/model.mjs';
import { contrast } from '../core/theme.mjs';
import { measure } from '../core/metrics.mjs';

export const ARROW = '\u2192';                    // ' → '
const round = (v, d = 4) => { const m = 10 ** d; return Math.round(v * m) / m; };
const keyOf = (h) => `${h.parent}->${h.child}`;
const fmtPct = (p) => {
  if (p === null || p === undefined) return null;
  const r = Math.round(p * 10) / 10;
  return (Number.isInteger(r) ? String(r) : r.toFixed(1)) + '%';
};
const sameList = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/* ------------------------------------------------------------------ *
 * 1. Structural diff
 * ------------------------------------------------------------------ */
/**
 * Compare two models. Returns the machine-readable payload the CLI `diff`
 * command emits, plus `changes` (one row per change) and `table` (slide-ready).
 */
export function diffModels(a, b) {
  const ea = new Map((a.entities || []).map((e) => [e.id, e]));
  const eb = new Map((b.entities || []).map((e) => [e.id, e]));
  const ha = new Map((a.holdings || []).map((h) => [keyOf(h), h]));
  const hb = new Map((b.holdings || []).map((h) => [keyOf(h), h]));

  const added = [...eb.keys()].filter((k) => !ea.has(k)).sort();
  const removed = [...ea.keys()].filter((k) => !eb.has(k)).sort();
  const renamed = [];
  const attrs = [];
  for (const [id, e] of eb) {
    const o = ea.get(id);
    if (!o) continue;
    if (o.name !== e.name) renamed.push({ id, from: o.name, to: e.name });
    if ((o.jurisdiction ?? '') !== (e.jurisdiction ?? '')) attrs.push({ id, field: 'jurisdiction', from: o.jurisdiction ?? '', to: e.jurisdiction ?? '' });
    if (!sameList(o.tags, e.tags)) attrs.push({ id, field: 'tags', from: (o.tags || []).join(', '), to: (e.tags || []).join(', ') });
    if ((o.other_holders ?? '') !== (e.other_holders ?? '')) attrs.push({ id, field: 'other_holders', from: o.other_holders ?? '', to: e.other_holders ?? '' });
    if (!sameList(o.footnotes, e.footnotes)) attrs.push({ id, field: 'footnotes', from: (o.footnotes || []).join(','), to: (e.footnotes || []).join(',') });
  }

  const changed = [];
  for (const [k, h] of hb) {
    const o = ha.get(k);
    if (!o) continue;
    if ((o.pct ?? null) !== (h.pct ?? null)) changed.push({ edge: k, parent: h.parent, child: h.child, from: o.pct ?? null, to: h.pct ?? null });
  }
  const edgesAdded = [...hb.keys()].filter((k) => !ha.has(k)).sort();
  const edgesRemoved = [...ha.keys()].filter((k) => !hb.has(k)).sort();

  // group / overlay membership
  const memberDiff = (kind, listA, listB) => {
    const out = [];
    const ma = new Map((listA || []).map((x) => [x.id, x]));
    const mb = new Map((listB || []).map((x) => [x.id, x]));
    for (const [id, x] of mb) {
      const o = ma.get(id);
      if (!o) { out.push({ kind, id, field: 'added', from: '', to: (x.members || []).join(', ') }); continue; }
      const joined = new Set(o.members || []);
      const now = new Set(x.members || []);
      const gained = [...now].filter((m) => !joined.has(m));
      const lost = [...joined].filter((m) => !now.has(m));
      if (gained.length || lost.length) out.push({ kind, id, field: 'members', from: lost.join(', '), to: gained.join(', ') });
      if (o.label !== x.label) out.push({ kind, id, field: 'label', from: o.label, to: x.label });
    }
    for (const [id, x] of ma) if (!mb.has(id)) out.push({ kind, id, field: 'removed', from: (x.members || []).join(', '), to: '' });
    return out;
  };
  const containers = [...memberDiff('group', a.groups, b.groups), ...memberDiff('overlay', a.overlays, b.overlays)]
    .sort((x, y) => x.kind.localeCompare(y.kind) || x.id.localeCompare(y.id) || x.field.localeCompare(y.field));

  const nameOf = (id) => eb.get(id)?.name || ea.get(id)?.name || id;
  const changes = [];
  for (const id of added) changes.push({ kind: 'entity-added', subject: id, entity: nameOf(id), from: '', to: nameOf(id), detail: 'new entity' });
  for (const id of removed) changes.push({ kind: 'entity-removed', subject: id, entity: nameOf(id), from: nameOf(id), to: '', detail: 'no longer in the structure' });
  for (const r of renamed) changes.push({ kind: 'entity-renamed', subject: r.id, entity: r.to, from: r.from, to: r.to, detail: 'renamed' });
  for (const c of changed.slice().sort((x, y) => x.edge.localeCompare(y.edge))) {
    changes.push({
      kind: 'pct-changed', subject: c.edge, entity: nameOf(c.child),
      from: fmtPct(c.from) ?? '—', to: fmtPct(c.to) ?? '—',
      detail: `${nameOf(c.parent)} holding in ${nameOf(c.child)}`,
    });
  }
  for (const k of edgesAdded) {
    const h = hb.get(k);
    if (added.includes(h.child)) continue;                 // implied by the new entity
    changes.push({ kind: 'holding-added', subject: k, entity: nameOf(h.child), from: '', to: fmtPct(h.pct) ?? 'holding', detail: `new holding from ${nameOf(h.parent)}` });
  }
  for (const k of edgesRemoved) {
    const h = ha.get(k);
    if (removed.includes(h.child)) continue;
    changes.push({ kind: 'holding-removed', subject: k, entity: nameOf(h.child), from: fmtPct(h.pct) ?? 'holding', to: '', detail: `holding from ${nameOf(h.parent)} released` });
  }
  for (const x of attrs.sort((p, q) => p.id.localeCompare(q.id) || p.field.localeCompare(q.field))) {
    changes.push({ kind: 'attribute-changed', subject: x.id, entity: nameOf(x.id), from: x.from || '—', to: x.to || '—', detail: `${x.field} changed` });
  }
  for (const c of containers) {
    changes.push({
      kind: `${c.kind}-${c.field === 'added' || c.field === 'removed' ? c.field : 'changed'}`,
      subject: c.id, entity: (mb(b, c.kind, c.id) || mb(a, c.kind, c.id))?.label || c.id,
      from: c.from || '—', to: c.to || '—',
      detail: c.field === 'members' ? `${c.kind} membership changed` : `${c.kind} ${c.field}`,
    });
  }

  const summary = `${added.length} added, ${removed.length} removed, ${changed.length} ownership changes, ${renamed.length} renamed`;
  return {
    ok: true, stage: 'diff',
    entities: { added, removed, renamed },
    holdings: { added: edgesAdded, removed: edgesRemoved, changed: changed.sort((x, y) => x.edge.localeCompare(y.edge)) },
    attributes: attrs, containers,
    changes, table: changeTable(changes), summary,
    unchanged: changes.length === 0,
  };
}

function mb(model, kind, id) {
  return ((kind === 'group' ? model.groups : model.overlays) || []).find((x) => x.id === id);
}

const KIND_LABEL = {
  'entity-added': 'Added', 'entity-removed': 'Removed', 'entity-renamed': 'Renamed',
  'pct-changed': 'Ownership', 'holding-added': 'New holding', 'holding-removed': 'Holding released',
  'attribute-changed': 'Detail', 'group-changed': 'Group', 'group-added': 'Group added',
  'group-removed': 'Group removed', 'overlay-changed': 'Perimeter', 'overlay-added': 'Perimeter added',
  'overlay-removed': 'Perimeter removed',
};

/** Slide-ready change table: fixed columns, one row per change, stable order. */
export function changeTable(changes) {
  return {
    columns: ['Change', 'Entity', 'Was', 'Now', 'Note'],
    rows: changes.map((c) => [KIND_LABEL[c.kind] || c.kind, c.entity, c.from || '—', c.to || '—', c.detail]),
  };
}

/* ------------------------------------------------------------------ *
 * 2. Union model — the thing the layout engine actually sees
 * ------------------------------------------------------------------ */
/**
 * Superimpose both revisions. `a` order is preserved so the "before" reading
 * order is stable and new entities append to their sibling run; attributes come
 * from `b` (current truth) where the entity still exists.
 *
 * Findings report anything the union cannot carry, rather than dropping it.
 */
export function unionModel(a, b, opts = {}) {
  const findings = [];
  const ea = new Map((a.entities || []).map((e) => [e.id, e]));
  const eb = new Map((b.entities || []).map((e) => [e.id, e]));
  const order = [...ea.keys(), ...[...eb.keys()].filter((id) => !ea.has(id))];
  const entities = order.map((id) => ({ ...(ea.get(id) || {}), ...(eb.get(id) || {}) }));

  const ha = new Map((a.holdings || []).map((h) => [keyOf(h), h]));
  const hb = new Map((b.holdings || []).map((h) => [keyOf(h), h]));
  const hOrder = [...ha.keys(), ...[...hb.keys()].filter((k) => !ha.has(k))];
  const holdings = hOrder.map((k) => ({ ...(ha.get(k) || {}), ...(hb.get(k) || {}) }));

  const mergeContainers = (la, lb) => {
    const ma = new Map((la || []).map((x) => [x.id, x]));
    const mb2 = new Map((lb || []).map((x) => [x.id, x]));
    const ids = [...ma.keys(), ...[...mb2.keys()].filter((id) => !ma.has(id))];
    return ids.map((id) => {
      const x = { ...(ma.get(id) || {}), ...(mb2.get(id) || {}) };
      const mem = [...(ma.get(id)?.members || [])];
      for (const m of mb2.get(id)?.members || []) if (!mem.includes(m)) mem.push(m);
      x.members = mem;
      return x;
    });
  };

  const model = {
    diagram: { ...(a.diagram || {}), ...(b.diagram || {}) },
    entities, holdings,
  };
  if (opts.title) model.diagram.title = opts.title;
  else model.diagram.title = `${model.diagram.title} ${ARROW} what changed`;

  const groups = mergeContainers(a.groups, b.groups);
  if (groups.length) model.groups = groups;
  const overlays = mergeContainers(a.overlays, b.overlays);
  if (overlays.length) model.overlays = overlays;

  const fn = new Map();
  for (const f of a.footnotes || []) fn.set(f.id, f);
  for (const f of b.footnotes || []) {
    const o = fn.get(f.id);
    if (o && o.text !== f.text) findings.push({ code: 'diff-footnote-retext', severity: 'warn', subject: String(f.id), message: `footnote ${f.id} has different text in the two revisions; the newer text is shown` });
    fn.set(f.id, f);
  }
  const fns = [...fn.values()];
  if (fns.length) model.footnotes = fns;

  // Elements the diff view has no way to superimpose: say so, never drop silently.
  for (const key of ['collapse', 'callouts', 'pins']) {
    if ((a[key] || []).length || (b[key] || []).length) {
      findings.push({
        code: 'diff-element-not-shown', severity: 'warn', subject: key,
        message: `${key} entries are present in one or both revisions and are not rendered on the diff chart; view them on the single-revision chart`,
      });
    }
  }
  return { model, findings };
}

/* ------------------------------------------------------------------ *
 * 3. Restyle: the diff view
 * ------------------------------------------------------------------ */
/** Pick `preferred` when it carries text on `bg` at 4.5:1, else `fallback`. */
export function pickReadable(preferred, bg, fallback) {
  try { return contrast(preferred, bg) >= 4.5 ? preferred : fallback; } catch { return fallback; }
}

// One string per status, used byte-identically as the card chip AND the legend
// entry. R7.8 (added off the Phase 3 BADGE-ABBREVIATION loss) fails a chart where
// a chip and its legend entry name the same thing differently — 'ADDED' beside a
// legend reading 'Added' was exactly that, three times per diff chart.
const STATUS = {
  added: { chip: 'Added', token: 'added' },
  removed: { chip: 'Removed', token: 'removed' },
  changed: { chip: 'Changed', token: 'changed' },
};

/**
 * Lay the union model out with the normal engine and restyle the result into a
 * diff view. Returns { geometry, diff, findings, status }.
 *
 * opts: { modelHash?, engineVersion?, title?, region?, order? }
 */
export async function diffGeometry(a, b, theme, opts = {}) {
  const d = diffModels(a, b);
  const { model, findings: unionFindings } = unionModel(a, b, opts);
  const findings = [...unionFindings];
  const hash = modelHash(model);
  const geo = await computeLayout(model, theme, {
    ...opts, modelHash: hash, engineVersion: opts.engineVersion || '1.0.0',
  });

  const C = theme.colour;
  const D = C.diff || {};
  for (const k of ['added', 'removed', 'changed']) {
    if (!D[k]) findings.push({ code: 'diff-theme-token-missing', severity: 'error', subject: `colour.diff.${k}`, message: `theme ${theme.__pin || theme.id} defines no colour.diff.${k} token` });
  }
  const scale = geo.canvas.transform?.scale ?? 1;

  /* -- classify every node ---------------------------------------------- */
  const addedSet = new Set(d.entities.added);
  const removedSet = new Set(d.entities.removed);
  const renamedSet = new Set(d.entities.renamed.map((r) => r.id));
  const attrSet = new Set(d.attributes.map((x) => x.id));
  const pctChanged = new Map(d.holdings.changed.map((c) => [c.edge, c]));
  const edgeAdded = new Set(d.holdings.added);
  const edgeRemoved = new Set(d.holdings.removed);
  const touchedByEdge = new Set();
  for (const k of [...pctChanged.keys(), ...edgeAdded, ...edgeRemoved]) {
    const [p, c] = k.split('->');
    touchedByEdge.add(c);
    touchedByEdge.add(p);
  }

  const status = new Map();
  for (const nd of geo.nodes) {
    if (addedSet.has(nd.id)) status.set(nd.id, 'added');
    else if (removedSet.has(nd.id)) status.set(nd.id, 'removed');
    else if (renamedSet.has(nd.id) || attrSet.has(nd.id) || touchedByEdge.has(nd.id)) status.set(nd.id, 'changed');
    else status.set(nd.id, 'unchanged');
  }

  /* -- restyle cards ----------------------------------------------------- */
  // Chip type must clear the annotation floor after region scaling (R5.1b).
  const secFloor = theme.type.legibility_floor_secondary ?? 7;
  const chipFs = round(Math.max(theme.type.label_size, (secFloor + 0.05) / Math.max(scale, 1e-6)), 3);
  const chipInk = theme.colour.ink_soft;
  const topY = Math.min(...geo.nodes.map((n) => n.y));
  for (const nd of geo.nodes) {
    const st = status.get(nd.id);
    if (st === 'unchanged') {
      // A change chart has one story, and the role palette competes with it: a
      // card added in colour.diff.added is indistinguishable from a Guarantor card
      // stroked in the theme's guarantor colour (in the house theme they are
      // literally the same green — both accent2). Unchanged cards are therefore
      // returned to the neutral default fill and stroke, so the only coloured ink
      // left on the chart is the change. No information is lost: the role still
      // reads as a badge on the card's annotation line (DL-12/DL-15).
      nd.style = { ...nd.style, fill: C.role.default, stroke: C.role_stroke.default };
      continue;
    }
    const accent = D[STATUS[st].token];
    if (st === 'removed') {
      nd.style = { ...nd.style, fill: C.role.non_guarantor || C.role.default, stroke: accent, dash: '2 2', role: `diff-removed` };
      nd.text = { ...nd.text, colour: pickReadable(C.ink_soft, C.role.non_guarantor || C.role.default, C.ink) };
      if (nd.text.jurisdiction) nd.text.jurisdiction = { ...nd.text.jurisdiction, colour: nd.text.colour };
    } else {
      nd.style = { ...nd.style, fill: C.role.default, stroke: accent, stroke_width: round(theme.box.stroke_width * 2, 3), dash: 'none', role: `diff-${st}` };
    }
    nd.roles = [STATUS[st].chip];   // what the R5.4 pairing check reads
  }

  /* -- restyle connectors ------------------------------------------------ */
  // The SVG master paints buses, the exporter paints edges: both are updated.
  // A bus is shared by a whole sibling run, so a removed child is dashed on its
  // own drop (the only per-drop channel the frozen contract has) and coloured on
  // its edge; the shared bar keeps the theme line colour.
  for (const e of geo.edges) {
    if (edgeRemoved.has(e.id)) e.style = { ...e.style, stroke: D.removed, dash: '2 2' };
    else if (edgeAdded.has(e.id)) e.style = { ...e.style, stroke: D.added, stroke_width: round((e.style.stroke_width || theme.bus.stroke_width) * 1.6, 3) };
    else if (pctChanged.has(e.id)) e.style = { ...e.style, stroke: D.changed };
  }
  for (const bus of geo.buses) {
    for (const drop of bus.drops) {
      const child = String(drop.child).replace(/^~p:/, '');
      const eid = bus.kind === 'merge' ? `${child}->${bus.children[0]}` : `${bus.parent}->${child}`;
      if (edgeRemoved.has(eid)) drop.style = 'dotted';
      else if (edgeAdded.has(eid)) drop.style = 'solid';
    }
  }

  /* -- relabel percentages ---------------------------------------------- */
  // The 100%-label policy is the model's, not the diff's: `muted` is never
  // rewritten here, so grey-100 / show / suppress-100 stay exactly as the engine
  // resolved them (R6.4). A muted label keeps the muted colour; the arrow, the
  // card chip and the legend carry the change instead.
  const knock = theme.colour.knockout;
  for (const l of geo.labels) {
    const c = pctChanged.get(l.edge);
    const accent = c ? D.changed : edgeAdded.has(l.edge) ? D.added : edgeRemoved.has(l.edge) ? D.removed : null;
    if (c) l.text = `${fmtPct(c.from) ?? '—'} ${ARROW} ${fmtPct(c.to) ?? '—'}`;
    else if (edgeAdded.has(l.edge)) l.text = `${l.text} (new)`;
    else if (edgeRemoved.has(l.edge)) l.text = `was ${l.text}`;
    else continue;
    l.colour = l.muted ? theme.colour.ink_soft : pickReadable(accent, knock, theme.colour.ink);
    // Re-measure: the arrow is not in the metric tables, so it is charged the
    // widest glyph in them. Over-measuring keeps the knockout >= the ink (R6.6).
    l.w = round(measure(l.text.replace(new RegExp(ARROW, 'g'), '\u2014'), l.font_size) + 2 * theme.label.pad_x, 3);
  }

  /* -- status chips (DL-15 non-colour cue) -------------------------------- */
  // A chip straddles an edge of its card, knocked out of the border so it never
  // competes with the name: the top edge normally, the bottom edge on the topmost
  // rank (where a top chip would put ink above the chart bbox and outside the
  // target region, DL-7/R3.1). Placed after the labels so it can be tested
  // against their final widths \u2014 a chip that cannot be placed clear of the % ink
  // is dropped and reported, never drawn over it (R6.3 in spirit).
  const hits = (a2, b2) => a2.x < b2.x + b2.w && a2.x + a2.w > b2.x && a2.y < b2.y + b2.h && a2.y + a2.h > b2.y;
  const obstacles = geo.labels.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h }));
  for (const nd of geo.nodes) {
    const st = status.get(nd.id);
    if (st === 'unchanged') continue;
    const accent = D[STATUS[st].token];
    const label = STATUS[st].chip;
    const w = round(measure(label, chipFs, true) + 2 * theme.label.pad_x + 3, 3);
    const h = round(chipFs * 1.22 + 2 * theme.label.pad_y, 3);
    if (w > nd.w - 8) {
      findings.push({ code: 'diff-chip-does-not-fit', severity: 'warn', subject: nd.id, message: `"${label}" chip needs ${w}pt in a ${nd.w}pt card; ${nd.id} is marked by border and dash only` });
      continue;
    }
    const onTopRank = nd.y <= topY + 1e-6;
    const edges = onTopRank
      ? [nd.y + nd.h - h / 2, nd.y - h / 2]     // bottom first: a top chip would leave the bbox
      : [nd.y - h / 2, nd.y + nd.h - h / 2];
    const cands = [];
    for (const y of edges) for (const x of [nd.x + nd.w - w - 4, nd.x + 4]) cands.push({ x: round(x, 3), y: round(y, 3), w, h });
    const chosen = cands.find((box) => !obstacles.some((o) => hits(box, o)));
    if (!chosen) {
      findings.push({ code: 'diff-chip-collides', severity: 'warn', subject: nd.id, message: `"${label}" chip cannot be placed on ${nd.id} clear of the % labels; ${nd.id} is marked by border and dash only` });
      continue;
    }
    nd.badges = [{ ...chosen, text: label, fill: C.knockout, colour: st === 'removed' ? chipInk : pickReadable(accent, C.knockout, chipInk), font_size: chipFs }];
    obstacles.push(chosen);
  }

  /* -- legend (DL-14): the diff key replaces the role key ---------------- */
  // Role swatches go (the cards are no longer role-coloured); overlay entries stay,
  // because R7.7 requires every painted perimeter to keep its legend entry.
  const fs = theme.type.furniture_size;
  // Entries are derived from the node statuses actually painted, not from the diff
  // summary: R16.3 pairs every legend swatch with a painted node/overlay style in
  // both directions, so an entry for a style no card carries (a holdings-only
  // 'Added') fails one way, and a painted style with no entry fails the other.
  // The plain card style unchanged nodes are returned to was the second case —
  // 2 R16.3 violations per medium on the FR-26 chart (DIFF-LEGEND) until the
  // 'Unchanged' entry below. Labels are STATUS[*].chip verbatim (R7.8).
  const statusesPainted = new Set(status.values());
  const items = [];
  if (statusesPainted.has('added')) items.push({ label: STATUS.added.chip, swatch: { fill: C.role.default, stroke: D.added }, dash: 'none' });
  if (statusesPainted.has('removed')) items.push({ label: STATUS.removed.chip, swatch: { fill: C.role.non_guarantor || C.role.default, stroke: D.removed }, dash: '2 2' });
  if (statusesPainted.has('changed')) items.push({ label: STATUS.changed.chip, swatch: { fill: C.role.default, stroke: D.changed }, dash: 'none' });
  if (statusesPainted.has('unchanged') && items.length) items.push({ label: 'Unchanged', swatch: { fill: C.role.default, stroke: C.role_stroke.default }, dash: 'none' });
  const legend = geo.furniture.legend;
  if (legend && items.length) {
    const overlayLabels = new Set(geo.overlays.map((o) => o.label));
    const kept = legend.items.filter((i) => overlayLabels.has(i.label));
    const all = [...items, ...kept];
    const sw = 10, gapSw = 4, gapItem = 14;
    const sized = all.map((i) => ({ ...i, tw: round(measure(i.label.replace(new RegExp(ARROW, 'g'), '\u2014'), fs), 3) }));
    const total = round(sized.reduce((acc, i) => acc + sw + gapSw + i.tw, 0) + gapItem * (sized.length - 1), 3);
    const right = legend.x + legend.w;
    const left = right - total;
    const regionLeft = geo.canvas.region ? geo.canvas.region.x : 0;
    if (left < regionLeft) {
      findings.push({
        code: 'diff-legend-too-wide', severity: 'warn', subject: '(legend)',
        message: `the diff key needs ${total}pt and the legend strip has ${round(right - regionLeft, 1)}pt; it is drawn from the region's left edge`,
      });
    }
    let cx = Math.max(left, regionLeft);
    const yS = legend.items[0]?.swatch_box?.y ?? legend.y;
    const hS = legend.items[0]?.swatch_box?.h ?? fs * 0.95;
    const yT = legend.items[0]?.text_box?.y ?? legend.y;
    const hT = legend.items[0]?.text_box?.h ?? fs * 1.3;
    for (const i of sized) {
      i.swatch_box = { x: round(cx, 3), y: yS, w: sw, h: hS };
      i.text_box = { x: round(cx + sw + gapSw, 3), y: yT, w: i.tw, h: hT };
      cx += sw + gapSw + i.tw + gapItem;
    }
    geo.furniture.legend = { x: round(Math.max(left, regionLeft), 3), y: legend.y, w: total, h: legend.h, font_size: fs, items: sized };
  } else if (items.length) {
    findings.push({ code: 'diff-no-legend-strip', severity: 'warn', subject: '(legend)', message: 'the base chart reserved no legend strip, so the diff key is not drawn; the chips still identify every change' });
  }

  /* -- diagnostics: the audit trail ------------------------------------- */
  geo.diagnostics = geo.diagnostics || {};
  geo.diagnostics.diff = {
    from_hash: modelHash(a), to_hash: modelHash(b), union_hash: hash,
    summary: d.summary,
    counts: {
      entities_added: d.entities.added.length, entities_removed: d.entities.removed.length,
      entities_renamed: d.entities.renamed.length, holdings_added: d.holdings.added.length,
      holdings_removed: d.holdings.removed.length, pct_changed: d.holdings.changed.length,
      attributes_changed: d.attributes.length, containers_changed: d.containers.length,
    },
    status: [...status.entries()].sort((x, y) => x[0].localeCompare(y[0])).map(([id, s]) => ({ id, status: s })),
    changes: d.changes,
    table: d.table,
  };
  geo.diagnostics.findings = [...(geo.diagnostics.findings || []), ...findings];

  return { geometry: geo, diff: d, model, findings, status, hash };
}

/* ------------------------------------------------------------------ *
 * 4. Schema view
 * ------------------------------------------------------------------ */
// The engine emits nine keys the frozen geometry schema predates (they are used
// by the exporter and the harness: canvas.transform is load-bearing in
// py/export.py). They are stripped here so a geometry document can be validated
// against schemas/geometry.schema.json as written. This is a reporting helper,
// not a licence to invent geometry: see the note in harness/ext-v1scope.mjs.
export const ENGINE_EXTENSION_KEYS = {
  canvas: ['transform', 'aspect', 'region_aspect'],
  node: ['block', 'side_anchored', 'roles'],
  bus: ['kind', 'outside', 'exits_groups'],
  rank: ['level'],
};

export function schemaView(geo) {
  const drop = (o, keys) => { const c = { ...o }; for (const k of keys) delete c[k]; return c; };
  return {
    ...geo,
    canvas: drop(geo.canvas, ENGINE_EXTENSION_KEYS.canvas),
    nodes: geo.nodes.map((n) => drop(n, ENGINE_EXTENSION_KEYS.node)),
    buses: geo.buses.map((b) => drop(b, ENGINE_EXTENSION_KEYS.bus)),
    ranks: (geo.ranks || []).map((r) => drop(r, ENGINE_EXTENSION_KEYS.rank)),
  };
}
