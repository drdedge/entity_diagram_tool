// What the page can ask for: one handler for each address, given the request and the workspace
// of whoever sent it. The server answers with these over HTTP; the browser edition runs the
// same ones in the page's own worker.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { StoreError, revOf, BIN_DAYS } from './store.mjs';
import { FILING } from './workspace.mjs';
import { clean } from './naming.mjs';

/** What the engine needs to know of a stored chart or an uploaded file. */
const sourceOf = ({ name, text, bytes }) => ({ name, text, bytes });
const REGISTER = /\.(csv|tsv|xlsx|xlsm)$/i;
const deny = (status, code, reason) => { throw new StoreError(status, code, reason); };

/** An error as the status and the words to answer with. */
export function refusal(e) {
  const known = e instanceof StoreError, status = known ? e.status : e.code === 'busy' ? 503 : e.fromJob && /^[a-z]+(-[a-z]+)+$/.test(e.code ?? '') ? 400 : 500;
  const reason = e.code === 'ENOSPC' ? 'the disk is full, so nothing was saved. Free some space and try again'
    : e.code === 'EACCES' || e.code === 'EPERM' || e.code === 'EROFS' ? 'the charts folder cannot be written to, so nothing was saved' : e.message;
  return { status, body: { ok: false, code: status === 500 ? 'server-error' : e.code, reason } };
}

/**
 * `pool` runs the engine; `folders` lists themes and templates; `assist` asks Claude, and
 * `show` opens a folder on the user's own computer, where there is such a thing.
 */
export function createApi({ config, pool, folders, assist, show }) {
  /* ---------------------------------------------------------------- charts -- */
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

  const notHere = () => deny(403, 'not-here', 'this server is not on your computer');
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
      binned: bin.length, person: at.person, saving: savingIn(at), kept: config.kept, assist: { enabled: !!config.assistKey } };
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
    '/api/history': history, '/api/history/restore': goBack, '/api/move': move, '/api/show': show ?? notHere, '/api/filing': fileBy, '/api/advise': advise,
    '/api/compare': compare, '/api/compare/deck': compareDeck,
    '/api/export': exportFile, '/api/template': addTemplate, '/api/assist': ask,
  };
  return { GET, POST };
}
