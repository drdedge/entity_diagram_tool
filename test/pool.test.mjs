import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool } from '../server/pool.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)), data = mkdtempSync(join(tmpdir(), 'structchart-'));
after(() => rmSync(data, { recursive: true, force: true }));
const chart = (n) => ({ name: 'a.json', text: JSON.stringify({ diagram: { title: `Chart ${n}` }, entities: [{ id: 'a', name: `Company ${n} Limited` }], holdings: [] }) });
const pool = (options) => createPool({ size: 2, timeoutMs: 8000, workerData: { root, dataDir: data }, ...options });
const threads = () => process.getActiveResourcesInfo().filter((x) => x === 'MessagePort').length;

test('a second worker starts when requests overlap, and is stopped once it has rested', async () => {
  const p = pool({ restMs: 200 });
  try {
    const before = threads();
    await p.run('open', chart(0), {});
    assert.equal(threads(), before);
    const drawn = await Promise.all([1, 2, 3, 4].map((n) => p.run('open', chart(n), {})));
    assert.deepEqual(drawn.map((r) => r.geometry.nodes[0].id), ['a', 'a', 'a', 'a']);
    assert.ok(threads() > before);
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(threads(), before);
    assert.ok((await p.run('open', chart(5), {})).geometry); // the one left still answers
  } finally { await p.close(); }
});

test('a job that takes too long fails alone, and the one behind it is still done', async () => {
  const p = pool({ size: 1, timeoutMs: 1500 });
  const large = { name: 'a.json', text: JSON.stringify({ diagram: { title: 'Large' }, entities: Array.from({ length: 1000 }, (_, i) => ({ id: `e${i}`, name: `Company ${i} Limited` })),
    holdings: Array.from({ length: 2900 }, (_, i) => ({ parent: `e${i % 300}`, child: `e${300 + (i * 7) % 700}`, pct: 1 })) }) };
  try {
    const [slow, next] = await Promise.allSettled([p.run('open', large, {}), p.run('open', chart(1), {})]);
    assert.equal(slow.reason?.code, 'timeout');
    assert.ok(next.value.geometry);
  } finally { await p.close(); }
});

test('a worker that cannot start fails the job instead of leaving it waiting', async () => {
  const p = pool({ workerData: {} });
  try { await assert.rejects(p.run('open', chart(1), {}), /path/); } finally { await p.close(); }
});

test('a full queue refuses at once, and a closed pool takes nothing', async () => {
  const p = pool({ size: 1 });
  try {
    const all = await Promise.all(Array.from({ length: 70 }, (_, n) => p.run('open', chart(n), {}).then(() => 'done', (e) => e.code)));
    assert.equal(all.filter((x) => x === 'busy').length, 6);
    assert.equal(all.filter((x) => x === 'done').length, 64);
  } finally { await p.close(); }
  await assert.rejects(p.run('open', chart(0), {}), /shutting down/);
});
