// Where charts are kept: one YAML file each, in folders by date or by company, in a place the
// user can find. A chart is addressed as `charts/<folder>/<file>`, `shared/...` where people
// have charts of their own, or `samples/<file>`. Nothing else resolves, so no request can
// name a file outside those folders.
//
// Earlier versions and deleted charts are kept apart, in `keepDir`, under the same names.
import { lstat, mkdir, open, readFile, writeFile, rename, readdir, realpath, rm, rmdir, stat, unlink, link, utimes } from 'node:fs/promises';
import { appendFileSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { clean, fileUnder, nameOf } from './naming.mjs';

export class StoreError extends Error {
  constructor(status, code, reason) { super(reason); this.status = status; this.code = code; }
}

const PART = /^[\p{L}\p{N}][\p{L}\p{N} ._()&+'-]{0,118}$/u, DEEPEST = 4;
const CHART = /\.(yaml|yml|json)$/i, SAMPLE = /\.(yaml|yml|json|csv|tsv|xlsx)$/i, EXPORT = /\.(pptx|pdf|svg|yaml)$/i;
export const revOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const noSuch = () => new StoreError(400, 'bad-path', 'that is not a chart in this workspace');

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
/** While someone is working, one version is kept for every ten minutes. */
const APART = 10 * MINUTE;
export const BIN_DAYS = 30;
/** Of the versions made at these times: all of the last day, one a day for a month, one a month before that. */
export function thin(times, now) {
  const seen = new Set();
  return [...times].sort((a, b) => b - a).filter((t) => {
    if (now - t < DAY) return true;
    const slot = new Date(t).toISOString().slice(0, now - t < 31 * DAY ? 10 : 7);
    return !seen.has(slot) && seen.add(slot);
  });
}

const titleOf = (text, file) => {
  const quoted = /"title"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(text.slice(0, 4000))?.[1];
  if (quoted) { try { return JSON.parse(quoted); } catch { /* not JSON after all */ } }
  const m = /^\s*"?title"?:\s*(.+?),?\s*$/m.exec(text.slice(0, 4000)) || /^# title:\s*(.+)$/m.exec(text.slice(0, 2000));
  if (!m) return file.replace(/\.[^.]+$/, '');
  const v = m[1].trim();
  if (/^".*"$/.test(v)) { try { return JSON.parse(v); } catch { /* fall through */ } }
  return v.replace(/^['"]|['"]$/g, '');
};

/** One folder of charts, addressed as `<kind>/...`. */
function shelf({ kind, root, keep, readOnly, filing = 'date' }) {
  const pattern = readOnly ? SAMPLE : CHART;
  const history = keep && join(keep, 'history'), bin = keep && join(keep, 'bin');

  // Charts that were renamed in the last day, for pages that still know the old name. Kept in
  // a file, one line for each, because an AI agent renames charts from a process of its own.
  const movedFile = keep && join(keep, `moved-${kind}.txt`), renames = new Map();
  let size = 0;
  const moved = () => {
    let now = 0;
    try { now = movedFile ? statSync(movedFile).size : 0; } catch { /* nothing has been renamed */ }
    if (now !== size) {
      size = now;
      renames.clear();
      for (const line of now ? readFileSync(movedFile, 'utf8').split('\n') : []) {
        const [at, from, to] = line.split('\t');
        if (!to || Date.now() - Number(at) > DAY) continue;
        renames.delete(to);
        renames.set(from, to);
      }
      if (size > 100_000) writeFileSync(movedFile, [...renames].map(([from, to]) => `${Date.now()}\t${from}\t${to}\n`).join(''));
    }
    return renames;
  };
  const noteMove = (from, to) => { mkdirSync(keep, { recursive: true }); appendFileSync(movedFile, `${Date.now()}\t${from}\t${to}\n`); };

  function locate(path, allowed = pattern) {
    const parts = String(path ?? '').split('/').slice(1);
    if (!parts.length || parts.length > DEEPEST || !parts.every((p) => PART.test(p) && !p.includes('..') && !/[ .]$/.test(p)) || !allowed.test(parts.at(-1))) throw noSuch();
    return { path: `${kind}/${parts.join('/')}`, file: parts.at(-1), inner: parts.join('/'), abs: join(root, ...parts) };
  }
  /** Where a chart is now, if it has been renamed since the page asking for it was opened. */
  const now = (path) => { const to = moved(); let p = path; for (let i = 0; to.has(p) && i < 50; i++) p = to.get(p); return p; };

  async function readAt(at) {
    let handle;
    try {
      // Never through a link, whether it is the file or a folder on the way to it.
      if ((await lstat(at.abs)).isSymbolicLink() || !(await realpath(dirname(at.abs)) + sep).startsWith(await realpath(root) + sep)) throw noSuch();
      handle = await open(at.abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const bytes = await handle.readFile();
      return { ...at, name: at.file, bytes, text: bytes.toString('utf8'), rev: revOf(bytes), readOnly: !!readOnly };
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw new StoreError(404, 'not-found', `"${at.file}" no longer exists`);
      if (e.code === 'ELOOP') throw noSuch();
      throw e;
    } finally { await handle?.close(); }
  }
  const read = (path) => readAt(locate(now(path)));

  /** One writer at a time, so that looking and then writing cannot be interrupted. */
  let last = Promise.resolve();
  const exclusive = (fn) => { const next = last.then(fn); last = next.catch(() => {}); return next; };

  /** Write via a temporary file, so a crash cannot leave half a chart behind. */
  async function put(abs, data, { create = false } = {}) {
    await mkdir(dirname(abs), { recursive: true });
    const tmp = join(dirname(abs), `.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await writeFile(tmp, data, { mode: 0o640 });
      if (!create) {
        // A virus scanner or a sync program can hold a file for a moment on Windows.
        for (let i = 0; ; i++) {
          try { await rename(tmp, abs); return; } catch (e) { if (i === 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; await new Promise((go) => { setTimeout(go, 40 * 2 ** i); }); }
        }
      }
      // Fails if the name is taken, unlike rename. Some network drives have no links.
      await link(tmp, abs).catch((e) => { if (e.code === 'EEXIST' || e.code === 'ENOSPC') throw e; return writeFile(abs, data, { mode: 0o640, flag: 'wx' }); });
      await unlink(tmp);
    } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
  }
  /** Write under the first name that is free: "Name", "Name 2", ... Returns its path. */
  async function putNew(folder, name, ext, data) {
    for (let i = 1; i < 1000; i++) {
      const inner = [folder, `${name}${i > 1 ? ` ${i}` : ''}${ext}`].filter(Boolean).join('/');
      if (moved().has(`${kind}/${inner}`)) continue; // a page somewhere may still know another chart by this name
      try { await put(join(root, inner), data, { create: true }); await setAside(inner); return `${kind}/${inner}`; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    throw new StoreError(409, 'name-taken', 'choose a different name');
  }

  const writable = (cur, what) => { if (cur.readOnly) throw new StoreError(403, 'read-only', `samples cannot be ${what}; make a copy first`); };
  const fresh = (cur, rev) => { if (cur.rev !== rev) throw new StoreError(409, 'conflict', 'this chart was changed somewhere else since you opened it'); };

  /* ---- earlier versions: history/<chart's path>/<time>.yaml ---- */
  const shelfOf = (inner) => join(history, ...inner.split('/'));
  const timesIn = async (dir) => (await readdir(dir).catch(() => [])).map((f) => Number(/^(\d+)\.txt$/.exec(f)?.[1])).filter(Boolean);
  async function keepVersion(cur, always) {
    const dir = shelfOf(cur.inner), times = await timesIn(dir), today = Date.now();
    if (!always && times.length && today - Math.max(...times) < APART) return;
    const at = Math.round((await stat(cur.abs)).mtimeMs);
    if (times.includes(at)) return;
    await put(join(dir, `${at}.txt`), cur.bytes);
    const wanted = new Set(thin([...times, at], today));
    await Promise.all(times.filter((t) => !wanted.has(t)).map((t) => unlink(join(dir, `${t}.txt`)).catch(() => {})));
  }

  /** Versions of a chart that was deleted or moved outside the app are not those of the next
   * chart of that name. They go to the bin, the latest as the chart itself. */
  async function setAside(inner) {
    const dir = keep && shelfOf(inner), times = dir ? await timesIn(dir) : [];
    if (!times.length) return;
    const time = await binTime();
    await put(join(bin, time, inner), await readFile(join(dir, `${Math.max(...times)}.txt`)));
    await rename(dir, join(bin, `${time}.versions`));
  }

  /** Save, provided nobody else has saved since `rev` was read. */
  const save = (path, rev, text, { keepNow = false } = {}) => exclusive(async () => {
    const cur = await read(path);
    writable(cur, 'changed');
    fresh(cur, rev);
    await keepVersion(cur, keepNow);
    await put(cur.abs, text);
    return { path: cur.path, rev: revOf(text) };
  });

  /** Create a chart in the folder it belongs in, named after what it shows. */
  async function create(model, text, title) {
    const { folder, name } = fileUnder(title ? { ...model, diagram: { ...model.diagram, title } } : model, filing);
    return { path: await putNew(folder, name, '.yaml', text), rev: revOf(text) };
  }

  /** A chart whose title or top company has changed gets the file name to match, unless
   * someone has named the file themselves. Returns its path. */
  const follow = (path, before, after) => exclusive(async () => {
    const at = locate(now(path)), was = nameOf(before), is = nameOf(after);
    const ext = /\.\w+$/.exec(at.file)[0], stem = at.file.slice(0, -ext.length);
    const m = stem.startsWith(was) && /^( \d{4}-\d{2}-\d{2})?( \d{1,3})?$/.exec(stem.slice(was.length));
    if (was === is || !m) return at.path;
    const folder = at.inner.split('/').slice(0, -1).join('/');
    for (let i = 1; i < 1000; i++) {
      const inner = [folder, `${is}${m[1] ?? ''}${i > 1 ? ` ${i}` : ''}${ext}`].filter(Boolean).join('/'), abs = join(root, inner);
      // Where capitals make no difference, a change of capitals alone finds the chart itself.
      const taken = inner.toLowerCase() !== at.inner.toLowerCase() && await lstat(abs).catch(() => null);
      if (taken || (moved().has(`${kind}/${inner}`) && now(`${kind}/${inner}`) !== at.path)) continue;
      if (inner.toLowerCase() !== at.inner.toLowerCase()) await setAside(inner);
      await rename(at.abs, abs);
      await mkdir(dirname(shelfOf(inner)), { recursive: true });
      await rename(shelfOf(at.inner), shelfOf(inner)).catch(() => {}); // it may have none
      noteMove(at.path, `${kind}/${inner}`);
      return `${kind}/${inner}`;
    }
    return at.path;
  });

  /** An exported file, put beside its chart. One that is there already is never replaced: it may have been worked on. */
  async function saveBeside(path, name, bytes) {
    const at = locate(now(path)), folder = at.inner.split('/').slice(0, -1).join('/');
    const ext = /\.\w+$/.exec(name)[0], stem = clean(name.slice(0, -ext.length), 110) || 'Chart';
    const same = [folder, `${stem}${ext}`].filter(Boolean).join('/');
    if (await readFile(join(root, same)).then((b) => b.equals(bytes), () => false)) return `${kind}/${same}`;
    return putNew(folder, stem, ext, bytes);
  }

  async function versions(path) {
    const at = locate(now(path));
    if (readOnly) return [];
    return (await timesIn(shelfOf(at.inner))).sort((a, b) => b - a).map((t) => ({ id: String(t), at: new Date(t).toISOString() }));
  }
  async function version(path, id) {
    const at = locate(now(path));
    if (readOnly || !/^\d{10,16}$/.test(String(id))) throw noSuch();
    const bytes = await readFile(join(shelfOf(at.inner), `${id}.txt`)).catch(() => { throw new StoreError(404, 'not-found', 'that version is no longer kept'); });
    return { ...at, name: at.file, bytes, text: bytes.toString('utf8'), rev: revOf(bytes), readOnly: true };
  }

  /* ---- the bin: bin/<time deleted>/<chart's path>, and its versions in bin/<time deleted>.versions ---- */
  async function binTime() {
    await mkdir(bin, { recursive: true });
    for (let t = Date.now(); ; t++) { try { await mkdir(join(bin, String(t))); return String(t); } catch (e) { if (e.code !== 'EEXIST') throw e; } }
  }
  /** `first` is given the chart, and is done before anything is removed: moving is a copy and then this. */
  const remove = (path, first) => exclusive(async () => {
    const cur = await read(path);
    writable(cur, first ? 'moved' : 'deleted');
    const made = await first?.(cur), id = await binTime();
    await put(join(bin, id, cur.inner), cur.bytes, { create: true });
    await rename(shelfOf(cur.inner), join(bin, `${id}.versions`)).catch(() => {}); // it may have none
    await unlink(cur.abs);
    await rmdir(dirname(cur.abs)).catch(() => {}); // a dated folder with nothing left in it
    await mkdir(root, { recursive: true });
    await emptyBin(Date.now() - BIN_DAYS * DAY);
    return made ?? { id: `${id}/${cur.inner}` };
  });
  const binned = (id) => { const [time, ...rest] = String(id).split('/'); if (!/^\d{10,16}$/.test(time)) throw noSuch(); return { time, ...locate([kind, ...rest].join('/')) }; };
  async function inBin() {
    const out = [];
    for (const time of (await readdir(bin).catch(() => [])).filter((t) => /^\d+$/.test(t))) for (const c of await walk(join(bin, time))) out.push({ id: `${time}/${c.inner}`, title: c.title, deleted: new Date(Number(time)).toISOString() });
    return out.sort((a, b) => b.deleted.localeCompare(a.deleted));
  }
  async function restore(id) {
    const at = binned(id), abs = join(bin, at.time, at.inner);
    const bytes = await readFile(abs).catch(() => { throw new StoreError(404, 'not-found', 'that chart is no longer in the bin'); });
    const ext = /\.\w+$/.exec(at.file)[0], path = await putNew(at.inner.split('/').slice(0, -1).join('/'), at.file.slice(0, -ext.length), ext, bytes);
    const back = locate(path).inner;
    await mkdir(dirname(shelfOf(back)), { recursive: true });
    await rename(join(bin, `${at.time}.versions`), shelfOf(back)).catch(() => {});
    await rm(join(bin, at.time), { recursive: true, force: true });
    return { path };
  }
  async function discard(id) {
    const at = binned(id);
    for (const dir of [at.time, `${at.time}.versions`]) await rm(join(bin, dir), { recursive: true, force: true });
  }
  async function emptyBin(before = Infinity) { for (const c of await inBin()) if (new Date(c.deleted) < before) await discard(c.id); }

  /** Every chart in a folder and the folders in it. */
  async function walk(dir, inner = '', depth = 1) {
    const found = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const lists = await Promise.all(found.filter((e) => PART.test(e.name)).map(async (e) => {
      const abs = join(dir, e.name), path = inner ? `${inner}/${e.name}` : e.name;
      if (e.isDirectory()) return depth < DEEPEST ? walk(abs, path, depth + 1) : [];
      if (!e.isFile() || !pattern.test(e.name)) return [];
      const [text, st] = await Promise.all([/\.xlsx$/i.test(e.name) ? '' : readFile(abs, 'utf8'), stat(abs)]).catch(() => []);
      // People keep other things in their documents; a file with no companies in it is not a chart.
      if (!st || (CHART.test(e.name) && !/\bentities\b|"children"/.test(text))) return [];
      return [{ inner: path, title: titleOf(text, e.name), modified: st.mtime.toISOString() }];
    }));
    return lists.flat();
  }
  const list = async () => (await walk(root)).map(({ inner, ...c }) => ({ path: `${kind}/${inner}`, ...c }));

  return { read, save, create, follow, saveBeside, remove, restore, discard, emptyBin, inBin, versions, version, list, add: putNew,
    find: (path) => locate(now(path), EXPORT).abs, setFiling: (by) => { filing = by; } };
}

/**
 * The charts one person can reach. `charts` and `keep` are their own folders; `shared` is
 * given where there are several people, and holds { charts, keep } that everyone can use.
 */
export async function createStore({ chartsDir, keepDir, samplesDir, filing, shared }) {
  await mkdir(chartsDir, { recursive: true });
  const shelves = { charts: shelf({ kind: 'charts', root: chartsDir, keep: keepDir, filing }), samples: shelf({ kind: 'samples', root: samplesDir, readOnly: true }), ...(shared && { shared }) };
  const on = (path) => { const kind = /^(\w+)\//.exec(String(path ?? ''))?.[1]; if (!Object.hasOwn(shelves, kind ?? '')) throw noSuch(); return shelves[kind]; };
  const via = (fn) => async (path, ...rest) => on(path)[fn](path, ...rest);
  const own = (kind) => { if (kind === 'samples') throw noSuch(); return on(`${kind}/`); };
  const mine = shelves.charts, newest = (l) => l.sort((a, b) => b.modified.localeCompare(a.modified));
  return {
    ...Object.fromEntries(['read', 'save', 'follow', 'saveBeside', 'remove', 'versions', 'version', 'find'].map((k) => [k, via(k)])),
    create: mine.create, setFiling: mine.setFiling,
    /** Put a copy of a chart where everyone can use it, or back among one's own. */
    async moveTo(kind, path, model) {
      if (!Object.hasOwn(shelves, kind) || kind === 'samples') throw noSuch();
      const from = on(path);
      if (from === shelves[kind]) return { path };
      return from.remove(path, (cur) => shelves[kind].create(model, cur.text));
    },
    charts: async () => newest([...await mine.list(), ...await shared?.list() ?? []]),
    samples: async () => (await shelves.samples.list()).sort((a, b) => (a.path < b.path ? -1 : 1)),
    bin: async () => [...(await mine.inBin()).map((c) => ({ ...c, from: 'charts' })), ...(await shared?.inBin() ?? []).map((c) => ({ ...c, from: 'shared' }))],
    restore: async (from, id) => own(from).restore(id),
    discard: async (from, id) => own(from).discard(id),
  };
}
export const sharedShelf = async ({ chartsDir, keepDir, filing }) => { await mkdir(chartsDir, { recursive: true }); return shelf({ kind: 'shared', root: chartsDir, keep: keepDir, filing }); };

/** Bring charts kept by an earlier version into the folders of this one. */
export async function moveIn(from, { chartsDir, filing }, read) {
  const old = shelf({ kind: 'charts', root: from, readOnly: true }), into = shelf({ kind: 'charts', root: chartsDir });
  let n = 0;
  for (const c of await old.list().catch(() => [])) {
    if (!CHART.test(c.path)) continue;
    try {
      const doc = await old.read(c.path), when = new Date(c.modified), stem = doc.file.replace(/\.\w+$/, '');
      let model;
      try { model = read(doc.text); } catch { /* a damaged file keeps its own name */ }
      const { folder, name } = model ? fileUnder(model, filing, when) : { folder: fileUnder({ diagram: { title: stem } }, filing, when).folder, name: stem };
      const abs = into.find(await into.add(folder, name, '.yaml', doc.bytes));
      await utimes(abs, when, when);
      await unlink(doc.abs);
      n++;
    } catch (e) { console.error(`"${c.path}" could not be moved to ${chartsDir}: ${e.message}`); }
  }
  return n;
}
