// structchart web server. The browser is a view of the drawing and an editor of the
// model; all layout happens in the engine workers. No framework: a routing table, a
// handful of handlers, and static files held in memory.
import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join, extname, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { config, ROOT } from './config.mjs';
import { createPool } from './pool.mjs';
import { StoreError, revOf, BIN_DAYS } from './store.mjs';
import { createWorkspaces, FILING } from './workspace.mjs';
import { createUsers, sameKey } from './users.mjs';
import { clean } from './naming.mjs';
import { createFolders } from './folders.mjs';
import { assist } from './assist.mjs';

const gz = promisify(gzip);

const shared = { root: ROOT, dataDir: config.dataDir };
const workspaceOf = createWorkspaces(config);
const users = createUsers(config);
const folders = createFolders(shared);
const pool = createPool({ size: config.workers, timeoutMs: config.jobTimeoutMs, workerData: shared });
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

/** What the engine needs to know of a stored chart or an uploaded file. */
const sourceOf = ({ name, text, bytes }) => ({ name, text, bytes });
const REGISTER = /\.(csv|tsv|xlsx|xlsm)$/i;
const deny = (status, code, reason) => { throw new StoreError(status, code, reason); };

/* ---------------------------------------------------------------- charts -- */
// Every handler is given the request and the workspace of whoever sent it.

// Laying out the same text twice gives the same drawing, so the last few are kept: 60 at
// most, and no more than about 6,000 companies between them, which is some 25 MB.
const cache = new Map();
const sizeOf = (laid) => laid.model?.entities.length ?? 0;
function keep(key, laid) {
  cache.set(key, laid);
  let held = [...cache.values()].reduce((n, x) => n + sizeOf(x), 0);
  for (const [old, x] of cache) {
    if (cache.size === 1 || (cache.size <= 60 && held <= 6000)) break;
    cache.delete(old); held -= sizeOf(x);
  }
}
async function layOut(name, input, text, layoutHint) {
  const key = `${name}|${revOf(input ?? text)}|${JSON.stringify(layoutHint ?? null)}`;
  if (cache.has(key)) {
    const hit = cache.get(key);
    cache.delete(key); cache.set(key, hit);
    return hit;
  }
  const r = await pool.run('open', { name, text, bytes: input }, { layoutHint });
  keep(key, r);
  return r;
}

/** What the browser needs to draw and edit one chart. */
const view = (doc, laid) => ({
  ok: true, path: doc.path, rev: doc.rev, text: doc.text, readOnly: !!doc.readOnly,
  model: laid.model ?? null,
  geometry: laid.geometry ?? null, payload: laid.payload,
});

async function open({ path }, { store }) {
  const doc = await store.read(path);
  const register = REGISTER.test(doc.file);
  const laid = await layOut(doc.file, register ? doc.bytes : undefined, doc.text);
  return view(register ? { ...doc, text: '' } : doc, laid);
}

/** Apply a patch, save, and return the new drawing. Problems such as holdings that add
 * up to 150% are saved and reported on the chart: people fix things one step at a time.
 * Only a patch that is not a valid model at all is refused. */
async function edit({ path, rev, patch }, { store }) {
  const doc = await store.read(path);
  if (doc.readOnly) deny(403, 'read-only', 'samples cannot be changed; make a copy first');
  if (doc.rev !== rev) deny(409, 'conflict', 'this chart was changed somewhere else since you opened it');
  const { yaml, payload, laid } = await pool.run('edit', { name: doc.file, text: doc.text }, patch);
  if (!laid) return { ...payload, ok: false };
  const saved = await store.save(path, rev, yaml);
  saved.path = await renamed(store, doc, laid.model);
  return view({ ...saved, text: yaml }, laid);
}

/** A new title, or a new name for the top company, renames the file as well. */
async function renamed(store, doc, model) {
  const { model: before } = await layOut(doc.file, undefined, doc.text);
  return before && model ? store.follow(doc.path, before, model) : doc.path;
}

/** Replace the whole text: undo, redo and the source view. */
async function save({ path, rev, text }, { store }) {
  if (typeof text !== 'string') deny(400, 'bad-body', 'text must be a string');
  if (text.length > config.maxTextBytes) deny(413, 'too-large', 'this chart is too large');
  const doc = await store.read(path);
  const laid = await layOut(doc.file, undefined, text);
  // A chart that is right but cannot be drawn is kept: the text is the only way to mend it.
  if (!laid.geometry && laid.payload.code !== 'layout-failed') return { ...laid.payload, ok: false };
  const saved = await store.save(path, rev, text);
  if (laid.model) saved.path = await renamed(store, doc, laid.model);
  return view({ ...saved, text }, laid);
}

/** Lay out with a hint or a patch, without saving anything. */
async function preview({ path, layout_hint: hint, patch }, { store }) {
  const doc = await store.read(path);
  if (patch) {
    const { payload, laid } = await pool.run('edit', { name: doc.file, text: doc.text }, patch);
    return laid ? { ok: true, geometry: laid.geometry, payload: laid.payload } : { ...payload, ok: false };
  }
  const register = REGISTER.test(doc.file);
  const laid = await layOut(doc.file, register ? doc.bytes : undefined, doc.text, hint);
  return laid.geometry ? { ok: true, geometry: laid.geometry, payload: laid.payload } : { ...laid.payload, ok: false };
}

/** Turn any accepted text or file into a stored chart. */
async function adopt(source, title, { store }) {
  const made = await pool.run('create', source, { keepNotes: true });
  // Lint errors are kept with the chart and shown on it; an unreadable file is refused.
  if (!made.yaml) return { ...made.payload, ok: false };
  let text = made.yaml, { model } = made;
  const name = title || made.model.diagram?.title || source.name.replace(/\.[^.]+$/, '');
  const tidy = {};
  if (name !== made.model.diagram?.title) tidy.diagram = { title: name };
  // Spreadsheets spell countries out, some rows one way and some another; cards show codes.
  if (REGISTER.test(source.name)) {
    const { countryCode } = await import('../web/js/rows.mjs');
    const countries = made.model.entities.map((e) => ({ id: e.id, jurisdiction: e.jurisdiction && countryCode(e.jurisdiction) }))
      .filter((e, i) => e.jurisdiction && e.jurisdiction !== made.model.entities[i].jurisdiction);
    if (countries.length) tidy.entities = countries;
  }
  if (Object.keys(tidy).length) {
    const r = await pool.run('edit', { name: 'new.yaml', text }, tidy);
    if (r.yaml) { text = r.yaml; model = r.laid?.model ?? model; }
  }
  const { path } = await store.create(model, text, name);
  return { ...await open({ path }, { store }), imported: { format: made.payload.format, counts: made.payload.counts, findings: made.payload.findings } };
}

/** A file sent as base64, if it is of a kind that can be read. */
function uploaded({ name, data }) {
  if (typeof name !== 'string' || !/\.(yaml|yml|json|csv|tsv|xlsx|xlsm)$/i.test(name)) {
    deny(400, 'unsupported-file', 'choose an Excel (.xlsx), CSV, YAML or JSON file');
  }
  if (typeof data !== 'string') deny(400, 'bad-body', 'data must be base64');
  return { name, bytes: Buffer.from(data, 'base64') };
}
const importFile = ({ title, ...file }, at) => adopt(uploaded(file), title, at);

/** How pasted headings will be read, by the same code that will read them. */
async function columns({ text }) {
  if (typeof text !== 'string') deny(400, 'bad-body', 'text must be a string');
  return { ok: true, ...(await import('../src/import/register.mjs')).columnsOf(text.slice(0, 200_000)) };
}

const createChart = ({ title, text }, at) => {
  if (typeof text !== 'string') deny(400, 'bad-body', 'text must be a string');
  return adopt({ name: 'new.yaml', text }, title, at);
};

async function duplicate({ path, title }, at) {
  const doc = await at.store.read(path);
  return adopt(sourceOf(doc), title, at);
}

/* ------------------------------------------------- earlier versions, the bin -- */

const remove = async ({ path }, { store }) => ({ ok: true, from: path.split('/')[0], ...await store.remove(path) });
const inBin = async (_, { store }) => ({ ok: true, days: BIN_DAYS, charts: await store.bin() });
const restore = async ({ from, id }, { store }) => ({ ok: true, ...await store.restore(from, id) });
const discard = async ({ from, id }, { store }) => { await store.discard(from, id); return { ok: true }; };
const history = async ({ path }, { store }) => ({ ok: true, versions: await store.versions(path) });

/** Make an earlier version the current one. The one it replaces is kept as a version too. */
async function goBack({ path, rev, id }, { store }) {
  const doc = await store.read(path), old = await store.version(path, id), laid = await layOut(doc.file, undefined, old.text);
  const saved = await store.save(path, rev, old.text, { keepNow: true });
  if (laid.model) saved.path = await renamed(store, doc, laid.model);
  return view({ ...saved, text: old.text }, laid);
}

/** Between one's own charts and the folder everyone can use. */
async function move({ path, to }, { store }) {
  const doc = await store.read(path), { model } = await layOut(doc.file, undefined, doc.text);
  return { ok: true, ...await store.moveTo(to, path, model) };
}

/* ------------------------------------------------------------- comparing -- */

/** One side of a comparison: a chart kept here, an earlier version of one, or a file sent with the request. */
const version = (given, store) => (!given || typeof given !== 'object' ? store.read(given) : given.version ? store.version(given.path, given.version) : uploaded(given));
const versions = ({ from, to }, { store }) => Promise.all([from, to].map(async (side) => sourceOf(await version(side, store))));

const compare = async (body, at) => pool.run('compare', ...await versions(body, at));
async function compareDeck(body, at) {
  const r = await pool.run('compareDeck', ...await versions(body, at));
  if (!r.bytes) return { ...r.payload, ok: false };
  return { file: r.bytes, type: TYPE.pptx, name: `${clean(r.title) || 'Chart'} - what changed.pptx` };
}

/* ---------------------------------------------------------------- export -- */

const TYPE = { pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', pdf: 'application/pdf', svg: 'image/svg+xml', yaml: 'application/yaml' };

/** A file to download or, on the user's own computer, to save beside the chart; or a JSON refusal. */
async function exportFile({ path, rev, format = 'pptx', draft = false, split = false, page, into, slide, replace = false, save: keep = false }, { store }) {
  const doc = await store.read(path);
  // What is downloaded has to be what was on the screen.
  if (rev && rev !== doc.rev) deny(409, 'conflict', 'this chart was changed somewhere else since you opened it');
  if (!TYPE[format]) deny(400, 'bad-format', `format must be ${Object.keys(TYPE).join(', ')}`);
  const src = sourceOf(doc), ways = { draft: !!draft, split: !!split, page: typeof page === 'string' ? page : undefined };
  const r = format === 'yaml' ? await pool.run('create', src) : format === 'svg' ? await pool.run('render', src, ways) : format === 'pdf' ? await pool.run('pdf', src, ways)
    : await pool.run('export', src, { ...ways, replace: !!replace, slide: Number.isInteger(slide) ? slide : undefined, into: typeof into === 'string' ? Buffer.from(into, 'base64') : undefined });
  const made = r.bytes ?? r.svg ?? r.yaml;
  if (!made) return { ...r.payload, ok: false };
  const file = Buffer.from(made), name = `${doc.readOnly ? clean(r.title) || 'Chart' : doc.file.replace(/\.\w+$/, '')}.${format}`;
  if (keep && config.desktop && !doc.readOnly && format === 'yaml' && /\.ya?ml$/i.test(doc.path)) return { ok: true, saved: doc.path }; // the chart is that file
  if (keep && config.desktop && !doc.readOnly) return { ok: true, saved: await store.saveBeside(doc.path, name, file) };
  return { file, type: TYPE[format], name };
}
const advise = async ({ path }, { store }) => pool.run('advise', sourceOf(await store.read(path)));

/** Open a saved file, or its folder with the file picked out, on the user's own computer. */
async function show({ path, open: launch = false }, { store, dir }) {
  if (!config.desktop) deny(403, 'not-here', 'this server is not on your computer');
  const abs = path ? await store.find(path) : dir, windows = process.platform === 'win32', mac = process.platform === 'darwin';
  const [cmd, args] = windows ? ['explorer.exe', [path && !launch ? `/select,"${abs}"` : `"${abs}"`]] : mac ? ['open', path && !launch ? ['-R', abs] : [abs]] : ['xdg-open', [path && !launch ? join(abs, '..') : abs]];
  const p = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsVerbatimArguments: windows });
  p.on('error', (e) => console.error(JSON.stringify({ level: 'error', path: '/api/show', message: e.message })));
  p.unref();
  return { ok: true };
}
async function fileBy({ filing }, at) {
  if (!FILING.includes(filing)) deny(400, 'bad-filing', `filing must be ${FILING.join(', ')}`);
  at.setFiling(filing);
  return { ok: true, saving: savingIn(at) };
}
const savingIn = (at) => (config.desktop ? { dir: at.dir, filing: at.filing, blocked: config.chartsBlocked || undefined } : undefined);

/* ---------------------------------------------------------------- brand --- */

/** Add a firm's own PowerPoint template: colours and fonts are read from it into a
 * theme, and exports are drawn into it. */
async function addTemplate({ name, data }) {
  let id = String(name ?? '').replace(/\.(potx|pptx)$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  if (!id || !/\.(potx|pptx)$/i.test(name) || typeof data !== 'string') deny(400, 'bad-template', 'choose a PowerPoint template (.potx) or deck (.pptx)');
  const bytes = Buffer.from(data, 'base64');
  // A template of that name may be in use by other charts, so a different one gets a number.
  const stem = id, taken = async (x) => readFile(join(config.dataDir, 'templates', `${x}.potx`)).then((b) => !b.equals(bytes), () => false);
  for (let i = 2; await taken(id); i++) id = `${stem}-${i}`;
  const file = `${id}.potx`;
  const { yaml } = await pool.run('extractTheme', bytes, { id, version: '1.0', source: file });
  await Promise.all(['themes', 'templates'].map((d) => mkdir(join(config.dataDir, d), { recursive: true })));
  await writeFile(join(config.dataDir, 'templates', file), bytes);
  await writeFile(join(config.dataDir, 'themes', `${id}@1.0.yaml`), yaml);
  cache.clear();
  return { ok: true, theme: `${id}@1.0`, template: file };
}

async function bootstrap(_, at) {
  const [charts, samples, bin] = await Promise.all([at.store.charts(), at.store.samples(), at.store.bin()]);
  return { ok: true, charts, samples, themes: folders.themes(), templates: folders.templates(),
    binned: bin.length, person: at.person, saving: savingIn(at), assist: { enabled: !!config.assistKey } };
}

async function ask({ path, finding }, { store }) {
  if (!config.assistKey) return { ok: false, code: 'no-api-key', reason: 'Ask Claude is switched off on this server' };
  const doc = await store.read(path);
  return assist({ key: config.assistKey, name: doc.file, text: doc.text, finding });
}

const GET = {
  '/api/bootstrap': bootstrap,
  '/api/rev': async (q, { store }) => ({ ok: true, rev: (await store.read(q.get('path'))).rev }),
  '/api/theme': async (q) => ({ ok: true, theme: await pool.run('theme', q.get('pin') || undefined) }),
};
const POST = {
  '/api/open': open, '/api/edit': edit, '/api/save': save, '/api/preview': preview,
  '/api/create': createChart, '/api/import': importFile, '/api/columns': columns, '/api/duplicate': duplicate, '/api/delete': remove, '/api/bin': inBin, '/api/bin/restore': restore, '/api/bin/delete': discard,
  '/api/history': history, '/api/history/restore': goBack, '/api/move': move, '/api/show': show, '/api/filing': fileBy, '/api/advise': advise,
  '/api/compare': compare, '/api/compare/deck': compareDeck,
  '/api/export': exportFile, '/api/template': addTemplate, '/api/assist': ask,
};

/* ---------------------------------------------------------------- static -- */

const MIME = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

/**
 * The page's files, read once. Every address in them is written with a version that changes
 * whenever any file does, so a browser can keep them for good: coming back costs one
 * request instead of thirty. The page also names every module it is going to need, which a
 * browser would otherwise find out one level of imports at a time.
 */
function loadStatic() {
  const raw = new Map();
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    const abs = join(dir, e.name);
    if (e.isDirectory()) walk(abs);
    else if (MIME[extname(abs)]) raw.set(`/${relative(join(ROOT, 'web'), abs).split(sep).join('/')}`, readFileSync(abs));
  });
  walk(join(ROOT, 'web'));
  // The browser draws with the engine's own renderer, so the canvas and the exported
  // SVG cannot differ.
  for (const f of ['render/svg.mjs', 'core/metrics.mjs', 'core/shapes.mjs', 'core/patch.mjs']) raw.set(`/engine/${f}`, readFileSync(join(ROOT, 'src', f)));

  const all = createHash('sha256');
  for (const [url, body] of raw) all.update(url).update(body);
  const version = `/v-${all.digest('hex').slice(0, 12)}`;

  const modules = new Set();
  const follow = (url) => {
    if (modules.has(url) || !raw.has(url)) return;
    modules.add(url);
    for (const [, from] of raw.get(url).toString().matchAll(/(?:^|;)(?:import|export)\b[^;]*?['"]([^'"]+)['"](?=;)/gm)) follow(new URL(from, `http://x${url}`).pathname);
  };
  follow('/app.mjs');
  const preload = [...modules].map((url) => `<link rel="modulepreload" href="${url}">\n`).join('')
    + '<link rel="preload" href="/api/bootstrap" as="fetch" crossorigin>\n';

  const files = new Map();
  for (const [url, bytes] of raw) {
    let body = bytes;
    if (/\.(html|mjs)$/.test(url)) {
      const text = url === '/index.html' ? bytes.toString().replace('</head>', `${preload}</head>`) : bytes.toString();
      body = Buffer.from(text.replace(/(["'])(\/[\w./-]+)\1/g, (as, q, to) => (raw.has(to) ? q + version + to + q : as)));
    }
    files.set(url, { body, gz: gzipSync(body, { level: 9 }), type: MIME[extname(url)], etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 20)}"` });
  }
  files.set('/', files.get('/index.html'));
  return { files, version };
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

const COOKIE = 'structchart';
const whose = async (person) => ({ ...await workspaceOf(person), person });
/**
 * Who sent a request: { person }, with no name where nobody is asked who they are, or
 * nothing at all once it has been answered here because they may not come in.
 */
function admitted(req, res, url) {
  if (config.userHeader) {
    const person = String(req.headers[config.userHeader] ?? '').trim();
    if (person) return { person: person.slice(0, 200) };
    deny(401, 'no-access', 'the sign-in in front of this server did not say who you are');
  }
  const people = users.any();
  if (!config.accessKey && !people) return {};
  const holder = (key) => (config.accessKey ? (key && sameKey(key, ownHash) ? {} : undefined) : ((person) => person && { person })(users.whoHas(key)));
  const cookie = (req.headers.cookie ?? '').split(/; */).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const known = holder(cookie);
  const key = req.method === 'GET' && url.pathname === '/' && url.searchParams.get('key');
  if (key && holder(key)) {
    // Swap the key for a cookie, and take it out of the address bar and the history.
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.writeHead(303, { ...HEADERS, location: '/', 'cache-control': 'no-store', 'set-cookie': `${COOKIE}=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${secure}` });
    res.end();
    return undefined;
  }
  if (known) return known;
  const say = people && !config.accessKey ? 'Open structchart with your own sign-in link. Whoever runs this server can give you one.' : 'Open structchart from the Start menu.';
  if (url.pathname.startsWith('/api/')) deny(401, 'no-access', say);
  const page = '<!DOCTYPE html><html lang="en"><meta charset="utf-8"><title>structchart</title><p>' + say + '</p></html>';
  res.writeHead(401, { ...HEADERS, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(page) });
  res.end(page);
  return undefined;
}
const ownHash = createHash('sha256').update(config.accessKey).digest('hex');

async function handle(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { deny(400, 'bad-url', 'malformed address'); }
  if (url.pathname === '/healthz') return sendJson(req, res, 200, { ok: true, version: VERSION });
  if (!hostAllowed(req.headers.host)) deny(421, 'unknown-host', 'this server does not answer to that host name (see ALLOWED_HOSTS)');
  const who = admitted(req, res, url);
  if (!who) return undefined;
  const { person } = who;

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (GET[url.pathname]) return sendJson(req, res, 200, await GET[url.pathname](url.searchParams, await whose(person)));
    if (dev) statics = loadStatic();
    // A page left open while the server was updated still asks for the version it started with.
    const [, version, name] = /^(\/v-[0-9a-f]+)?(\/.*)$/.exec(url.pathname);
    const f = statics.files.get(name);
    if (!f) deny(404, 'not-found', 'no such page');
    const headers = { ...HEADERS, 'content-type': f.type, etag: f.etag, vary: 'accept-encoding',
      'cache-control': version === statics.version ? 'private, max-age=31536000, immutable' : 'no-cache' };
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

  const out = await route(await readJson(req), await whose(person));
  if (!out.file) return sendJson(req, res, 200, out);
  res.writeHead(200, { ...HEADERS, 'content-type': out.type, 'content-length': out.file.length, 'cache-control': 'no-store',
    'content-disposition': `attachment; filename="${out.name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(out.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}` });
  return res.end(out.file);
}

const server = createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (res.headersSent) return res.destroy();
    const known = e instanceof StoreError, status = known ? e.status : e.code === 'busy' ? 503 : e.fromJob && /^[a-z]+(-[a-z]+)+$/.test(e.code ?? '') ? 400 : 500;
    if (status === 500) console.error(JSON.stringify({ level: 'error', path: req.url, message: String(e?.message || e) }));
    if (known && e.status === 413) res.setHeader('connection', 'close');
    const reason = e.code === 'ENOSPC' ? 'the disk is full, so nothing was saved. Free some space and try again'
      : e.code === 'EACCES' || e.code === 'EPERM' || e.code === 'EROFS' ? 'the charts folder cannot be written to, so nothing was saved' : e.message;
    return sendJson(req, res, status, { ok: false, code: status === 500 ? 'server-error' : e.code, reason });
  });
});
server.requestTimeout = 60_000;

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${config.port} is already in use, perhaps by structchart itself: look at http://localhost:${config.port}/, or choose another with --port.` : `The server cannot start: ${e.message}`);
  process.exit(1);
});
server.listen(config.port, config.host, () => {
  const { port } = server.address();
  const host = config.host === '0.0.0.0' || config.host === '::' ? 'localhost' : config.host;
  console.log(JSON.stringify({ ok: true, stage: 'server', version: VERSION, url: `http://${host}:${port}/`, data: config.dataDir, charts: config.chartsDir }));
});

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  server.close(async () => { await pool.close(); process.exit(0); });
  server.closeIdleConnections();
  setTimeout(() => process.exit(0), 5000).unref();
}
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, stop);
// Windows has no polite signal, so the desktop launcher asks instead.
if (config.accessKey) POST['/api/quit'] = async () => { setTimeout(stop, 100); return { ok: true, pid: process.pid }; };
