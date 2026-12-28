// The engine as a library. Every surface (CLI, web server, MCP server) calls these
// functions and nothing else, so no surface can drift from another.
//
// A source is { name, text }, { name, bytes } or, for a model already in memory,
// { name, model }: the caller owns all I/O. Each
// function returns { payload, ...artefacts }. `payload` is the JSON verdict and is
// always present; `payload.ok === false` carries a `code`, a `reason` and usually
// `findings`. Refusals are results, never exceptions.
import { readFileSync } from 'node:fs';
import { loadTheme } from './core/theme.mjs';
import { parseModel, schemaErrors, buildGraph, lintModel, modelHash, severityOf, drawable } from './core/model.mjs';
import { SHEETS, onSheet, sheetName } from './core/sheets.mjs';
import { withEffective } from './core/tree.mjs';
import { align } from './core/align.mjs';
import { fold, suggestFolds } from './core/fold.mjs';
import { computeLayout } from './core/layout.mjs';
import { applyPatch, groupingPatch, PatchError } from './core/patch.mjs';
import { paginate } from './core/paginate.mjs';
import { runAssertions } from './core/assertions.mjs';
import { renderSVG } from './render/svg.mjs';
import { diffModels, diffGeometry } from './render/diff.mjs';
import { detectFormat, importNestedTree } from './import/json.mjs';
import { decodeText, importRegister, importRows, toYAML } from './import/register.mjs';

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const SPREADSHEET = /\.(xlsx|xlsm)$/i;
const DELIMITED = /\.(csv|tsv)$/i;
const LAYOUT_HINT_KEYS = ['row_target', 'box_width', 'rank_gap', 'sib_gap', 'comb_row_gap', 'external_gap', 'model_hash'];

class Refusal extends Error {
  constructor(payload) { super(payload.reason); this.payload = { ok: false, ...payload }; }
}
const refuse = (payload) => { throw new Refusal(payload); };

/** Run `fn`; turn a refusal, or a bug, into a payload. */
async function guard(stage, fn) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Refusal) return { payload: e.payload };
    return { payload: { ok: false, stage, code: 'internal-error',
      reason: `unexpected error during ${stage}: ${e?.message || e}`,
      detail: String(e?.stack || '').split('\n').slice(0, 4) } };
  }
}

const errorsOf = (list) => list.filter((f) => f.severity === 'error');
const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
/** The first problem in full; the rest are in `findings`. */
const headline = (list) => `${list[0].message}${list.length > 1 ? ` (and ${plural(list.length - 1, 'other problem')})` : ''}`;
/** A chart title for a table that has none, from its file name if that says anything. */
function titleFromName(name) {
  const base = String(name ?? '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return !base || /^(pasted|new|untitled|book ?\d*|sheet ?\d*|data|export|download|copy)$/i.test(base) ? undefined : base[0].toUpperCase() + base.slice(1);
}

/** `opts.loadTheme(pin)` lets a host add its own themes; the default is the built-in folder. */
const builtin = new Map();
function builtinTheme(pin) {
  if (!builtin.has(pin)) builtin.set(pin, loadTheme(pin));
  return builtin.get(pin);
}
function themeFor(stage, pin, opts) {
  try { return (opts.loadTheme ?? builtinTheme)(pin); } catch (e) {
    return refuse({ stage, code: 'theme-not-found', reason: `theme "${pin}" cannot be loaded: ${e.message}` });
  }
}

// The bytes win over the text: whoever read the file may have assumed UTF-8.
const textOf = (src) => (src.bytes ? decodeText(src.bytes) : src.text);

/** Any accepted input form to { raw, format, importFindings }. Not yet schema-checked. */
async function read(stage, src, opts = {}) {
  if (src.model) return { raw: src.model, format: 'canonical', importFindings: [] };
  const { name } = src;
  const table = { title: titleFromName(name), ...opts };
  if (SPREADSHEET.test(name) || DELIMITED.test(name)) {
    let res;
    try {
      // Loaded on first use, as is the exporter: most commands need neither.
      if (SPREADSHEET.test(name)) {
        const readable = ({ rows }) => !importRows(rows, table).findings.some((f) => /^register-(empty|no-header|no-parent-column)$/.test(f.code));
        const found = (await import('./import/xlsx.mjs')).xlsxRows(src.bytes, { sheet: opts.sheet, suits: readable });
        res = importRows(found.rows, { ...table, hiddenRows: found.hidden });
        if (res.model && found.others.length) {
          res.findings.unshift({ code: 'register-other-sheets', severity: 'warn', subject: '(file)',
            message: `This is the sheet "${found.sheet}". Nothing was read from ${found.others.map((s) => `"${s}"`).join(', ')}.` });
        }
      } else res = importRegister(textOf(src), table);
    } catch (e) {
      refuse({ stage, code: 'register-unreadable', path: name, reason: `"${name}" could not be read: ${e.message}` });
    }
    const findings = res.findings || [];
    const bad = errorsOf(findings);
    if (!res.model || bad.length) {
      refuse({ stage, code: 'register-invalid', path: name, format: 'register', findings,
        reason: headline(bad) });
    }
    return { raw: res.model, format: 'register', importFindings: findings };
  }

  let doc;
  try {
    doc = parseModel(textOf(src));
  } catch (e) {
    const pos = e.linePos?.[0];
    refuse({ stage, code: 'malformed-model', path: name, line: pos?.line, column: pos?.col,
      reason: `"${name}" is not valid YAML or JSON: ${e.message.split('\n')[0]}` });
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    refuse({ stage, code: 'malformed-model', path: name,
      reason: `"${name}" is not a chart: it needs "diagram", "entities" and "holdings" sections` });
  }
  if (detectFormat(doc) !== 'nested-tree') return { raw: doc, format: 'canonical', importFindings: [] };
  const res = importNestedTree(doc);
  const findings = res.findings || [];
  const bad = errorsOf(findings);
  if (!res.model || bad.length) {
    refuse({ stage, code: 'nested-tree-invalid', path: name, format: 'nested-tree', findings,
      reason: headline(bad) });
  }
  return { raw: res.model, format: 'nested-tree', importFindings: findings };
}

async function load(stage, src, opts = {}) {
  const { raw, format, importFindings } = await read(stage, src, opts);
  const invalid = schemaErrors(raw);
  if (invalid.length) {
    refuse({ stage: 'schema', code: 'schema-invalid', path: src.name, findings: invalid,
      reason: headline(invalid) });
  }
  const theme = themeFor(stage, raw.diagram?.theme, opts);
  const hash = modelHash(raw);
  return { raw, format, theme, hash, findings: [...importFindings, ...problemsIn(raw, hash)] };
}

/** Everything wrong with a model that can be said without drawing it. */
const problemsIn = (raw, hash) => [...lintModel(raw, buildGraph(raw), { hash }), ...fold(drawable(raw)).findings];
/** What is drawn for a model: groups that stand for several companies as one box each. */
export const asDrawn = (raw) => fold(withEffective(drawable(raw))).model;
/** The same with nothing grouped, as a split chart shows it. */
export const everyCompany = (raw) => { const { collapse, ...open } = raw; return asDrawn(open); };

function checkHint(hint) {
  if (hint === undefined || hint === null) return undefined;
  if (typeof hint !== 'object' || Array.isArray(hint)) {
    refuse({ stage: 'geometry', code: 'malformed-layout-hint', reason: 'the layout hint must be a mapping of layout_hint fields' });
  }
  const unknown = Object.keys(hint).filter((k) => !LAYOUT_HINT_KEYS.includes(k));
  if (unknown.length) {
    refuse({ stage: 'geometry', code: 'malformed-layout-hint',
      reason: `unknown layout hint ${unknown.join(', ')} (expected ${LAYOUT_HINT_KEYS.join(', ')})` });
  }
  return hint;
}

/** Text that would print too small, reported once for every box and label it affects. */
const TOO_SMALL = /^(R5\.1|page-split-proposal)/;

/**
 * Lay out one model and check the drawing. A chart with more on it than a slide can hold
 * fails the same way on every box, so those findings become one, with the originals in
 * its `details`.
 */
async function draw(raw, theme, hash, opts = {}) {
  const model = asDrawn(raw), sheet = opts.page ?? raw.diagram?.page ?? 'slide';
  const geometry = await computeLayout(model, onSheet(theme, sheet), { modelHash: hash, engineVersion: VERSION, layoutHint: opts.layoutHint });
  let findings = geometry.diagnostics.findings || [];
  let assertions = runAssertions(geometry, theme, model);
  const details = [...findings, ...assertions].filter((f) => TOO_SMALL.test(f.code));
  if (errorsOf(details).length) {
    const n = raw.entities.length, size = geometry.diagnostics.compaction?.rendered_font_floor;
    findings = [...findings.filter((f) => !TOO_SMALL.test(f.code)), { code: 'too-dense', severity: 'error', subject: '(chart)', details,
      message: `${n >= SPLIT_FROM ? `With ${n} companies this chart is` : 'This chart is'} too full for ${sheetName(sheet)}: names would print ${size ? `at about ${Math.max(1, Math.round(size))}pt, ` : ''}too small to read. `
        + (n >= SPLIT_FROM ? 'Choose a larger page, group some companies, or split it.' : 'Shorten long names, or remove companies that do not need to be shown.') }];
    assertions = assertions.filter((f) => !TOO_SMALL.test(f.code));
  }
  return { geometry, findings, assertions };
}

/** Fewest companies worth spreading over more than one slide. */
const SPLIT_FROM = 8;
function splitOffer(raw, findings) {
  if (raw.entities.length < SPLIT_FROM || !findings.some((f) => f.code === 'too-dense')) return undefined;
  return { available: true, reason: `This group has ${raw.entities.length} companies, which is too many for one readable slide.` };
}

async function layOut(stage, src, opts = {}) {
  const loaded = await load(stage, src, opts);
  const layoutHint = checkHint(opts.layoutHint);
  let drawn;
  try {
    drawn = await draw(loaded.raw, loaded.theme, loaded.hash, { layoutHint, page: opts.page });
  } catch (e) {
    refuse({ stage, code: 'layout-failed', reason: `"${src.name}" could not be laid out: ${e.message}`,
      detail: String(e.stack || '').split('\n').slice(0, 3) });
  }
  const findings = [...loaded.findings, ...drawn.findings];
  return { ...loaded, geometry: drawn.geometry, findings, assertions: drawn.assertions, split: splitOffer(loaded.raw, findings),
    bad: errorsOf([...findings, ...drawn.assertions]) };
}

/** Lay out as an overview and a page per sub-group. Findings carry the page they are on. */
async function layOutPages(stage, src, opts = {}) {
  const loaded = await load(stage, src, opts);
  loaded.findings = loaded.findings.filter((f) => !/^(note-hidden|link-hidden|details-hidden|nothing-to-group)$/.test(f.code)); // nothing is grouped here
  const page = async (p, i) => {
    const drawn = await draw(p.model, loaded.theme, modelHash(p.model), { page: opts.page });
    const findings = [...p.notes, ...drawn.findings, ...drawn.assertions].map((f) => ({ ...f, page: i + 1 }));
    return { ...p, geometry: drawn.geometry, findings, draft: errorsOf(findings).length > 0 };
  };
  const pages = [];
  try {
    // Someone who splits a chart wants pages that read easily, so small print that would pass
    // on a single slide does not pass here. A page of a few boxes with some other problem
    // would only have it on two pages.
    const fits = async (model) => {
      const d = await draw(model, loaded.theme, undefined, { page: opts.page });
      const all = [...d.findings, ...d.assertions];
      if (all.some((f) => f.code === 'too-dense' || TOO_SMALL.test(f.code))) return false;
      return !errorsOf(all).length || model.entities.length <= SPLIT_FROM;
    };
    for (const p of await paginate(everyCompany(loaded.raw), fits)) pages.push(await page(p, pages.length));
  } catch (e) {
    refuse({ stage, code: 'layout-failed', reason: `"${src.name}" could not be split into pages: ${e.message}`,
      detail: String(e.stack || '').split('\n').slice(0, 3) });
  }
  const findings = [...loaded.findings, ...pages.flatMap((p) => p.findings)];
  return { ...loaded, pages, findings, assertions: [], bad: errorsOf(findings) };
}
const pageList = (pages) => pages.map((p, i) => ({ page: i + 1, title: p.title, companies: p.model.entities.length, ok: !p.draft }));

export const lint = (src, opts) => guard('lint', async () => {
  const { raw, hash, findings, format } = await load('lint', src, opts);
  const bad = errorsOf(findings);
  return { model: raw, payload: { ok: !bad.length, stage: 'lint', code: bad.length ? 'lint-errors' : undefined,
    reason: bad.length ? headline(bad) : undefined,
    model_hash: hash, format, severity: severityOf(findings), findings } };
});

/** Any input form to canonical YAML. */
export const create = (src, opts) => guard('create', async () => {
  const { raw, hash, findings, format } = await load('create', src, opts);
  const bad = errorsOf(findings);
  // What the import had to decide or leave out stays with the chart until someone has read it.
  if (opts?.keepNotes) {
    const ids = new Set((raw.entities || []).map((e) => e.id));
    const notes = findings.filter((f) => /^register-/.test(f.code) && !f.minor).map((f) => ({ target: ids.has(f.subject) ? f.subject : '(file)', author: 'import', text: f.message }));
    if (notes.length) raw.annotations = [...raw.annotations ?? [], ...notes];
  }
  const yaml = toYAML(raw);
  return { model: raw, yaml, payload: { ok: !bad.length, stage: 'create', code: bad.length ? 'lint-errors' : undefined,
    reason: bad.length ? headline(bad) : undefined,
    format, model_hash: hash,
    counts: { entities: (raw.entities || []).length, holdings: (raw.holdings || []).length },
    severity: severityOf(findings), findings } };
});

/** Apply a patch. `yaml` is returned even when the result has lint errors, so the
 * caller decides whether a broken model may be stored. */
export const update = (src, patch, opts) => guard('update', async () => {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) {
    refuse({ stage: 'update', code: 'empty-patch', reason: 'the change is empty, so there is nothing to update' });
  }
  const { raw, hash: before, format } = await load('update', src, opts);
  let patched;
  try { patched = applyPatch(raw, patch); } catch (e) {
    if (e instanceof PatchError) refuse({ stage: 'update', code: 'bad-patch', reason: e.message });
    throw e;
  }
  const { model, notes } = patched;
  const invalid = schemaErrors(model);
  if (invalid.length) {
    refuse({ stage: 'update', code: 'schema-invalid', applied: notes, findings: invalid,
      reason: headline(invalid) });
  }
  const hash = modelHash(model);
  const findings = problemsIn(model, hash);
  const bad = errorsOf(findings);
  return { model, yaml: toYAML(model), payload: { ok: !bad.length, stage: 'update', code: bad.length ? 'lint-errors' : undefined,
    reason: bad.length ? headline(bad) : undefined,
    format, model_hash_before: before, model_hash: hash, applied: notes, change: diffModels(raw, model).summary,
    severity: severityOf(findings), findings } };
});

/**
 * update(), for writing back to where the model came from: old problems may stay, but a
 * change that adds an error is refused, with the new errors in `findings` and `refused` set.
 */
export async function amend(src, patch, opts) {
  const r = await update(src, patch, opts);
  if (!r.yaml) return r;
  const key = (f) => `${f.code}|${f.subject}`, before = new Set(((await lint(src, opts)).payload.findings ?? []).map(key));
  const added = errorsOf(r.payload.findings).filter((f) => !before.has(key(f)));
  if (added.length) return { ...r, refused: true, payload: { ...r.payload, ok: false, code: 'lint-errors', findings: added, reason: `${headline(added)} Nothing was written.` } };
  return { ...r, payload: { ...r.payload, ok: true, code: undefined, reason: undefined } };
}

/** Lay out. The geometry is returned even when assertions fail, so an editor can
 * draw the offending chart with its problems marked on it. */
export const geometry = (src, opts) => guard('geometry', async () => {
  const r = await layOut('geometry', src, opts);
  return { model: r.raw, theme: r.theme, geometry: r.geometry, payload: { ok: !r.bad.length, stage: 'geometry',
    code: r.bad.length ? 'assertions-failed' : undefined,
    reason: r.bad.length ? headline(r.bad) : undefined,
    format: r.format, model_hash: r.hash, compaction: r.geometry.diagnostics.compaction, split: r.split,
    findings: r.findings, assertions: r.assertions } };
});

/** The legibility gate: a chart with errors is refused unless a draft is asked for. */
function gate(stage, r, draft) {
  if (r.bad.length && !draft) {
    refuse({ stage, code: 'gate-failed', findings: r.bad, split: r.split, reason: headline(r.bad) });
  }
  return r.bad.length > 0;
}

export const render = (src, opts = {}) => guard('render', async () => {
  const r = await layOut('render', src, opts);
  const draft = gate('render', r, opts.draft);
  return { model: r.raw, geometry: r.geometry, svg: renderSVG(r.geometry, { draft }), payload: { ok: !draft, stage: 'render',
    draft, format: r.format, model_hash: r.hash, compaction: r.geometry.diagnostics.compaction, split: r.split,
    findings: r.findings, assertions: r.assertions } };
});

/**
 * The chart as an overview page and a page per sub-group: `pages` holds
 * { title, model, geometry, svg } for each. A chart that fits one slide comes back as one
 * page. Pages are returned even when one has a problem; that page is marked as a draft.
 */
export const split = (src, opts = {}) => guard('split', async () => {
  const r = await layOutPages('split', src, opts);
  const lintBad = errorsOf(r.findings.filter((f) => !f.page)).length > 0;
  const pages = r.pages.map(({ title, model, geometry, draft }) => ({ title, model, geometry, svg: renderSVG(geometry, { draft: draft || lintBad }) }));
  return { model: r.raw, pages, payload: { ok: !r.bad.length, stage: 'split', code: r.bad.length ? 'assertions-failed' : undefined,
    reason: r.bad.length ? headline(r.bad) : undefined, format: r.format, model_hash: r.hash, pages: pageList(r.pages),
    findings: r.findings, assertions: r.assertions } };
});

/**
 * A PDF at the size of the chart's sheet, or of `opts.page`: one page, or with `opts.split`
 * one page per page of split(). `undrawable` lists names the bundled font has no letters for.
 */
export const exportPdf = (src, opts = {}) => guard('pdf', async () => {
  const r = await (opts.split ? layOutPages : layOut)('pdf', src, opts);
  const draft = gate('pdf', r, opts.draft);
  const { toPDF } = await import('./export/pdf.mjs');
  const { undrawable } = await import('./render/png.mjs');
  const svgs = (r.pages ?? [r]).map((p) => renderSVG(p.geometry, { draft: r.pages ? p.draft : draft }));
  const blank = [...new Set(svgs.flatMap(undrawable))];
  return { model: r.raw, bytes: toPDF(svgs, { title: r.raw.diagram.title }), payload: { ok: true, stage: 'pdf', draft, pages: r.pages && pageList(r.pages), sheet: opts.page ?? r.raw.diagram.page ?? 'slide',
    format: r.format, model_hash: r.hash, findings: [...r.findings, ...(blank.length ? [{ code: 'letters-missing', severity: 'warn', subject: '(chart)', message: `The PDF cannot show some letters in ${blank.slice(0, 3).join('; ')}. PowerPoint can.` }] : [])], assertions: r.assertions } };
});

// The most companies worth trying on each sheet. test/scale.mjs measures the real figures.
const ROOM = { slide: 80, a4: 90, a3: 170, a2: 340, a1: 640, a0: 1200 };

/**
 * How best to show a chart that is too full: which sheet it fits, what grouping would make it
 * fit a slide or A3, and how many slides it splits into. Every option has been laid out, not
 * guessed, and carries the `patch` that applies it. `recommend` is the id of the best.
 */
export const advise = (src, opts = {}) => guard('advise', async () => {
  const { raw, theme, hash, format } = await load('advise', src, opts);
  const { collapse, ...open } = raw, options = [], companies = raw.entities.length;
  const names = async (model, sheet) => {
    if (asDrawn(model).entities.length > ROOM[sheet]) return null;
    const { geometry, findings } = await draw(model, theme, hash, { page: sheet });
    return findings.some((f) => f.code === 'too-dense') ? null : geometry.diagnostics.compaction.rendered_font_floor;
  };
  const pt = (v) => `${Math.round(v * 2) / 2}pt`;
  const sheet = raw.diagram.page ?? 'slide', now = await names(raw, sheet);
  if (now !== null) return { payload: { ok: true, stage: 'advise', format, model_hash: hash, companies, sheet, fits: true, names_pt: now, options, text: `It fits ${sheetName(sheet)}, with names at ${pt(now)}.` } };
  let fitting = null;
  for (const s of Object.keys(SHEETS)) {
    if (s === sheet) continue;
    const size = await names(raw, s);
    if (size === null) continue;
    fitting = s;
    options.push({ id: `page-${s}`, sheet: s, names_pt: size, text: `Draw it on ${sheetName(s)}, as one page with names at ${pt(size)}`, patch: { diagram: { page: s } } });
    break;
  }
  for (const s of ['slide', 'a3']) {
    let last = Infinity;
    for (const most of [0, 3, 6, 12, 25, 50, 100, 200, 400, 800]) {
      const made = suggestFolds(open, most);
      if (made.boxes === last || made.boxes > ROOM[s]) { last = made.boxes; continue; }
      last = made.boxes;
      const size = made.collapse.length ? await names({ ...open, collapse: made.collapse }, s) : null;
      if (size === null) continue;
      if (!options.some((o) => o.boxes === made.boxes)) {
        options.push({ id: `group-${s}`, sheet: s, names_pt: size, boxes: made.boxes, text: `Group smaller branches so that ${companies} companies become ${made.boxes} boxes on ${s === 'slide' ? 'one slide' : sheetName(s)}`,
          patch: { diagram: { page: s === 'slide' ? null : s }, ...groupingPatch(raw, made.collapse) } });
      }
      break;
    }
  }
  const pages = companies >= SPLIT_FROM ? (await paginate(everyCompany(raw), async (m) => m.entities.length <= 30)).length : 1;
  if (pages > 1) options.push({ id: 'split', pages, text: `Split it over about ${pages} slides: an overview and a slide for each part` });
  // A3 is the largest sheet most offices can print, and a deck of more than twenty is not read.
  const recommend = ['page-slide', 'page-a4', 'page-a3', ...(pages <= 20 ? ['split'] : []), 'group-a3', 'group-slide', 'split', 'page-a2', 'page-a1', 'page-a0'].find((id) => options.some((o) => o.id === id));
  return { payload: { ok: true, stage: 'advise', format, model_hash: hash, companies, sheet, fits: false, smallest_sheet: fitting, options, recommend } };
});

/**
 * Native PowerPoint. With `opts.split`, one slide per page of split(). `opts.template(name)` returns template bytes for the model's
 * target.template (or undefined for the default); `opts.into` is an existing deck to
 * refresh in place.
 */
export const exportDeck = (src, opts = {}) => guard('export', async () => {
  // A deck is made of slides, whatever sheet the chart is set to.
  const r = await (opts.split ? layOutPages : layOut)('export', src, { ...opts, page: 'slide' });
  const draft = gate('export', r, opts.draft);
  const target = r.raw.diagram?.target || {};
  let deck;
  try {
    const { exportPptx } = await import('./export/pptx.mjs');
    deck = exportPptx({ replace: opts.replace, ...(r.pages ? { pages: r.pages.map((p) => p.geometry) } : { geometry: r.geometry }), theme: r.theme, draft, into: opts.into,
      template: opts.into ? undefined : await opts.template?.(target.template),
      layout: target.layout, slide: opts.slide ?? target.slide });
  } catch (e) {
    refuse({ stage: 'export', code: e.code || 'exporter-failed', reason: e.message });
  }
  return { model: r.raw, geometry: r.geometry ?? r.pages[0].geometry, bytes: deck.bytes, payload: { ok: true, stage: 'export', draft, pages: r.pages && pageList(r.pages),
    format: r.format, model_hash: r.hash, exporter: deck.report, findings: r.findings, assertions: r.assertions } };
});

/** What changed between two revisions; with `opts.render`, also drawn as a chart. */
export const diff = (from, to, opts = {}) => guard('diff', async () => {
  // Neither side is schema-checked unless drawn: a diff must work on a draft.
  // A refusal says which of the two it is about.
  const one = (src, side) => read('diff', src, opts).catch((e) => { if (e.payload) e.payload.side = side; throw e; });
  const a = await one(from, 'from'), b = await one(to, 'to');
  // A spreadsheet has ids of its own making, so its companies are matched by name.
  const sheets = [a, b].map((x) => x.format === 'register');
  if (opts.align || sheets.some(Boolean)) {
    for (const [side, x] of [['from', a], ['to', b]]) {
      const invalid = schemaErrors(x.raw);
      if (invalid.length) refuse({ stage: 'diff', code: 'schema-invalid', side, findings: invalid, reason: headline(invalid) });
    }
    [a.raw, b.raw] = align([a.raw, b.raw], sheets);
  }
  const d = diffModels(a.raw, b.raw);
  const base = { ok: true, stage: 'diff', from_format: a.format, to_format: b.format, entities: d.entities,
    holdings: d.holdings, attributes: d.attributes, containers: d.containers, links: d.links, changes: d.changes, table: d.table,
    unchanged: d.unchanged, summary: d.summary };
  if (!opts.render) return { before: a.raw, after: b.raw, payload: base };
  const theme = onSheet(themeFor('diff', opts.theme || b.raw.diagram?.theme, opts), opts.page ?? b.raw.diagram?.page ?? 'slide');
  let dg;
  try {
    dg = await diffGeometry(a.raw, b.raw, theme, { engineVersion: VERSION, title: opts.title });
  } catch (e) {
    refuse({ ...base, ok: false, stage: 'diff-render', code: 'layout-failed', reason: `the comparison could not be laid out: ${e.message}` });
  }
  const assertions = runAssertions(dg.geometry, theme, dg.model);
  const findings = [...dg.findings, ...(dg.geometry.diagnostics.findings || []), ...assertions];
  const bad = errorsOf(findings);
  if (bad.length && !opts.draft) {
    refuse({ ...base, ok: false, stage: 'diff-render', code: 'gate-failed', findings: bad,
      reason: headline(bad) });
  }
  const draft = bad.length > 0;
  return { before: a.raw, after: b.raw, geometry: dg.geometry, svg: renderSVG(dg.geometry, { draft }), payload: { ...base, stage: 'diff-render', draft,
    theme: dg.geometry.manifest.theme, status: [...dg.status].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([id, status]) => ({ id, status })),
    compaction: dg.geometry.diagnostics.compaction,
    counts: { nodes: dg.geometry.nodes.length, labels: dg.geometry.labels.length },
    severity: severityOf(findings), findings, assertions } };
});
