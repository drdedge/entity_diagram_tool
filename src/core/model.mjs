// Model layer: load, schema-validate, hash, build the ownership graph, lint.
// FR-15/17, R8, R11 (hashing is over a canonical form so it is order-independent).
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { resolveBadges } from './theme.mjs';

const SCHEMA = JSON.parse(readFileSync(new URL('../../schemas/model.schema.json', import.meta.url), 'utf8'));
const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile(SCHEMA);

/** Canonical JSON: keys sorted recursively, so the hash is stable (R11.4). */
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}
export function modelHash(model) {
  // Review comments, pins, route hints and the layout hint do not change the
  // chart identity: a comment, a nudged box, a nudged bus bar or a pick among
  // the search's own legal layouts is the same chart (and in-place refresh
  // stays stable across all four). Everything else — including diagram.density
  // and diagram.pct_position — is identity.
  const { annotations, pins, routes, layout_hint, ...rest } = model;
  return 'sha256:' + createHash('sha256').update(canonical(rest)).digest('hex');
}

/* ------------------------------------------------------------------ *
 * FR-28 density — the one place named values map to numbers.          *
 * ------------------------------------------------------------------ */
export const DENSITY_NAMES = { comfortable: 1, compact: 0.6, dense: 0.25 };

/** Resolve a model density value (name or number 0..1) to a number, or null when
 * absent/unusable. 1 = comfortable = today's behaviour exactly. */
export function resolveDensity(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') return DENSITY_NAMES[v] ?? null;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.min(1, Math.max(0, v));
  return null;
}

/** Canonical composite key for a route hint (upsert/remove identity). */
export const routeKey = (r) => `${r.parent}:${r.row ?? 0}`;

export function parseModel(text) {
  const raw = YAML.parse(text);
  return raw;
}

export function loadModel(path) {
  return parseModel(readFileSync(path, 'utf8'));
}

/** Structural (schema) validation. Duplicate ids survive YAML parsing as list items. */
export function schemaErrors(raw) {
  if (validate(raw)) return [];
  return validate.errors.map((e) => ({
    code: 'schema',
    severity: 'error',
    subject: (e.instancePath || '/').slice(1) || '(root)',
    message: `${e.instancePath || '/'} ${e.message}`,
  }));
}

/** Build the derived graph: maps, parents/children, ranks, roots. */
export function buildGraph(raw) {
  const entities = raw.entities || [];
  const byId = new Map();
  for (const e of entities) if (!byId.has(e.id)) byId.set(e.id, e);

  const children = new Map();
  const parents = new Map();
  for (const id of byId.keys()) { children.set(id, []); parents.set(id, []); }

  const holdings = (raw.holdings || []).map((h, i) => ({ ...h, __i: i, id: `${h.parent}->${h.child}` }));
  for (const h of holdings) {
    if (byId.has(h.parent) && byId.has(h.child)) {
      children.get(h.parent).push(h);
      parents.get(h.child).push(h);
    }
  }

  // Longest-path rank so a child always sits strictly below every parent (DL-1).
  const rank = new Map();
  const cycle = [];
  const state = new Map();
  const depth = (id, stack) => {
    if (state.get(id) === 2) return rank.get(id);
    if (state.get(id) === 1) {
      // Record the WHOLE loop, not just the node the walk came back to: the lint says
      // "circular ownership involving: …", and it has to be able to list them.
      const i = stack.indexOf(id);
      for (const x of (i === -1 ? [id] : stack.slice(i))) cycle.push(x);
      return 0;
    }
    state.set(id, 1);
    stack.push(id);
    let r = 0;
    for (const h of parents.get(id) || []) {
      const e = byId.get(h.parent);
      if (e && e.external) continue; // externals are placed relative to their child
      r = Math.max(r, depth(h.parent, stack) + 1);
    }
    stack.pop();
    state.set(id, 2);
    rank.set(id, r);
    return r;
  };
  for (const id of [...byId.keys()]) depth(id, []);

  // DL-10: external parties sit one level above their shallowest child, side-anchored.
  for (const [id, e] of byId) {
    if (!e.external) continue;
    const kids = children.get(id) || [];
    const r = kids.length ? Math.min(...kids.map((h) => rank.get(h.child) ?? 1)) - 1 : 0;
    rank.set(id, Math.max(0, r));
  }
  for (const [id, e] of byId) if (e.rank_hint !== undefined) rank.set(id, e.rank_hint);

  return { entities: [...byId.values()], byId, children, parents, holdings, rank, cycle };
}

const OTHER_RE = /^other\s+shareholders?$/i;

/** FR-15 / FR-17 lints. Returns a flat array of findings. */
export function lintModel(raw, g, opts = {}) {
  const out = [];
  const add = (code, severity, subject, message) => out.push({ code, severity, subject, message });

  // duplicate ids (schema cannot see these — they are distinct list items)
  const seen = new Set();
  for (const e of raw.entities || []) {
    if (seen.has(e.id)) add('duplicate-id', 'error', e.id, `entity id "${e.id}" declared more than once`);
    seen.add(e.id);
  }
  for (const grp of raw.groups || []) {
    if (seen.has(grp.id)) add('duplicate-id', 'error', grp.id, `group id "${grp.id}" collides with an entity id`);
  }

  // unknown refs
  for (const h of raw.holdings || []) {
    for (const side of ['parent', 'child']) {
      if (!g.byId.has(h[side])) add('unknown-entity-ref', 'error', h[side], `holding ${h.parent}->${h.child} references unknown entity "${h[side]}"`);
    }
  }
  for (const grp of raw.groups || []) {
    for (const m of grp.members || []) if (!g.byId.has(m)) add('unknown-group-member', 'error', m, `group "${grp.id}" references unknown member "${m}"`);
  }
  for (const ov of raw.overlays || []) {
    for (const m of ov.members || []) if (!g.byId.has(m)) add('unknown-group-member', 'error', m, `overlay "${ov.id}" references unknown member "${m}"`);
  }
  for (const c of raw.collapse || []) {
    for (const m of c.members || []) if (!g.byId.has(m)) add('unknown-group-member', 'error', m, `collapse "${c.label}" references unknown member "${m}"`);
  }

  // cycles
  if (g.cycle.length) {
    const uniq = [...new Set(g.cycle)].sort();
    add('ownership-cycle', 'error', uniq[0], `circular ownership involving: ${uniq.join(', ')}`);
  }

  // ownership sums
  for (const [id, hs] of g.parents) {
    if (!hs.length) continue;
    const withPct = hs.filter((h) => typeof h.pct === 'number');
    if (!withPct.length) continue;
    const sum = Math.round(withPct.reduce((a, h) => a + h.pct, 0) * 1000) / 1000;
    if (sum > 100 + 1e-9) add('ownership-sum-over', 'error', id, `ownership of "${id}" sums to ${sum}% (>100%)`);
    else if (sum < 100 - 1e-9) {
      const hasOther = hs.some((h) => OTHER_RE.test(g.byId.get(h.parent)?.name || ''));
      const declared = !!g.byId.get(id)?.other_holders;
      if (!hasOther && !declared) add('ownership-sum-under', 'warn', id, `ownership of "${id}" sums to ${sum}% with no "Other shareholders" entity and no other_holders declaration`);
    }
  }

  // orphans
  for (const [id] of g.byId) {
    const kids = (g.children.get(id) || []).length;
    const pars = (g.parents.get(id) || []).length;
    if (!kids && !pars) add('orphan-entity', 'warn', id, `entity "${id}" has no ownership relationships`);
  }

  // footnotes
  const fnIds = new Set((raw.footnotes || []).map((f) => f.id));
  for (const e of raw.entities || []) {
    for (const fn of e.footnotes || []) if (!fnIds.has(fn)) add('dangling-footnote', 'error', e.id, `entity "${e.id}" cites undefined footnote ${fn}`);
  }
  const cited = new Set((raw.entities || []).flatMap((e) => e.footnotes || []));
  for (const f of raw.footnotes || []) if (!cited.has(f.id)) add('uncited-footnote', 'warn', String(f.id), `footnote ${f.id} is defined but never cited`);

  // unlabeled edges
  for (const h of raw.holdings || []) {
    if (typeof h.pct !== 'number' && !h.label) add('unlabeled-edge', 'warn', `${h.parent}->${h.child}`, `holding ${h.parent}->${h.child} carries no percentage`);
  }

  // FR-17 role coherence
  const overlayMembers = new Set((raw.overlays || []).filter((o) => /guarant/i.test(o.label || o.id)).flatMap((o) => o.members));
  const hasGuarantorOverlay = (raw.overlays || []).some((o) => /guarant/i.test(o.label || o.id));
  if (hasGuarantorOverlay) {
    for (const e of raw.entities || []) {
      if ((e.tags || []).includes('Guarantor') && !overlayMembers.has(e.id)) {
        add('guarantor-outside-perimeter', 'warn', e.id, `"${e.id}" is tagged Guarantor but sits outside every guarantor perimeter`);
      }
    }
  }
  const borrowers = (raw.entities || []).filter((e) => (e.tags || []).includes('Borrower'));
  if (borrowers.length > 1) {
    const noNotes = borrowers.filter((e) => !(e.footnotes || []).length);
    if (noNotes.length) {
      add('multiple-borrowers-no-facility-note', 'warn', borrowers.map((e) => e.id).sort().join(','),
        `${borrowers.length} entities tagged Borrower; ${noNotes.map((e) => e.id).join(', ')} carry no facility footnote`);
    }
  }

  // pins (FR-8). A pin whose target does not exist can never be applied, so it is
  // refused by name rather than dropped; staleness is a warning because the pin is
  // still applied (the analyst is told the revision moved under it).
  for (const p of raw.pins || []) {
    if (!g.byId.has(p.id)) {
      add('unknown-pin-target', 'error', p.id, `pin references unknown entity "${p.id}"`);
      continue;
    }
    if (p.model_hash && opts.hash && p.model_hash !== opts.hash) {
      add('stale-pin', 'warn', p.id, `pin on "${p.id}" was taken against a different model revision `
        + `(${String(p.model_hash).slice(0, 19)}…, current ${String(opts.hash).slice(0, 19)}…); it is still applied`);
    }
  }

  // routes (bus route hints). Mirrors the pins lints: an unaddressable hint is
  // refused by name, a stale one is applied and warned about, an off-grid shift
  // is an error even though the schema already enforces integers (an in-process
  // caller can hand the engine an unvalidated model).
  for (const r of raw.routes || []) {
    if (!r || typeof r.parent !== 'string') continue;
    const key = `route:${r.parent}${(r.row ?? 0) !== 0 ? `:${r.row}` : ''}`;
    if (!g.byId.has(r.parent)) {
      add('unknown-route-parent', 'error', key,
        `route hint names parent "${r.parent}", which is not an entity id`);
      continue;
    }
    if (r.bar_shift !== undefined && !Number.isInteger(r.bar_shift)) {
      add('route-off-grid', 'error', key,
        `route hint on "${r.parent}" row ${r.row ?? 0} has bar_shift ${r.bar_shift}, which is not a `
        + `whole number of grid units; the bar can only sit on the grid, so the shift is not applied`);
    }
    if (r.model_hash && opts.hash && r.model_hash !== opts.hash) {
      add('stale-route', 'warn', key, `route hint on "${r.parent}" row ${r.row ?? 0} was taken against a `
        + `different model revision (${String(r.model_hash).slice(0, 19)}…, current `
        + `${String(opts.hash).slice(0, 19)}…); it is still applied`);
    }
  }

  // layout hint (Alternatives panel). Staleness mirrors stale-pin: the hint is
  // still applied, the analyst is told the revision moved under it.
  if (raw.layout_hint?.model_hash && opts.hash && raw.layout_hint.model_hash !== opts.hash) {
    add('stale-layout-hint', 'warn', 'layout_hint',
      `layout_hint was taken against a different model revision `
      + `(${String(raw.layout_hint.model_hash).slice(0, 19)}…, current ${String(opts.hash).slice(0, 19)}…); `
      + `it is still applied`);
  }

  // FR-30 R17.5: in box mode a multi-parent child cannot carry two ambiguous %
  // chips on one card, so ALL of that child's holdings fall back to on-line
  // labels — per entity, reported here, never silent.
  if (raw.diagram?.pct_position === 'box') {
    for (const [id, hs] of [...g.parents.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (hs.length < 2) continue;
      const labelled = hs.filter((h) => typeof h.pct === 'number' || h.label);
      if (!labelled.length) continue;
      add('pct-box-fallback', 'warn', id,
        `"${id}" has ${hs.length} parents, so a % chip on its card would be ambiguous in `
        + `pct_position: box; its ${labelled.length} labelled holding${labelled.length > 1 ? 's' : ''} `
        + `(${labelled.map((h) => `${h.parent}->${id}`).join(', ')}) fall back to on-line labels`);
    }
  }

  // callouts (DL-13). v1 anchors a callout to an entity box; a target that is not
  // an entity is refused by name rather than dropped.
  for (const c of raw.callouts || []) {
    if (!g.byId.has(c.target)) {
      add('unknown-callout-target', 'error', c.target,
        `callout "${String(c.text).slice(0, 40)}" targets "${c.target}", which is not an entity id`);
    }
  }

  // collapse (DL-11) is v1.1 scope (spec §9). Accepting it and rendering nothing is
  // the failure mode this code exists to prevent, so it is refused by name.
  for (const c of raw.collapse || []) {
    add('collapse-is-v1.1-scope', 'error', c.id || c.label,
      `collapse block "${c.id || c.label}" (${(c.members || []).length} members) is v1.1 scope (FR-14): `
      + `v1 has no stacked-box glyph and no appendix page, so it is refused rather than accepted and ignored. `
      + `Remove the block, or move those members to their own page`);
  }

  /* ---- fields the schema accepts that v1 does not put on the slide ----------
   * Each is named here rather than dropped. Every one of these was silently
   * discarded before; the guard in harness/ext-discards.mjs fails if a populated
   * model element neither reaches the geometry nor produces a finding naming it.
   */
  // A tag that produces no role chip is either misspelled or lost to the two-badge
  // cap. Asked of the renderer's own badge function, so this cannot drift from it.
  const ROLE_SHORT = {
    Borrower: 'Borrower', Issuer: 'Issuer', Guarantor: 'Guarantor', 'Non-Guarantor': 'Non-Guarantor',
    Sponsor: 'Sponsor', Management: 'Mgmt', 'JV Partner': 'JV Partner',
  };
  for (const e of raw.entities || []) {
    if (!(e.tags || []).length) continue;
    const shown = resolveBadges(e);
    const missing = (e.tags || []).filter((t) => !(ROLE_SHORT[t] && shown.includes(ROLE_SHORT[t])));
    if (missing.length) {
      add('tag-not-rendered', 'warn', e.id,
        `tag${missing.length > 1 ? 's' : ''} ${missing.map((t) => `"${t}"`).join(', ')} on "${e.id}" `
        + `${missing.length > 1 ? 'are' : 'is'} not drawn: the box shows `
        + `${shown.length ? shown.map((s) => `"${s}"`).join(' + ') : 'no role chip'}. Recognised role tags are `
        + `${Object.keys(ROLE_SHORT).join(', ')}, one chip per box (a tag may still drive a fill or a lint)`);
    }
  }
  if (raw.diagram?.subtitle) {
    add('subtitle-not-rendered', 'warn', 'diagram.subtitle',
      `diagram.subtitle "${raw.diagram.subtitle}" is not painted: v1 furniture has a title band, `
      + `an as-at line, footnotes, a source line and a legend, and no subtitle band `
      + `(schemas/geometry.schema.json furniture). Fold it into the title or drop it`);
  }
  const region = raw.diagram?.target?.region;
  if (region && region !== 'content') {
    add('target-region-ignored', 'warn', 'diagram.target.region',
      `target.region "${region}" is not honoured: the chart region comes from the pinned theme's `
      + `slide.region token and the exporter draws in canvas coordinates, so naming a different `
      + `template placeholder has no effect`);
  }
  for (const h of raw.holdings || []) {
    const eid = `${h.parent}->${h.child}`;
    if (h.note) {
      add('holding-note-not-rendered', 'warn', eid,
        `holding ${eid} carries note "${String(h.note).slice(0, 40)}" and v1 has nowhere to paint it; `
        + `use a footnote on an entity, or a callout, if it must appear on the slide`);
    }
    if (h.voting_pct !== undefined && h.voting_pct !== h.pct && !raw.diagram?.dual_pct) {
      add('voting-pct-not-displayed', 'warn', eid,
        `holding ${eid} declares voting_pct ${h.voting_pct}% alongside pct ${h.pct}%, but `
        + `diagram.dual_pct is off, so only the economic figure is labelled. Set dual_pct: true to `
        + `render "${h.pct}% (${h.voting_pct}% voting)"`);
    }
    if (h.label && (raw.diagram?.label_policy || 'grey-100') === 'suppress-100' && h.pct === 100) {
      add('label-override-suppressed', 'warn', eid,
        `holding ${eid} carries an explicit label "${h.label}" but label_policy suppress-100 removes `
        + `the label on a 100% holding; the override is not painted`);
    }
  }

  return out;
}

export function severityOf(findings) {
  if (findings.some((f) => f.severity === 'error')) return 'error';
  if (findings.some((f) => f.severity === 'warn')) return 'warn';
  return 'ok';
}
