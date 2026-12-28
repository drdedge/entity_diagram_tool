// "What changed": two models in, one geometry document out, in the same form as any
// other chart, so everything downstream draws a comparison without knowing it is one.
//
// Both revisions are laid over each other and laid out by the normal engine; the result
// is then recoloured. Status is never carried by colour alone: every changed company
// also gets a chip, and removed ones are dashed.

import { computeLayout, fmtPct, labelTextFor } from '../core/layout.mjs';
import { modelHash } from '../core/model.mjs';
import { contrast } from '../core/theme.mjs';
import { measure } from '../core/metrics.mjs';
import { strokes } from '../core/layout/route.mjs';

const ARROW = '\u2192';
const round = (v, d = 4) => { const m = 10 ** d; return Math.round(v * m) / m; };
const keyOf = (h) => `${h.parent}->${h.child}`;
const sameList = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/* ------------------------------------------------------------------ *
 * 1. Structural diff
 * ------------------------------------------------------------------ */
/**
 * Compare two models: what was added, removed and changed, with `changes` (one row per
 * change) and `table` (the same, ready for a slide).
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
    for (const field of ['number', 'status', 'kind']) if ((o[field] ?? '') !== (e[field] ?? '')) attrs.push({ id, field, from: o[field] ?? '', to: e[field] ?? '' });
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
  for (const [k, h] of hb) {
    const o = ha.get(k);
    if (o && (o.voting_pct ?? null) !== (h.voting_pct ?? null)) attrs.push({ id: h.child, field: 'voting %', from: fmtPct(o.voting_pct) ?? '', to: fmtPct(h.voting_pct) ?? '' });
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

  const linkKey = (l) => `${l.from}->${l.to}:${l.type}`;
  const la = new Map((a.links || []).map((l) => [linkKey(l), l])), lb = new Map((b.links || []).map((l) => [linkKey(l), l]));
  const links = { added: [...lb.keys()].filter((k) => !la.has(k)), removed: [...la.keys()].filter((k) => !lb.has(k)), changed: [...lb].filter(([k, l]) => la.has(k) && (la.get(k).label ?? '') !== (l.label ?? '')).map(([k]) => k) };
  for (const [what, keys] of Object.entries(links)) for (const k of keys) {
    const l = lb.get(k) ?? la.get(k);
    changes.push({ kind: `link-${what}`, subject: k, entity: nameOf(l.from), from: what === 'added' ? '' : la.get(k).label ?? l.type, to: what === 'removed' ? '' : lb.get(k).label ?? l.type, detail: `${l.type} to ${nameOf(l.to)}` });
  }

  const summary = `${added.length} added, ${removed.length} removed, ${changed.length} ownership changes, ${renamed.length} renamed`;
  return {
    ok: true, stage: 'diff',
    entities: { added, removed, renamed },
    holdings: { added: edgesAdded, removed: edgesRemoved, changed: changed.sort((x, y) => x.edge.localeCompare(y.edge)) },
    attributes: attrs, containers, links,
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
  'overlay-removed': 'Perimeter removed', 'link-added': 'New link', 'link-removed': 'Link ended', 'link-changed': 'Link',
};

/** Slide-ready change table: fixed columns, one row per change, stable order. */
function changeTable(changes) {
  return {
    columns: ['Change', 'Entity', 'Was', 'Now', 'Note'],
    rows: changes.map((c) => [KIND_LABEL[c.kind] || c.kind, c.entity, c.from || '—', c.to || '—', c.detail]),
  };
}

/* ------------------------------------------------------------------ *
 * 2. Both revisions in one model
 * ------------------------------------------------------------------ */
/**
 * Superimpose both revisions. `a` order is preserved so the "before" reading
 * order is stable and new entities append to their sibling run; attributes come
 * from `b` (current truth) where the entity still exists.
 *
 * Findings report anything the union cannot carry, rather than dropping it.
 */
function unionModel(a, b, opts = {}) {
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
  delete model.diagram.effective; // two versions at once have no one answer
  const links = new Map([...(a.links || []), ...(b.links || [])].map((l) => [`${l.from}->${l.to}:${l.type}`, l]));
  if (links.size) model.links = [...links.values()];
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
    if (o && o.text !== f.text) findings.push({ code: 'diff-footnote-retext', severity: 'warn', subject: String(f.id), message: `Footnote ${f.id} was reworded. The newer text is shown.` });
    fn.set(f.id, f);
  }
  const fns = [...fn.values()];
  if (fns.length) model.footnotes = fns;

  // Elements the diff view has no way to superimpose: say so, never drop silently.
  for (const key of ['collapse', 'callouts', 'pins']) {
    if ((a[key] || []).length || (b[key] || []).length) {
      findings.push({
        code: 'diff-element-not-shown', severity: 'warn', subject: key,
        message: `${{ collapse: 'Companies grouped into one box', callouts: 'Callouts', pins: 'Positions set by hand' }[key]} are not shown when two versions are compared.`,
      });
    }
  }
  return { model, findings };
}

/* ------------------------------------------------------------------ *
 * 3. Restyle: the diff view
 * ------------------------------------------------------------------ */
/** Pick `preferred` when it carries text on `bg` at 4.5:1, else `fallback`. */
function pickReadable(preferred, bg, fallback) {
  try { return contrast(preferred, bg) >= 4.5 ? preferred : fallback; } catch { return fallback; }
}

// The chip on a card and the legend entry use the same word.
const STATUS = {
  added: { chip: 'Added', token: 'added' },
  removed: { chip: 'Removed', token: 'removed' },
  changed: { chip: 'Changed', token: 'changed' },
};

/**
 * Lay out both revisions together and colour the changes. Returns
 * { geometry, diff, model, findings, status, hash }.
 */
export async function diffGeometry(a, b, theme, opts = {}) {
  const d = diffModels(a, b);
  const { model, findings } = unionModel(a, b, opts);
  const hash = modelHash(model);
  const C = theme.colour, D = C.diff || {};
  for (const k of ['added', 'removed', 'changed']) {
    if (!D[k]) findings.push({ code: 'diff-theme-token-missing', severity: 'error', subject: `colour.diff.${k}`, message: `The theme has no colour for ${k} companies, so changes cannot be shown.` });
  }

  /* -- what happened to each company and holding -------------------------- */
  const added = new Set(d.entities.added), removed = new Set(d.entities.removed);
  const pctChanged = new Map(d.holdings.changed.map((c) => [c.edge, c]));
  const edgeAdded = new Set(d.holdings.added), edgeRemoved = new Set(d.holdings.removed);
  const touched = new Set([...d.entities.renamed.map((r) => r.id), ...d.attributes.map((x) => x.id)]);
  for (const h of model.holdings) {
    const k = keyOf(h);
    if (pctChanged.has(k) || edgeAdded.has(k) || edgeRemoved.has(k)) touched.add(h.child); // the owner has not changed; its line says what did
  }
  const status = new Map(model.entities.map(({ id }) => [id, added.has(id) ? 'added' : removed.has(id) ? 'removed' : touched.has(id) ? 'changed' : 'unchanged']));
  const plain = { fill: C.role.default, stroke: C.role_stroke.default };
  const ghost = C.role.non_guarantor || C.role.default;
  const look = { added: { fill: C.role.default, stroke: D.added }, removed: { fill: ghost, stroke: D.removed }, changed: { fill: C.role.default, stroke: D.changed }, unchanged: plain };

  /* -- the wording is settled before layout, so every label has room -------- */
  const labelTexts = new Map(), policy = model.diagram.label_policy || 'grey-100', dual = !!model.diagram.dual_pct;
  for (const h of model.holdings) {
    const k = keyOf(h), c = pctChanged.get(k), said = labelTextFor(h, policy, dual);
    if (c) labelTexts.set(k, `${fmtPct(c.from) ?? '—'} ${ARROW} ${fmtPct(c.to) ?? '—'}`);
    else if (said && edgeAdded.has(k)) labelTexts.set(k, `${said.text} (new)`);
    else if (said && edgeRemoved.has(k)) labelTexts.set(k, `was ${said.text}`);
  }
  const linkIs = (l) => { const k = `${l.from}->${l.to}:${l.type}`; return d.links.added.includes(k) ? 'added' : d.links.removed.includes(k) ? 'removed' : null; };
  if (model.links) model.links = model.links.map((l) => ({ ...l, label: { added: `${l.label ?? ''} (new)`, removed: `was ${l.label ?? 'here'}` }[linkIs(l)]?.trim() ?? l.label }));
  const used = new Set(status.values());
  const legend = Object.keys(look).filter((s) => used.has(s)).map((s) => ({ label: STATUS[s]?.chip ?? 'Unchanged', swatch: look[s], dash: s === 'removed' ? '2 2' : 'none' }));
  const geo = await computeLayout({ ...model, diagram: { ...model.diagram, pct_position: 'line' } }, theme,
    { modelHash: hash, engineVersion: opts.engineVersion, region: opts.region, labelTexts, legend });

  /* -- cards: only changes carry colour ----------------------------------- */
  const chipSize = theme.type.label_size;
  const top = Math.min(...geo.nodes.map((n) => n.y));
  const taken = geo.labels.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h }));
  const lines = strokes(geo.buses).map((s) => ({ x: Math.min(s.x1, s.x2), y: Math.min(s.y1, s.y2), w: Math.abs(s.x2 - s.x1), h: Math.abs(s.y2 - s.y1) }));
  const hits = (p, q) => p.x < q.x + q.w && p.x + p.w > q.x && p.y < q.y + q.h && p.y + p.h > q.y;
  for (const nd of geo.nodes) {
    const st = status.get(nd.id);
    nd.style = { ...nd.style, ...look[st] };
    if (st === 'unchanged') { nd.style.dash = 'none'; continue; }
    nd.style.role = `diff-${st}`;
    nd.style.dash = st === 'removed' ? '2 2' : 'none';
    if (st === 'removed') {
      const colour = pickReadable(C.ink_soft, ghost, C.ink);
      nd.text = { ...nd.text, colour, small: nd.text.small.map((s) => ({ ...s, colour })) };
    } else nd.style.stroke_width = round(theme.box.stroke_width * 2, 3);
    const text = STATUS[st].chip;
    nd.roles = [text];
    const w = round(measure(text, chipSize, true) + 2 * theme.label.pad_x + 3, 3), h = round(chipSize * 1.22 + 2 * theme.label.pad_y, 3);
    // Mostly outside the card, so that it does not touch the name.
    const edges = [nd.y - h * 0.8, nd.y + nd.h - h * 0.2];
    if (nd.y <= top + 1e-6) edges.reverse(); // a chip above the top row would leave the chart area
    const spots = edges.flatMap((y) => [nd.x + nd.w - w - 4, nd.x + 4].map((x) => ({ x: round(x, 3), y: round(y, 3), w, h }))).filter((r) => !taken.some((t) => hits(r, t)));
    const spot = spots.find((r) => !lines.some((t) => hits(r, t))) ?? spots[0];
    if (!spot) {
      findings.push({ code: 'diff-chip-collides', severity: 'warn', subject: nd.id, message: `There is no room for the word “${text}” on ${nd.text.full_name}, so only its outline shows the change.` });
      continue;
    }
    nd.badges = [{ ...spot, text, fill: C.knockout, colour: st === 'removed' ? C.ink_soft : pickReadable(D[STATUS[st].token], C.knockout, C.ink_soft), font_size: chipSize }];
    taken.push(spot);
  }

  /* -- lines and percentages ---------------------------------------------- */
  // Companies under one owner share a bar, so a removed holding is dotted on its own
  // stretch of line only.
  const buses = new Map(geo.buses.map((x) => [x.id, x]));
  for (const e of geo.edges) {
    const drop = buses.get(e.bus)?.drops.find((x) => x.child === `~p:${e.parent}` || x.child === e.child);
    if (edgeRemoved.has(e.id)) { e.style = { ...e.style, stroke: D.removed, dash: '2 2' }; if (drop) drop.style = 'dotted'; } else if (edgeAdded.has(e.id)) e.style = { ...e.style, stroke: D.added, stroke_width: round(e.style.stroke_width * 1.6, 3) };
    else if (pctChanged.has(e.id)) e.style = { ...e.style, stroke: D.changed };
  }
  for (const l of geo.links) { const is = linkIs(l); if (is) l.style = { ...l.style, stroke: D[is] }; }
  for (const l of geo.labels) {
    const accent = pctChanged.has(l.edge) ? D.changed : edgeAdded.has(l.edge) ? D.added : edgeRemoved.has(l.edge) ? D.removed : null;
    if (accent) l.colour = l.muted && !pctChanged.has(l.edge) ? C.ink_soft : pickReadable(accent, C.canvas, C.ink);
  }

  return { geometry: geo, diff: d, model, findings, status, hash };
}
