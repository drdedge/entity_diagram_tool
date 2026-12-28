// The browser edition's stand-ins for Node behave as Node does, where the program relies on it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as real from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import * as fake from '../browser/node/fs.mjs';
import * as fakePath from '../browser/node/path.mjs';
import { inflateRawSync } from '../browser/node/zlib.mjs';
import { createHash as fakeHash } from '../browser/node/crypto.mjs';

const dir = real.mkdtempSync(path.join(tmpdir(), 'structchart-fs-'));
after(() => real.rmSync(dir, { recursive: true, force: true }));

test('files: the same steps give the same results and the same refusals', { skip: process.platform === 'win32' }, () => {
  const steps = [
    ['readFileSync', 'none'], ['mkdirSync', 'a/b'], ['mkdirSync', 'a/b', { recursive: true }], ['mkdirSync', 'a/b'], ['mkdirSync', 'a/b', { recursive: true }],
    ['writeFileSync', 'a/b/one', 'héllo'], ['writeFileSync', 'a/b/one', 'x', { flag: 'wx' }], ['writeFileSync', 'none/one', 'x'], ['appendFileSync', 'a/b/one', ' more'], ['appendFileSync', 'a/log', '1'],
    ['readFileSync', 'a/b/one', 'utf8'], ['readFileSync', 'a/b/one/two'], ['readFileSync', 'a/b'], ['readdirSync', 'a'], ['readdirSync', 'none'], ['readdirSync', 'a/log'],
    ['linkSync', 'a/b/one', 'a/b/two'], ['linkSync', 'a/b/one', 'a/b/two'], ['rmdirSync', 'a/b'], ['renameSync', 'a/b/two', 'a/three'], ['renameSync', 'none', 'a/x'],
    ['mkdirSync', 'c'], ['renameSync', 'a/b', 'c/d'], ['readdirSync', 'c/d'], ['readFileSync', 'c/d/one', 'utf8'], ['mkdirSync', 'e'], ['renameSync', 'e', 'c'], ['renameSync', 'c', 'e'], ['readdirSync', 'e/d'],
    ['unlinkSync', 'a/three'], ['unlinkSync', 'a/three'], ['rmSync', 'e', { recursive: true, force: true }], ['rmSync', 'e', { recursive: true, force: true }], ['readdirSync', ''],
  ];
  const run = (fs, root, [fn, ...args]) => {
    const n = ['linkSync', 'renameSync'].includes(fn) ? 2 : 1;
    try { const r = fs[fn](...args.map((a, i) => (i < n ? path.join(root, a) : a))); return Array.isArray(r) ? [...r].sort() : typeof r === 'string' && !r.startsWith(root) ? r : 'done'; } catch (e) { return e.code; }
  };
  fake.mkdirSync('/w');
  for (const step of steps) assert.deepEqual(run(fake, '/w', step), run(real, dir, step), JSON.stringify(step));
});

test('paths, hashes and unpacking', () => {
  for (const p of ['/a/b.c/d.yaml', '/a', 'x.tar.gz', '/a/.hidden']) for (const f of ['dirname', 'basename', 'extname']) if (p[0] === '/') assert.equal(fakePath[f](p), path.posix[f](p), `${f} ${p}`);
  for (const parts of [['/a/', '../b', 'c'], ['/a', './b/'], ['a', 'b']]) assert.equal(fakePath.join(...parts), path.posix.join(...parts).replace(/(.)\/$/, '$1'));
  for (const as of ['hex', 'base64']) assert.equal(fakeHash('sha256').update('é').digest(as), createHash('sha256').update('é').digest(as));
  const data = Buffer.from('abc'.repeat(50_000)), packed = zlib.deflateRawSync(data);
  assert.ok(Buffer.from(inflateRawSync(packed, { maxOutputLength: data.length })).equals(data));
  assert.throws(() => inflateRawSync(packed, { maxOutputLength: data.length - 1 }), { code: 'ERR_BUFFER_TOO_LARGE' });
  assert.throws(() => inflateRawSync(packed.subarray(0, packed.length - 9)));
});
