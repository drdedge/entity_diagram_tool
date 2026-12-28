// The engine as an MCP server over stdio, for AI agents: newline-delimited JSON-RPC 2.0,
// no dependencies. Tools return the engine's own payload. A refused chart is an answer
// with ok: false and its findings, marked isError so the agent cannot take it for success;
// protocol errors are kept for malformed requests.
//
// Files are read and written only inside one folder: STRUCTCHART_ROOT, or the current
// directory. Paths are checked after following symbolic links.
import { constants, realpathSync } from 'node:fs';
import { lstat, mkdir, open, realpath, stat } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as engine from '../src/engine.mjs';
import { createAssets } from './assets.mjs';

const APP = fileURLToPath(new URL('..', import.meta.url));
const ROOT = realpathSync(resolve(process.env.STRUCTCHART_ROOT || process.cwd()));
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_FILE = 50 * 1024 * 1024, MAX_LINE = 64 * 1024 * 1024;
const READABLE = ['.yaml', '.yml', '.json', '.csv', '.tsv', '.xlsx', '.xlsm'];
const DECKS = ['.potx', '.pptx'];

const assets = createAssets({ root: APP, dataDir: resolve(process.env.DATA_DIR ?? join(APP, 'data')) });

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

const source = async (path) => ({ name: path.split(/[\\/]/).pop(), bytes: await readInput(path) });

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

/* ----------------------------------------------------------------- tools -- */

const text = (description) => ({ type: 'string', description });
const flag = (description, byDefault = false) => ({ type: 'boolean', default: byDefault, description });
const PATH = text('Model (.yaml, .json) or company register (.csv, .tsv, .xlsx), relative to the server folder');
const SHEET = text('Sheet to read from a workbook; the first one if omitted');
const DRAFT = flag('Produce the chart even with problems, watermarked DRAFT');
const tools = [];
const tool = (name, title, description, properties, required, annotations, run) => tools.push({ run,
  spec: { name, title, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, annotations: { title, openWorldHint: false, ...annotations } } });

const READS = { readOnlyHint: true }, WRITES = { readOnlyHint: false, destructiveHint: true, idempotentHint: true };

tool('lint', 'Check a chart', 'Check a model or register without drawing it: field names and types, percentages that do not add up, duplicate or '
  + 'unknown companies, missing footnotes, unlabelled holdings, roles that contradict each other. The format detected comes back in `format`. '
  + 'Returns ok, model_hash, format, severity and findings; ok is false when any finding is an error.',
{ path: PATH, sheet: SHEET }, ['path'], READS,
async (a) => (await engine.lint(await source(a.path), a.base)).payload);

tool('create', 'Turn any input into a model', 'Read YAML, JSON, nested-tree JSON or a company register (CSV or Excel), check it, and write it as a model the other '
  + 'tools accept. With `out` it is written to that file (.yaml or .json). Returns ok, format, model_hash, counts, findings and, unless include_yaml is false, the YAML.',
{ path: PATH, out: text('File to write the model to, .yaml or .json'), sheet: SHEET, include_yaml: flag('Return the YAML text as well', true) }, ['path'], WRITES,
async (a) => {
  const out = a.out && await target(a.out, MODEL);
  const r = await engine.create(await source(a.path), a.base);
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
  const out = (a.out || a.in_place) && await target(a.out ?? a.path, MODEL);
  const src = await source(a.path);
  const r = await engine.update(src, a.patch, a.base);
  if (!r.yaml) return r.payload;
  const yaml = a.include_yaml === false ? undefined : r.yaml;
  if (!a.out && a.in_place) {
    const key = (f) => `${f.code}|${f.subject}`;
    const before = new Set(((await engine.lint(src, a.base)).payload.findings ?? []).map(key));
    const added = r.payload.findings.filter((f) => f.severity === 'error' && !before.has(key(f)));
    if (added.length) return { ...r.payload, ok: false, code: 'lint-errors', findings: added, yaml, reason: `${added[0].message} Nothing was written.` };
  }
  return { ...r.payload, out: out ? await write(out, asModelFile(out, r)) : undefined, yaml };
});

tool('render', 'Draw a chart as SVG', 'Lay the chart out and write it as SVG (out/chart.svg unless `out` is given). A chart that would not be legible on one slide is refused with the '
  + 'reasons, unless allow_draft is set. A refusal is an answer, not a failure to retry: read `findings` and change the model. If `split.available` is true, export it with split.',
{ path: PATH, out: text('File to write, .svg'), geometry_out: text('Also write the laid-out geometry here, .json'), allow_draft: DRAFT, sheet: SHEET, include_svg: flag('Return the SVG text as well') }, ['path'], WRITES,
async (a) => {
  const out = await target(a.out ?? 'out/chart.svg', SVG), geo = a.geometry_out && await target(a.geometry_out, GEOMETRY);
  const r = await engine.render(await source(a.path), { ...a.base, draft: a.allow_draft });
  if (!r.svg) return r.payload;
  return { ...r.payload, out: await write(out, r.svg), geometry_out: geo && await write(geo, json(r.geometry)), svg: a.include_svg ? r.svg : undefined };
});

tool('diff', 'Compare two versions', 'Compare two versions of a chart: companies added, removed or renamed, percentages changed, holdings added or sold, and changes in group membership, with a table '
  + 'ready for a slide. Either side may be a model or a register. With render it also draws the changes as SVG: additions highlighted, removals faded, percentages shown as "72.4% → 68.1%".',
{ from_path: PATH, to_path: PATH, render: flag('Also draw the comparison'), out: text('File to write the drawing to, .svg'), geometry_out: text('Also write the laid-out geometry here, .json'),
  title: text('Title for the drawing'), allow_draft: DRAFT }, ['from_path', 'to_path'], WRITES,
async (a) => {
  const out = a.render && await target(a.out ?? 'out/diff.svg', SVG), geo = a.render && a.geometry_out && await target(a.geometry_out, GEOMETRY);
  const r = await engine.diff(await source(a.from_path), await source(a.to_path), { ...a.base, render: a.render, title: a.title, draft: a.allow_draft });
  if (!r.svg) return r.payload;
  return { ...r.payload, out: await write(out, r.svg), geometry_out: geo ? await write(geo, json(r.geometry)) : undefined };
});

tool('export', 'Export to PowerPoint', 'Write the chart as an editable PowerPoint slide (out/chart.pptx unless `out` is given): boxes, connectors and labels are native shapes in the firm\'s template. Refuses a chart '
  + 'that would not be legible, unless allow_draft. With split, a large group becomes an overview slide and one slide per sub-group. With `into` and `slide`, the chart is refreshed inside a copy of an existing deck and '
  + 'the other slides are left alone.',
{ path: PATH, out: text('File to write, .pptx'), template: text('PowerPoint template (.potx or .pptx) to draw into; the house template if omitted'), into: text('Existing deck (.pptx) whose chart is to be refreshed'),
  slide: { type: 'integer', minimum: 1, description: 'Slide number in that deck' }, split: flag('Spread a large group over several slides'), allow_draft: DRAFT, sheet: SHEET }, ['path'], WRITES,
async (a) => {
  const out = await target(a.out ?? 'out/chart.pptx', PPTX);
  const template = a.template && await readInput(a.template, DECKS), into = a.into && await readInput(a.into, DECKS);
  const r = await engine.exportDeck(await source(a.path), { ...a.base, draft: a.allow_draft, split: a.split, slide: a.slide, into: into || undefined,
    template: (name) => template ?? assets.template(name) });
  if (!r.bytes) return r.payload;
  return { ...r.payload, out: await write(out, r.bytes) };
});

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
    payload = e instanceof Refused ? { ...e.payload, stage: name } : { ok: false, stage: name, code: e.code ?? 'internal-error', reason: `${name} failed: ${e.message}` };
  }
  const body = JSON.stringify(payload);
  return { content: [{ type: 'text', text: body }], structuredContent: JSON.parse(body), isError: payload.ok === false };
}

/* -------------------------------------------------------------- protocol -- */

const INSTRUCTIONS = `structchart draws corporate ownership charts from data and exports them as native PowerPoint. Work on the model: create it (from YAML, JSON or a CSV or Excel register), lint, render, then export. Layout is worked out from the data, so to change the picture, change the model. render and export refuse a chart that would not be legible and say why; pass allow_draft only when a watermarked draft is wanted. Every result has ok, stage, a code on failure, and findings with a severity; ok: false is an answer to act on, not an error to retry. Files are read and written inside ${ROOT}.`;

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
  try { msg = JSON.parse(line); } catch { return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'the line is not valid JSON' } }; }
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
