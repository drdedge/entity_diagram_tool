#!/usr/bin/env node
// structchart CLI (FR-2).
//
// R13.2 contract, and it is a contract: EVERY failure path — a missing file, a
// malformed YAML document, a model that fails the schema, a lint error, a failed
// render gate, an unreadable template, a python3 that is not installed, an exporter
// that dies — writes ONE JSON object to stdout and exits non-zero. A raw Node stack
// trace on stderr is not a verdict; an agent cannot act on it. Nothing here is
// allowed to throw past the dispatcher: the last resort handler turns even a bug in
// this file into `{"ok":false,"code":"internal-error",...}` with exit 1.
//
// Failure payload:
//   { ok:false, stage, code, reason, path?, findings?, detail? }
// Success payload:
//   { ok:true, stage, ... }              (stage-specific fields, documented in docs/cli.md)
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, accessSync, constants } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadModel, parseModel, schemaErrors, buildGraph, lintModel, modelHash, severityOf } from './core/model.mjs';
import { loadTheme } from './core/theme.mjs';
import { computeLayout } from './core/layout.mjs';
import { renderSVG } from './render/svg.mjs';
import { runAssertions } from '../harness/assertions.mjs';
import { detectFormat, importNestedTree } from './import/json.mjs';
import { importRegisterFile, toYAML } from './import/register.mjs';
import { diffModels, diffGeometry } from './render/diff.mjs';

const ENGINE = '1.0.0';
const USAGE = [
  'structchart lint     <model.yaml|model.json|tree.json|register.csv>',
  'structchart geometry <model> [--out out/geometry.json] [--layout-hint \'{"row_target":2}\']',
  'structchart render   <model> [--out out/chart.svg] [--geometry f.json] [--allow-draft]',
  'structchart export   <model> [--out out/chart.pptx] [--template t.potx] [--into deck.pptx] [--slide N]',
  'structchart create   <model|tree.json|register.csv|register.xlsx> [--out model.yaml] [--sheet name]',
  'structchart update   <model> --patch patch.json [--out model.yaml] [--in-place]',
  'structchart diff     --from a.yaml --to b.yaml [--render] [--out out/diff.svg]',
  'structchart theme    extract --template t.potx --id house --version 1.0',
];

const out = (payload) => process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
function die(payload, code = 1) {
  out({ ok: false, ...payload });
  process.exit(code);
}

/** Every filesystem read the CLI does goes through this, so no path can throw. */
function readTextOr(stage, path, what) {
  if (path === undefined || path === null || path === '' || path === true) {
    die({ stage, code: 'missing-argument', reason: `no ${what} given`, usage: USAGE });
  }
  const p = String(path);
  if (!existsSync(p)) die({ stage, code: 'file-not-found', reason: `${what} "${p}" does not exist`, path: p });
  let st;
  try { st = statSync(p); } catch (e) {
    die({ stage, code: 'file-unreadable', reason: `cannot stat ${what} "${p}": ${e.code || e.message}`, path: p });
  }
  if (st.isDirectory()) die({ stage, code: 'file-is-a-directory', reason: `${what} "${p}" is a directory`, path: p });
  try {
    return readFileSync(p, 'utf8');
  } catch (e) {
    die({ stage, code: 'file-unreadable', reason: `cannot read ${what} "${p}": ${e.code || e.message}`, path: p });
  }
  return '';
}

function parseOr(stage, path, text) {
  let doc;
  try {
    doc = parseModel(text);
  } catch (e) {
    // yaml throws YAMLParseError with a line/column; carry them, not a stack.
    const pos = e.linePos?.[0];
    die({
      stage, code: 'malformed-model', path: String(path),
      reason: `"${path}" is not parseable as YAML or JSON: ${e.message.split('\n')[0]}`,
      line: pos?.line, column: pos?.col,
    });
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    die({
      stage, code: 'malformed-model', path: String(path),
      reason: `"${path}" parsed as ${Array.isArray(doc) ? 'an array' : typeof doc}, and a model must be a mapping `
        + `with diagram / entities / holdings keys`,
    });
  }
  return doc;
}

const REGISTER_RE = /\.(csv|tsv|xlsx|xlsm)$/i;

/**
 * FR-27 / R18.3 — every input form the importers support is reachable from the CLI.
 *
 * The nested-tree converter and the register importer both existed and were both
 * verified (R18.1/R18.3), and neither was reachable from the command line, because
 * this went straight to parseModel: handing `structchart render` a nested tree
 * produced `schema-invalid` naming the missing `entities` key, for a document the
 * engine converts exactly. Detection is by CONTENT for JSON/YAML (src/import/json.mjs
 * detectFormat) and by extension for registers, and the format that was used is
 * reported in every payload, so an agent never has to guess which document the tool
 * actually read.
 */
function readModelDoc(stage, path, opts = {}) {
  const what = opts.what || 'model';
  const p = String(path ?? '');
  if (REGISTER_RE.test(p)) {
    readTextOr(stage, path, what);              // existence/readability, one payload
    let res;
    try {
      res = importRegisterFile(p, { sheet: opts.sheet === true ? undefined : opts.sheet });
    } catch (e) {
      die({ stage, code: 'register-unreadable', path: p,
        reason: `register "${p}" could not be imported: ${e.message}` });
    }
    const bad = (res.findings || []).filter((f) => f.severity === 'error');
    if (!res.model || bad.length) {
      die({ stage, code: 'register-invalid', path: p,
        reason: `register "${p}" could not be imported as a model: ${bad.length} error-severity `
          + `finding${bad.length === 1 ? '' : 's'}`,
        format: 'register', findings: res.findings || [] });
    }
    return { raw: res.model, format: 'register', importFindings: res.findings || [] };
  }
  const doc = parseOr(stage, path, readTextOr(stage, path, what));
  if (detectFormat(doc) !== 'nested-tree') return { raw: doc, format: 'canonical', importFindings: [] };
  const res = importNestedTree(doc);
  const bad = (res.findings || []).filter((f) => f.severity === 'error');
  if (!res.model || bad.length) {
    die({ stage, code: 'nested-tree-invalid', path: p,
      reason: `"${p}" is nested-tree JSON (FR-27b) that cannot be converted to a model: `
        + `${bad.length} error-severity finding${bad.length === 1 ? '' : 's'}. Anything the nested `
        + `form cannot express is reported, never dropped (R18.4)`,
      format: 'nested-tree', findings: res.findings || [] });
  }
  return { raw: res.model, format: 'nested-tree', importFindings: res.findings || [] };
}

function loadAll(stage, path, opts = {}) {
  const { raw, format, importFindings } = readModelDoc(stage, path, opts);
  const se = schemaErrors(raw);
  if (se.length) {
    die({ stage: 'schema', code: 'schema-invalid', path: String(path),
      reason: `${se.length} schema violation${se.length > 1 ? 's' : ''} in "${path}"`, findings: se });
  }
  const g = buildGraph(raw);
  const hash = modelHash(raw);
  let theme;
  try {
    theme = loadTheme(raw.diagram?.theme, opts.themeDir);
  } catch (e) {
    die({ stage, code: 'theme-not-found', reason: `theme "${raw.diagram?.theme}" cannot be loaded: ${e.message}` });
  }
  const findings = [...importFindings, ...lintModel(raw, g, { hash })];
  return { raw, g, hash, theme, findings, format };
}

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name, def = undefined) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? def : (args[i + 1] === undefined || args[i + 1].startsWith('--') ? true : args[i + 1]);
};
const model = args[1] && !args[1].startsWith('--') ? args[1] : flag('model');

async function geometryFor(stage, path, opts = {}) {
  const { raw, g, hash, theme, findings, format } = loadAll(stage, path, opts);
  let geo;
  try {
    geo = await computeLayout(raw, theme, { modelHash: hash, engineVersion: ENGINE, layoutHint: opts.layoutHint });
  } catch (e) {
    die({ stage, code: 'layout-failed', reason: `layout threw on "${path}": ${e.message}`,
      detail: String(e.stack || '').split('\n').slice(0, 3) });
  }
  const layoutFindings = geo.diagnostics.findings || [];
  const asserts = runAssertions(geo, theme, raw);
  return { raw, theme, hash, geo, findings: [...findings, ...layoutFindings], asserts, format };
}

function writeOr(stage, dest, text) {
  try {
    mkdirSync(dirname(resolve(dest)), { recursive: true });
    writeFileSync(dest, text);
  } catch (e) {
    die({ stage, code: 'cannot-write-output', reason: `cannot write "${dest}": ${e.code || e.message}`, path: String(dest) });
  }
}

/* ------------------------------------------------------------------ *
 * update — a deterministic structural patch (FR-2 `update`).
 *
 * Upsert by identity, remove by identity, order preserved: the same model plus the
 * same patch is the same bytes, because the whole build rests on that (R11).
 * Declared above the dispatcher on purpose — `await main()` runs at module
 * evaluation time, so anything main() calls must already be initialised.
 * ------------------------------------------------------------------ */
const holdingKey = (h) => `${h.parent}->${h.child}`;
// routes upsert by parent+row, the way holdings upsert by parent+child. In a
// remove_routes list a bare string "bidco" means row 0; "bidco:1" names a row.
const routeIdKey = (r) => `${r.parent}:${r.row ?? 0}`;
const UPSERT = [
  ['entities', 'id'], ['holdings', null], ['groups', 'id'], ['overlays', 'id'],
  ['footnotes', 'id'], ['callouts', 'target'], ['collapse', 'id'], ['pins', 'id'],
  ['routes', routeIdKey],
];
// identity of a list item: a named field, a composite-key function, or the
// holdings parent->child key when neither is given
const keyOf = (idField, x) => (typeof idField === 'function' ? idField(x) : (idField ? x[idField] : holdingKey(x)));
const removalKey = (idField, x) => {
  if (typeof x !== 'string') return keyOf(idField, x);
  // bare route parent means row 0
  if (idField === routeIdKey && !x.includes(':')) return `${x}:0`;
  return x;
};

export function applyPatch(model, patch = {}) {
  const next = JSON.parse(JSON.stringify(model));
  const notes = [];
  if (patch.diagram) {
    const t = { ...(next.diagram?.target || {}), ...(patch.diagram.target || {}) };
    next.diagram = { ...next.diagram, ...patch.diagram };
    // A null means REMOVE, exactly as the list paths treat it — without this,
    // no diagram field could ever be cleared: the null merged in verbatim and
    // the patched model refused itself as schema-invalid, making density and
    // pct_position one-way doors (Critic pass 2, finding 1, 2026-07-30).
    for (const [k, v] of Object.entries(patch.diagram)) if (v === null) delete next.diagram[k];
    for (const [k, v] of Object.entries(patch.diagram.target || {})) if (v === null) delete t[k];
    if (Object.keys(t).length) next.diagram.target = t;
    else delete next.diagram.target;
    notes.push(`diagram: ${Object.keys(patch.diagram).join(', ')}`);
  }
  // layout_hint is a single object, merged like diagram (null on the whole key,
  // or on a field, removes) — without this branch a layout_hint patch would be
  // a silent no-op, which this codebase forbids.
  if (patch.layout_hint !== undefined) {
    if (patch.layout_hint === null) {
      delete next.layout_hint;
      notes.push('layout_hint: removed');
    } else {
      const merged = { ...(next.layout_hint || {}), ...patch.layout_hint };
      for (const [k, v] of Object.entries(patch.layout_hint)) if (v === null) delete merged[k];
      if (Object.keys(merged).length) next.layout_hint = merged; else delete next.layout_hint;
      notes.push(`layout_hint: ${Object.keys(patch.layout_hint).join(', ')}`);
    }
  }
  for (const [key, idField] of UPSERT) {
    const list = patch[key];
    if (!Array.isArray(list) || !list.length) continue;
    next[key] = next[key] || [];
    for (const item of list) {
      const idx = next[key].findIndex((x) => keyOf(idField, x) === keyOf(idField, item));
      if (idx >= 0) {
        const merged = { ...next[key][idx], ...item };
        for (const [k, v] of Object.entries(item)) if (v === null) delete merged[k];
        next[key][idx] = merged;
        notes.push(`${key}: updated ${keyOf(idField, item)}`);
      } else {
        const clean = { ...item };
        for (const [k, v] of Object.entries(item)) if (v === null) delete clean[k];
        next[key].push(clean);
        notes.push(`${key}: added ${keyOf(idField, item)}`);
      }
    }
  }
  for (const [key, idField] of UPSERT) {
    const kill = patch[`remove_${key}`];
    if (!Array.isArray(kill) || !kill.length) continue;
    const ids = kill.map((x) => removalKey(idField, x));
    const before = (next[key] || []).length;
    next[key] = (next[key] || []).filter((x) => !ids.includes(keyOf(idField, x)));
    notes.push(`${key}: removed ${before - next[key].length} of ${ids.length} requested`);
    if (!next[key].length && key !== 'entities' && key !== 'holdings') delete next[key];
  }
  // Removing an entity must not leave dangling holdings or memberships behind.
  if (Array.isArray(patch.remove_entities) && patch.remove_entities.length) {
    const gone = new Set(patch.remove_entities.map((x) => (typeof x === 'string' ? x : x.id)));
    const hBefore = (next.holdings || []).length;
    next.holdings = (next.holdings || []).filter((h) => !gone.has(h.parent) && !gone.has(h.child));
    if (hBefore !== next.holdings.length) notes.push(`holdings: dropped ${hBefore - next.holdings.length} referencing removed entities`);
    for (const key of ['groups', 'overlays', 'collapse']) {
      if (!next[key]) continue;
      next[key] = next[key].map((x) => ({ ...x, members: (x.members || []).filter((m) => !gone.has(m)) }))
        .filter((x) => (x.members || []).length > 0);
      if (!next[key].length) delete next[key];
    }
  }
  return { model: next, notes };
}

/* Guard: nothing in the dispatcher may escape as a stack trace. */
try {
  await main();
} catch (e) {
  die({ stage: cmd || 'cli', code: 'internal-error',
    reason: `unhandled error in "${cmd || '(no command)'}": ${e && e.message ? e.message : String(e)}`,
    detail: String((e && e.stack) || '').split('\n').slice(0, 4) });
}

async function main() {
  switch (cmd) {
    case 'lint': {
      const { hash, findings, format } = loadAll('lint', model, { sheet: flag('sheet') });
      const errs = findings.filter((f) => f.severity === 'error');
      const bad = errs.length > 0;
      // `reason` is part of the payload contract on EVERY failure (docs/cli.md), and
      // these four commands were emitting a code with no reason — a gap no R13.2 case
      // had exercised until one was added for a callout on an unknown target.
      out({ ok: !bad, stage: 'lint', code: bad ? 'lint-errors' : undefined, model_hash: hash,
        reason: bad ? `${errs.length} error-severity lint finding${errs.length > 1 ? 's' : ''} `
          + `in "${model}": ${[...new Set(errs.map((f) => f.code))].join(', ')}` : undefined,
        format, severity: severityOf(findings), findings });
      process.exit(bad ? 1 : 0);
      break;
    }
    case 'create': {
      // FR-1c/FR-27 — any accepted input form to a canonical model. Same importers,
      // same schema and the same lints as every other command; the only new thing is
      // that the canonical YAML comes back so an agent can keep it.
      const { raw, hash, findings, format } = loadAll('create', model, { sheet: flag('sheet') });
      const yamlText = toYAML(raw);
      const dest = flag('out');
      if (dest && dest !== true) writeOr('create', String(dest), yamlText);
      const bad = findings.filter((f) => f.severity === 'error');
      out({ ok: bad.length === 0, stage: 'create', code: bad.length ? 'lint-errors' : undefined,
        reason: bad.length ? `${bad.length} error-severity lint finding${bad.length > 1 ? 's' : ''} `
          + `in the model created from "${model}": ${[...new Set(bad.map((f) => f.code))].join(', ')}` : undefined,
        format, model_hash: hash, out: dest && dest !== true ? String(dest) : undefined,
        yaml: flag('no-yaml', false) ? undefined : yamlText,
        counts: { entities: (raw.entities || []).length, holdings: (raw.holdings || []).length },
        severity: severityOf(findings), findings });
      process.exit(bad.length ? 1 : 0);
      break;
    }
    case 'update': {
      const { raw, hash: before, format } = loadAll('update', model, { sheet: flag('sheet') });
      const pf = flag('patch');
      let patch;
      if (pf === undefined || pf === true) {
        const inline = flag('patch-json');
        if (inline === undefined || inline === true) {
          die({ stage: 'update', code: 'missing-argument',
            reason: 'no patch given: pass --patch patch.json or --patch-json \'{"entities":[…]}\'',
            usage: USAGE });
        }
        try { patch = JSON.parse(String(inline)); } catch (e) {
          die({ stage: 'update', code: 'malformed-patch',
            reason: `--patch-json is not valid JSON: ${e.message}` });
        }
      } else {
        const text = readTextOr('update', pf, 'the --patch document');
        try { patch = parseModel(text); } catch (e) {
          die({ stage: 'update', code: 'malformed-patch', path: String(pf),
            reason: `patch "${pf}" is not parseable as JSON or YAML: ${e.message.split('\n')[0]}` });
        }
      }
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) {
        die({ stage: 'update', code: 'empty-patch',
          reason: 'the patch is empty or is not a mapping, so there is nothing to update' });
      }
      const { model: next, notes } = applyPatch(raw, patch);
      const after = schemaErrors(next);
      if (after.length) {
        die({ stage: 'update', code: 'schema-invalid',
          reason: `the patched model has ${after.length} schema violation${after.length > 1 ? 's' : ''}`,
          applied: notes, findings: after });
      }
      const hash = modelHash(next);
      const findings = lintModel(next, buildGraph(next), { hash });
      const yamlText = toYAML(next);
      const explicitOut = flag('out') && flag('out') !== true ? String(flag('out')) : undefined;
      const dest = explicitOut ?? (flag('in-place', false) ? String(model) : undefined);
      const bad = findings.filter((f) => f.severity === 'error');
      // A patch producing error-severity lint findings must not overwrite the
      // model IN PLACE — the source of truth would silently become a broken
      // model under a refusal payload (found by an editor Builder, 2026-07-30:
      // an ownership-cycle landed on disk beneath a "refused" toast). An
      // explicit --out is a separate inspection artefact and is still written,
      // the way `geometry` writes its document on assertion failure.
      const written = dest && !(bad.length && !explicitOut) ? dest : undefined;
      if (written) writeOr('update', written, yamlText);
      out({ ok: bad.length === 0, stage: 'update', code: bad.length ? 'lint-errors' : undefined,
        reason: bad.length ? `${bad.length} error-severity lint finding${bad.length > 1 ? 's' : ''} `
          + `in the patched model: ${[...new Set(bad.map((f) => f.code))].join(', ')}`
          + (dest && !written ? '; nothing was written in place'
            : written ? `; written to "${written}" for inspection` : '') : undefined,
        format, model_hash_before: before, model_hash: hash, out: written, applied: notes,
        change: diffModels(raw, next).summary,
        yaml: flag('no-yaml', false) ? undefined : yamlText,
        severity: severityOf(findings), findings });
      process.exit(bad.length ? 1 : 0);
      break;
    }
    case 'geometry': {
      // --layout-hint: an EPHEMERAL constraint on the compaction search — the
      // same code path as the model's layout_hint field, nothing written — so
      // an editor can render any Alternatives candidate for a thumbnail.
      const lhArg = flag('layout-hint');
      let layoutHint;
      if (lhArg !== undefined) {
        if (lhArg === true) {
          die({ stage: 'geometry', code: 'malformed-layout-hint',
            reason: '--layout-hint needs a JSON object, e.g. \'{"row_target":2,"box_width":116}\'' });
        }
        try { layoutHint = JSON.parse(String(lhArg)); } catch (e) {
          die({ stage: 'geometry', code: 'malformed-layout-hint',
            reason: `--layout-hint is not valid JSON: ${e.message}` });
        }
        if (!layoutHint || typeof layoutHint !== 'object' || Array.isArray(layoutHint)) {
          die({ stage: 'geometry', code: 'malformed-layout-hint',
            reason: `--layout-hint parsed as ${Array.isArray(layoutHint) ? 'an array' : typeof layoutHint}; it must be a mapping of layout_hint fields` });
        }
        const KEYS = ['row_target', 'box_width', 'rank_gap', 'sib_gap', 'comb_row_gap', 'external_gap', 'model_hash'];
        const unknown = Object.keys(layoutHint).filter((k) => !KEYS.includes(k));
        if (unknown.length) {
          die({ stage: 'geometry', code: 'malformed-layout-hint',
            reason: `unknown layout_hint key${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')} `
              + `(recognised: ${KEYS.join(', ')})` });
        }
      }
      const { geo, findings, asserts, format } = await geometryFor('geometry', model, { sheet: flag('sheet'), layoutHint });
      const dest = String(flag('out', 'out/geometry.json'));
      writeOr('geometry', dest, JSON.stringify(geo, null, 2) + '\n');
      const bad = [...findings, ...asserts].filter((f) => f.severity === 'error');
      out({ ok: bad.length === 0, stage: 'geometry', code: bad.length ? 'assertions-failed' : undefined,
        reason: bad.length ? `${bad.length} error-severity finding${bad.length > 1 ? 's' : ''} in the `
          + `emitted geometry for "${model}": ${[...new Set(bad.map((f) => f.code))].join(', ')}. `
          + `The document is still written to "${dest}" so the violations can be inspected` : undefined,
        out: dest, format, model_hash: geo.manifest.model_hash, compaction: geo.diagnostics.compaction,
        findings, assertions: asserts });
      process.exit(bad.length ? 1 : 0);
      break;
    }
    case 'render': {
      const { geo, findings, asserts, format } = await geometryFor('render', model, { sheet: flag('sheet') });
      const bad = [...findings, ...asserts].filter((f) => f.severity === 'error');
      const dest = String(flag('out', 'out/chart.svg'));
      const draft = bad.length > 0 && !!flag('allow-draft', false);
      if (bad.length && !draft) {
        die({ stage: 'render', code: 'gate-failed',
          reason: `${bad.length} error-severity finding${bad.length > 1 ? 's' : ''} block the render `
            + `(pass --allow-draft to emit a watermarked draft)`,
          findings: bad });
      }
      writeOr('render', dest, renderSVG(geo, { draft }));
      if (flag('geometry')) writeOr('render', String(flag('geometry')), JSON.stringify(geo, null, 2) + '\n');
      out({ ok: !bad.length, stage: 'render', out: dest, draft, format,
        model_hash: geo.manifest.model_hash, compaction: geo.diagnostics.compaction,
        findings, assertions: asserts });
      process.exit(bad.length ? 1 : 0);
      break;
    }
    case 'export': {
      const { geo, raw, findings, asserts, format } = await geometryFor('export', model, { sheet: flag('sheet') });
      const bad = [...findings, ...asserts].filter((f) => f.severity === 'error');
      if (bad.length && !flag('allow-draft', false)) {
        die({ stage: 'export', code: 'gate-failed',
          reason: `${bad.length} error-severity finding${bad.length > 1 ? 's' : ''} block the export (FR-16 gate)`,
          findings: bad });
      }
      // DL-13 callouts used to be refused here with `callouts-not-exportable`, because
      // py/export.py had no callout writer and exporting would have dropped the
      // annotation silently. The writer exists now — box as an autoshape with a text
      // frame, leader as glued straight connectors — and R16.5 measures the ink in both
      // media, so there is nothing left to refuse.
      const dest = String(flag('out', 'out/chart.pptx'));
      const gpath = dest.replace(/\.pptx$/, '.geometry.json');
      writeOr('export', gpath, JSON.stringify(geo, null, 2) + '\n');
      const py = fileURLToPath(new URL('../py/export.py', import.meta.url));
      const argv = [py, '--geometry', gpath, '--out', dest];
      const tpl = flag('template', raw.diagram?.target?.template);
      if (tpl && tpl !== true) {
        const p = String(tpl);
        if (!existsSync(p)) die({ stage: 'export', code: 'template-not-found', path: p,
          reason: `template "${p}" does not exist` });
        // Readable means "openable as a file": a directory, a device node or a mode
        // that denies this uid are all `template-unreadable`, not a python traceback.
        try {
          if (statSync(p).isDirectory()) throw Object.assign(new Error('is a directory'), { code: 'EISDIR' });
          accessSync(p, constants.R_OK);
          readFileSync(p, { flag: 'r' }).subarray(0, 4);
        } catch (e) {
          die({ stage: 'export', code: 'template-unreadable', path: p,
            reason: `template "${p}" cannot be read: ${e.code || e.message}` });
        }
        argv.push('--template', p);
      }
      if (raw.diagram?.target?.layout) argv.push('--layout', String(raw.diagram.target.layout));
      const into = flag('into');
      if (into && into !== true) {
        const p = String(into);
        if (!existsSync(p)) die({ stage: 'export', code: 'deck-not-found', path: p,
          reason: `deck "${p}" does not exist, so there is nothing to refresh in place` });
        argv.push('--into', p);
      }
      // FR-22: the slide index may come from the flag or from the model's own target.
      const slide = flag('slide', raw.diagram?.target?.slide);
      if (slide && slide !== true) argv.push('--slide', String(slide));
      if (bad.length) argv.push('--draft');
      const r = spawnSync('python3', argv, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (r.error) {
        die({ stage: 'export', code: 'exporter-unavailable',
          reason: `cannot run python3: ${r.error.code || r.error.message}`, detail: argv });
      }
      const payload = safeJson(r.stdout);
      if (r.status !== 0 || payload?.ok === false) {
        die({ stage: 'export', code: 'exporter-failed',
          reason: payload?.reason || `py/export.py exited ${r.status}`,
          exit_status: r.status, stderr: tail(r.stderr), stdout: tail(r.stdout) });
      }
      out({ ok: true, stage: 'export', out: dest, geometry: gpath, format,
        model_hash: geo.manifest.model_hash, exporter: payload, findings, assertions: asserts });
      break;
    }
    case 'diff': {
      // Both sides go through the same format detector as every other command, so a
      // register or a nested tree can be diffed against a YAML revision. Neither side
      // is schema-validated on the canonical path: diff must work on a draft that does
      // not lint yet (docs/cli.md).
      const A = readModelDoc('diff', flag('from'), { sheet: flag('sheet'), what: 'the --from model' });
      const B = readModelDoc('diff', flag('to'), { sheet: flag('sheet'), what: 'the --to model' });
      const d = diffModels(A.raw, B.raw);
      const base = {
        ok: true, stage: 'diff', from_format: A.format, to_format: B.format,
        entities: d.entities, holdings: d.holdings, attributes: d.attributes,
        containers: d.containers, changes: d.changes, table: d.table,
        unchanged: d.unchanged, summary: d.summary,
      };
      if (!flag('render', false)) { out(base); break; }
      // FR-26: the same change set, painted. Added highlighted, removed ghosted,
      // percentages badged "72.4% → 68.1%" — one geometry contract, so the diff chart
      // is checked by exactly the assertions every other chart is.
      let theme;
      try {
        theme = loadTheme(flag('theme') && flag('theme') !== true ? String(flag('theme')) : B.raw.diagram?.theme);
      } catch (e) {
        die({ stage: 'diff', code: 'theme-not-found', reason: `theme cannot be loaded: ${e.message}` });
      }
      let dg;
      try {
        dg = await diffGeometry(A.raw, B.raw, theme, { engineVersion: ENGINE,
          title: flag('title') && flag('title') !== true ? String(flag('title')) : undefined });
      } catch (e) {
        die({ ...base, ok: false, stage: 'diff-render', code: 'layout-failed',
          reason: `the diff chart could not be laid out: ${e.message}`,
          detail: String(e.stack || '').split('\n').slice(0, 3) });
      }
      const asserts = runAssertions(dg.geometry, theme, dg.model);
      const findings = [...dg.findings, ...(dg.geometry.diagnostics.findings || []), ...asserts];
      const bad = findings.filter((f) => f.severity === 'error');
      const draft = bad.length > 0 && !!flag('allow-draft', false);
      if (bad.length && !draft) {
        die({ ...base, ok: false, stage: 'diff-render', code: 'gate-failed',
          reason: `${bad.length} error-severity finding${bad.length > 1 ? 's' : ''} block the diff render `
            + `(pass --allow-draft to emit a watermarked draft)`,
          findings: bad });
      }
      const dest = String(flag('out', 'out/diff.svg'));
      writeOr('diff', dest, renderSVG(dg.geometry, { draft }));
      if (flag('geometry') && flag('geometry') !== true) {
        writeOr('diff', String(flag('geometry')), JSON.stringify(dg.geometry, null, 2) + '\n');
      }
      out({ ...base, stage: 'diff-render', out: dest, draft, union_hash: dg.hash,
        theme: dg.geometry.manifest.theme, status: dg.geometry.diagnostics.diff.status,
        compaction: dg.geometry.diagnostics.compaction,
        counts: { nodes: dg.geometry.nodes.length, labels: dg.geometry.labels.length },
        severity: severityOf(findings), findings, assertions: asserts });
      break;
    }
    case 'theme': {
      const sub = args[1];
      if (sub === 'extract') {
        const tplArg = flag('template');
        if (!tplArg || tplArg === true) die({ stage: 'theme-extract', code: 'missing-argument', reason: 'no --template given', usage: USAGE.slice(-1) });
        const tpl = String(tplArg);
        if (!existsSync(tpl)) die({ stage: 'theme-extract', code: 'template-not-found', path: tpl, reason: `template "${tpl}" does not exist` });
        try { accessSync(tpl, constants.R_OK); } catch (e) {
          die({ stage: 'theme-extract', code: 'template-unreadable', path: tpl, reason: `template "${tpl}" cannot be read: ${e.code || e.message}` });
        }
        const r = spawnSync('python3', [fileURLToPath(new URL('../py/theme_extract.py', import.meta.url)),
          '--template', tpl, '--id', String(flag('id', 'house')), '--version', String(flag('version', '1.0')),
          '--out', String(flag('out', 'themes'))], { encoding: 'utf8' });
        if (r.error) die({ stage: 'theme-extract', code: 'exporter-unavailable', reason: `cannot run python3: ${r.error.code}` });
        if (r.status !== 0) die({ stage: 'theme-extract', code: 'extract-failed',
          reason: `py/theme_extract.py exited ${r.status}`, stderr: tail(r.stderr) });
        out(safeJson(r.stdout));
      } else if (sub === 'list') {
        out({ ok: true, stage: 'theme-list', themes: [] });
      } else {
        die({ stage: 'theme', code: 'unknown-subcommand',
          reason: `unknown theme subcommand "${sub ?? ''}"`, usage: USAGE.slice(-1) });
      }
      break;
    }
    default:
      if (!cmd) {
        process.stdout.write(`structchart ${ENGINE}\nUsage:\n  ${USAGE.join('\n  ')}\n`);
        process.exit(0);
      }
      die({ stage: 'cli', code: 'unknown-command', reason: `unknown command "${cmd}"`, usage: USAGE });
  }
}

function tail(s, n = 600) { return String(s || '').slice(-n); }
function safeJson(s) { try { return JSON.parse(s); } catch { return { raw: tail(s) }; } }

