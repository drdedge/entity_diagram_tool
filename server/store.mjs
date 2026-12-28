// The workspace: one YAML file per chart in <data>/charts, plus the read-only samples.
// A chart is addressed as `charts/<file>` or `samples/<file>`; nothing else resolves,
// so no request can name a file outside those two folders.
import { lstat, mkdir, open, readFile, writeFile, rename, readdir, stat, unlink, link } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export class StoreError extends Error {
  constructor(status, code, reason) { super(reason); this.status = status; this.code = code; }
}

const NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._()&+-]{0,118}\.(yaml|yml|json|csv|tsv|xlsx)$/u;
export const revOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);

export async function createStore({ dataDir, samplesDir }) {
  const charts = join(dataDir, 'charts');
  await mkdir(charts, { recursive: true });
  const locks = new Map();

  function locate(path) {
    const m = /^(charts|samples)\/([^/\\\0]+)$/.exec(String(path ?? ''));
    if (!m || !NAME.test(m[2]) || m[2].includes('..')) throw new StoreError(400, 'bad-path', 'that is not a chart in this workspace');
    return { kind: m[1], file: m[2], abs: join(m[1] === 'charts' ? charts : samplesDir, m[2]), path: m[0] };
  }

  async function read(path) {
    const at = locate(path);
    let handle;
    try {
      // Windows has no O_NOFOLLOW, so there the link is looked for first.
      if (!constants.O_NOFOLLOW && (await lstat(at.abs)).isSymbolicLink()) throw Object.assign(new Error(), { code: 'ELOOP' });
      handle = await open(at.abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); // never through a symlink
      const bytes = await handle.readFile();
      const text = bytes.toString('utf8');
      return { ...at, name: at.file, bytes, text, rev: revOf(bytes), readOnly: at.kind === 'samples' };
    } catch (e) {
      if (e.code === 'ENOENT') throw new StoreError(404, 'not-found', `"${at.file}" no longer exists`);
      if (e.code === 'ELOOP') throw new StoreError(400, 'bad-path', 'that is not a chart in this workspace');
      throw e;
    } finally { await handle?.close(); }
  }

  /** Serialise writers of one chart, so check-then-write is atomic within the process. */
  function exclusive(path, fn) {
    const prev = locks.get(path) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {}).finally(() => { if (locks.get(path) === tail) locks.delete(path); });
    locks.set(path, tail);
    return next;
  }

  /** Write via a temporary file, so a crash cannot leave half a chart behind. */
  async function replace(abs, text, { create = false } = {}) {
    const tmp = join(charts, `.${randomBytes(6).toString('hex')}.tmp`);
    await writeFile(tmp, text, { mode: 0o640 });
    try {
      if (!create) { await rename(tmp, abs); return; }
      // Fails if the name is taken, unlike rename. Some network drives have no links.
      await link(tmp, abs).catch((e) => { if (e.code === 'EEXIST' || e.code === 'ENOSPC') throw e; return writeFile(abs, text, { mode: 0o640, flag: 'wx' }); });
      await unlink(tmp);
    } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
  }

  /** Save, provided nobody else has saved since `rev` was read. */
  const save = (path, rev, text) => exclusive(path, async () => {
    const cur = await read(path);
    if (cur.readOnly) throw new StoreError(403, 'read-only', 'samples cannot be changed; make a copy first');
    if (cur.rev !== rev) throw new StoreError(409, 'conflict', 'this chart was changed somewhere else since you opened it');
    await replace(cur.abs, text);
    return { path: cur.path, rev: revOf(text) };
  });

  const slug = (title) => String(title || 'Untitled').normalize('NFC').replace(/[^\p{L}\p{N} ()&+-]+/gu, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 80).trim().replace(/^[^\p{L}\p{N}]+/u, '') || 'Untitled';

  /** Create a chart named after its title; a taken name gets a number. */
  async function create(title, text) {
    const base = slug(title);
    for (let i = 1; i < 1000; i++) {
      const file = `${base}${i > 1 ? ` ${i}` : ''}.yaml`;
      try {
        await replace(join(charts, file), text, { create: true });
        return { path: `charts/${file}`, rev: revOf(text) };
      } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    throw new StoreError(409, 'name-taken', 'choose a different name');
  }

  const remove = (path) => exclusive(path, async () => {
    const cur = await read(path);
    if (cur.readOnly) throw new StoreError(403, 'read-only', 'samples cannot be deleted');
    await unlink(cur.abs);
  });

  const titleOf = (text, file) => {
    const m = /^\s*"?title"?:\s*(.+?),?\s*$/m.exec(text.slice(0, 4000)) || /^# title:\s*(.+)$/m.exec(text.slice(0, 2000));
    if (!m) return file.replace(/\.[^.]+$/, '');
    const v = m[1].trim();
    if (/^".*"$/.test(v)) { try { return JSON.parse(v); } catch { /* fall through */ } }
    return v.replace(/^['"]|['"]$/g, '');
  };

  async function listDir(kind, dir) {
    const names = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isFile() && NAME.test(e.name)).map((e) => e.name);
    return Promise.all(names.sort().map(async (file) => {
      const abs = join(dir, file);
      const [text, st] = await Promise.all([/\.xlsx$/i.test(file) ? '' : readFile(abs, 'utf8'), stat(abs)]);
      return { path: `${kind}/${file}`, title: titleOf(text, file), modified: st.mtime.toISOString() };
    }));
  }

  return { read, save, create, remove,
    charts: async () => (await listDir('charts', charts)).sort((a, b) => b.modified.localeCompare(a.modified)),
    samples: () => listDir('samples', samplesDir) };
}
