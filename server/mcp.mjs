// The engine as an MCP server over stdio, for AI agents: newline-delimited JSON-RPC 2.0,
// no dependencies. Tools return the engine's own payload. A refused chart is an answer
// with ok: false and its findings, marked isError so the agent cannot take it for success;
// protocol errors are kept for malformed requests.
//
// A drawing comes back as a picture as well as a file, so the agent can look at what it made.
//
// Files are read and written only inside one folder: STRUCTCHART_ROOT, or the current
// directory. Paths are checked after following symbolic links. Charts in the app are
// reached by name, as `app:2026-06-30/Project Falcon.yaml`, through the app's own store.
import { constants, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import * as engine from '../src/engine.mjs';
import { createAssets } from './assets.mjs';
import { config, ROOT as APP } from './config.mjs';
import { StoreError } from './store.mjs';
import { createWorkspaces } from './workspace.mjs';
import { parseModel } from '../src/core/model.mjs';
import { facts, verifyDeck } from '../src/verify.mjs';

// The native form, because on Windows it alone spells out short names such as C:\Users\LONGNA~1.
const ROOT = realpathSync.native(resolve(process.env.STRUCTCHART_ROOT || process.cwd()));
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_FILE = 50 * 1024 * 1024, MAX_LINE = 64 * 1024 * 1024;
const READABLE = ['.yaml', '.yml', '.json', '.csv', '.tsv', '.xlsx', '.xlsm'];
const DECKS = ['.potx', '.pptx'];

const assets = createAssets({ root: APP, dataDir: config.dataDir });

/* ----------------------------------------------------------------- files -- */

class Refused extends Error {
  constructor(code, reason) { super(reason); this.payload = { ok: false, code, reason }; }
}
const inside = (abs) => abs === ROOT || abs.startsWith(ROOT.endsWith(sep) ? ROOT : ROOT + sep);
const shown = (abs) => relative(ROOT, abs).split(sep).join('/');
const outsideError = (path) => new Refused('outside-root', `"${path}" is outside the folder this server may use (${ROOT}); give a path inside it`);

async function readInput(path, allowed = READABLE) {
  if (!allowed.includes(extname(path).toLowerCase())) throw new Refused('unsupported-file', `"${path}" cannot be read here; use one of ${allowed.join(', ')}`);
  let abs;
  try { abs = await realpath(resolve(ROOT, path)); } catch {
    // Say the same whether or not something exists outside the folder.
    throw inside(resolve(ROOT, path)) ? new Refused('file-not-found', `there is no file "${path}" in ${ROOT}`) : outsideError(path);
  }
  if (!inside(abs)) throw outsideError(path);
  const info = await stat(abs);
  if (!info.isFile()) throw new Refused('file-unreadable', `"${path}" is not a file`);
  if (info.size > MAX_FILE) throw new Refused('file-too-large', `"${path}" is larger than ${MAX_FILE / 1024 / 1024} MB`);
  const file = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return await file.readFile(); } finally { await file.close(); }
}

const APP_CHART = /^app:(?:charts\/)?(.+)$/;
const workspace = createWorkspaces(config), store = async () => (await workspace()).store;
const inApp = async (path) => (await store()).read(`charts/${APP_CHART.exec(path)[1]}`);
const appName = (path) => `app:${path.slice('charts/'.length)}`;

async function source(path) {
  if (!APP_CHART.test(path)) return { name: path.split(/[\\/]/).pop(), bytes: await readInput(path) };
  const { file, bytes } = await inApp(path);
  return { name: file, bytes };
}

/** Where an output will go, checked before any work is done. */
async function target(path, allowed) {
  if (!allowed.includes(extname(path).toLowerCase())) throw new Refused('unsupported-output', `cannot write "${path}": the name must end in ${allowed.join(' or ')}`);
  const abs = resolve(ROOT, path);
  if (!inside(abs)) throw outsideError(path);
  // The folder may not exist yet, so check the nearest one that does.
  let folder = dirname(abs);
  for (;;) {
    try {
      if (!inside(await realpath(folder))) throw outsideError(path);
      break;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      folder = dirname(folder);
    }
  }
  const existing = await lstat(abs).catch(() => null);
  if (existing && !existing.isFile()) throw new Refused('cannot-write-output', `"${path}" exists and is not an ordinary file`);
  return abs;
}

async function write(abs, data) {
  await mkdir(dirname(abs), { recursive: true });
  if (!inside(await realpath(dirname(abs)))) throw outsideError(abs);
  const file = await open(abs, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
  try { await file.writeFile(data); } finally { await file.close(); }
  return shown(abs);
}

const asModelFile = (abs, r) => (/\.json$/i.test(abs) ? `${JSON.stringify(r.model, null, 2)}\n` : r.yaml);
const MODEL = ['.yaml', '.yml', '.json'], SVG = ['.svg'], GEOMETRY = ['.json'], PPTX = ['.pptx'];
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;

/* -------------------------------------------------------------- pictures -- */

const MAX_PICTURES = 6;
/** Drawings as pictures the agent sees. `focus` is a company to look at closely. */
async function pictures(svgs, geometry, focus) {
  const { toPNG, undrawable } = await import('../src/render/png.mjs');
  let box;
  if (focus) {
    const at = geometry?.nodes.find((n) => n.id === focus || n.text.full_name.toLowerCase() === focus.toLowerCase());
    if (!at) throw new Refused('unknown-company', `there is no company "${focus}" on this chart; give its id or full name`);
    const { scale, dx, dy } = geometry.canvas.transform, w = 340, h = w * 9 / 16;
    box = { x: dx + (at.x + at.w / 2) * scale - w / 2, y: dy + (at.y + at.h / 2) * scale - h / 2, w, h };
  }
  const images = [];
  for (const svg of svgs.slice(0, MAX_PICTURES)) images.push({ type: 'image', data: (await toPNG(svg, { box })).toString('base64'), mimeType: 'image/png' });
  const blank = svgs.flatMap(undrawable);
  return { images, note: [svgs.length > MAX_PICTURES && `Only the first ${MAX_PICTURES} of ${svgs.length} pages are pictured.`,
    blank.length && `The picture cannot show some characters, though PowerPoint will: ${blank.slice(0, 5).join('; ')}`].filter(Boolean).join(' ') || undefined };
}

/* ----------------------------------------------------------------- tools -- */

const text = (description) => ({ type: 'string', description });
const flag = (description, byDefault = false) => ({ type: 'boolean', default: byDefault, description });
const PATH = text('Model (.yaml, .json) or company register (.csv, .tsv, .xlsx), relative to the server folder; or app:<file name> for a chart in the app');
const IMAGE = flag('Return a picture of the result, to look at', true);
const PAGE = text('Paper to lay it out on, in place of what the chart says: slide, a4, a3, a2, a1 or a0');
const SHEET = text('Sheet to read from a workbook; the first one if omitted');
const DRAFT = flag('Produce the chart even with problems, watermarked DRAFT');
const IMAGES = Symbol('images'); // pictures travel beside the payload, not in it
const tools = [];
const tool = (name, title, description, properties, required, annotations, run) => tools.push({ run,
  spec: { name, title, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, annotations: { title, openWorldHint: false, ...annotations } } });

const READS = { readOnlyHint: true }, WRITES = { readOnlyHint: false, destructiveHint: true, idempotentHint: true };

tool('lint', 'Check a chart', 'Check a model or register without drawing it: field names and types, percentages that do not add up, duplicate or '
  + 'unknown companies, missing footnotes, unlabelled holdings, roles that contradict each other. The format detected comes back in `format`. '
  + 'Returns ok, model_hash, format, severity and findings; ok is false when any finding is an error.',
{ path: PATH, sheet: SHEET }, ['path'], READS,
async (a) => (await engine.lint(await source(a.path), a.base)).payload);

tool('guide', 'How to use this', 'The model format with an example, the spreadsheet columns that are recognised, and how to work: draw, look, check, correct, verify. Read it before writing a model by hand.',
  {}, [], READS, async () => ({ ok: true, guide: await readFile(new URL('./agent-guide.md', import.meta.url), 'utf8') }));

tool('create', 'Turn any input into a model', 'Read YAML, JSON, nested-tree JSON or a company register (CSV or Excel), check it, and write it as a model the other '
  + 'tools accept. Give a file as `path`, or the contents themselves as `text`. With `out` it is written to that file (.yaml or .json). Returns ok, format, model_hash, counts, findings and, unless include_yaml is false, the YAML.',
{ path: PATH, text: text('The contents, instead of a path: a YAML or JSON model, or a register as CSV with a header row'), out: text('File to write the model to, .yaml or .json'), sheet: SHEET,
  include_yaml: flag('Return the YAML text as well', true) }, [], WRITES,
async (a) => {
  if (!a.path === !a.text) throw new Refused('bad-arguments', 'create needs either "path" or "text"');
  const out = a.out && await target(a.out, MODEL);
  const inline = () => ({ name: /^\s*[{[]/.test(a.text) ? 'text.json' : /^\s*(#|---|\w+:)/.test(a.text) ? 'text.yaml' : 'text.csv', text: a.text });
  const r = await engine.create(a.path ? await source(a.path) : inline(), a.base);
  if (!r.yaml) return r.payload;
  return { ...r.payload, out: out && await write(out, asModelFile(out, r)), yaml: a.include_yaml === false ? undefined : r.yaml };
});

tool('update', 'Change a chart', 'Apply a change to a model and check the result. `patch` may hold diagram, entities, holdings, groups, overlays, footnotes, callouts, '
  + 'pins, routes and layout_hint; list entries are added, or merged into the one with the same id (holdings: the same parent and child). A field set to null is removed. '
  + 'remove_entities, remove_holdings and so on take ids to delete; removing a company also removes everything that referred to it. rename_entities takes [{from, to}] and '
  + 'changes an id everywhere. Siblings are drawn in the order companies are listed; move_entities takes [{id, before}] or [{id, after}] to change it. Nothing is written unless `out` or in_place is given, and in_place is refused if the change adds errors. '
  + 'Returns what was applied, a summary of the change and the new findings.',
{ path: PATH, patch: { type: 'object', description: 'For example {"entities": [{"id": "opco-fr", "jurisdiction": "FR"}]}' }, out: text('File to write the changed model to, .yaml or .json'),
  in_place: flag('Write the change back to the same file'), include_yaml: flag('Return the YAML text as well', true) }, ['path', 'patch'], WRITES,
async (a) => {
  if (a.in_place && !MODEL.includes(extname(a.path).toLowerCase())) throw new Refused('unsupported-output', 'a register cannot be changed in place; pass `out` with a .yaml name');
  const ours = a.in_place && !a.out && APP_CHART.test(a.path) && await inApp(a.path);
  const out = (a.out || a.in_place) && !ours && await target(a.out ?? a.path, MODEL);
  const r = await (a.in_place && !a.out ? engine.amend : engine.update)(await source(a.path), a.patch, a.base);
  if (!r.yaml) return r.payload;
  const yaml = a.include_yaml === false ? undefined : r.yaml;
  if (r.refused) return { ...r.payload, yaml };
  if (ours) await (await store()).save(ours.path, ours.rev, asModelFile(ours.file, r)); // refused if someone has edited it since
  if (ours) ours.path = await (await store()).follow(ours.path, parseModel(ours.text), r.model); // a new title is a new file name
  return { ...r.payload, out: ours ? appName(ours.path) : out ? await write(out, asModelFile(out, r)) : undefined, yaml };
});

tool('render', 'Draw a chart and look at it', 'Lay the chart out, write it as SVG or, when `out` ends in .pdf, as a PDF of the paper size (out/chart.svg unless `out` is given) and return a picture of it to check by eye. On a large chart use `focus` for a close view of one company and its neighbours. A chart that would not be legible on one slide is refused with the '
  + 'reasons and no picture, unless allow_draft is set. A refusal is an answer, not a failure to retry: read `findings` and change the model. If `split.available` is true, export it with split.',
{ path: PATH, out: text('File to write, .svg or .pdf'), page: PAGE, geometry_out: text('Also write the laid-out geometry here, .json'), allow_draft: DRAFT, sheet: SHEET, image: IMAGE,
  focus: text('Id or name of a company to show close up'), split: flag('Show it as it would be spread over several slides'), include_svg: flag('Return the SVG text as well') }, ['path'], WRITES,
async (a) => {
  const pdf = /\.pdf$/i.test(a.out ?? '') && await target(a.out, ['.pdf']), opts = { ...a.base, page: a.page, draft: a.allow_draft, split: a.split };
  const made = pdf && await engine.exportPdf(await source(a.path), opts);
  if (pdf && !made.bytes) return made.payload;
  if (pdf) await write(pdf, made.bytes);
  if (a.split) {
    const r = await engine.split(await source(a.path), opts);
    if (!r.pages) return r.payload;
    const { images, note } = await pictures(r.pages.map((p) => p.svg), r.pages[0].geometry);
    return { ...r.payload, out: pdf ? shown(pdf) : undefined, picture_note: note, [IMAGES]: a.image === false ? [] : images };
  }
  const out = pdf || await target(a.out ?? 'out/chart.svg', SVG), geo = a.geometry_out && await target(a.geometry_out, GEOMETRY);
  const r = await engine.render(await source(a.path), opts);
  if (!r.svg) return r.payload;
  const { images, note } = a.image === false ? {} : await pictures([r.svg], r.geometry, a.focus);
  return { ...r.payload, out: pdf ? shown(pdf) : await write(out, r.svg), geometry_out: geo && await write(geo, json(r.geometry)), svg: a.include_svg ? r.svg : undefined, picture_note: note, [IMAGES]: images };
});

tool('advise', 'How to show a large group', 'For a chart too full for its page: which paper size would hold it, what grouping would make it fit a slide or A3, and how many slides it would split into. Each option has been laid out, not '
  + 'guessed, and carries the `patch` to give to update (for a split, use split with render or export). `recommend` names the best. Tell the user what grouping hides before applying it.',
{ path: PATH, sheet: SHEET }, ['path'], READS,
async (a) => (await engine.advise(await source(a.path), a.base)).payload);

tool('facts', 'Read a chart back as statements', 'What the data says, to compare with its source line by line: every company with its direct owners and percentages, and what each owner at the top holds in it through every '
  + 'route (`through`, worked out by multiplying down the chain; null where a percentage is missing, or companies own each other and nobody owns them). A picture can look right and still be wrong: use this to check the figures.',
{ path: PATH, sheet: SHEET }, ['path'], READS,
async (a) => {
  const r = await engine.create(await source(a.path), a.base);
  return r.model ? { ok: true, stage: 'facts', title: r.model.diagram?.title, as_at: r.model.diagram?.as_at, companies: facts(r.model), findings: r.payload.findings } : r.payload;
});

tool('diff', 'Compare two versions', 'Compare two versions of a chart: companies added, removed or renamed, percentages changed, holdings added or sold, and changes in group membership, with a table '
  + 'ready for a slide. Either side may be a model or a register. With render it also draws the changes as SVG: additions highlighted, removals faded, percentages shown as "72.4% → 68.1%".',
{ from_path: PATH, to_path: PATH, render: flag('Also draw the comparison'), out: text('File to write the drawing to, .svg'), geometry_out: text('Also write the laid-out geometry here, .json'),
  title: text('Title for the drawing'), allow_draft: DRAFT, image: IMAGE }, ['from_path', 'to_path'], WRITES,
async (a) => {
  const out = a.render && await target(a.out ?? 'out/diff.svg', SVG), geo = a.render && a.geometry_out && await target(a.geometry_out, GEOMETRY);
  const r = await engine.diff(await source(a.from_path), await source(a.to_path), { ...a.base, render: a.render, title: a.title, draft: a.allow_draft });
  if (!r.svg) return r.payload;
  return { ...r.payload, out: await write(out, r.svg), geometry_out: geo ? await write(geo, json(r.geometry)) : undefined,
    [IMAGES]: a.image === false ? [] : (await pictures([r.svg])).images };
});

tool('export', 'Export to PowerPoint', 'Write the chart as an editable PowerPoint slide (out/chart.pptx unless `out` is given): boxes, connectors and labels are native shapes in the firm\'s template. Refuses a chart '
  + 'that would not be legible, unless allow_draft. A chart from the app, app:<file name>, is saved beside the chart in the user\'s own folder unless `out` is given. With split, a large group becomes an overview slide and one slide per sub-group. With `into` and `slide`, the chart is refreshed inside a copy of an existing deck and '
  + 'the other slides are left alone.',
{ path: PATH, out: text('File to write, .pptx'), template: text('PowerPoint template (.potx or .pptx) to draw into; the house template if omitted'), into: text('Existing deck (.pptx) whose chart is to be refreshed'),
  slide: { type: 'integer', minimum: 1, description: 'Slide number in that deck' }, replace_other: flag('Replace the chart on that slide even though it is a different one. Only when the user wants that'), split: flag('Spread a large group over several slides'), allow_draft: DRAFT, sheet: SHEET }, ['path'], WRITES,
async (a) => {
  const beside = !a.out && APP_CHART.test(a.path) && await inApp(a.path), out = !beside && await target(a.out ?? 'out/chart.pptx', PPTX);
  const template = a.template && await readInput(a.template, DECKS), into = a.into && await readInput(a.into, DECKS);
  const r = await engine.exportDeck(await source(a.path), { ...a.base, draft: a.allow_draft, split: a.split, slide: a.slide, into: into || undefined, replace: a.replace_other,
    template: (name) => template ?? assets.template(name) });
  if (!r.bytes) return r.payload;
  // Read the finished file back before calling it done.
  const { differences } = verifyDeck(r.model, r.bytes, { slide: a.into && r.payload.exporter.first_slide });
  const saved = beside && await (await store()).find(await (await store()).saveBeside(beside.path, `${beside.file.replace(/\.\w+$/, '')}.pptx`, Buffer.from(r.bytes)));
  return { ...r.payload, out: saved || await write(out, r.bytes), verified: { ok: !differences.length, differences } };
});

tool('verify', 'Check a deck against its data', 'Open a PowerPoint file and compare what its chart slides say with a model or register: every company, every line and every percentage, read from the file itself. Finds mistakes, edits made by hand in PowerPoint, '
  + 'and charts that are out of date because the data has moved on. ok is true only when nothing differs. It compares words and lines; it does not judge appearance, so look at a render as well.',
{ deck: text('PowerPoint file to check, .pptx'), path: PATH, slide: { type: 'integer', minimum: 1, description: 'Only this slide, for a deck that holds other charts too' }, sheet: SHEET }, ['deck', 'path'], READS,
async (a) => {
  const bytes = await readInput(a.deck, ['.pptx']), r = await engine.create(await source(a.path), a.base);
  if (!r.model) return r.payload;
  const v = verifyDeck(r.model, new Uint8Array(bytes), { slide: a.slide });
  return { ok: !v.differences.length, stage: 'verify', code: v.differences.length ? 'deck-differs' : undefined, reason: v.differences[0]?.message, ...v };
});

/** Where the app is, and whether it is running. */
async function appAddress() {
  const url = process.env.STRUCTCHART_URL ?? await readFile(join(config.dataDir, 'app.json'), 'utf8').then((t) => JSON.parse(t).url, () => 'http://localhost:8321/');
  const running = await fetch(new URL('/healthz', url), { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
  return { url, running };
}

tool('open_in_app', 'Hand a chart to the user', 'Put a copy of a chart in the structchart app, where the user can see it, edit it and download it, and return its address to give them. It is then a chart of its own, called app:<file name>: '
  + 'render or update it by that name to see or build on what the user has changed.',
{ path: PATH, title: text('A new title for the copy; unchanged if omitted'), sheet: SHEET }, ['path'], { ...WRITES, destructiveHint: false, idempotentHint: false },
async (a) => {
  let r = await engine.create(await source(a.path), { ...a.base, keepNotes: true });
  if (r.yaml && a.title) r = await engine.update({ name: 'chart.yaml', text: r.yaml }, { diagram: { title: a.title } }, a.base);
  if (!r.yaml) return r.payload;
  const { path } = await (await store()).create(r.model, r.yaml), { url, running } = await appAddress();
  return { ok: true, stage: 'open_in_app', chart: appName(path), url: `${url}#/${encodeURI(path)}`, app_running: running,
    note: running ? undefined : 'The app does not seem to be running; the user needs to start structchart before opening the address.' };
});

tool('list_app_charts', 'Charts in the app', 'The charts the user has in the structchart app, newest first, with the name to use for each.', {}, [], READS,
  async () => ({ ok: true, charts: (await (await store()).charts()).map(({ path, title, modified }) => ({ chart: appName(path), title, modified })) }));

const TYPES = { string: (v) => typeof v === 'string' && v.length > 0, boolean: (v) => typeof v === 'boolean', integer: Number.isInteger,
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v) };

/** Arguments as the tool declares them; a null is the same as leaving the argument out. */
function checked(spec, args) {
  const { properties, required } = spec.inputSchema;
  const given = Object.fromEntries(Object.entries(args ?? {}).filter(([, v]) => v !== null && v !== undefined));
  for (const [k, v] of Object.entries(given)) {
    if (!Object.hasOwn(properties, k)) throw new Refused('bad-arguments', `${spec.name} has no argument "${k}" (it takes ${Object.keys(properties).join(', ')})`);
    if (!TYPES[properties[k].type](v)) throw new Refused('bad-arguments', `"${k}" must be ${properties[k].type === 'string' ? 'text that is not empty' : `of type ${properties[k].type}`}`);
  }
  const missing = required.find((k) => !(k in given));
  if (missing) throw new Refused('bad-arguments', `${spec.name} needs "${missing}"`);
  return given;
}

async function call(name, args) {
  const found = tools.find((t) => t.spec.name === name);
  let payload;
  try {
    const given = checked(found.spec, args);
    payload = await found.run({ ...given, base: { sheet: given.sheet, loadTheme: assets.theme } });
  } catch (e) {
    payload = e instanceof Refused ? { ...e.payload, stage: name } : e instanceof StoreError ? { ok: false, stage: name, code: e.code, reason: e.message } : { ok: false, stage: name, code: e.code ?? 'internal-error', reason: `${name} failed: ${e.message}` };
  }
  const body = JSON.stringify(payload);
  return { content: [{ type: 'text', text: body }, ...payload[IMAGES] ?? []], structuredContent: JSON.parse(body), isError: payload.ok === false };
}

/* -------------------------------------------------------------- protocol -- */

const INSTRUCTIONS = `structchart draws corporate ownership charts from data and exports them as native PowerPoint. Layout is worked out from the data, so to change the picture, change the model.

Work in this order. 1: create a model (from a CSV or Excel register, YAML or JSON; call guide for the format). 2: facts, and compare the figures with the source you were given. 3: render, and look at the picture. 4: correct with update, and repeat 2 and 3. 5: export, and check that verified.ok is true. 6: open_in_app if the user will want to edit it.

Never invent or adjust a percentage to make a check pass: ask the user, or say what is missing. render and export refuse a chart that would mislead or not be legible and say why; pass allow_draft only when a watermarked draft is wanted. Every result has ok, a code on failure, and findings with a severity; ok: false is an answer to act on, not an error to retry. Files are read and written inside ${ROOT}.`;

class RpcError extends Error { constructor(code, message) { super(message); this.rpc = code; } }

const methods = {
  initialize: ({ protocolVersion } = {}) => ({
    protocolVersion: PROTOCOLS.includes(protocolVersion) ? protocolVersion : PROTOCOLS[0],
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: 'structchart', title: 'structchart', version: engine.VERSION },
    instructions: INSTRUCTIONS,
  }),
  ping: () => ({}),
  'tools/list': () => ({ tools: tools.map((t) => t.spec) }),
  'tools/call': ({ name, arguments: args } = {}) => {
    if (!tools.some((t) => t.spec.name === name)) throw new RpcError(-32602, `unknown tool "${name}"`);
    return call(name, args);
  },
};

/** The response to one message, or undefined when none is due. */
async function answer(msg) {
  const id = msg?.id;
  const fail = (code, message) => ({ jsonrpc: '2.0', id: ['string', 'number'].includes(typeof id) ? id : null, error: { code, message } });
  if (msg === null || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return fail(-32600, 'not a JSON-RPC 2.0 message');
  if (typeof msg.method !== 'string') return 'result' in msg || 'error' in msg ? undefined : fail(-32600, 'the message has no method');
  if (id === undefined) return undefined; // a notification
  if (!Object.hasOwn(methods, msg.method)) return fail(-32601, `unknown method "${msg.method}"`);
  try { return { jsonrpc: '2.0', id, result: await methods[msg.method](msg.params) }; } catch (e) {
    return fail(e.rpc ?? -32603, e.message);
  }
}

async function handle(line) {
  let msg;
  try { msg = JSON.parse(line.replace(/^\uFEFF/, '')); } // Windows PowerShell starts with a byte order mark
  catch { return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'the line is not valid JSON' } }; }
  if (!Array.isArray(msg)) return answer(msg);
  if (!msg.length) return answer(null);
  const all = [];
  for (const m of msg) { const r = await answer(m); if (r) all.push(r); }
  return all.length ? all : undefined;
}

// Only protocol goes to stdout; anything a library prints goes to stderr.
console.log = console.info = console.debug = console.error;
process.stdout.on('error', () => process.exit(0));

// Requests are answered one at a time and in order, so an update is on disk before the
// render that follows it.
let queue = Promise.resolve();
const accept = (line) => {
  if (!line.trim()) return;
  queue = queue.then(() => handle(line)).then((r) => { if (r) process.stdout.write(`${JSON.stringify(r)}\n`); });
};
let buffered = [], size = 0;
process.stdin.on('data', (chunk) => {
  for (let at; (at = chunk.indexOf(10)) >= 0; chunk = chunk.subarray(at + 1)) {
    accept(Buffer.concat([...buffered, chunk.subarray(0, at)]).toString('utf8'));
    buffered = [];
    size = 0;
  }
  buffered.push(chunk);
  size += chunk.length;
  if (size > MAX_LINE) { console.error('structchart mcp: a message is too long; stopping'); process.exit(1); }
});
process.stdin.on('end', () => accept(Buffer.concat(buffered).toString('utf8')));
console.error(`structchart ${engine.VERSION} MCP server on stdio, using files in ${ROOT}`);
