// Runs engine functions off the main thread. Arguments and results are plain data.
import { parentPort, workerData } from 'node:worker_threads';
import * as engine from '../src/engine.mjs';
import { createAssets } from './assets.mjs';

const assets = createAssets(workerData);
const opts = (o = {}) => ({ ...o, loadTheme: assets.theme, template: assets.template });

const jobs = {
  open: (src, o) => engine.geometry(src, opts(o)),
  lint: (src, o) => engine.lint(src, opts(o)),
  create: (src, o) => engine.create(src, opts(o)),
  render: (src, o) => engine.render(src, opts(o)),
  export: (src, o) => engine.exportDeck(src, opts(o)),
  diff: (a, b, o) => engine.diff(a, b, opts(o)),
  extractTheme: async (bytes, o) => (await import('../src/export/theme-extract.mjs')).extractTheme(bytes, o),
  /** Patch and lay out in one hop: one edit is one round trip. */
  async edit(src, patch, o) {
    const patched = await engine.update(src, patch, opts(o));
    if (!patched.yaml) return { patched };
    const laid = await engine.geometry({ name: src.name, text: patched.yaml }, opts(o));
    return { patched, laid };
  },
};

parentPort.on('message', async ({ fn, args }) => {
  try {
    parentPort.postMessage({ result: await jobs[fn](...args) });
  } catch (e) {
    parentPort.postMessage({ error: String(e?.message || e) });
  }
});
