// structchart web server. The browser is a view of the drawing and an editor of the
// model; all layout happens in the engine workers. No framework: a routing table, a
// handful of handlers, and static files held in memory.
import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, extname, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { config, ROOT } from './config.mjs';
import { createPool } from './pool.mjs';
import { createApi, refusal } from './api.mjs';
import { StoreError } from './store.mjs';
import { createWorkspaces } from './workspace.mjs';
import { createUsers, sameKey } from './users.mjs';
import { createFolders } from './folders.mjs';
import { assist } from './assist.mjs';

const gz = promisify(gzip);

const shared = { root: ROOT, dataDir: config.dataDir };
const workspaceOf = createWorkspaces(config);
const users = createUsers(config);
const pool = createPool({ size: config.workers, timeoutMs: config.jobTimeoutMs, workerData: shared });
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
const deny = (status, code, reason) => { throw new StoreError(status, code, reason); };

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

const { GET, POST } = createApi({ config, pool, folders: createFolders(shared), assist, show });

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
    const { status, body } = refusal(e);
    if (status === 500) console.error(JSON.stringify({ level: 'error', path: req.url, message: String(e?.message || e) }));
    if (status === 413) res.setHeader('connection', 'close');
    return sendJson(req, res, status, body);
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
