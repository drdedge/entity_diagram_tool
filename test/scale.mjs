// How large a group each sheet can hold, how long drawing takes, and what is advised.
//   npm run scale            the table in docs/large-groups.md
//   npm run scale -- 5000    one group of that size: time, memory and advice
import { availableParallelism } from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { advise, exportPdf, render } from '../src/engine.mjs';
import { SHEETS } from '../src/core/sheets.mjs';
import { group } from './corpus.mjs';

const SEEDS = [1, 2, 3], src = (m) => ({ name: 'group.json', model: m });
const START = { slide: 50, a4: 55, a3: 105, a2: 220, a1: 430, a0: 780 };

/** The largest group drawn at a readable size, to within three per cent. */
async function largest(sheet, seed) {
  const fits = async (n) => { const m = group(n, seed); m.diagram.page = sheet; return (await render(src(m))).payload.ok; };
  let lo = Math.round(START[sheet] * 0.6), hi = START[sheet];
  while (!(await fits(lo))) lo = Math.round(lo * 0.7);
  while (await fits(hi)) { lo = hi; hi = Math.round(hi * 1.25); }
  while (hi - lo > Math.max(1, lo * 0.03)) { const mid = (lo + hi) >> 1; if (await fits(mid)) lo = mid; else hi = mid; }
  return lo;
}

if (!isMainThread) {
  parentPort.on('message', async ({ sheet, seed }) => parentPort.postMessage({ sheet, seed, n: await largest(sheet, seed) }));
} else if (process.argv[2]) {
  const n = Number(process.argv[2]), m = group(n);
  const time = async (what, fn) => { const t = performance.now(), r = await fn(); console.log(`${what.padEnd(26)}${(performance.now() - t).toFixed(0).padStart(7)} ms`); return r; };
  await time('one page, A0', () => render(src({ ...m, diagram: { ...m.diagram, page: 'a0' } }), { draft: true }));
  await time('the same as a PDF', () => exportPdf(src(m), { sheet: 'a0', draft: true }));
  const { payload } = await time('advice', () => advise(src(m)));
  console.log(`memory                    ${(process.memoryUsage().rss / 1e6).toFixed(0).padStart(7)} MB\n`);
  console.log(payload.fits ? payload.text : payload.options.map((o) => `${o.id === payload.recommend ? '→' : ' '} ${o.text}`).join('\n'));
} else {
  const jobs = Object.keys(SHEETS).reverse().flatMap((sheet) => SEEDS.map((seed) => ({ sheet, seed }))), got = new Map();
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), jobs.length) }, () => new Promise((done) => {
    const w = new Worker(new URL(import.meta.url), { workerData });
    const next = () => { const j = jobs.shift(); if (j) w.postMessage(j); else { w.terminate(); done(); } };
    w.on('message', ({ sheet, n }) => { got.set(sheet, [...(got.get(sheet) ?? []), n]); next(); });
    next();
  })));
  console.log('sheet   companies that can be read (three generated groups)');
  for (const s of Object.keys(SHEETS)) console.log(`${s.padEnd(8)}${got.get(s).sort((a, b) => a - b).join('  ')}`);
}
