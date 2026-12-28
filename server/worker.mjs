// Runs engine functions off the main thread. Arguments and results are plain data, and
// only what the server uses is sent back: everything returned is copied between threads.
import { parentPort, workerData } from 'node:worker_threads';
import * as engine from '../src/engine.mjs';
import { createAssets } from './assets.mjs';

const assets = createAssets(workerData);
const opts = (o = {}) => ({ ...o, loadTheme: assets.theme, template: assets.template });
const drawing = async (src, o) => { const { model, geometry, payload } = await engine.geometry(src, opts(o)); return { model, geometry, payload }; };
const file = ({ model, payload, svg, bytes }) => ({ title: model?.diagram?.title, payload, svg, bytes });

/** Two versions as models that can be compared: the later one takes on the ids the
 * earlier one uses, and what a spreadsheet cannot say is not read as removed. */
async function versions(from, to) {
  const { alignIds, fillIn } = await import('./compare.mjs');
  const made = [];
  for (const [side, src] of [['from', from], ['to', to]]) {
    const { yaml, model, payload } = await engine.create(src, opts());
    if (!yaml) return { refused: { ...payload, ok: false, side } };
    made.push({ model, sheet: /\.(csv|tsv|xlsx)$/i.test(src.name) });
  }
  const [a, b] = made;
  let before = a.model, after = alignIds(a.model, b.model);
  if (a.sheet && !b.sheet) before = fillIn(before, after); else if (b.sheet && !a.sheet) after = fillIn(after, before);
  const drawn = await engine.diff({ name: 'version.json', model: before }, { name: 'version.json', model: after }, opts({ render: true, draft: true }));
  return { before, after, outlines: !a.sheet === !b.sheet, geometry: drawn.geometry, payload: drawn.payload };
}

const jobs = {
  open: drawing,
  create: async (src, o) => { const { model, yaml, payload } = await engine.create(src, opts(o)); return { model, yaml, payload }; },
  render: async (src, o) => file(await engine.render(src, opts(o))),
  export: async (src, o) => file(await engine.exportDeck(src, opts(o))),
  theme: (pin) => assets.theme(pin),
  /** What changed between two versions, in words and drawn as one chart. */
  async compare(from, to) {
    const v = await versions(from, to);
    if (v.refused) return v.refused;
    const { describe } = await import('./compare.mjs');
    const about = (m) => ({ title: m.diagram?.title, as_at: m.diagram?.as_at });
    return { ok: true, from: about(v.before), to: about(v.after), changes: describe(v.before, v.after, v), geometry: v.geometry ?? null, draft: !!v.payload.draft,
      reason: v.geometry ? undefined : v.payload.reason };
  },
  /** A comparison as a slide of its own. */
  async compareDeck(from, to) {
    const v = await versions(from, to);
    if (v.refused) return { payload: v.refused };
    if (!v.geometry) return { payload: v.payload };
    const { exportPptx } = await import('../src/export/pptx.mjs');
    const { target = {}, theme, title } = v.after.diagram ?? {};
    const deck = exportPptx({ geometry: v.geometry, theme: assets.theme(theme), draft: v.payload.draft, template: assets.template(target.template), layout: target.layout });
    return { title, payload: v.payload, bytes: deck.bytes };
  },
  async extractTheme(bytes, o) {
    const { readPackage } = await import('../src/export/package.mjs');
    const slides = [...readPackage(bytes).keys()].filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n)).length;
    // They would be in every deck made from it, notes and all, for everyone using this server.
    if (slides) throw new Error(`It has ${slides === 1 ? 'a slide' : `${slides} slides`} in it, which would be added to every chart. Delete ${slides === 1 ? 'it' : 'them'} in PowerPoint, save, and choose the file again. The colours, fonts and layouts stay.`);
    return (await import('../src/export/theme-extract.mjs')).extractTheme(bytes, o);
  },
  /** Patch and lay out in one hop: one edit is one round trip. */
  async edit(src, patch) {
    const { model, yaml, payload } = await engine.update(src, patch, opts());
    return { yaml, payload, laid: yaml && await drawing({ name: src.name, model }) };
  },
};

parentPort.on('message', async ({ fn, args }) => {
  try {
    const result = await jobs[fn](...args), whole = result?.bytes?.byteLength === result?.bytes?.buffer.byteLength;
    parentPort.postMessage({ result }, result?.bytes && whole ? [result.bytes.buffer] : []);
  } catch (e) {
    parentPort.postMessage({ error: String(e?.message || e) });
  }
});
parentPort.postMessage({ ready: true });
