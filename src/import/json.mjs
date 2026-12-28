// Nested-tree JSON to the canonical model. The structure is the tree: each node carries
// its own fields, the % its parent holds, and its children. The conversion rules are
// written down in schemas/nested-tree.schema.json.
//
// A tree gives every company one parent. `other_owners` adds the common exceptions (a JV
// partner, a co-investor, management) as leaves. Anything else a tree cannot say, such as
// a company in two branches, is reported as an error naming it: never dropped or merged.
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { MODEL_SCHEMA, canonical, explainSchemaErrors, schemaErrors } from '../core/model.mjs';

let compiled;
function nestedValidator() {
  if (!compiled) {
    const ajv = new Ajv({ allErrors: true, strict: false, verbose: true });
    addFormats(ajv);
    ajv.addSchema(MODEL_SCHEMA);
    compiled = ajv.compile(JSON.parse(readFileSync(new URL('../../schemas/nested-tree.schema.json', import.meta.url), 'utf8')));
  }
  return compiled;
}

/** Latin letters that Unicode does not decompose into a base letter and an accent. */
const FOLD = {
  ł: 'l', Ł: 'l', ø: 'o', Ø: 'o', đ: 'd', Đ: 'd', ð: 'd', Ð: 'd', þ: 'th', Þ: 'th',
  ß: 'ss', æ: 'ae', Æ: 'ae', œ: 'oe', Œ: 'oe', ı: 'i', ħ: 'h', Ħ: 'h', ŧ: 't', Ŧ: 't',
  ŋ: 'n', Ŋ: 'n', ĸ: 'k', ŀ: 'l', Ŀ: 'l', ſ: 's',
};
const ID_MAX_LEN = 48;

/** A readable id from a name. Always legal; the caller makes it unique. */
export function deriveId(name) {
  let s = String(name ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  s = s.replace(/[^\x00-\x7F]/gu, (ch) => FOLD[ch] ?? ch);
  s = s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (s.length > ID_MAX_LEN) s = s.slice(0, ID_MAX_LEN).replace(/-+$/, '');
  return s || 'entity';
}

const ENTITY_FIELDS = ['id', 'name', 'short', 'jurisdiction', 'tags', 'kind', 'external',
  'footnotes', 'other_holders', 'wide', 'rank_hint'];
const EDGE_FIELDS = ['pct', 'voting_pct', 'style', 'label', 'note'];
const DOC_PASSTHROUGH = ['footnotes', 'collapse', 'callouts', 'annotations', 'pins'];
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const asArray = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const finding = (code, severity, subject, message) => ({ code, severity, subject, message });
const unnamed = '(unnamed)';

/** Only the keys that are present: an invented default would be a claim nobody made. */
function pick(src, fields) {
  const out = {};
  for (const k of fields) if (src[k] !== undefined) out[k] = src[k];
  return out;
}

/** 'canonical' | 'nested-tree' | 'unknown'. */
export function detectFormat(doc) {
  if (!isObj(doc)) return 'unknown';
  if (doc.entities !== undefined || doc.holdings !== undefined) return 'canonical';
  if (['tree', 'roots', 'name', 'children'].some((k) => doc[k] !== undefined)) return 'nested-tree';
  return 'unknown';
}

/** Returns { model, findings }. When findings has errors the model is the graph the
 * author appears to have meant, for reference only. */
export function importNestedTree(doc) {
  const { model, findings } = nestedToModel(doc);
  const valid = nestedValidator();
  if (!valid(doc)) findings.push(...explainSchemaErrors(valid.errors, doc, 'nested-schema'));
  else if (model) findings.push(...schemaErrors(model).map((f) => ({ ...f, code: 'converted-model-schema' })));
  return { model, findings };
}

function nestedToModel(doc) {
  const findings = [];
  const refuse = (code, subject, message) => findings.push(finding(code, 'error', subject, message));
  if (!isObj(doc)) {
    refuse('nested-shape', '(document)', 'The file must hold a single JSON object.');
    return { model: null, findings };
  }

  /* roots: "tree", "roots", or the document itself is the root node */
  const bare = doc.name !== undefined || doc.children !== undefined;
  const sources = [doc.roots !== undefined && '"roots"', doc.tree !== undefined && '"tree"', bare && 'a top-level "name"'].filter(Boolean);
  if (sources.length > 1) refuse('nested-ambiguous-root', '(document)', `The top of the structure is given in more than one way (${sources.join(', ')}). Keep one.`);
  // In the bare form `footnotes` could be the root's citations or the document's table:
  // citations are numbers, the table is a list of objects.
  const footnotesAreCitations = bare && Array.isArray(doc.footnotes) && doc.footnotes.length > 0
    && doc.footnotes.every((x) => typeof x === 'number');
  const docKeys = new Set(['diagram', 'tree', 'roots', 'groups', 'overlays', ...DOC_PASSTHROUGH]);
  let roots;
  if (doc.roots !== undefined || doc.tree !== undefined) roots = asArray(doc.roots ?? doc.tree);
  else {
    const root = Object.fromEntries(Object.entries(doc).filter(([k]) => !docKeys.has(k)));
    if (footnotesAreCitations) root.footnotes = doc.footnotes;
    roots = bare ? [root] : [];
  }
  roots = roots.filter(isObj);
  if (!roots.length) {
    refuse('nested-no-root', '(document)', 'No company found at the top of the tree. Give the top company a "name", or list the top companies under "roots".');
    return { model: null, findings };
  }

  /* pass 1: reserve explicit ids, and see which names occur more than once */
  const used = new Set();
  const byName = new Map(); // name -> [{ path, id, kind, sig }]
  const sig = (n) => canonical(pick(n, ENTITY_FIELDS.filter((f) => f !== 'id')));
  const visitAll = (n, path, kind) => {
    if (!isObj(n)) return;
    const here = [...path, n.name ?? unnamed];
    if (n.id !== undefined) {
      if (typeof n.id === 'string' && ID_PATTERN.test(n.id)) used.add(n.id);
      else refuse('nested-bad-id', String(n.id), `The id ${JSON.stringify(n.id)} on "${here.join(' > ')}" may only use letters, digits, dots, hyphens and underscores.`);
    }
    if (typeof n.name === 'string') {
      if (!byName.has(n.name)) byName.set(n.name, []);
      byName.get(n.name).push({ path: here.join(' > '), id: n.id, kind, sig: sig(n) });
    }
    for (const co of asArray(n.other_owners)) visitAll(co, here, 'co-owner');
    for (const c of asArray(n.children)) visitAll(c, here, 'node');
  };
  for (const r of roots) visitAll(r, [], 'node');

  // The same partner in two JVs is one company owning into two places, which is fine as
  // long as nothing has to be guessed: always an other owner, and always described alike.
  const shared = new Set();
  for (const [name, occ] of byName) {
    if (occ.length < 2) continue;
    if (occ.every((o) => o.kind === 'co-owner') && new Set(occ.map((o) => o.sig)).size === 1
      && new Set(occ.map((o) => o.id)).size === 1) { shared.add(name); continue; }
    if (occ.every((o) => o.id !== undefined)) continue;
    refuse('nested-duplicate-name', name, `"${name}" appears ${occ.length} times (${occ.map((o) => o.path).join('; ')}), and it is not clear whether that is one company or several. `
      + 'If they are different companies, give each its own "id". If it is one company with several owners, list the extra owners under "other_owners", or use the entities and holdings form.');
  }

  /* pass 2: one depth-first walk emits everything */
  const entities = [], holdings = [];
  const occurrences = new Map(); // id -> [{ path, kind }]
  const members = { group: new Map(), overlay: new Map() };
  const sharedId = new Map();

  const assignId = (n) => {
    if (typeof n.id === 'string' && ID_PATTERN.test(n.id)) return n.id;
    const base = deriveId(n.name);
    let id = base;
    for (let k = 2; used.has(id); k++) id = `${base}-${k}`;
    used.add(id);
    return id;
  };
  const emit = (n, id, path, kind) => {
    if (!occurrences.has(id)) { occurrences.set(id, []); entities.push({ ...pick(n, ENTITY_FIELDS), id }); }
    occurrences.get(id).push({ path, kind });
    for (const field of ['group', 'overlay']) {
      for (const key of asArray(n[field])) {
        if (typeof key !== 'string') continue;
        const ids = members[field].get(key) ?? [];
        if (!ids.includes(id)) ids.push(id);
        members[field].set(key, ids);
      }
    }
  };
  const hold = (parent, child, n) => holdings.push({ parent, child, ...pick(n, EDGE_FIELDS) });

  const walk = (n, parentId, path) => {
    const here = [...path, n.name ?? unnamed];
    const id = assignId(n);
    emit(n, id, here.join(' > '), 'node');
    if (parentId) hold(parentId, id, n);
    else {
      const stray = EDGE_FIELDS.filter((k) => n[k] !== undefined);
      if (stray.length) findings.push(finding('nested-root-holding-fields', 'warn', id, `"${n.name}" is at the top of the tree, so its ${stray.join(', ')} has no owner to belong to and was ignored. List its owners under "other_owners".`));
    }
    for (const co of asArray(n.other_owners)) {
      if (!isObj(co)) continue;
      const subtree = ['children', 'other_owners'].filter((k) => co[k] !== undefined);
      if (subtree.length) refuse('nested-coowner-subtree', co.name ?? unnamed, `"${co.name}" is listed as another owner of "${n.name}", so it cannot have ${subtree.join(' or ')} of its own. Use the entities and holdings form for this structure.`);
      const coId = (shared.has(co.name) && sharedId.get(co.name)) || assignId(co);
      if (shared.has(co.name)) sharedId.set(co.name, coId);
      emit(co, coId, [...here, co.name ?? unnamed].join(' > '), 'co-owner');
      hold(coId, id, co);
    }
    for (const c of asArray(n.children)) if (isObj(c)) walk(c, id, here);
  };
  for (const r of roots) walk(r, null, []);

  const nameOf = new Map(entities.map((e) => [e.id, e.name || e.id]));
  for (const [id, occ] of occurrences) {
    if (occ.length < 2 || shared.has(nameOf.get(id))) continue;
    refuse('nested-duplicate-node', id, `"${nameOf.get(id)}" appears ${occ.length} times in the tree (${occ.map((o) => o.path).join('; ')}). A tree gives each company one place. `
      + 'List extra owners under "other_owners", or use the entities and holdings form.');
  }

  /* groups and perimeters: members listed on the declaration, then those named on nodes */
  const containers = (key, what, field, fields) => {
    const declared = new Set();
    const out = [];
    for (const d of asArray(doc[key])) {
      if (!isObj(d) || typeof d.id !== 'string') continue;
      declared.add(d.id);
      const ids = [...new Set([...asArray(d.members), ...(members[field].get(d.id) ?? [])])];
      if (!ids.length) refuse(`nested-empty-${field}`, d.id, `The ${what} "${d.label ?? d.id}" has no members. List them in "members", or put "${field}": "${d.id}" on the companies in it.`);
      out.push({ ...pick(d, ['id', 'label']), members: ids, ...pick(d, fields) });
    }
    for (const [id, ids] of members[field]) {
      if (!declared.has(id)) refuse(`nested-unknown-${field}`, id, `${ids.map((i) => `"${nameOf.get(i)}"`).join(', ')} ${ids.length > 1 ? 'are' : 'is'} placed in the ${what} "${id}", which is not described. Add it, with a label, to "${key}".`);
    }
    return out;
  };
  const groups = containers('groups', 'group', 'group', ['parent', 'device', 'side']);
  const overlays = containers('overlays', 'perimeter', 'overlay', ['style']);

  let { diagram } = doc;
  if (diagram === undefined) {
    diagram = { title: String(roots[0].name ?? 'Untitled structure') };
    findings.push(finding('nested-diagram-defaulted', 'warn', '(diagram)', `The file has no chart title, so "${diagram.title}" was used.`));
  }
  const model = { diagram, entities, holdings };
  if (groups.length) model.groups = groups;
  if (overlays.length) model.overlays = overlays;
  for (const k of DOC_PASSTHROUGH) {
    if (doc[k] !== undefined && !(k === 'footnotes' && footnotesAreCitations)) model[k] = doc[k];
  }
  return { model, findings };
}
