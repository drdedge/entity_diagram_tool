import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));

function start(t) {
  const base = mkdtempSync(join(tmpdir(), 'mcp-'));
  const root = join(base, 'work'), outside = join(base, 'outside');
  mkdirSync(root); mkdirSync(outside);
  copyFileSync(join(REPO, 'samples/holdco-stack.yaml'), join(root, 'chart.yaml'));
  writeFileSync(join(outside, 'secret.yaml'), 'diagram: {title: secret}');
  symlinkSync(join(outside, 'secret.yaml'), join(root, 'link.yaml'));
  symlinkSync(outside, join(root, 'linkdir'));
  const child = spawn(process.execPath, [join(REPO, 'src/cli.mjs'), 'mcp'], { env: { ...process.env, STRUCTCHART_ROOT: root, DATA_DIR: join(base, 'data'), STRUCTCHART_URL: 'http://127.0.0.1:9/' }, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = [], lines = [];
  let text = '';
  child.stdout.on('data', (d) => {
    text += d;
    for (let i; (i = text.indexOf('\n')) >= 0; text = text.slice(i + 1)) {
      const msg = JSON.parse(text.slice(0, i));
      if (waiting.length) waiting.shift()(msg); else lines.push(msg);
    }
  });
  const next = () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => { waiting.push(r); }));
  const raw = (line) => { child.stdin.write(`${line}\n`); return next(); };
  let id = 0;
  const rpc = (method, params) => raw(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
  t.after(() => { child.kill(); rmSync(base, { recursive: true, force: true }); });
  return { root, outside, child, raw, rpc, call, next };
}

test('handshake, listing and protocol errors', async (t) => {
  const s = start(t);
  const hello = (await s.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } })).result;
  assert.equal(hello.protocolVersion, '2025-03-26');
  assert.ok(hello.capabilities.tools);
  assert.notEqual((await s.rpc('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '1999-01-01');
  s.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n\n'); // no reply is due
  assert.deepEqual((await s.rpc('ping')).result, {});
  const { tools } = (await s.rpc('tools/list')).result;
  assert.deepEqual(tools.map((x) => x.name), ['lint', 'guide', 'create', 'update', 'render', 'advise', 'facts', 'diff', 'export', 'verify', 'open_in_app', 'list_app_charts']);
  for (const x of tools) assert.equal(x.inputSchema.type, 'object');
  assert.equal((await s.rpc('nope')).error.code, -32601);
  assert.equal((await s.rpc('tools/call', { name: 'nope' })).error.code, -32602);
  assert.deepEqual([(await s.raw('{oops')).error.code, (await s.raw('{"id":1}')).error.code], [-32700, -32600]);
  const batch = await s.raw('[{"jsonrpc":"2.0","id":"a","method":"ping"},{"jsonrpc":"2.0","method":"x"}]');
  assert.deepEqual(batch, [{ jsonrpc: '2.0', id: 'a', result: {} }]);
});

test('the whole job: import, change, draw, compare, export', async (t) => {
  const s = start(t);
  writeFileSync(join(s.root, 'reg.csv'), 'Company,Owner,%\nTop,,\nMid,Top,100\nOp,Mid,80\nOther shareholders,,\nOp,Other shareholders,20\n');
  const made = await s.call('create', { path: 'reg.csv', out: 'models/reg.yaml' });
  assert.equal(made.isError, false, made.content[0].text);
  assert.deepEqual(JSON.parse(made.content[0].text), made.structuredContent);
  assert.equal(made.structuredContent.out, 'models/reg.yaml');
  const changed = await s.call('update', { path: 'models/reg.yaml', patch: { entities: [{ id: 'op', jurisdiction: 'FR' }] }, out: 'models/reg2.yaml', include_yaml: false });
  assert.equal(changed.structuredContent.ok, true);
  assert.equal(changed.structuredContent.yaml, undefined);
  assert.match(readFileSync(join(s.root, 'models/reg2.yaml'), 'utf8'), /FR/);
  const broken = await s.call('update', { path: 'models/reg.yaml', patch: { holdings: [{ parent: 'top', child: 'nobody', pct: 1 }] }, in_place: true });
  assert.equal(broken.isError, true);
  assert.doesNotMatch(readFileSync(join(s.root, 'models/reg.yaml'), 'utf8'), /nobody/);
  assert.equal((await s.call('lint', { path: 'chart.yaml' })).structuredContent.ok, true);
  const drawn = await s.call('render', { path: 'chart.yaml', include_svg: true });
  assert.equal(drawn.structuredContent.out, 'out/chart.svg');
  assert.equal(readFileSync(join(s.root, 'out/chart.svg'), 'utf8'), drawn.structuredContent.svg);
  assert.equal((await s.call('diff', { from_path: 'models/reg.yaml', to_path: 'models/reg2.yaml' })).structuredContent.ok, true);
  const deck = await s.call('export', { path: 'chart.yaml', out: 'deck.pptx' });
  assert.equal(deck.isError, false, deck.content[0].text);
  assert.ok(existsSync(join(s.root, 'deck.pptx')));
});

test('files outside the folder stay out of reach', async (t) => {
  const s = start(t);
  const code = async (name, args) => { const r = await s.call(name, args); assert.equal(r.isError, true); return r.structuredContent.code; };
  for (const path of ['../outside/secret.yaml', join(s.outside, 'secret.yaml'), 'link.yaml', 'linkdir/secret.yaml', '/etc/none.yaml']) assert.equal(await code('lint', { path }), 'outside-root', path);
  assert.equal(await code('lint', { path: 'missing.yaml' }), 'file-not-found');
  assert.equal(await code('lint', { path: '/etc/passwd' }), 'unsupported-file');
  for (const out of ['../outside/x.svg', join(s.outside, 'x.svg'), 'linkdir/x.svg', 'linkdir/new/x.svg']) assert.equal(await code('render', { path: 'chart.yaml', out }), 'outside-root', out);
  assert.equal(await code('create', { path: 'chart.yaml', out: 'link.yaml' }), 'cannot-write-output');
  assert.equal(await code('render', { path: 'chart.yaml', out: 'run.sh' }), 'unsupported-output');
  assert.equal(await code('create', { path: 'chart.yaml', out: 'x.mjs' }), 'unsupported-output');
  assert.equal(readFileSync(join(s.outside, 'secret.yaml'), 'utf8'), 'diagram: {title: secret}');
  assert.equal(existsSync(join(s.outside, 'new')), false);
});

test('bad arguments are explained', async (t) => {
  const s = start(t);
  for (const [name, args, re] of [['lint', {}, /needs "path"/], ['lint', { path: 3 }, /"path" must be text/], ['render', { path: 'chart.yaml', file: 'x' }, /no argument "file"/], ['update', { path: 'chart.yaml', patch: 'x' }, /"patch"/]]) {
    const r = await s.call(name, args);
    assert.equal(r.isError, true);
    assert.match(r.structuredContent.reason, re);
  }
  assert.equal((await s.call('lint', { path: 'chart.yaml', sheet: null })).structuredContent.ok, true);
});

test('an agent can look at what it made', async (t) => {
  const s = start(t);
  const { content, structuredContent: seen } = await s.call('render', { path: 'chart.yaml' });
  const png = Buffer.from(content[1].data, 'base64');
  assert.deepEqual([content[1].type, content[1].mimeType, png.toString('latin1', 1, 4), png.readUInt32BE(16), png.readUInt32BE(20)], ['image', 'image/png', 'PNG', 1600, 900]);
  assert.equal(content.length, 2);
  assert.equal('image' in seen, false, 'the picture is not repeated in the text');
  assert.equal((await s.call('render', { path: 'chart.yaml', image: false })).content.length, 1);
  const close = await s.call('render', { path: 'chart.yaml', focus: 'falcon bidco limited' });
  assert.notEqual(close.content[1].data, content[1].data);
  assert.equal((await s.call('render', { path: 'chart.yaml', focus: 'Nobody' })).structuredContent.code, 'unknown-company');
  assert.ok((await s.call('render', { path: 'chart.yaml', split: true })).content.length >= 2);
});

test('the example in the guide is a chart without problems', async (t) => {
  const s = start(t);
  const { guide } = (await s.call('guide', {})).structuredContent;
  const [table, model] = [/## A spreadsheet[^]*?\n\n((?: {4}.*\n)+)/, /## A model\n\n((?: {4}.*\n)+)/].map((re) => re.exec(guide)[1].replace(/^ {4}/gm, ''));
  const made = (await s.call('create', { text: model, out: 'm.yaml' })).structuredContent;
  assert.deepEqual([made.ok, made.findings], [true, []]);
  assert.equal((await s.call('create', { text: table })).structuredContent.counts.holdings, 3);
  assert.equal((await s.call('create', {})).structuredContent.code, 'bad-arguments');
});

test('a chart can be handed to the user and picked up again', async (t) => {
  const s = start(t);
  const put = (await s.call('open_in_app', { path: 'chart.yaml', title: 'For review' })).structuredContent;
  const [, day] = /^app:([\d-]+)\/For review\.yaml$/.exec(put.chart);
  assert.deepEqual([put.url, put.app_running], [`http://127.0.0.1:9/#/charts/${day}/For%20review.yaml`, false]);
  assert.equal((await s.call('list_app_charts', {})).structuredContent.charts[0].chart, put.chart);
  const patch = { entities: [{ id: 'bidco', name: 'Falcon Bidder Limited' }] };
  assert.equal((await s.call('update', { path: put.chart, patch, in_place: true })).structuredContent.out, put.chart);
  assert.ok((await s.call('facts', { path: put.chart })).structuredContent.companies.some((c) => c.name === 'Falcon Bidder Limited'));
  // A deck of it goes beside it, where the user will look.
  const deck = (await s.call('export', { path: put.chart })).structuredContent;
  assert.ok(deck.verified.ok && deck.out.endsWith(join(day, 'For review.pptx')), deck.out);
  const renamed = (await s.call('update', { path: put.chart, patch: { diagram: { title: 'Agreed' } }, in_place: true })).structuredContent;
  assert.equal(renamed.out, `app:${day}/Agreed.yaml`);
  assert.equal((await s.call('facts', { path: 'app:../../work/chart.yaml' })).structuredContent.code, 'bad-path');
});

test('a large group gets advice that can be applied, and a PDF of the page it advises', async (t) => {
  const s = start(t), { group } = await import('./corpus.mjs');
  writeFileSync(join(s.root, 'big.json'), JSON.stringify(group(80, 1)));
  const said = (await s.call('advise', { path: 'big.json' })).structuredContent, best = said.options.find((o) => o.id === said.recommend);
  assert.equal(said.fits, false);
  assert.equal((await s.call('update', { path: 'big.json', patch: best.patch, in_place: true })).structuredContent.ok, true);
  const drawn = await s.call('render', { path: 'big.json', out: 'big.pdf' });
  assert.deepEqual([drawn.structuredContent.ok, drawn.structuredContent.out, drawn.content[1].type], [true, 'big.pdf', 'image']);
  assert.equal(readFileSync(join(s.root, 'big.pdf')).subarray(0, 5).toString(), '%PDF-');
});
