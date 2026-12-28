import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const data = mkdtempSync(join(tmpdir(), 'structchart-'));
let child, base, port;

before(async () => {
  child = spawn(process.execPath, ['server/index.mjs', '--port', '0', '--data', data],
    { cwd: new URL('..', import.meta.url), env: { ...process.env, HOST: '127.0.0.1', ANTHROPIC_API_KEY: '', JOB_TIMEOUT_MS: '8000' }, stdio: ['ignore', 'pipe', 'inherit'] });
  const [line] = await once(child.stdout, 'data');
  base = JSON.parse(line).url.replace(/\/$/, '');
  port = new URL(base).port;
});
after(() => { child.kill('SIGKILL'); rmSync(data, { recursive: true, force: true }); });

async function post(path, body, headers = {}) {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const json = (res.headers.get('content-type') ?? '').includes('json');
  return { status: res.status, headers: res.headers, body: json ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}
const raw = (options) => new Promise((resolve, reject) => {
  request({ host: '127.0.0.1', port, ...options }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
});
const SAMPLE = 'samples/holdco-stack.yaml';
const copy = async (title) => (await post('/api/duplicate', { path: SAMPLE, title })).body;

test('open, edit, undo round-trips the exact text', async () => {
  const doc = await copy('Round trip');
  assert.match(doc.path, /^charts\/\d{4}-\d\d-\d\d\/Round trip\.yaml$/);
  const id = doc.model.entities[0].id;
  const edited = (await post('/api/edit', { path: doc.path, rev: doc.rev, patch: { entities: [{ id, name: 'Renamed Limited' }] } })).body;
  assert.equal(edited.model.entities.find((e) => e.id === id).name, 'Renamed Limited');
  const undone = (await post('/api/save', { path: doc.path, rev: edited.rev, text: doc.text })).body;
  assert.equal(undone.rev, doc.rev);
});

test('an edit that leaves a problem is saved and reported, not refused', async () => {
  const text = 'diagram: {title: Sum}\nentities: [{id: a, name: A Limited}, {id: b, name: B Limited}, {id: c, name: C Limited}]\nholdings: [{parent: a, child: c, pct: 100}]\n';
  const doc = (await post('/api/create', { text })).body;
  const r = (await post('/api/edit', { path: doc.path, rev: doc.rev, patch: { holdings: [{ parent: 'b', child: 'c', pct: 50 }] } })).body;
  assert.equal(r.ok, true);
  assert.equal(r.payload.ok, false);
  assert.ok(r.payload.findings.length);
});

test('a stale tab cannot overwrite newer work', async () => {
  const doc = await copy('Two tabs');
  const { id } = doc.model.entities[0];
  const results = await Promise.all(['A', 'B', 'C', 'D'].map((n) => post('/api/edit',
    { path: doc.path, rev: doc.rev, patch: { entities: [{ id, name: `${n} Limited` }] } })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409]);
});

test('samples are read-only', async () => {
  const doc = (await post('/api/open', { path: SAMPLE })).body;
  assert.equal(doc.readOnly, true);
  assert.equal((await post('/api/edit', { path: SAMPLE, rev: doc.rev, patch: { diagram: { title: 'x' } } })).status, 403);
  assert.equal((await post('/api/save', { path: SAMPLE, rev: doc.rev, text: doc.text })).status, 403);
  assert.equal((await post('/api/delete', { path: SAMPLE })).status, 403);
});

test('no request can reach outside the workspace', async () => {
  for (const path of ['../package.json', 'charts/../../package.json', '/etc/passwd', 'src/cli.mjs', 'charts/..\\x.yaml', 'charts/.hidden.yaml', 'charts/a\0.yaml', null, {}]) {
    assert.equal((await post('/api/open', { path })).status, 400, String(path));
  }
  const made = (await post('/api/create', { title: '../../../evil', text: 'diagram: {title: E}\nentities: [{id: a, name: A}]\nholdings: []' })).body;
  assert.match(made.path, /^charts\/[\d-]+\/evil\.yaml$/);
  for (const path of ['/../package.json', '/%2e%2e/package.json', '/src/cli.mjs']) assert.equal(await raw({ path }), 404);
});

test('a symlink in the workspace is not followed', async () => {
  symlinkSync(fileURLToPath(new URL('../package.json', import.meta.url)), join(data, 'charts', 'link.yaml'));
  assert.equal((await post('/api/open', { path: 'charts/link.yaml' })).status, 400);
});

test('cross-site, rebinding and malformed requests are refused', async () => {
  const doc = { path: SAMPLE };
  assert.equal((await post('/api/open', doc, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post('/api/open', doc, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/api/open', doc, { origin: 'null' })).status, 403);
  assert.equal((await post('/api/open', doc, { origin: base })).status, 200);
  assert.equal((await post('/api/open', doc, { 'content-type': 'text/plain' })).status, 415);
  assert.equal(await raw({ path: '/', headers: { host: 'evil.example' } }), 421);
  assert.equal(await raw({ path: '//' }), 400);
  assert.equal(await raw({ path: '/healthz' }), 200);
});

test('the page names all its modules, at addresses that can be kept for good', async () => {
  const res = await fetch(`${base}/`), html = await res.text();
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  const { version } = /src="(?<version>\/v-[0-9a-f]{12})\/app\.mjs"/.exec(html).groups;
  const named = new Set([...html.matchAll(/rel="modulepreload" href="([^"]+)"/g)].map((m) => m[1]));
  const seen = new Set(), later = new Set();
  const follow = async (url) => {
    if (seen.has(url)) return;
    seen.add(url);
    const file = await fetch(base + url), text = await file.text();
    assert.equal(file.status, 200, url);
    assert.match(file.headers.get('cache-control'), /immutable/, url);
    assert.ok(url.startsWith(version), url);
    for (const [, lazy, from] of text.matchAll(/(?:from |^import |(import\())'([./][^']+)'/gm)) {
      const to = new URL(from, base + url).pathname;
      if (lazy) later.add(to); else await follow(to);
    }
  };
  await follow(`${version}/app.mjs`);
  assert.deepEqual([...named].sort(), [...seen].sort());
  for (const url of later) assert.equal((await fetch(base + url)).status, 200, url);
  // A page from before an update, and anyone asking for the plain address, must check each time.
  for (const url of ['/app.mjs', '/v-000000000000/app.mjs']) {
    const old = await fetch(base + url);
    assert.equal(old.headers.get('cache-control'), 'no-cache');
    assert.equal((await fetch(base + url, { headers: { 'if-none-match': old.headers.get('etag') } })).status, 304);
  }
  assert.equal((await fetch(`${base}${version}/server/index.mjs`)).status, 404);
});

test('downloads carry the chart title as the file name', async () => {
  const doc = await copy('Project Ünïcode – Structure');
  const svg = await post('/api/export', { path: doc.path, format: 'svg' });
  assert.match(svg.headers.get('content-disposition'), /filename\*=UTF-8''Project%20/);
  assert.match(svg.body.toString(), /^<\?xml/);
  const pptx = await post('/api/export', { path: doc.path });
  assert.equal(pptx.status, 200);
  assert.equal(pptx.body.subarray(0, 2).toString(), 'PK');
});

test('a hostile chart cannot stall the server', async () => {
  const text = 'diagram: {title: Slow}\nentities:\n  - {id: a, name: A}\n  - {id: b, name: B, rank_hint: 3000000}\nholdings: [{parent: a, child: b, pct: 100}]\n';
  const slow = post('/api/create', { text });
  const t = performance.now();
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.ok(performance.now() - t < 500);
  await slow;
  assert.equal((await post('/api/open', { path: SAMPLE })).status, 200);
});

test('two versions are compared, and a file can be one of them', async () => {
  const doc = await copy('Compared');
  const [top] = doc.model.entities;
  const later = structuredClone(doc.model); later.entities[0].name = 'Renamed Limited';
  const file = { name: 'later.json', data: Buffer.from(JSON.stringify(later)).toString('base64') };
  const r = (await post('/api/compare', { from: doc.path, to: file })).body;
  assert.equal(r.ok, true);
  assert.deepEqual(r.changes, [{ type: 'changed', id: top.id, title: 'Renamed Limited', lines: [`Renamed from ${top.name}`] }]);
  assert.ok(r.geometry.nodes.length);
  assert.deepEqual((await post('/api/compare', { from: doc.path, to: doc.path })).body.changes, []);
  assert.equal((await post('/api/compare/deck', { from: doc.path, to: file })).body.subarray(0, 2).toString(), 'PK');
  assert.equal((await post('/api/compare', { from: doc.path, to: { name: 'x.exe', data: '' } })).status, 400);
  assert.equal((await post('/api/compare', { from: doc.path, to: '../package.json' })).status, 400);
  const bad = (await post('/api/compare', { from: doc.path, to: { name: 'bad.csv', data: Buffer.from('Colour,Size\nred,4\n').toString('base64') } })).body;
  assert.deepEqual([bad.ok, bad.side], [false, 'to']);
});

test('countries spelled out in a spreadsheet become the codes cards show', async () => {
  const data = Buffer.from('Company,Country,Owned by,%\nA Limited,United Kingdom,,\nB SAS,France,A Limited,100\nC Limited,uk,A Limited,100\nD,Atlantis,A Limited,100\n').toString('base64');
  const made = (await post('/api/import', { name: 'countries.csv', data })).body;
  assert.deepEqual(made.model.entities.map((e) => e.jurisdiction), ['GB', 'FR', 'GB', 'Atlantis']);
});

test('with an access key, only a browser opened with it gets in', async (t) => {
  const key = 'a'.repeat(64), dir = mkdtempSync(join(tmpdir(), 'structchart-'));
  const own = spawn(process.execPath, ['server/index.mjs', '--port', '0', '--data', dir], { cwd: new URL('..', import.meta.url), env: { ...process.env, HOST: '127.0.0.1', ACCESS_KEY: key }, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { own.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  const { url } = JSON.parse((await once(own.stdout, 'data'))[0]);
  const at = async (path, init) => fetch(new URL(path, url), { redirect: 'manual', ...init });
  for (const path of ['/', '/app.mjs', '/api/bootstrap', '/?key=', `/?key=${'b'.repeat(64)}`, `/api/bootstrap?key=${key}`]) assert.equal((await at(path)).status, 401, path);
  assert.equal((await at('/healthz')).status, 200);
  const quit = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
  assert.equal((await at('/api/quit', quit)).status, 401);
  const let_in = await at(`/?key=${key}`), cookie = let_in.headers.get('set-cookie');
  assert.deepEqual([let_in.status, let_in.headers.get('location')], [303, '/']);
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const headers = { cookie: cookie.split(';')[0] };
  assert.equal((await at('/', { headers })).status, 200);
  assert.equal((await at('/api/quit', { ...quit, headers: { ...quit.headers, ...headers } })).status, 200);
  assert.equal((await once(own, 'exit'))[0], 0);
});

test('without an access key the server cannot be asked to stop', async () => {
  assert.equal((await post('/api/quit', {})).status, 404);
});

test('the version of a chart can be asked for on its own', async () => {
  const doc = await copy('Version');
  const rev = async () => (await (await fetch(`${base}/api/rev?path=${encodeURIComponent(doc.path)}`)).json()).rev;
  assert.equal(await rev(), doc.rev);
  const edited = (await post('/api/edit', { path: doc.path, rev: doc.rev, patch: { diagram: { title: 'Newer' } } })).body;
  assert.equal(await rev(), edited.rev);
});

test('import notes stay with the chart until they are read', async () => {
  const csv = 'Company,Owner,%,Status\nB,A,100,Sold\n';
  const made = (await post('/api/import', { name: 'group.csv', data: Buffer.from(csv).toString('base64') })).body;
  const [note] = (await post('/api/open', { path: made.path })).body.model.annotations;
  assert.equal(note.author, 'import');
  assert.match(note.text, /Sold/);
  const read = (await post('/api/edit', { path: made.path, rev: made.rev, patch: { remove_annotations: [note] } })).body;
  assert.equal(read.model.annotations, undefined);
});

test('a download is of the version on the screen', async () => {
  const doc = await copy('Stale');
  const r = await post('/api/edit', { path: doc.path, rev: doc.rev, patch: { diagram: { title: 'Newer' } } });
  assert.equal((await post('/api/export', { path: doc.path, rev: doc.rev })).status, 409);
  assert.equal((await post('/api/export', { path: doc.path, rev: r.body.rev })).status, 200);
});

test('a deck is not taken as a template with its slides, nor another chart replaced unasked', async () => {
  const one = await copy('One'), deck = (await post('/api/export', { path: one.path })).body.toString('base64');
  const taken = await post('/api/template', { name: 'IC paper.pptx', data: deck });
  assert.match(taken.body.reason, /a slide in it/);
  const two = (await post('/api/create', { title: 'Two', text: 'diagram: {title: Two}\nentities: [{id: x, name: Heron Limited}, {id: y, name: Wren Limited}]\nholdings: [{parent: x, child: y, pct: 100}]\n' })).body;
  const no = (await post('/api/export', { path: two.path, into: deck })).body;
  assert.equal(no.code, 'different-chart');
  assert.match(no.reason, /"One"/);
  assert.equal((await post('/api/export', { path: two.path, into: deck, replace: true })).body.length > 5000, true);
  assert.equal((await post('/api/export', { path: one.path, into: deck })).body.length > 5000, true, 'its own chart needs no question');
});

test('pasted headings are described as they will be read', async () => {
  const r = (await post('/api/columns', { text: 'Company,Ultimate parent,Immediate parent,Indirect interest %,Direct %\nB,Top,Mid,36,60' })).body;
  assert.deepEqual([r.from, r.columns.name, r.columns.parent, r.columns.pct], [1, 0, 2, 4]);
});

test('a deleted chart can be put back, and an earlier version made current', async () => {
  const doc = await copy('Kept safe');
  const edited = (await post('/api/edit', { path: doc.path, rev: doc.rev, patch: { diagram: { title: 'Kept safer' } } })).body;
  assert.match(edited.path, /\/Kept safer\.yaml$/);
  const [first] = (await post('/api/history', { path: edited.path })).body.versions;
  const seen = (await post('/api/compare', { from: { path: edited.path, version: first.id }, to: edited.path })).body;
  assert.deepEqual([seen.from.title, seen.to.title], ['Kept safe', 'Kept safer']);
  const back = (await post('/api/history/restore', { path: edited.path, rev: edited.rev, id: first.id })).body;
  assert.deepEqual([back.text, back.path], [doc.text, doc.path]);
  const { from, id } = (await post('/api/delete', { path: doc.path })).body;
  assert.equal((await post('/api/open', { path: doc.path })).status, 404);
  assert.ok((await post('/api/bin', {})).body.charts.some((c) => c.id === id));
  assert.equal((await post('/api/bin/restore', { from, id })).body.path, doc.path);
  assert.equal((await post('/api/open', { path: doc.path })).body.text, doc.text);
});

test('a PDF is exported on any sheet, advice is given, and mistakes in a request are not server errors', async () => {
  const doc = await copy('On paper');
  const pdf = await post('/api/export', { path: doc.path, format: 'pdf', page: 'a3' });
  assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');
  assert.match(pdf.headers.get('content-disposition'), /On paper\.pdf/);
  assert.equal((await post('/api/advise', { path: doc.path })).body.fits, true);
  assert.equal((await post('/api/template', { name: 'x.potx', data: 'AAAA' })).status, 400);
  assert.equal((await post('/api/show', { path: doc.path })).status, 403);
});

test('people on the list see their own charts, and nobody else gets in', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'structchart-people-')), env = { ...process.env, HOST: '127.0.0.1', DATA_DIR: dir };
  const cwd = new URL('..', import.meta.url), add = (name) => /key=(\S+)/.exec(execFileSync(process.execPath, ['server/users.mjs', 'add', name], { cwd, env }))[1];
  const keys = { ann: add('ann'), bo: add('bo') };
  const other = spawn(process.execPath, ['server/index.mjs', '--port', '0'], { cwd, env, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const at = JSON.parse((await once(other.stdout, 'data'))[0]).url;
    const ask = (key, path, body) => fetch(at + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(key && { cookie: `structchart=${key}` }) }, body: body && JSON.stringify(body) });
    assert.deepEqual(await Promise.all([undefined, 'wrong'].map(async (k) => (await ask(k, 'api/bootstrap')).status)), [401, 401]);
    const signIn = await fetch(`${at}?key=${keys.ann}`, { redirect: 'manual' });
    assert.deepEqual([signIn.status, signIn.headers.get('location')], [303, '/']);
    const made = await (await ask(keys.ann, 'api/duplicate', { path: SAMPLE, title: 'Private' })).json();
    const boot = async (who) => (await ask(keys[who], 'api/bootstrap')).json();
    assert.deepEqual([(await boot('ann')).charts.length, (await boot('bo')).charts.length, (await boot('bo')).person], [1, 0, 'bo']);
    assert.equal((await ask(keys.bo, 'api/open', { path: made.path })).status, 404);
    const moved = await (await ask(keys.ann, 'api/move', { path: made.path, to: 'shared' })).json();
    assert.equal((await (await ask(keys.bo, 'api/open', { path: moved.path })).json()).ok, true);
    execFileSync(process.execPath, ['server/users.mjs', 'remove', 'bo'], { cwd, env });
    assert.equal((await ask(keys.bo, 'api/bootstrap')).status, 401);
  } finally { other.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); }
});
