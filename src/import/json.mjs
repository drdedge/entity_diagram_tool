// JSON import surfaces (FR-27, rubric R18.2-R18.4).
//
// Two paths in, one model out:
//
//   FR-27a  canonical JSON — the existing model, expressed as JSON instead of
//           YAML. 1:1, key for key. Validated by the SAME compiled JSON Schema
//           the YAML path uses (schemaErrors() over schemas/model.schema.json),
//           so the two authoring surfaces cannot drift. schemas/model.json.schema.json
//           is a $ref wrapper published for tooling, not a second copy.
//
//   FR-27b  nested-tree JSON — the structure IS the tree. Converted here to the
//           canonical model. Documented by schemas/nested-tree.schema.json; the
//           four rules that make the conversion deterministic (identity, order,
//           what a tree cannot say, membership does not inherit) are stated there
//           and implemented here, in that order.
//
// Nothing in this file lints or lays out: it parses, validates, converts, and
// reports. The caller (CLI, harness, MCP) runs buildGraph/lintModel on the model
// it gets back exactly as it would for a YAML model. Wiring, for whoever takes
// the CLI:
//
//     import { loadJSON } from './import/json.mjs';
//     const r = /\.json$/i.test(path) ? loadJSON(path)             // ok, model, findings
//                                     : { ok: true, model: loadModel(path), findings: [] };
//     if (!r.ok) die({ ok: false, stage: 'import', format: r.format, findings: r.findings });
//     // from here r.model is a canonical model: hash it, lint it, lay it out.
//
// `findings` use the same { code, severity, subject, message } shape as
// schemaErrors/lintModel, so they merge straight into an existing findings list;
// import findings are additive to, not a replacement for, the model lints.
//
// Refusals. A tree gives every entity one parent. `other_owners` buys back the
// common multi-parent cases (JV partner, co-investor, management strip) as leaf
// declarations. Everything else — an entity appearing in two subtrees, circular
// ownership, a cross-holding, two same-named nodes with no ids, a co-owner with
// its own subtree — is reported at ERROR severity naming the entities involved
// (R18.4). It is never silently dropped and never silently merged. The one thing
// that IS merged is a leaf co-owner declared on two nodes (one management strip
// over two silos, one partner in two JVs): that is an entity owning into two
// places, not owned from two places, and it is only merged when every entity
// field of the repeated declarations agrees exactly. See rule 3a in the schema.

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { schemaErrors, canonical } from '../core/model.mjs';

const url = (p) => new URL(p, import.meta.url);
const MODEL_SCHEMA = JSON.parse(readFileSync(url('../../schemas/model.schema.json'), 'utf8'));
const NESTED_SCHEMA = JSON.parse(readFileSync(url('../../schemas/nested-tree.schema.json'), 'utf8'));
const WRAPPER_SCHEMA = JSON.parse(readFileSync(url('../../schemas/model.json.schema.json'), 'utf8'));

const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addSchema(MODEL_SCHEMA); // registered under its $id so the nested schema's $refs resolve
const validateNested = ajv.compile(NESTED_SCHEMA);
const validateWrapper = ajv.compile(WRAPPER_SCHEMA);

/* ------------------------------------------------------------------ *
 * Rule 1 — identity: deterministic ids derived from names             *
 * ------------------------------------------------------------------ */

/** Latin letters with no NFKD decomposition, folded by hand. */
const FOLD = {
  ł: 'l', Ł: 'l', ø: 'o', Ø: 'o', đ: 'd', Đ: 'd', ð: 'd', Ð: 'd', þ: 'th', Þ: 'th',
  ß: 'ss', æ: 'ae', Æ: 'ae', œ: 'oe', Œ: 'oe', ı: 'i', ħ: 'h', Ħ: 'h', ŧ: 't', Ŧ: 't',
  ŋ: 'n', Ŋ: 'n', ĸ: 'k', ŀ: 'l', Ŀ: 'l', ſ: 's',
};
export const ID_MAX_LEN = 48;

/**
 * The documented id-derivation rule. Stable (a pure function of the name),
 * collision-safe (callers disambiguate with a -2/-3 suffix in document order),
 * and always matching the model schema's id pattern.
 */
export const ID_RULE = [
  'NFKD-normalise the name and drop combining marks (à -> a, Ş -> S);',
  'fold the undecomposable Latin letters (ł -> l, ø -> o, ß -> ss, æ -> ae, ...);',
  'lowercase; replace every run of characters outside [a-z0-9] with "-";',
  `trim leading/trailing "-"; cap at ${ID_MAX_LEN} characters, cutting a trailing "-";`,
  'fall back to "entity" if nothing survives;',
  'explicit ids anywhere in the document are reserved first, and a slug that would',
  'collide with an already-taken id takes "-2", "-3", ... in document walk order.',
].join(' ');

export function deriveId(name) {
  let s = String(name ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  s = s.replace(/[^\x00-\x7F]/gu, (ch) => FOLD[ch] ?? ch);
  s = s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (s.length > ID_MAX_LEN) s = s.slice(0, ID_MAX_LEN).replace(/-+$/, '');
  return s || 'entity';
}

/* ------------------------------------------------------------------ *
 * Shared helpers                                                      *
 * ------------------------------------------------------------------ */

const ENTITY_FIELDS = ['id', 'name', 'short', 'jurisdiction', 'tags', 'kind', 'external',
  'footnotes', 'other_holders', 'wide', 'rank_hint'];
const EDGE_FIELDS = ['pct', 'voting_pct', 'style', 'label', 'note'];
const DOC_PASSTHROUGH = ['footnotes', 'collapse', 'callouts', 'annotations', 'pins'];
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const asArray = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const finding = (code, severity, subject, message) => ({ code, severity, subject, message });
const hasError = (findings) => findings.some((f) => f.severity === 'error');

/** Pick only the keys that are actually present, in schema order — a default we
 *  invent would change the model hash and would be a lie about what was authored. */
function pick(src, fields) {
  const out = {};
  for (const k of fields) if (src[k] !== undefined) out[k] = src[k];
  return out;
}

/** Order-insensitive model digest. modelHash() (src/core/model.mjs) is the bar for
 *  R18.2/R18.3 and is deliberately order-SENSITIVE, because array order is the
 *  analyst's declared sibling intent. This weaker digest exists only to answer
 *  "same model, possibly declared in a different order?" — used by the
 *  model -> nested -> model round-trip, where declaration order can legitimately
 *  be rewritten into walk order. Never use it as a substitute for modelHash. */
export function orderInsensitiveHash(model) {
  const { annotations, pins, ...rest } = model || {};
  const norm = (v) => {
    if (Array.isArray(v)) return v.map(norm).sort((a, b) => (canonical(a) < canonical(b) ? -1 : canonical(a) > canonical(b) ? 1 : 0));
    if (isObj(v)) { const o = {}; for (const k of Object.keys(v).sort()) o[k] = norm(v[k]); return o; }
    return v;
  };
  return 'sha256:' + createHash('sha256').update(canonical(norm(rest))).digest('hex');
}

/* ------------------------------------------------------------------ *
 * Format detection and entry points                                   *
 * ------------------------------------------------------------------ */

/** 'canonical-json' | 'nested-tree' | 'unknown'. */
export function detectFormat(doc) {
  if (!isObj(doc)) return 'unknown';
  if (doc.entities !== undefined || doc.holdings !== undefined) return 'canonical-json';
  if (doc.tree !== undefined || doc.roots !== undefined) return 'nested-tree';
  if (doc.name !== undefined || doc.children !== undefined) return 'nested-tree';
  return 'unknown';
}

function parseText(src) {
  if (typeof src !== 'string') return { doc: src, findings: [] };
  try {
    return { doc: JSON.parse(src), findings: [] };
  } catch (e) {
    return { doc: null, findings: [finding('json-parse', 'error', '(document)', `not valid JSON: ${e.message}`)] };
  }
}

/**
 * FR-27a. Canonical model as JSON, validated by the same compiled schema as the
 * YAML path. Returns { ok, format, model, findings } — model is the parsed
 * document itself, so modelHash(model) equals modelHash of the YAML twin.
 */
export function importCanonicalJSON(src) {
  const { doc, findings: pf } = parseText(src);
  if (pf.length) return { ok: false, format: 'canonical-json', model: null, findings: pf };
  const findings = schemaErrors(doc);
  return { ok: !hasError(findings), format: 'canonical-json', model: doc, findings };
}

/**
 * FR-27b. Nested-tree JSON -> canonical model.
 * Returns { ok, format, model, findings, ids, roots }. `model` is best-effort even
 * when ok is false: a refusal names what the tree cannot express, and the model it
 * returns alongside is the graph the author appears to have meant, so downstream
 * lints agree with the refusal instead of contradicting it.
 */
export function importNestedTree(src) {
  const { doc, findings: pf } = parseText(src);
  if (pf.length) return { ok: false, format: 'nested-tree', model: null, findings: pf, ids: {} };

  const conv = nestedToModel(doc);
  const findings = [...conv.findings];

  // Source-document schema, then the model we produced from it. Both are reported:
  // the first says "your nested document is malformed", the second says "the model
  // it converts to would not be accepted by the engine".
  if (!validateNested(doc)) {
    for (const e of validateNested.errors) {
      findings.push(finding('nested-schema', 'error', (e.instancePath || '/').slice(1) || '(root)',
        `${e.instancePath || '/'} ${e.message}`));
    }
  }
  if (conv.model) {
    for (const f of schemaErrors(conv.model)) {
      findings.push({ ...f, code: 'converted-model-schema', message: `converted model: ${f.message}` });
    }
  }
  return { ok: !hasError(findings), format: 'nested-tree', model: conv.model, findings, ids: conv.ids, roots: conv.rootIds };
}

/** Auto-detecting entry point. opts.format forces a path. */
export function importJSON(src, opts = {}) {
  const { doc, findings: pf } = parseText(src);
  if (pf.length) return { ok: false, format: 'unknown', model: null, findings: pf };
  const fmt = opts.format || detectFormat(doc);
  if (fmt === 'canonical-json') return importCanonicalJSON(doc);
  if (fmt === 'nested-tree') return importNestedTree(doc);
  return {
    ok: false, format: 'unknown', model: null,
    findings: [finding('json-format-unknown', 'error', '(document)',
      'cannot tell which JSON form this is: a canonical model needs "entities"/"holdings", a nested tree needs "tree", "roots" or a root "name"')],
  };
}

export function loadJSON(path, opts = {}) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    return { ok: false, format: 'unknown', model: null, findings: [finding('json-read', 'error', String(path), e.message)] };
  }
  const r = importJSON(text, opts);
  return { ...r, source: String(path) };
}

/** Evidence for R18.2: the published wrapper is a $ref, not a copy. */
export function wrapperIsRefOnly() {
  const keys = Object.keys(WRAPPER_SCHEMA).filter((k) => !['$schema', '$id', 'title', 'description'].includes(k));
  return {
    ok: keys.length === 1 && keys[0] === '$ref' && typeof validateWrapper === 'function',
    keys,
    ref: WRAPPER_SCHEMA.$ref,
    resolves_to: MODEL_SCHEMA.$id,
  };
}

/** Validate a canonical model through the published wrapper schema (proves the
 *  $ref resolves and behaves identically to the direct schema). */
export function validateThroughWrapper(model) {
  if (validateWrapper(model)) return [];
  return validateWrapper.errors.map((e) => finding('wrapper-schema', 'error',
    (e.instancePath || '/').slice(1) || '(root)', `${e.instancePath || '/'} ${e.message}`));
}

/* ------------------------------------------------------------------ *
 * The converter                                                       *
 * ------------------------------------------------------------------ */

/**
 * Nested tree -> canonical model. Pure: no I/O, no clock, no randomness.
 * Returns { model, findings, ids, rootIds }.
 */
export function nestedToModel(doc) {
  const findings = [];
  if (!isObj(doc)) {
    return { model: null, findings: [finding('nested-shape', 'error', '(document)', 'nested-tree document must be a JSON object')], ids: {}, rootIds: [] };
  }

  /* --- roots --------------------------------------------------------- */
  const bare = doc.name !== undefined || doc.children !== undefined;
  const sources = [doc.roots !== undefined && 'roots', doc.tree !== undefined && 'tree', bare && 'name'].filter(Boolean);
  if (sources.length > 1) {
    findings.push(finding('nested-ambiguous-root', 'error', '(document)',
      `the document declares its roots more than one way (${sources.join(', ')}); use exactly one of "tree", "roots", or a bare root node`));
  }
  // In the bare form the document IS the root node, so the document-level keys
  // have to be split off it. `footnotes` is the one genuinely ambiguous key —
  // an entity cites footnotes by integer, the document defines them as objects —
  // so it is resolved by item type, and that is the documented rule.
  const rootFootnotesAreCitations = bare && Array.isArray(doc.footnotes)
    && doc.footnotes.length > 0 && doc.footnotes.every((x) => typeof x === 'number');
  const docKeys = new Set(['diagram', 'tree', 'roots', 'groups', 'overlays', ...DOC_PASSTHROUGH]);
  let roots = [];
  if (doc.roots !== undefined) roots = asArray(doc.roots);
  else if (doc.tree !== undefined) roots = asArray(doc.tree);
  else if (bare) {
    const rootNode = {};
    for (const k of Object.keys(doc)) if (!docKeys.has(k)) rootNode[k] = doc[k];
    if (rootFootnotesAreCitations) rootNode.footnotes = doc.footnotes;
    roots = [rootNode];
  }
  roots = roots.filter((r) => isObj(r));
  if (!roots.length) {
    findings.push(finding('nested-no-root', 'error', '(document)',
      'no root node found: expected "tree" (object or array), "roots" (array), or a bare root node with a "name"'));
    return { model: null, findings, ids: {}, rootIds: [] };
  }

  /* --- pass 1: reserve explicit ids, catch ambiguous names ----------- */
  const used = new Set();
  const nameOcc = new Map(); // name -> [{ path, hasId, id, kind, sig }]
  const sig = (n) => canonical(pick(n, ENTITY_FIELDS.filter((f) => f !== 'id')));
  const visitAll = (n, path, kind) => {
    if (!isObj(n)) return;
    const here = [...path, n.name ?? '(unnamed)'];
    if (n.id !== undefined) {
      if (typeof n.id !== 'string' || !ID_PATTERN.test(n.id)) {
        findings.push(finding('nested-bad-id', 'error', String(n.id),
          `"${here.join(' > ')}" declares id ${JSON.stringify(n.id)}, which is not a legal entity id (${ID_PATTERN})`));
      } else used.add(n.id);
    }
    if (typeof n.name === 'string') {
      if (!nameOcc.has(n.name)) nameOcc.set(n.name, []);
      nameOcc.get(n.name).push({ path: here.join(' > '), hasId: n.id !== undefined, id: n.id, kind, sig: sig(n) });
    }
    for (const co of asArray(n.other_owners)) visitAll(co, here, 'co-owner');
    for (const c of asArray(n.children)) visitAll(c, here, 'node');
  };
  for (const r of roots) visitAll(r, [], 'node');

  // An entity that OWNS into two places is not the refused case — the refused case
  // is an entity OWNED from two places, which is what breaks a tree. A leaf
  // co-owner has no subtree to duplicate, so the same JV partner in two JVs, or one
  // management strip across two silos, is representable and is merged into a single
  // entity with two holdings. The merge only happens where there is nothing to
  // guess: every occurrence is a co-owner, every entity field agrees exactly, and
  // the explicit ids are either all absent or all the same. Anything less agreeing
  // falls through to the refusal below.
  const sharedCoOwners = new Set();
  for (const [name, occ] of nameOcc) {
    if (occ.length < 2) continue;
    const allCo = occ.every((o) => o.kind === 'co-owner');
    const oneSig = new Set(occ.map((o) => o.sig)).size === 1;
    const idsAgree = occ.every((o) => !o.hasId) || new Set(occ.map((o) => o.id)).size === 1;
    if (allCo && oneSig && idsAgree) sharedCoOwners.add(name);
  }

  for (const [name, occ] of nameOcc) {
    if (occ.length < 2 || occ.every((o) => o.hasId) || sharedCoOwners.has(name)) continue;
    findings.push(finding('nested-duplicate-name', 'error', name,
      `"${name}" appears ${occ.length} times in the tree (${occ.map((o) => `at ${o.path}`).join('; ')}) and at least one occurrence carries no explicit id, `
      + 'so the importer cannot tell whether these are one entity owned from two places (which a tree cannot express — use canonical JSON) '
      + 'or two different entities that happen to share a name (give both an explicit id). Imported as separate entities pending that decision.'));
  }

  /* --- pass 2: the single depth-first walk (rule 2) ------------------- */
  const entities = [];
  const holdings = [];
  const ids = {};                      // "path > of > names" -> id
  const occById = new Map();           // id -> [{ path, kind }]
  const emitted = new Set();
  const groupMembers = new Map();      // gid -> [ids]
  const overlayMembers = new Map();
  const idOfObj = new Map();
  const sharedCoOwnerId = new Map();   // name -> the one id every occurrence shares

  const assignId = (n) => {
    if (typeof n.id === 'string' && ID_PATTERN.test(n.id)) return n.id;
    const base = deriveId(n.name);
    if (!used.has(base)) { used.add(base); return base; }
    for (let k = 2; ; k++) {
      const cand = `${base}-${k}`;
      if (!used.has(cand)) { used.add(cand); return cand; }
    }
  };

  const joinMembership = (n, id) => {
    for (const gid of asArray(n.group)) {
      if (typeof gid !== 'string') continue;
      if (!groupMembers.has(gid)) groupMembers.set(gid, []);
      const arr = groupMembers.get(gid);
      if (!arr.includes(id)) arr.push(id);
    }
    for (const oid of asArray(n.overlay)) {
      if (typeof oid !== 'string') continue;
      if (!overlayMembers.has(oid)) overlayMembers.set(oid, []);
      const arr = overlayMembers.get(oid);
      if (!arr.includes(id)) arr.push(id);
    }
  };

  const emitEntity = (n, id, pathStr, kind) => {
    if (!occById.has(id)) occById.set(id, []);
    occById.get(id).push({ path: pathStr, kind });
    if (!emitted.has(id)) {
      emitted.add(id);
      entities.push({ ...pick(n, ENTITY_FIELDS), id });
    }
    joinMembership(n, id);
  };

  const emitHolding = (parentId, childId, src) => {
    holdings.push({ parent: parentId, child: childId, ...pick(src, EDGE_FIELDS) });
  };

  const walk = (n, parentId, path) => {
    const pathStr = [...path, n.name ?? '(unnamed)'].join(' > ');
    const id = idOfObj.get(n) ?? assignId(n);
    idOfObj.set(n, id);
    ids[pathStr] = id;

    emitEntity(n, id, pathStr, parentId ? 'node' : 'root');
    if (parentId) emitHolding(parentId, id, n);
    else {
      const stray = EDGE_FIELDS.filter((k) => n[k] !== undefined);
      if (stray.length) {
        findings.push(finding('nested-root-holding-fields', 'warn', id,
          `root "${n.name}" carries holding field(s) ${stray.join(', ')} but has no parent to be held by; ignored — declare its owners with "other_owners" if it has any`));
      }
    }

    for (const co of asArray(n.other_owners)) {
      if (!isObj(co)) continue;
      const coPath = [...path, n.name ?? '(unnamed)', `[co-owner] ${co.name ?? '(unnamed)'}`].join(' > ');
      const subtree = ['children', 'other_owners'].filter((k) => co[k] !== undefined);
      if (subtree.length) {
        findings.push(finding('nested-coowner-subtree', 'error', co.name ?? '(unnamed)',
          `co-owner "${co.name}" of "${n.name}" declares ${subtree.join(' and ')}; the nested form has no way to place a co-owner's own subtree `
          + '(it would be a second tree hanging off a leaf). Declare it as its own root and express the shared holding in canonical JSON, or flatten it to a leaf co-owner.'));
      }
      const coId = idOfObj.get(co)
        ?? (sharedCoOwners.has(co.name) ? sharedCoOwnerId.get(co.name) : undefined)
        ?? assignId(co);
      if (sharedCoOwners.has(co.name)) sharedCoOwnerId.set(co.name, coId);
      idOfObj.set(co, coId);
      ids[coPath] = coId;
      emitEntity(co, coId, coPath, 'co-owner');
      emitHolding(coId, id, co);
    }

    for (const c of asArray(n.children)) {
      if (isObj(c)) walk(c, id, [...path, n.name ?? '(unnamed)']);
    }
  };

  for (const r of roots) walk(r, null, []);

  /* --- rule 3: what the tree cannot say ------------------------------ */
  const nameOf = new Map(entities.map((e) => [e.id, e.name || e.id]));
  const cycles = findCycles(holdings);
  const inCycle = new Set(cycles.flat());
  for (const chain of cycles) {
    findings.push(finding('nested-cycle', 'error', chain[0],
      `circular ownership, which no tree can express: ${chain.concat(chain[0]).map((x) => `"${nameOf.get(x) ?? x}"`).join(' owns ')}. `
      + `Cross-holdings and rings are graphs — express them in canonical JSON (entities + holdings) instead. Entities involved: ${chain.map((x) => nameOf.get(x) ?? x).join(', ')}.`));
  }
  for (const [id, occ] of occById) {
    if (occ.length < 2 || inCycle.has(id)) continue;
    if (occ.every((o) => o.kind === 'co-owner') && sharedCoOwners.has(nameOf.get(id))) continue; // merged, see above
    findings.push(finding('nested-duplicate-node', 'error', id,
      `"${nameOf.get(id) ?? id}" appears ${occ.length} times in the tree (${occ.map((o) => `${o.kind} at ${o.path}`).join('; ')}). `
      + 'A tree gives an entity one parent; an entity owned from two different subtrees is not representable — the second occurrence\'s attributes and subtree are ambiguous. '
      + 'Use "other_owners" if the extra owner is a leaf (JV partner, co-investor, management), otherwise express it in canonical JSON.'));
  }

  /* --- groups, overlays, diagram, assembly --------------------------- */
  const groups = [];
  const declaredGroups = new Set();
  for (const gd of asArray(doc.groups)) {
    if (!isObj(gd) || typeof gd.id !== 'string') continue;
    declaredGroups.add(gd.id);
    const members = [];
    for (const m of asArray(gd.members)) if (!members.includes(m)) members.push(m);
    for (const m of groupMembers.get(gd.id) || []) if (!members.includes(m)) members.push(m);
    if (!members.length) {
      findings.push(finding('nested-empty-group', 'error', gd.id,
        `group "${gd.id}" (${gd.label}) has no members: list them in "members" or tag nodes with "group": "${gd.id}"`));
    }
    groups.push({ ...pick(gd, ['id', 'label']), members, ...pick(gd, ['parent', 'device', 'side']) });
  }
  for (const gid of groupMembers.keys()) {
    if (!declaredGroups.has(gid)) {
      findings.push(finding('nested-unknown-group', 'error', gid,
        `node(s) ${(groupMembers.get(gid) || []).map((i) => `"${nameOf.get(i) ?? i}"`).join(', ')} join group "${gid}", which is not declared in the document-level "groups" array (a group needs a label and, optionally, a parent/device/side)`));
    }
  }

  const overlays = [];
  const declaredOverlays = new Set();
  for (const od of asArray(doc.overlays)) {
    if (!isObj(od) || typeof od.id !== 'string') continue;
    declaredOverlays.add(od.id);
    const members = [];
    for (const m of asArray(od.members)) if (!members.includes(m)) members.push(m);
    for (const m of overlayMembers.get(od.id) || []) if (!members.includes(m)) members.push(m);
    if (!members.length) {
      findings.push(finding('nested-empty-overlay', 'error', od.id,
        `overlay "${od.id}" (${od.label}) has no members: list them in "members" or tag nodes with "overlay": "${od.id}"`));
    }
    overlays.push({ ...pick(od, ['id', 'label']), members, ...pick(od, ['style']) });
  }
  for (const oid of overlayMembers.keys()) {
    if (!declaredOverlays.has(oid)) {
      findings.push(finding('nested-unknown-overlay', 'error', oid,
        `node(s) ${(overlayMembers.get(oid) || []).map((i) => `"${nameOf.get(i) ?? i}"`).join(', ')} join overlay "${oid}", which is not declared in the document-level "overlays" array`));
    }
  }

  let diagram = doc.diagram;
  if (diagram === undefined) {
    diagram = { title: String(roots[0].name ?? 'Untitled structure') };
    findings.push(finding('nested-diagram-defaulted', 'warn', '(diagram)',
      `no "diagram" block alongside the tree root; title defaulted to the first root's name (${JSON.stringify(diagram.title)}) and every other diagram setting left at its default`));
  }

  const model = { diagram, entities, holdings };
  if (groups.length) model.groups = groups;
  if (overlays.length) model.overlays = overlays;
  for (const k of DOC_PASSTHROUGH) {
    if (doc[k] === undefined) continue;
    if (k === 'footnotes' && rootFootnotesAreCitations) continue; // belongs to the root entity
    model[k] = doc[k];
  }

  return { model, findings, ids, rootIds: roots.map((r) => idOfObj.get(r)).filter(Boolean) };
}

/** Every simple ownership cycle, as an array of id-chains, deterministically ordered. */
function findCycles(holdings) {
  const kids = new Map();
  for (const h of holdings) {
    if (!kids.has(h.parent)) kids.set(h.parent, []);
    kids.get(h.parent).push(h.child);
  }
  const seen = new Set();
  const out = [];
  const state = new Map();
  const stack = [];
  const visit = (id) => {
    state.set(id, 1);
    stack.push(id);
    for (const c of kids.get(id) || []) {
      if (state.get(c) === 1) {
        const chain = stack.slice(stack.indexOf(c));
        const key = [...chain].sort().join('|');
        if (!seen.has(key)) { seen.add(key); out.push(chain); }
      } else if (!state.has(c)) visit(c);
    }
    stack.pop();
    state.set(id, 2);
  };
  const starts = [...new Set([...kids.keys(), ...holdings.map((h) => h.child)])].sort();
  for (const id of starts) if (!state.has(id)) visit(id);
  return out;
}

/* ------------------------------------------------------------------ *
 * The other direction: canonical model -> nested tree                 *
 * ------------------------------------------------------------------ */

/**
 * Canonical model -> nested-tree document, or an explicit refusal.
 *
 * Representable: any forest, plus multi-parent entities whose extra owners are
 * LEAF owners (one holding, no owners of their own) — those become `other_owners`.
 * Not representable, and refused by name: an entity owned by two parents that
 * both have structure of their own, and any cycle.
 *
 * Deliberately conservative in one direction: the importer will merge a co-owner
 * declared on two nodes (rule 3a), but this exporter still requires a co-owner to
 * hold exactly one stake, because a multi-stake owner can also be forced to be a
 * tree parent, and then it would appear both as a root and as a co-owner — a
 * document the importer would rightly refuse. So a model with one shareholder
 * holding stakes in two entities is refused here by name rather than approximated.
 *
 * Round-tripping through this function preserves every field and every group /
 * overlay membership; it may renumber declaration ORDER into walk order, so
 * compare with orderInsensitiveHash() unless the source was authored in walk
 * order (golden 7 is, deliberately — see goldens/models/g7-nested-tree.json).
 */
export function modelToNestedTree(model) {
  const findings = [];
  if (!isObj(model) || !Array.isArray(model.entities)) {
    return { ok: false, doc: null, findings: [finding('nested-export-shape', 'error', '(model)', 'not a canonical model: "entities" array missing')] };
  }
  const byId = new Map(model.entities.map((e) => [e.id, e]));
  const parents = new Map([...byId.keys()].map((id) => [id, []]));
  const children = new Map([...byId.keys()].map((id) => [id, []]));
  for (const h of model.holdings || []) {
    if (!byId.has(h.parent) || !byId.has(h.child)) continue;
    parents.get(h.child).push(h);
    children.get(h.parent).push(h);
  }
  const cycles = findCycles((model.holdings || []).filter((h) => byId.has(h.parent) && byId.has(h.child)));
  for (const chain of cycles) {
    findings.push(finding('nested-cycle', 'error', chain[0],
      `cannot express this model as a tree: circular ownership ${chain.concat(chain[0]).map((x) => `"${byId.get(x)?.name ?? x}"`).join(' owns ')}`));
  }
  if (cycles.length) return { ok: false, doc: null, findings };

  const isLeafOwner = (id) => (children.get(id) || []).length === 1 && (parents.get(id) || []).length === 0;
  const primary = new Map();  // childId -> holding used as the tree edge
  const extra = new Map();    // childId -> [holdings rendered as other_owners]
  for (const [id, hs] of parents) {
    if (!hs.length) continue;
    if (hs.length === 1) { primary.set(id, hs[0]); continue; }
    const structural = hs.filter((h) => !isLeafOwner(h.parent));
    if (structural.length > 1) {
      findings.push(finding('nested-not-a-forest', 'error', id,
        `"${byId.get(id)?.name ?? id}" is owned from ${structural.length} different subtrees (${structural.map((h) => `"${byId.get(h.parent)?.name ?? h.parent}"`).join(', ')}); `
        + 'a nested tree can only add owners that are leaves ("other_owners"), so this model has no nested-tree expression — keep it in canonical JSON or YAML'));
      continue;
    }
    const p = structural[0] ?? hs[0];
    primary.set(id, p);
    extra.set(id, hs.filter((h) => h !== p));
  }
  if (hasError(findings)) return { ok: false, doc: null, findings };

  const coOwnerIds = new Set([...extra.values()].flat().map((h) => h.parent));
  const node = (id, edge) => {
    const e = byId.get(id);
    const n = { ...pick(e, ENTITY_FIELDS) };
    if (edge) Object.assign(n, pick(edge, EDGE_FIELDS));
    const co = (extra.get(id) || []).map((h) => ({ ...pick(byId.get(h.parent), ENTITY_FIELDS), ...pick(h, EDGE_FIELDS) }));
    if (co.length) n.other_owners = co;
    const kids = (children.get(id) || []).filter((h) => primary.get(h.child) === h).map((h) => node(h.child, h));
    if (kids.length) n.children = kids;
    return n;
  };
  const rootIds = [...byId.keys()].filter((id) => !parents.get(id).length && !coOwnerIds.has(id));
  const doc = {};
  if (model.diagram !== undefined) doc.diagram = model.diagram;
  const trees = rootIds.map((id) => node(id, null));
  if (trees.length === 1) doc.tree = trees[0]; else doc.roots = trees;
  // Groups and overlays are exported at document level with their member lists
  // verbatim, so member ORDER survives the round trip exactly.
  if (model.groups) doc.groups = model.groups.map((g) => pick(g, ['id', 'label', 'members', 'parent', 'device', 'side']));
  if (model.overlays) doc.overlays = model.overlays.map((o) => pick(o, ['id', 'label', 'members', 'style']));
  for (const k of DOC_PASSTHROUGH) if (model[k] !== undefined) doc[k] = model[k];
  return { ok: true, doc, findings };
}
