// The model layer: parse, check against the schema, hash, build the ownership graph, lint.
// Finding messages are read by people who know their deal, not this code: they name
// companies, say what is wrong and what to do. The machine-readable part is `code`,
// `severity` and `subject` (an id, "parent->child", or a setting name).
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { resolveBadges } from './theme.mjs';

export const MODEL_SCHEMA = JSON.parse(readFileSync(new URL('../../schemas/model.schema.json', import.meta.url), 'utf8'));
// The schemas ship with the code, and a test checks that they are valid, so that is not
// done again at every start.
export const AJV_OPTIONS = { allErrors: true, strict: false, verbose: true, meta: false, validateSchema: false };
const ajv = new Ajv(AJV_OPTIONS);
addFormats(ajv);
const validate = ajv.compile(MODEL_SCHEMA);

/** JSON with keys sorted at every level, so equal content gives equal text. */
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

/** Identity of the chart's content. Comments and hand placement are left out: a nudged
 * box is still the same chart, and refreshing it in a deck must recognise it. */
export function modelHash(model) {
  const { annotations, pins, routes, layout_hint, ...rest } = model;
  return 'sha256:' + createHash('sha256').update(canonical(rest)).digest('hex');
}

export const DENSITY_NAMES = { comfortable: 1, compact: 0.6, dense: 0.25 };

/** A density name or number as a number from 0 to 1, or null when absent or unusable. */
export function resolveDensity(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') return DENSITY_NAMES[v] ?? null;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.min(1, Math.max(0, v));
  return null;
}

export const parseModel = (text) => YAML.parse(text);

/* ---------------------------------------------------------------- schema -- */

const show = (v) => { const t = typeof v === 'string' ? v : JSON.stringify(v); return t?.length > 40 ? `${t.slice(0, 40)}…` : t; };
const quote = (v) => `"${show(v)}"`;
const SECTION = { entities: 'companies', holdings: 'holdings', groups: 'groups', overlays: 'perimeters', footnotes: 'footnotes', callouts: 'callouts' };
const TYPE = { number: 'a number', integer: 'a whole number', string: 'text', boolean: 'true or false', array: 'a list', object: 'a set of fields' };

/** Where a schema error is, as a reader would say it. */
function placeOf(path, doc) {
  const [section, index] = path;
  if (section === undefined) return 'the chart';
  if (section === 'diagram') return 'the chart settings';
  const item = Array.isArray(doc?.[section]) ? doc[section][index] : undefined;
  if (index === undefined || item === undefined) return `the "${section}" section`;
  const n = Number(index) + 1;
  const nameOf = (id) => (Array.isArray(doc.entities) && doc.entities.find((e) => e?.id === id)?.name) || id || '?';
  if (section === 'entities') return item?.name ? quote(item.name) : `company ${n}`;
  if (section === 'holdings') return `the holding ${show(nameOf(item?.parent))} → ${show(nameOf(item?.child))}`;
  const one = SECTION[section]?.replace(/s$/, '') ?? section;
  return item?.label ? `the ${one} ${quote(item.label)}` : `${one} ${n}`;
}

const cap = (s) => s[0].toUpperCase() + s.slice(1);

function sentenceFor(e, doc) {
  const path = e.instancePath.split('/').slice(1);
  const field = path.filter((x) => !/^\d+$/.test(x)).pop();
  const at = placeOf(path, doc);
  const the = field && path.length > 1 ? `"${field}" on ${at}` : cap(at);
  const got = `it is ${quote(e.data)}`;
  switch (e.keyword) {
    case 'required': return `${cap(at)} ${path.length ? 'is missing' : 'has no'} "${e.params.missingProperty}"${path.length ? '' : ' section'}.`;
    case 'additionalProperties': return `${cap(at)} has a field called "${e.params.additionalProperty}", which is not recognised. Check the spelling or remove it.`;
    case 'type':
      if (/pct$/.test(field) && typeof e.data === 'string') return `${the} must be a plain number, but ${got}. Write ${parseFloat(e.data) || 75}, without quotes or a % sign.`;
      return `${the} must be ${TYPE[[e.params.type].flat()[0]] ?? e.params.type}, but ${e.data === null ? 'it is empty' : got}.`;
    case 'enum': return `${the} must be one of ${e.params.allowedValues.join(', ')}, but ${got}.`;
    case 'minimum': case 'maximum': return `${the} must be ${e.keyword === 'minimum' ? 'at least' : 'at most'} ${e.params.limit}, but ${got}.`;
    case 'minLength': return `${the} is empty.`;
    case 'maxLength': return `${the} is too long: the limit is ${e.params.limit} characters.`;
    case 'minItems': return field === 'entities' ? 'The chart has no companies yet. Add at least one.' : `${the} needs at least ${e.params.limit} ${e.params.limit === 1 ? 'entry' : 'entries'}.`;
    case 'maxItems': return `The chart has ${e.data.length.toLocaleString('en')} ${SECTION[field] ?? field}; the limit is ${e.params.limit.toLocaleString('en')}.`;
    case 'pattern': return field === 'theme' ? `${the} must be a theme name and version such as house-default@1.0, but ${got}.`
      : `${the} may only use letters, digits, dots, hyphens and underscores, and must start with a letter or digit, but ${got}.`;
    case 'format': return `${the} must be a date such as 2026-06-30, but ${got}.`;
    case 'oneOf': return field === 'density' ? `${the} must be comfortable, compact, dense, or a number from 0 to 1, but ${got}.` : `${the} is not in a form that is recognised.`;
    default: return `${the} ${e.message}.`;
  }
}

/** Validator errors as findings. `subject` is the path of the offending value. */
export function explainSchemaErrors(errors, doc, code = 'schema') {
  const seen = new Set();
  return errors.filter((e) => !/\/(oneOf|anyOf)\/\d/.test(e.schemaPath)).map((e) => ({
    code, severity: 'error', subject: e.instancePath.slice(1) || '(root)', message: sentenceFor(e, doc),
  })).filter((f) => !seen.has(f.message) && seen.add(f.message));
}

export const schemaErrors = (raw) => (validate(raw) ? [] : explainSchemaErrors(validate.errors, raw));

/* ----------------------------------------------------------------- graph -- */

/** One ownership loop among the holdings not in `skip`, as a list of holdings, or null. */
function findLoop(ids, children, skip) {
  const state = new Map();
  const trail = [];
  const visit = (id) => {
    state.set(id, 1);
    for (const h of children.get(id)) {
      if (skip.has(h)) continue;
      if (state.get(h.child) === 1) {
        const from = trail.findIndex((x) => x.parent === h.child);
        return [...(from < 0 ? [] : trail.slice(from)), h];
      }
      if (state.has(h.child)) continue;
      trail.push(h);
      const found = visit(h.child);
      if (found) return found;
      trail.pop();
    }
    state.set(id, 2);
    return null;
  };
  for (const id of ids) {
    const found = state.has(id) ? null : visit(id);
    if (found) return found;
  }
  return null;
}

/**
 * The derived graph. In a loop of cross-holdings the smallest stake is taken as the one
 * that points back up (`back` holds those holdings), so the main line of ownership still
 * runs down the page. `cycle` lists the ids in any loop.
 */
export function buildGraph(raw) {
  const byId = new Map();
  for (const e of raw.entities || []) if (!byId.has(e.id)) byId.set(e.id, e);

  const children = new Map(), parents = new Map();
  for (const id of byId.keys()) { children.set(id, []); parents.set(id, []); }

  const holdings = (raw.holdings || []).map((h, i) => ({ ...h, __i: i, id: `${h.parent}->${h.child}` }));
  for (const h of holdings) {
    if (byId.has(h.parent) && byId.has(h.child)) {
      children.get(h.parent).push(h);
      parents.get(h.child).push(h);
    }
  }

  const back = new Set(), cycle = [];
  const tops = [...byId.keys()].filter((id) => !parents.get(id).length);
  const start = [...tops, ...byId.keys()];
  for (let loop; (loop = findLoop(start, children, back));) {
    cycle.push(...loop.map((h) => h.parent));
    back.add(loop.reduce((least, h) => ((h.pct ?? 100) <= (least.pct ?? 100) ? h : least)));
  }

  // Longest-path rank, so a company always sits below every one of its owners.
  const rank = new Map();
  const depth = (id) => {
    if (rank.has(id)) return rank.get(id);
    let r = 0;
    for (const h of parents.get(id)) {
      if (back.has(h) || byId.get(h.parent).external) continue; // third parties are placed relative to what they own
      r = Math.max(r, depth(h.parent) + 1);
    }
    rank.set(id, r);
    return r;
  };
  for (const id of byId.keys()) depth(id);

  // A third party sits one row above the highest company it owns.
  for (const [id, e] of byId) {
    if (!e.external) continue;
    const kids = children.get(id).filter((h) => !back.has(h));
    rank.set(id, Math.max(0, kids.length ? Math.min(...kids.map((h) => rank.get(h.child))) - 1 : 0));
  }
  for (const [id, e] of byId) if (e.rank_hint !== undefined) rank.set(id, e.rank_hint);

  return { entities: [...byId.values()], byId, children, parents, holdings, rank, cycle, back };
}

/* ------------------------------------------------------------------ lint -- */

/** What a line that is not ownership stands for, in a sentence. */
const LINK_NAME = { loan: 'loan', security: 'grant of security', guarantee: 'guarantee', other: 'link' };
const OTHER_RE = /^other\s+shareholders?$/i;
const list = (xs) => (xs.length < 3 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const some = (xs, n = 6) => (xs.length > n ? `${xs.slice(0, n).join(', ')} and ${xs.length - n} more` : list(xs));

/** Ids of groups whose `parent` leads back to themselves. */
function circularGroups(groups) {
  const parentOf = new Map(groups.map((g) => [g.id, g.parent]));
  return groups.filter((g) => {
    const seen = new Set();
    for (let id = g.parent; id !== undefined && !seen.has(id); id = parentOf.get(id)) {
      if (id === g.id) return true;
      seen.add(id);
    }
    return false;
  }).map((g) => g.id);
}

/** A model the layout can draw even though lint has errors: nesting it cannot follow is dropped. */
export function drawable(raw) {
  const groups = raw.groups || [];
  const known = new Set(groups.map((g) => g.id)), loops = new Set(circularGroups(groups));
  const bad = (g) => g.parent !== undefined && (!known.has(g.parent) || loops.has(g.id));
  if (!groups.some(bad)) return raw;
  return { ...raw, groups: groups.map((g) => { if (!bad(g)) return g; const { parent, ...rest } = g; return rest; }) };
}

export function lintModel(raw, g, opts = {}) {
  const out = [];
  const add = (code, severity, subject, message) => out.push({ code, severity, subject, message });
  const entities = raw.entities || [], holdings = raw.holdings || [], groups = raw.groups || [], overlays = raw.overlays || [];

  const nameCount = new Map();
  for (const e of entities) nameCount.set(e.name, (nameCount.get(e.name) || 0) + 1);
  const nm = (id) => {
    const e = g.byId.get(id);
    if (!e) return `"${id}"`;
    return nameCount.get(e.name) > 1 ? `${e.name} (${id})` : e.name;
  };
  const stake = (h) => (typeof h.pct === 'number' ? `${h.pct}%` : h.label ? `"${h.label}"` : 'no percentage');

  /* ids */
  const seen = new Set();
  for (const e of entities) {
    if (seen.has(e.id)) add('duplicate-id', 'error', e.id, `Two companies share the id "${e.id}" (${list(entities.filter((x) => x.id === e.id).map((x) => x.name))}). Give each its own id, or remove one.`);
    seen.add(e.id);
  }
  for (const [items, what] of [[groups, 'groups'], [overlays, 'perimeters']]) {
    const ids = new Set();
    for (const x of items) {
      if (ids.has(x.id)) add('duplicate-id', 'error', x.id, `Two ${what} share the id "${x.id}". Give each its own id.`);
      else if (what === 'groups' && seen.has(x.id)) add('duplicate-id', 'error', x.id, `The group "${x.label}" has the same id as ${nm(x.id)}. Give the group a different id.`);
      ids.add(x.id);
    }
  }

  /* references to companies that are not there */
  for (const h of holdings) {
    for (const side of ['parent', 'child']) {
      if (g.byId.has(h[side])) continue;
      const other = side === 'parent' ? h.child : h.parent;
      add('unknown-entity-ref', 'error', h[side], side === 'parent'
        ? `${nm(other)} is shown as owned by "${h.parent}", but no company has that id. Add the company or remove the holding.`
        : `${nm(other)} is shown as owning "${h.child}", but no company has that id. Add the company or remove the holding.`);
    }
  }
  for (const [items, what] of [[groups, 'group'], [overlays, 'perimeter']]) {
    for (const x of items) {
      for (const m of x.members || []) {
        if (!g.byId.has(m)) add('unknown-group-member', 'error', m, `The ${what} "${x.label}" includes "${m}", but no company has that id. Remove it from the ${what} or add the company.`);
      }
    }
  }
  for (const x of groups) {
    if (x.parent !== undefined && !groups.some((y) => y.id === x.parent)) {
      add('unknown-group-parent', 'error', x.id, `The group "${x.label}" is placed inside "${x.parent}", but there is no such group. Choose an existing group or clear the setting.`);
    }
  }
  const nested = circularGroups(groups);
  if (nested.length) {
    add('circular-group', 'error', nested[0], `These groups are placed inside each other in a circle: ${list(nested.map((id) => `"${groups.find((x) => x.id === id).label}"`))}. Take one of them out of the other.`);
  }

  /* the same stake twice: neither figure can be trusted, and only one would be drawn */
  const firstOf = new Map(), repeated = new Map();
  for (const h of holdings) {
    const key = `${h.parent}->${h.child}`;
    if (h.parent === h.child) add('self-holding', 'error', key, `${nm(h.parent)} is shown as owning itself. Remove that holding.`);
    if (firstOf.has(key)) repeated.set(key, [...(repeated.get(key) || [firstOf.get(key)]), h]);
    else firstOf.set(key, h);
  }
  for (const [key, hs] of repeated) {
    const pcts = hs.map((h) => h.pct), sum = pcts.reduce((a, b) => a + (b ?? NaN), 0);
    add('duplicate-holding', 'error', key, `${nm(hs[0].parent)} is listed ${hs.length === 2 ? 'twice' : `${hs.length} times`} as an owner of ${nm(hs[0].child)} (${list(hs.map(stake))}). `
      + (sum <= 100 ? `Keep one holding: ${sum}% if these are separate stakes, or the correct figure if not.` : 'Keep the correct one and remove the rest.'));
  }

  const loops = [...new Set(g.cycle)].filter((id) => !firstOf.has(`${id}->${id}`));
  if (loops.length) {
    add('ownership-cycle', 'warn', loops[0], `${some(loops.map(nm))} own shares in each other. That is drawn as it stands; check it is a real cross-holding and not a holding entered the wrong way round.`);
  }

  /* totals. Published percentages are rounded, so a little either way is not a finding. */
  for (const [id, hs] of g.parents) {
    const withPct = hs.filter((h) => typeof h.pct === 'number');
    if (!withPct.length || [...repeated.values()].some((r) => r[0].child === id)) continue;
    const sum = Math.round(withPct.reduce((a, h) => a + h.pct, 0) * 1000) / 1000;
    const slack = Math.min(0.5, 0.05 * withPct.length) + 1e-9;
    if (sum > 100 + slack) {
      add('ownership-sum-over', 'error', id, `The owners of ${nm(id)} add up to ${sum}%: ${some(withPct.map((h) => `${nm(h.parent)} ${h.pct}%`))}.`);
    } else if (sum < 100 - slack && withPct.length === hs.length) {
      const declared = g.byId.get(id).other_holders || hs.some((h) => OTHER_RE.test(g.byId.get(h.parent)?.name || ''));
      if (!declared) add('ownership-sum-under', 'warn', id, `The owners of ${nm(id)} add up to ${sum}%. Who holds the other ${Math.round((100 - sum) * 1000) / 1000}%?`);
    }
  }

  const linked = new Set(holdings.flatMap((h) => [h.parent, h.child]));
  for (const id of g.byId.keys()) {
    if (!linked.has(id)) add('orphan-entity', 'warn', id, `${nm(id)} is not connected to anything. Add its owner or what it owns, or remove it.`);
  }

  /* footnotes */
  const notes = new Set((raw.footnotes || []).map((f) => f.id));
  for (const e of entities) {
    for (const fn of e.footnotes || []) if (!notes.has(fn)) add('dangling-footnote', 'error', e.id, `${nm(e.id)} refers to footnote ${fn}, which does not exist. Write the footnote or remove the reference.`);
  }
  const cited = new Set(entities.flatMap((e) => e.footnotes || []));
  for (const f of raw.footnotes || []) if (!cited.has(f.id)) add('uncited-footnote', 'warn', String(f.id), `Footnote ${f.id} is not attached to any company.`);

  for (const h of holdings) {
    if (typeof h.pct !== 'number' && !h.label && h.parent !== h.child && g.byId.get(h.child)?.kind !== 'branch') add('unlabeled-edge', 'warn', `${h.parent}->${h.child}`, `The holding of ${nm(h.parent)} in ${nm(h.child)} has no percentage.`);
  }

  /* credit roles */
  const perimeters = overlays.filter((o) => /guarant/i.test(o.label || o.id));
  const inside = new Set(perimeters.flatMap((o) => o.members));
  if (perimeters.length) {
    for (const e of entities) {
      if ((e.tags || []).includes('Guarantor') && !inside.has(e.id)) {
        add('guarantor-outside-perimeter', 'warn', e.id, `${nm(e.id)} is marked as a guarantor but is outside the "${perimeters[0].label}" perimeter.`);
      }
    }
  }
  const borrowers = entities.filter((e) => (e.tags || []).includes('Borrower'));
  const noNotes = borrowers.filter((e) => !(e.footnotes || []).length);
  if (borrowers.length > 1 && noNotes.length) {
    add('multiple-borrowers-no-facility-note', 'warn', borrowers.map((e) => e.id).sort().join(','),
      `There are ${borrowers.length} borrowers. Add a footnote to ${some(noNotes.map((e) => nm(e.id)))} saying which facility each one borrows.`);
  }

  /* Hand placement. A nudge from an earlier version still applies, but may no longer suit. */
  const stale = (x) => x.model_hash && opts.hash && x.model_hash !== opts.hash;
  for (const p of raw.pins || []) {
    if (!g.byId.has(p.id)) add('unknown-pin-target', 'error', p.id, `A saved position refers to "${p.id}", which is no longer on the chart. Remove the saved position.`);
    else if (stale(p)) add('stale-pin', 'warn', p.id, `${nm(p.id)} was moved by hand before the chart last changed. Check it still sits where you want it.`);
  }
  for (const r of raw.routes || []) {
    if (!r || typeof r.parent !== 'string') continue;
    const key = `route:${r.parent}${(r.row ?? 0) !== 0 ? `:${r.row}` : ''}`;
    if (!g.byId.has(r.parent)) {
      add('unknown-route-parent', 'error', key, `A moved line refers to "${r.parent}", which is no longer on the chart. Remove the moved line.`);
      continue;
    }
    if (r.bar_shift !== undefined && !Number.isInteger(r.bar_shift)) {
      add('route-off-grid', 'error', key, `The line below ${nm(r.parent)} is moved by ${r.bar_shift} grid steps. Use a whole number.`);
    }
    if (stale(r)) add('stale-route', 'warn', key, `The line below ${nm(r.parent)} was moved by hand before the chart last changed. Check it still looks right.`);
  }
  if (raw.layout_hint && stale(raw.layout_hint)) {
    add('stale-layout-hint', 'warn', 'layout_hint', 'The layout was chosen before the chart last changed. Check it still suits, or go back to the automatic layout.');
  }

  /* Everything accepted but not drawn as written is said out loud. */
  if (raw.diagram?.pct_position === 'box') {
    for (const [id, hs] of [...g.parents].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (hs.length > 1 && hs.some((h) => typeof h.pct === 'number' || h.label)) {
        add('pct-box-fallback', 'warn', id, `${nm(id)} has ${hs.length} owners, so its percentages are shown on the lines and not inside its box.`);
      }
    }
  }
  for (const c of raw.callouts || []) {
    if (!g.byId.has(c.target)) add('unknown-callout-target', 'error', c.target, `The callout "${show(String(c.text))}" points at "${c.target}", which is not on the chart. Point it at a company or remove it.`);
  }
  const CHIP = { Management: 'Mgmt' };
  const ROLES = ['Borrower', 'Issuer', 'Guarantor', 'Non-Guarantor', 'Sponsor', 'Management', 'JV Partner'];
  for (const e of entities) {
    if (!(e.tags || []).length) continue;
    const shown = resolveBadges(e);
    const missing = e.tags.filter((t) => !(ROLES.includes(t) && shown.includes(CHIP[t] ?? t)));
    if (missing.length) {
      add('tag-not-rendered', 'warn', e.id, `${list(missing.map((t) => `"${t}"`))} on ${nm(e.id)} ${missing.length > 1 ? 'are' : 'is'} not shown: `
        + (missing.some((t) => ROLES.includes(t)) ? `a box shows one role, here ${list(shown.map((x) => `"${x}"`))}.` : `the roles that can be shown are ${list(ROLES)}.`));
    }
  }
  if (raw.diagram?.subtitle) {
    add('subtitle-not-rendered', 'warn', 'diagram.subtitle', `The subtitle "${show(raw.diagram.subtitle)}" is not printed. Put it in the title if it matters.`);
  }
  if (raw.diagram?.effective && !g.byId.has(raw.diagram.effective)) {
    add('unknown-effective', 'error', 'diagram.effective', `Effective ownership is asked for from "${raw.diagram.effective}", but no company has that id. Choose another or turn it off.`);
  }
  for (const l of raw.links || []) {
    const gone = [l.from, l.to].find((id) => !g.byId.has(id));
    if (gone) add('unknown-link-end', 'error', gone, `A ${LINK_NAME[l.type]} refers to "${gone}", but no company has that id. Remove it or add the company.`);
    else if (l.from === l.to) add('self-link', 'error', l.from, `A ${LINK_NAME[l.type]} runs from ${nm(l.from)} to itself. Remove it.`);
  }
  const region = raw.diagram?.target?.region;
  if (region && region !== 'content') {
    add('target-region-ignored', 'warn', 'diagram.target.region', `The chart is always placed in the template's chart area, so the region "${region}" has no effect.`);
  }
  for (const h of holdings) {
    const id = `${h.parent}->${h.child}`, who = `The holding of ${nm(h.parent)} in ${nm(h.child)}`;
    if (h.note) add('holding-note-not-rendered', 'warn', id, `${who} has a note, "${show(String(h.note))}", which is not printed. Use a footnote if it should be.`);
    if (h.voting_pct !== undefined && h.voting_pct !== h.pct && !raw.diagram?.dual_pct) {
      add('voting-pct-not-displayed', 'warn', id, `${who} carries ${h.voting_pct}% of the votes, but only the economic stake is shown. Turn on voting percentages to show both.`);
    }
    if (h.label && raw.diagram?.label_policy === 'suppress-100' && h.pct === 100) {
      add('label-override-suppressed', 'warn', id, `${who} has the label "${h.label}", which is hidden because labels on 100% holdings are turned off.`);
    }
  }
  return out;
}

export function severityOf(findings) {
  if (findings.some((f) => f.severity === 'error')) return 'error';
  if (findings.some((f) => f.severity === 'warn')) return 'warn';
  return 'ok';
}
