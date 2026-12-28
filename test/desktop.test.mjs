// The desktop program, on whatever system this is: where charts go, and that the ones an
// earlier version kept elsewhere come along. Installing it is tested on Windows itself, by
// desktop/test-install.ps1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const REPO = fileURLToPath(new URL('..', import.meta.url)), run = promisify(execFile);

test('charts are kept in Documents, by the day they were made', { timeout: 60_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'desktop-')), data = join(home, 'data'), env = { ...process.env, HOME: home, USERPROFILE: home, DATA_DIR: data, PORT: String(20000 + Math.floor(Math.random() * 20000)) };
  delete env.CHARTS_DIR;
  const app = async (...args) => (await run(process.execPath, [join(REPO, 'desktop/desktop.mjs'), ...args], { env })).stdout;
  t.after(async () => { await app('stop').catch(() => {}); rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

  mkdirSync(join(data, 'charts'), { recursive: true });
  const old = join(data, 'charts', 'something.yaml'), made = new Date(2026, 2, 4, 12);
  copyFileSync(join(REPO, 'samples/holdco-stack.yaml'), old);
  utimesSync(old, made, made);

  const url = (await app('start')).trim(), charts = join(home, 'Documents', 'Org Charts');
  assert.equal(JSON.parse(await app('status')).charts, charts);
  assert.deepEqual([readdirSync(charts), existsSync(old)], [['2026-03-04'], false]);
  const key = readFileSync(join(data, 'access-key'), 'utf8');
  const ask = async (path, body) => (await fetch(new URL(path, url), { headers: { cookie: `structchart=${key}`, 'content-type': 'application/json' }, ...(body && { method: 'POST', body: JSON.stringify(body) }) })).json();
  const { charts: [chart], saving } = await ask('/api/bootstrap');
  assert.deepEqual(saving, { dir: charts, filing: 'date' });

  // A download becomes a file beside the chart, and never replaces one that is there.
  const name = chart.path.replace(/^charts\/|\.yaml$/g, '');
  assert.deepEqual(await ask('/api/export', { path: chart.path, save: true }), { ok: true, saved: `charts/${name}.pptx` });
  writeFileSync(join(charts, `${name}.pptx`), 'worked on since');
  assert.equal((await ask('/api/export', { path: chart.path, save: true })).saved, `charts/${name} 2.pptx`);
  assert.equal(readFileSync(join(charts, `${name}.pptx`), 'utf8'), 'worked on since');

  await app('stop');
  assert.equal(JSON.parse(await app('status')).running, false);
  rmSync(data, { recursive: true }); // on Windows this fails while the program is still there
});

test('where Documents cannot be written to, charts are kept with the program and the app is told', { timeout: 60_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'desktop-')), data = join(home, 'data');
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  writeFileSync(join(home, 'Documents'), 'a file, so no folder can be made in it');
  const { stdout } = await run(process.execPath, [join(REPO, 'desktop/desktop.mjs'), 'status'], { env: { ...process.env, HOME: home, USERPROFILE: home, DATA_DIR: data, CHARTS_DIR: '', PORT: '19871' } });
  assert.equal(JSON.parse(stdout).charts, join(data, 'charts'));
});
