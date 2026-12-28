// Where charts are kept: names, folders, earlier versions, the bin, and a workspace each.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clean, fileUnder, headOf, nameOf } from '../server/naming.mjs';
import { createStore, moveIn, thin } from '../server/store.mjs';
import { createWorkspaces } from '../server/workspace.mjs';
import { createUsers, folderFor } from '../server/users.mjs';
import { parseModel } from '../src/core/model.mjs';

const root = mkdtempSync(join(tmpdir(), 'structchart-store-'));
after(() => rmSync(root, { recursive: true, force: true }));
const model = (title, top = 'Acme Holdings Limited') => ({ diagram: { title }, entities: [{ id: 'b', name: 'Outside LP', external: true }, { id: 'a', name: top }, { id: 'c', name: 'Op GmbH' }, { id: 'd', name: 'Op 2 GmbH' }],
  holdings: [{ parent: 'a', child: 'c', pct: 100 }, { parent: 'b', child: 'c', pct: 0 }, { parent: 'a', child: 'd', pct: 100 }] });
const text = (title) => JSON.stringify(model(title));
const samplesDir = fileURLToPath(new URL('../samples', import.meta.url));
const today = () => fileUnder(model('x'), 'date').folder;
let n = 0;
const make = async (filing = 'date') => { const at = join(root, String(++n)), dirs = { chartsDir: join(at, 'Org Charts'), keepDir: join(at, 'keep') }; return { ...dirs, store: await createStore({ ...dirs, samplesDir, filing }) }; };

test('a file is called after the company and what is shown', () => {
  assert.equal(headOf(model('x')), 'Acme Holdings');
  const names = { 'Group structure': 'Acme Holdings - Group structure', 'Untitled structure': 'Acme Holdings - Structure', 'Proposed legal structure (copy)': 'Acme Holdings - Proposed legal structure (copy)',
    'Project Falcon: financing structure': 'Project Falcon - financing structure', 'Acme Holdings group structure': 'Acme Holdings group structure', 'a/b\\c*?"<>|.. ': 'a - b - c', 'Fund II, L.P.': 'Fund II L.P', CON: 'CON chart', '...': 'Acme Holdings - Structure' };
  for (const [title, name] of Object.entries(names)) assert.equal(nameOf(model(title)), name, title);
  assert.equal(nameOf(model('Untitled structure', 'New company')), 'Untitled structure');
  assert.ok(clean('word '.repeat(60)).length <= 80);
  const day = new Date(2026, 11, 28, 23, 30);
  assert.deepEqual(fileUnder(model('Group structure'), 'date', day), { folder: '2026-12-28', name: 'Acme Holdings - Group structure' });
  assert.deepEqual(fileUnder(model('Group structure'), 'company', day), { folder: 'Acme Holdings', name: 'Acme Holdings - Group structure 2026-12-28' });
});

test('charts go into a folder by date or by company, and each name is used once', async () => {
  const { store, chartsDir } = await make();
  const made = [await store.create(model('Group structure'), text('Group structure')), await store.create(model('Group structure'), text('Group structure'))];
  assert.deepEqual(made.map((m) => m.path), ['', ' 2'].map((x) => `charts/${today()}/Acme Holdings - Group structure${x}.yaml`));
  store.setFiling('company');
  assert.match((await store.create(model('Plan'), text('Plan'))).path, /^charts\/Acme Holdings\/Plan \d{4}-\d\d-\d\d\.yaml$/);
  // Other files people keep there are not charts, and nothing outside can be reached.
  writeFileSync(join(chartsDir, 'budget.json'), '{"a":1}'); writeFileSync(join(chartsDir, 'list.csv'), 'Company,Parent\n');
  writeFileSync(join(chartsDir, 'by hand.yaml'), text('By hand'));
  assert.deepEqual((await store.charts()).map((c) => c.title).sort(), ['By hand', 'Group structure', 'Group structure', 'Plan']);
  symlinkSync(root, join(chartsDir, 'out'));
  writeFileSync(join(root, 'secret.yaml'), text('Secret'));
  for (const bad of ['charts/out/secret.yaml', 'charts/../keep/x.yaml', 'charts/list.csv', 'charts/a/b/c/d/e.yaml', 'charts/.hidden/x.yaml', 'other/x.yaml', '', null]) await assert.rejects(store.read(bad), { code: 'bad-path' }, String(bad));
});

test('a new title renames the file, unless someone chose the name, and old addresses still work', async () => {
  const { store, chartsDir } = await make();
  const { path, rev } = await store.create(model('Untitled structure', 'New company'), text('Untitled structure'));
  const saved = await store.save(path, rev, text('Refinancing')), next = await store.follow(path, model('Untitled structure', 'New company'), model('Refinancing'));
  assert.equal(next, `charts/${today()}/Refinancing.yaml`);
  assert.equal((await store.read(path)).path, next);
  assert.equal((await store.versions(next)).length, 1, 'its history goes with it');
  await store.save(path, saved.rev, text('Refinancing 2'));
  assert.deepEqual(readdirSync(join(chartsDir, today())), ['Refinancing.yaml']);
  writeFileSync(join(chartsDir, 'Mine.yaml'), text('A'));
  assert.equal(await store.follow('charts/Mine.yaml', model('A'), model('B')), 'charts/Mine.yaml');
});

test('earlier versions are kept, thinned with age, and can be read', async () => {
  const { store, chartsDir } = await make();
  let { path, rev } = await store.create(model('V'), text('one'));
  const file = join(chartsDir, path.slice(7)), old = new Date(Date.now() - 3 * 86400e3);
  utimesSync(file, old, old);
  ({ rev } = await store.save(path, rev, text('two')));
  ({ rev } = await store.save(path, rev, text('three')));
  ({ rev } = await store.save(path, rev, text('four'))); // in the same ten minutes as the one before
  const kept = await store.versions(path);
  assert.equal(kept.length, 2);
  assert.equal((await store.version(path, kept.at(-1).id)).text, text('one'));
  await store.save(path, rev, text('one'), { keepNow: true });
  assert.ok((await Promise.all((await store.versions(path)).map((v) => store.version(path, v.id)))).some((v) => v.text === text('four')));
  await assert.rejects(store.version(path, '../../x'), { code: 'bad-path' });
  const hour = 3600e3, now = Date.UTC(2026, 11, 28, 12), all = Array.from({ length: 24 * 200 }, (_, i) => now - i * hour);
  const left = thin(all, now);
  assert.equal(left.filter((t) => now - t < 24 * hour).length, 24);
  assert.ok(left.length > 24 + 29 && left.length < 24 + 31 + 7, String(left.length));
});

test('a deleted chart goes to the bin and comes back; an export never replaces a file', async () => {
  const { store, chartsDir, keepDir } = await make();
  const { path } = await store.create(model('Gone'), text('Gone'));
  await store.remove(path);
  assert.deepEqual([await store.charts(), existsSync(join(chartsDir, today()))], [[], false]);
  const [{ id, from, title }] = await store.bin();
  assert.equal(title, 'Gone');
  assert.equal((await store.restore(from, id)).path, path);
  assert.deepEqual(await store.bin(), []);
  await store.remove(path);
  await assert.rejects(store.restore('charts', '1/../../x.yaml'), { code: 'bad-path' });
  await assert.rejects(store.discard('samples', id), { code: 'bad-path' });
  await store.discard('charts', (await store.bin())[0].id);
  assert.deepEqual(readdirSync(join(keepDir, 'bin')), []);
  await assert.rejects(store.remove('samples/holdco-stack.yaml'), { code: 'read-only' });

  const { path: again } = await store.create(model('Deck'), text('Deck'));
  const beside = (x) => store.saveBeside(again, 'Deck.pptx', Buffer.from(x));
  assert.deepEqual([await beside('a'), await beside('a'), await beside('b')], ['Deck.pptx', 'Deck.pptx', 'Deck 2.pptx'].map((f) => `charts/${today()}/${f}`));
  assert.equal((await store.charts()).length, 1);
});

test('charts from an earlier version are moved in by the date they were last changed', async () => {
  const at = join(root, 'old'), chartsDir = join(root, 'new'), when = new Date(2026, 4, 6, 12);
  mkdirSync(at); writeFileSync(join(at, 'whatever.yaml'), text('Group structure')); utimesSync(join(at, 'whatever.yaml'), when, when);
  assert.equal(await moveIn(at, { chartsDir, filing: 'date' }, parseModel), 1);
  assert.ok(existsSync(join(chartsDir, '2026-05-06', 'Acme Holdings - Group structure.yaml')));
  // Two of one name, and a damaged one: nothing is left behind.
  for (const [f, t] of [['a.yaml', text('Twice')], ['b.yaml', text('Twice')], ['bad.yaml', 'entities: "']]) { writeFileSync(join(at, f), t); utimesSync(join(at, f), when, when); }
  assert.equal(await moveIn(at, { chartsDir, filing: 'date' }, parseModel), 3);
  assert.deepEqual(readdirSync(join(chartsDir, '2026-05-06')).sort(), ['Acme Holdings - Group structure.yaml', 'Twice 2.yaml', 'Twice.yaml', 'bad.yaml']);
  assert.deepEqual([readdirSync(at), await moveIn(join(root, 'none'), { chartsDir, filing: 'date' }, parseModel)], [[], 0]);
});

test('each person has their own charts, and there is a shared folder', async () => {
  const at = join(root, 'many'), open = createWorkspaces({ chartsDir: join(at, 'charts'), dataDir: at, samplesDir, filing: 'none' });
  const [ann, bo] = await Promise.all(['Ann@x.example', 'bo'].map(async (u) => (await open(u)).store));
  const { path } = await ann.create(model('Mine'), text('Mine'));
  assert.deepEqual([(await ann.charts()).length, (await bo.charts()).length], [1, 0]);
  await assert.rejects(bo.read(path), { code: 'not-found' });
  const { path: all } = await ann.moveTo('shared', path, model('Mine'));
  assert.equal(all, 'shared/Mine.yaml');
  assert.deepEqual([(await bo.charts()).map((c) => c.path), (await bo.read(all)).text], [[all], text('Mine')]);
  (await open('bo')).setFiling('company');
  assert.deepEqual([(await open('bo')).filing, (await open('Ann@x.example')).filing], ['company', 'none']);
  assert.equal(await open('ANN@x.example'), await open('Ann@x.example'));
  assert.notEqual(folderFor('a.b'), folderFor('a-b'));
  assert.equal(folderFor('Ann'), folderFor('ann'));
  const users = createUsers({ dataDir: at });
  assert.equal(users.any(), false);
  writeFileSync(join(at, 'users.json'), '{}');
  assert.deepEqual([users.any(), users.whoHas('x'), users.whoHas('')], [true, undefined, undefined]);
});

test('a chart never gets the earlier versions of another that had its name', async () => {
  const { store, chartsDir } = await make();
  const first = await store.create(model('Deal'), text('first'));
  await store.save(first.path, first.rev, text('second'));
  assert.equal((await store.versions(first.path)).length, 1);
  await store.remove(first.path);
  const next = await store.create(model('Deal'), text('another'));
  assert.deepEqual([next.path, await store.versions(next.path)], [first.path, []]);
  const [{ id }] = await store.bin(), back = await store.restore('charts', id);
  assert.notEqual(back.path, next.path);
  assert.equal((await store.version(back.path, (await store.versions(back.path))[0].id)).text, text('first'));
  // Deleted in the file manager: what is known of it goes to the bin.
  rmSync(join(chartsDir, back.path.slice(7)));
  writeFileSync(join(chartsDir, back.path.slice(7)), text('x')); rmSync(join(chartsDir, back.path.slice(7)));
  await store.create(model('Deal'), text('third'));
  assert.equal((await store.bin()).length, 1);
});

test('a renamed chart is found by its old name from another process, and moving loses nothing', async () => {
  const { store, chartsDir, keepDir } = await make(), other = await createStore({ chartsDir, keepDir, samplesDir, filing: 'date' });
  const { path } = await store.create(model('Old name'), text('Old name'));
  assert.equal((await other.read(path)).path, path);
  const now = await store.follow(path, model('Old name'), model('New name'));
  assert.notEqual(now, path);
  assert.equal((await other.read(path)).path, now);
  assert.equal((await store.follow(now, model('New name'), model('NEW name'))).endsWith('NEW name.yaml'), true);
  assert.equal((await store.moveTo('charts', now, model('New name'))).path, now);
  await assert.rejects(store.moveTo('constructor', now, model('New name')), { code: 'bad-path' });
  await assert.rejects(store.moveTo('charts', 'samples/holdco-stack.yaml', model('x')), { code: 'read-only' });
  await assert.rejects(store.read('constructor/x.yaml'), { code: 'bad-path' });
  assert.equal((await store.charts()).length, 1);
});
