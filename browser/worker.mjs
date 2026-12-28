// The server's part, in a worker of the page: the same handlers and the same engine, with
// files in memory instead of on a disk.
import './files.mjs';
import { openStorage, withFiles } from './storage.mjs';
import { createApi, refusal } from '../server/api.mjs';
import { createWorkspaces } from '../server/workspace.mjs';
import { createFolders } from '../server/folders.mjs';
import { createJobs } from '../server/jobs.mjs';

const shared = { root: '/app', dataDir: '/data' };
const config = { dataDir: '/data', chartsDir: '/data/charts', samplesDir: '/app/samples', filing: 'date', maxTextBytes: 8 * 1024 * 1024 };
const jobs = createJobs(shared);
const pool = { run: async (fn, ...args) => { try { return await jobs[fn](...args); } catch (e) { throw Object.assign(e, { fromJob: true }); } } };
const { GET, POST } = createApi({ config, pool, folders: createFolders(shared) });
const workspaceOf = createWorkspaces(config);
const ready = openStorage().then((kept) => { config.kept = kept ? 'browser' : 'page'; });

async function answer(address, body) {
  const url = new URL(address, 'http://localhost'), route = (body === undefined ? GET : POST)[url.pathname];
  if (!route) return { status: 404, json: { ok: false, code: 'not-found', reason: 'no such endpoint' } };
  try {
    const out = await withFiles(async () => { const at = await workspaceOf(); return route(body === undefined ? url.searchParams : JSON.parse(body), at); });
    return out.file ? { status: 200, file: new Uint8Array(out.file), type: out.type, name: out.name } : { status: 200, json: out };
  } catch (e) {
    const { status, body: json } = refusal(e);
    if (status === 500) console.error(e);
    return { status, json };
  }
}
onmessage = async ({ data: { id, address, body } }) => {
  await ready;
  const { json, ...out } = await answer(address, body);
  postMessage({ id, ...out, ...(json && { json: JSON.stringify(json) }) }, out.file ? [out.file.buffer] : []);
};
