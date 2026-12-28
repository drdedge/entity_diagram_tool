// Which folders a person's charts are in. Without a list of people there is one workspace.
// With one, each person has their own, and what was there before is the shared folder.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStore, sharedShelf } from './store.mjs';
import { folderFor } from './users.mjs';

export const FILING = ['date', 'company', 'none'];

export function createWorkspaces({ chartsDir, dataDir, samplesDir, filing: byDefault }) {
  const open = new Map();
  const settingsIn = (dir) => { try { return JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')); } catch { return {}; } };
  const filingOf = (dir) => { const { filing } = settingsIn(dir); return FILING.includes(filing) ? filing : byDefault; };
  let shared;

  async function make(user) {
    if (!user) return at(await createStore({ chartsDir, keepDir: dataDir, samplesDir, filing: filingOf(dataDir) }), dataDir, chartsDir);
    shared ??= sharedShelf({ chartsDir, keepDir: dataDir, filing: byDefault });
    const home = join(dataDir, 'users', folderFor(user)), charts = join(home, 'charts');
    return at(await createStore({ chartsDir: charts, keepDir: home, samplesDir, filing: filingOf(home), shared: await shared }), home, charts);
  }
  const at = (store, keepDir, dir) => ({ store, dir, get filing() { return filingOf(keepDir); },
    setFiling(filing) { mkdirSync(keepDir, { recursive: true }); writeFileSync(join(keepDir, 'settings.json'), JSON.stringify({ ...settingsIn(keepDir), filing })); store.setFiling(filing); } });

  return (user = '') => {
    const key = user && folderFor(user); // names that differ only in capitals are one person
    if (!open.has(key)) open.set(key, make(user).catch((e) => { open.delete(key); throw e; }));
    return open.get(key);
  };
}
