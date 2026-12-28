// structchart web server. The browser is a view of the drawing and an editor of the
// model; all layout happens in the engine workers. No framework: a routing table, a
// handful of handlers, and static files held in memory.
import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, extname, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { config, ROOT } from './config.mjs';
import { createPool } from './pool.mjs';
import { createStore, StoreError, revOf } from './store.mjs';
import { createAssets } from './assets.mjs';
import { assist } from './assist.mjs';
import { countryCode } from '../web/js/rows.mjs';
import { alignIds, fillIn, describe } from './compare.mjs';

const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
const gz = promisify(gzip);

const shared = { root: ROOT, dataDir: config.dataDir };
const store = await createStore(config);
const assets = createAssets(shared);
const pool = createPool({ size: config.workers, timeoutMs: config.jobTimeoutMs, workerData: shared });

const REGISTER = /\.(csv|tsv|xlsx)$/i;
const deny = (status, code, reason) => { throw new StoreError(status, code, reason); };

/* ---------------------------------------------------------------- charts -- */

// Laying out the same text twice gives the same drawing, so the last few are kept.
const cache = new Map();
async function layOut(name, input, text, layoutHint) {
  const key = `${name}|${revOf(input ?? text)}|${JSON.stringify(layoutHint ?? null)}`;
  if (cache.has(key)) {
    const hit = cache.get(key);
    cache.delete(key); cache.set(key, hit);
    return hit;
  }
  const r = await pool.run('open', { name, text, bytes: input }, { layoutHint });
  cache.set(key, r);
  if (cache.size > 60) cache.delete(cache.keys().next().value);
  return r;
}

/** What the browser needs to draw and edit one chart. */
const view = (doc, laid) => ({
  ok: true, path: doc.path, rev: doc.rev, text: doc.text, readOnly: !!doc.readOnly,
  model: laid.model ?? null, model_hash: laid.payload.model_hash ?? null,
  geometry: laid.geometry ?? null, payload: laid.payload,
});

async function open({ path }) {
  const doc = await store.read(path);
  const register = REGISTER.test(doc.file);
  const laid = await layOut(doc.file, register ? doc.bytes : undefined, doc.text);
  return view(register ? { ...doc, text: '' } : doc, laid);
}

/** Apply a patch, save, and return the new drawing. Problems such as holdings that add
 * up to 150% are saved and reported on the chart: people fix things one step at a time.
 * Only a patch that is not a valid model at all is refused. */
async function edit({ path, rev, patch }) {
  const doc = await store.read(path);
  if (doc.readOnly) deny(403, 'read-only', 'samples cannot be changed; make a copy first');
  if (doc.rev !== rev) deny(409, 'conflict', 'this chart was changed somewhere else since you opened it');
  const { patched, laid } = await pool.run('edit', { name: doc.file, text: doc.text }, patch);
  if (!laid) return { ...patched.payload, ok: false };
  const saved = await store.save(path, rev, patched.yaml);
  return { ...view({ ...saved, text: patched.yaml }, laid), applied: patched.payload.applied, change: patched.payload.change };
}

/** Replace the whole text: undo, redo and the source view. */
async function save({ path, rev, text }) {
  if (typeof text !== 'string') deny(400, 'bad-body', 'text must be a string');
  if (text.length > config.maxTextBytes) deny(413, 'too-large', 'this chart is too large');
  const doc = await store.read(path);
  const laid = await layOut(doc.file, undefined, text);
  if (!laid.geometry) return { ...laid.payload, ok: false };
  const saved = await store.save(path, rev, text);
  return view({ ...saved, text }, laid);
}

/** Lay out with a hint or a patch, without saving anything. */
async function preview({ path, layout_hint: hint, patch }) {
  const doc = await store.read(path);
  if (patch) {
    const { patched, laid } = await pool.run('edit', { name: doc.file, text: doc.text }, patch);
    return laid ? { ok: true, geometry: laid.geometry, payload: laid.payload } : { ...patched.payload, ok: false };
  }
  const register = REGISTER.test(doc.file);
  const laid = await layOut(doc.file, register ? doc.bytes : undefined, doc.text, hint);
  return laid.geometry ? { ok: true, geometry: laid.geometry, payload: laid.payload } : { ...laid.payload, ok: false };
}

/** Turn any accepted text or file into a stored chart. */
async function adopt(source, title) {
  const made = await pool.run('create', source);
  // Lint errors are kept with the chart and shown on it; an unreadable file is refused.
  if (!made.yaml) return { ...made.payload, ok: false };
  let text = made.yaml;
  const name = title || made.model.diagram?.title || source.name.replace(/\.[^.]+$/, '');
  const tidy = {};
  if (name !== made.model.diagram?.title) tidy.diagram = { title: name };
  // Spreadsheets spell countries out, some rows one way and some another; cards show codes.
  const countries = REGISTER.test(source.name) ? made.model.entities.map((e) => ({ id: e.id, jurisdiction: e.jurisdiction && countryCode(e.jurisdiction) }))
    .filter((e, i) => e.jurisdiction && e.jurisdiction !== made.model.entities[i].jurisdiction) : [];
  if (countries.length) tidy.entities = countries;
  if (Object.keys(tidy).length) {
    const r = await pool.run('edit', { name: 'new.yaml', text }, tidy);
    if (r.patched.yaml) text = r.patched.yaml;
  }
  const { path } = await store.create(name, text);
  return { ...await open({ path }), imported: { format: made.payload.format, counts: made.payload.counts, findings: made.payload.findings } };
}

/** A file sent as base64, if it is of a kind that can be read. */
function uploaded({ name, data }) {
  if (typeof name !== 'string' || !/\.(yaml|yml|json|csv|tsv|xlsx)$/i.test(name)) {
    deny(400, 'unsupported-file', 'choose an Excel (.xlsx), CSV, YAML or JSON file');
  }
  if (typeof data !== 'string') deny(400, 'bad-body', 'data must be base64');
  return { name, bytes: Buffer.from(data, 'base64') };
}
const importFile = ({ title, ...file }) => adopt(uploaded(file), title);

const createChart = ({ title, text }) => {
  if (typeof text !== 'string') deny(400, 'bad-body', 'text must be a string');
  return adopt({ name: 'new.yaml', text }, title);
};

async function duplicate({ path, title }) {
  const doc = await store.read(path);
  return adopt({ name: doc.file, text: doc.text, bytes: doc.bytes }, title);
}

async function remove({ path }) { await store.remove(path); return { ok: true }; }

/** One side of a comparison: a chart kept here, or a file sent with the request. */
async function version(given, side) {
  const src = given && typeof given === 'object' ? uploaded(given) : await store.read(given);
  const made = await pool.run('create', { name: src.file ?? src.name, text: src.text, bytes: src.bytes });
  if (!made.yaml) return { refused: { ...made.payload, ok: false, side } };
  return { model: made.model, sheet: REGISTER.test(src.file ?? src.name) };
}
async function versions({ from, to }) {
  const [a, b] = await Promise.all([version(from, 'from'), version(to, 'to')]);
  if (a.refused || b.refused) return a.refused ?? b.refused;
  let before = a.model, after = alignIds(a.model, b.model);
  if (a.sheet && !b.sheet) before = fillIn(before, after); else if (b.sheet && !a.sheet) after = fillIn(after, before);
  return { ok: true, before, after, outlines: !a.sheet === !b.sheet, src: [before, after].map((m) => ({ name: 'version.json', text: JSON.stringify(m) })) };
}

/** What changed between two versions, in words and drawn as one chart. */
async function compare(body) {
  const v = await versions(body);
  if (!v.ok) return v;
  const changes = describe(v.before, v.after, v);
  const r = await pool.run('diff', ...v.src, { render: true, draft: true });
  const about = (m) => ({ title: m.diagram?.title, as_at: m.diagram?.as_at });
  return { ok: true, from: about(v.before), to: about(v.after), changes, geometry: r.geometry ?? null, draft: !!r.payload.draft,
    reason: r.geometry ? undefined : r.payload.reason };
}
async function compareDeck(body) {
  const v = await versions(body);
  if (!v.ok) return v;
  const [a, b] = v.src;
  const r = await pool.run('diffDeck', a, { ...b, model: v.after }, {});
  if (!r.bytes) return { ...r.payload, ok: false };
  return { file: Buffer.from(r.bytes), type: PPTX, name: fileName(`${v.after.diagram?.title || 'chart'} - what changed`, 'pptx') };
}

/* ---------------------------------------------------------------- export -- */

const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const fileName = (title, ext) => `${String(title || 'chart').normalize('NFC').replace(/[^\p{L}\p{N} ()&+.-]+/gu, '-').replace(/\s+/g, ' ').trim().slice(0, 100) || 'chart'}.${ext}`;

/** A file to download, or a JSON refusal. */
async function exportFile({ path, format = 'pptx', draft = false, split = false, into, slide }) {
  const doc = await store.read(path);
  const src = { name: doc.file, text: doc.text, bytes: doc.bytes };
  if (format === 'yaml') {
    const r = await pool.run('create', src);
    if (!r.yaml) return { ...r.payload, ok: false };
    return { file: Buffer.from(r.yaml), type: 'application/yaml', name: fileName(r.model.diagram?.title, 'yaml') };
  }
  if (format === 'svg') {
    const r = await pool.run('render', src, { draft: !!draft });
    if (!r.svg) return r.payload;
    return { file: Buffer.from(r.svg), type: 'image/svg+xml', name: fileName(r.model.diagram?.title, 'svg') };
  }
  if (format !== 'pptx') deny(400, 'bad-format', 'format must be pptx, svg or yaml');
  const r = await pool.run('export', src, { draft: !!draft, split: !!split, slide: Number.isInteger(slide) ? slide : undefined,
    into: typeof into === 'string' ? Buffer.from(into, 'base64') : undefined });
  if (!r.bytes) return r.payload;
  return { file: Buffer.from(r.bytes), type: PPTX, name: fileName(r.model.diagram?.title, 'pptx') };
}

/* ---------------------------------------------------------------- brand --- */

/** Add a firm's own PowerPoint template: colours and fonts are read from it into a
 * theme, and exports are drawn into it. */
async function addTemplate({ name, data }) {
  const id = String(name ?? '').replace(/\.(potx|pptx)$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  if (!id || !/\.(potx|pptx)$/i.test(name) || typeof data !== 'string') deny(400, 'bad-template', 'choose a PowerPoint template (.potx) or deck (.pptx)');
  const bytes = Buffer.from(data, 'base64');
  const file = `${id}.potx`;
  const { yaml, theme } = await pool.run('extractTheme', bytes, { id, version: '1.0', source: file });
  await Promise.all(['themes', 'templates'].map((d) => mkdir(join(config.dataDir, d), { recursive: true })));
  await writeFile(join(config.dataDir, 'templates', file), bytes);
  await writeFile(join(config.dataDir, 'themes', `${id}@1.0.yaml`), yaml);
  cache.clear();
  return { ok: true, theme: `${id}@1.0`, template: file, fonts: theme?.type };
}

async function bootstrap() {
  const [charts, samples] = await Promise.all([store.charts(), store.samples()]);
  return { ok: true, version: VERSION, charts, samples, themes: assets.themes(), templates: assets.templates(),
    assist: { enabled: !!config.assistKey } };
}

async function ask({ path, finding }) {
  if (!config.assistKey) return { ok: false, code: 'no-api-key', reason: 'Ask Claude is switched off on this server' };
  const doc = await store.read(path);
  return assist({ key: config.assistKey, name: doc.file, text: doc.text, finding });
}

const GET = {
  '/api/bootstrap': bootstrap,
  '/api/theme': (q) => ({ ok: true, theme: assets.theme(q.get('pin') || undefined) }),
};
const POST = {
  '/api/open': open, '/api/edit': edit, '/api/save': save, '/api/preview': preview,
  '/api/create': createChart, '/api/import': importFile, '/api/duplicate': duplicate, '/api/delete': remove,
  '/api/compare': compare, '/api/compare/deck': compareDeck,
  '/api/export': exportFile, '/api/template': addTemplate, '/api/assist': ask,
};

/* ---------------------------------------------------------------- static -- */

const MIME = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };

function loadStatic() {
  const files = new Map();
  const add = (url, abs) => {
    const body = readFileSync(abs);
    files.set(url, { body, gz: gzipSync(body, { level: 9 }), type: MIME[extname(abs)] ?? 'application/octet-stream',
      etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 20)}"` });
  };
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    const abs = join(dir, e.name);
    if (e.isDirectory()) walk(abs);
    else if (MIME[extname(abs)]) add(`/${relative(join(ROOT, 'web'), abs).split(sep).join('/')}`, abs);
  });
  walk(join(ROOT, 'web'));
  files.set('/', files.get('/index.html'));
  // The browser draws with the engine's own renderer, so the canvas and the exported
  // SVG cannot differ.
  add('/engine/render/svg.mjs', join(ROOT, 'src/render/svg.mjs'));
  add('/engine/core/metrics.mjs', join(ROOT, 'src/core/metrics.mjs'));
  return files;
}
const dev = process.argv.includes('--dev');
let statics = loadStatic();

/* ---------------------------------------------------------------- http ---- */

const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
    + "font-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin',
};

async function sendJson(req, res, status, value) {
  let body = Buffer.from(JSON.stringify(value));
  const headers = { ...HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
  if (body.length > 1400 && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
    body = await gz(body, { level: 1 });
    headers['content-encoding'] = 'gzip';
  }
  res.writeHead(status, { ...headers, 'content-length': body.length });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > config.maxBodyBytes) {
      return reject(new StoreError(413, 'too-large', 'that file is too large'));
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > config.maxBodyBytes) { reject(new StoreError(413, 'too-large', 'that file is too large')); req.pause(); } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
        resolve(body);
      } catch { reject(new StoreError(400, 'bad-body', 'the request is not a JSON object')); }
    });
    req.on('error', reject);
  });
}

function hostAllowed(host) {
  if (config.allowedHosts.includes('*')) return true;
  return config.allowedHosts.includes(String(host ?? '').toLowerCase().replace(/:\d+$/, ''));
}

async function handle(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { deny(400, 'bad-url', 'malformed address'); }
  if (url.pathname === '/healthz') return sendJson(req, res, 200, { ok: true, version: VERSION });
  if (!hostAllowed(req.headers.host)) deny(421, 'unknown-host', 'this server does not answer to that host name (see ALLOWED_HOSTS)');

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (GET[url.pathname]) return sendJson(req, res, 200, await GET[url.pathname](url.searchParams));
    if (dev) statics = loadStatic();
    const f = statics.get(url.pathname);
    if (!f) deny(404, 'not-found', 'no such page');
    const headers = { ...HEADERS, 'content-type': f.type, etag: f.etag, 'cache-control': 'no-cache', vary: 'accept-encoding' };
    if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, headers); return res.end(); }
    const zip = /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
    const body = zip ? f.gz : f.body;
    res.writeHead(200, { ...headers, ...(zip && { 'content-encoding': 'gzip' }), 'content-length': body.length });
    return res.end(req.method === 'HEAD' ? undefined : body);
  }

  if (req.method !== 'POST') deny(405, 'method-not-allowed', 'use GET or POST');
  const route = POST[url.pathname];
  if (!route) deny(404, 'not-found', 'no such endpoint');
  // Browsers cannot send this content type across origins without a preflight, which is
  // never granted; the Origin check covers anything that tries another way.
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) deny(415, 'bad-content-type', 'send application/json');
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') deny(403, 'cross-origin', 'cross-site requests are not accepted');
  const { origin } = req.headers;
  if (origin !== undefined && !(URL.canParse(origin) && (new URL(origin).host === req.headers.host || (!config.allowedHosts.includes('*') && hostAllowed(new URL(origin).host))))) {
    deny(403, 'cross-origin', 'cross-site requests are not accepted');
  }

  const out = await route(await readJson(req));
  if (!out.file) return sendJson(req, res, 200, out);
  res.writeHead(200, { ...HEADERS, 'content-type': out.type, 'content-length': out.file.length, 'cache-control': 'no-store',
    'content-disposition': `attachment; filename="${out.name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(out.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}` });
  return res.end(out.file);
}

const server = createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (res.headersSent) return res.destroy();
    const known = e instanceof StoreError;
    if (!known) console.error(JSON.stringify({ level: 'error', path: req.url, message: String(e?.message || e) }));
    if (known && e.status === 413) res.setHeader('connection', 'close');
    return sendJson(req, res, known ? e.status : 500, { ok: false, code: known ? e.code : (e.code === 'busy' ? 'busy' : 'server-error'), reason: e.message });
  });
});
server.requestTimeout = 60_000;

server.listen(config.port, config.host, () => {
  const { port } = server.address();
  const host = config.host === '0.0.0.0' || config.host === '::' ? 'localhost' : config.host;
  console.log(JSON.stringify({ ok: true, stage: 'server', version: VERSION, url: `http://${host}:${port}/`, data: config.dataDir }));
});

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    server.close(async () => { await pool.close(); process.exit(0); });
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
