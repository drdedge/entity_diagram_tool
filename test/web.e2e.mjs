// The page, driven the way a person would: node test/web.e2e.mjs
// Starts its own server on a free port with an empty data folder. Needs Playwright
// (npm i --no-save playwright@1) and its Chromium. SHOTS=<folder> keeps screenshots,
// EDITION=browser tests the browser edition instead, as files on a plain web host.
// ONLY=<words> runs the tests with those words in their name, PART=1/2 every other one.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, rm, readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { unzipSync, strFromU8 } from 'fflate';

const root = fileURLToPath(new URL('..', import.meta.url));
function playwright() {
  for (const from of [join(root, 'x.js'), () => join(execSync('npm root -g', { encoding: 'utf8' }).trim(), 'x.js')]) {
    try { return createRequire(typeof from === 'function' ? from() : from)('playwright'); } catch { /* try the next place */ }
  }
  console.error('Playwright is not installed. Run: npm i --no-save playwright@1 && npx playwright install chromium');
  process.exit(2);
}
const { chromium } = playwright();
const shots = process.env.SHOTS, only = process.env.ONLY, [part, parts] = (process.env.PART ?? '1/1').split('/').map(Number);
if (shots) await mkdir(shots, { recursive: true });

/* ---------------------------------------------------------------- server -- */
const data = await mkdtemp(join(tmpdir(), 'structchart-e2e-'));
function serve(folder, env = {}) {
  const server = spawn(process.execPath, [join(root, 'server/index.mjs'), '--port', '0', '--data', folder], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env } });
  return new Promise((ok, no) => {
    let out = '';
    server.stdout.on('data', (d) => { out += d; const m = /"url":"([^"]+)"/.exec(out); if (m) ok({ base: m[1], stop: () => { server.removeAllListeners('exit'); server.kill(); } }); });
    server.on('exit', (c) => no(new Error(`the server stopped (${c}): ${out}`)));
  });
}
/** The browser edition in a folder of a web host that only hands out files. */
async function host() {
  const folder = join(data, 'site'), types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
  execFileSync(process.execPath, [join(root, 'browser/build.mjs'), folder], { stdio: 'ignore' });
  const { HEADERS } = await import('../browser/headers.mjs');
  const server = createServer(async (req, res) => {
    const name = /^\/structchart\/([\w.-]*)$/.exec(req.url)?.[1], body = name === undefined ? null : await readFile(join(folder, name || 'index.html')).catch(() => null);
    asked.push(req.url);
    res.writeHead(body ? 200 : 404, { ...HEADERS, 'content-type': types[extname(name || 'index.html')] ?? 'application/octet-stream' }).end(body);
  });
  await new Promise((ok) => { server.listen(0, '127.0.0.1', ok); });
  return { base: `http://127.0.0.1:${server.address().port}/structchart/`, stop: () => server.close() };
}
const files = process.env.EDITION === 'browser', asked = [];
const { base, stop } = await (files ? host() : serve(data));
const browser = await chromium.launch();

/* --------------------------------------------------------------- helpers -- */
let page, troubles = [];
async function fresh(size = { width: 1440, height: 900 }, more = {}, at = base) {
  await page?.context().close();
  const ctx = await browser.newContext({ viewport: size, acceptDownloads: true, permissions: ['clipboard-read', 'clipboard-write'], ...more });
  ctx.setDefaultTimeout(8000);
  page = await ctx.newPage();
  watch(page);
  await page.goto(at);
  await page.locator('#start h1').waitFor();
}
function watch(p) {
  p.on('pageerror', (e) => troubles.push(`error on the page: ${e.stack}`));
  p.on('console', (m) => { if (m.type() === 'error' && !/40[09] \(|422 \(/.test(m.text()) && !(/404 \(/.test(m.text()) && /\/api\/rev/.test(m.location().url))) troubles.push(`console: ${m.text()}`); });
}
const shot = async (name) => { if (shots) { await page.waitForTimeout(250); await page.screenshot({ path: join(shots, `${name}.png`) }); } };
const card = (name, p = page) => p.locator(`#overlay .card[aria-label^="${name}"]`);
const cards = () => page.locator('#overlay .card').count();
const saved = async (p = page) => { await p.waitForTimeout(30); await p.locator('#saveState[data-state=saved]').waitFor({ state: 'attached' }); };
/** The chart as the server has it. */
const model = async () => { await saved(); return page.evaluate(async () => (await (await fetch('/api/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: decodeURIComponent(location.hash.slice(2)) }) })).json()).model); };
const idOf = (m, name) => m.entities.find((e) => e.name.startsWith(name))?.id;
const ownersOf = (m, name) => Object.fromEntries(m.holdings.filter((h) => h.child === idOf(m, name)).map((h) => [m.entities.find((e) => e.id === h.parent).name, h.pct]));
const middle = async (loc) => { const b = await loc.boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
async function drag(from, to, { alt = false } = {}) {
  await page.mouse.move(...from); await page.mouse.down();
  if (alt) await page.keyboard.down('Alt');
  await page.mouse.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, { steps: 4 });
  await page.mouse.move(...to, { steps: 4 });
}
const type = (t) => page.keyboard.type(t);
const press = async (...keys) => { for (const k of keys) await page.keyboard.press(k); };
/** The chart glides when a panel changes width: aim only once it has stopped. */
const still = async () => { const at = () => page.locator('#overlay .card').first().boundingBox().then((b) => JSON.stringify(b)); for (let was = '', n = 0; n < 3;) { const now = await at(); n = now === was ? n + 1 : 0; was = now; await page.waitForTimeout(30); } };
const tab = async (name) => { await page.getByRole('tab', { name }).click(); if (await cards()) await still(); };
const examples = () => page.locator('#start nav').getByRole('button', { name: /^Examples/ }).click();
const template = async (name) => { await examples(); await page.locator(`.templates button[title*="${name}"]`).click(); await page.locator('#overlay .card').first().waitFor(); };
const pptx = async (go) => {
  const [d] = await Promise.all([page.waitForEvent('download'), go()]);
  const files = unzipSync(await readFile(await d.path()));
  return { name: d.suggestedFilename(), files, slides: Object.keys(files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f)).map((f) => strFromU8(files[f])) };
};
/** Seven companies from nothing, by keyboard except for the joint venture partner. */
async function seven() {
  await page.getByRole('button', { name: 'Blank chart' }).click();
  await page.locator('.inline-edit').waitFor();
  await type('Example Fund IV SCSp'); await press('Enter', 'Enter');
  await type('Falcon TopCo S.à r.l.'); await press('Enter', 'Enter');
  await type('Falcon BidCo Limited'); await press('Enter', 'Enter');
  await type('Falcon UK Limited'); await press('Tab');
  await type('Falcon Deutschland GmbH'); await press('Tab');
  await type('Falcon Polska sp. z o.o.'); await press('Enter');
  await page.locator('#selbar').getByRole('button', { name: 'Owner' }).click();
  await type('Baltic Partner S.A.'); await press('Enter');
  await saved();
}
/** A second owner starts without a share: the app does not invent one. */
async function share(value) {
  await card('Falcon Polska').click();
  await page.locator('#pane-details .holders input').nth(1).fill(value); await press('Enter'); await saved();
}

/* ----------------------------------------------------------------- tests -- */
const tests = {
  async 'start screen'() {
    await fresh();
    await examples(); await page.locator('.templates .thumb.drawn svg').nth(3).waitFor();
    await shot('start');
    const [d] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download an example' }).click()]);
    assert.match(d.suggestedFilename(), /\.csv$/);
  },
  async 'blank chart to seven companies'() {
    await fresh();
    const t0 = Date.now();
    await seven();
    console.log(`    seven companies, typed at machine speed: ${Date.now() - t0} ms`);
    const m = await model();
    assert.equal(m.entities.length, 7);
    assert.equal(ownersOf(m, 'Falcon Polska')['Falcon BidCo Limited'], 100, 'nobody’s share is changed unasked');
    assert.equal(ownersOf(m, 'Falcon Polska')['Baltic Partner S.A.'], undefined);
    assert.deepEqual(ownersOf(m, 'Falcon UK'), { 'Falcon BidCo Limited': 100 });
    await page.locator('#statusChip.warn').waitFor();
    await share('40%');
    assert.deepEqual(ownersOf(await model(), 'Falcon Polska'), { 'Falcon BidCo Limited': 60, 'Baltic Partner S.A.': 40 });
    await shot('seven');
    await page.locator('#statusChip.ok').waitFor();
    const deck = await pptx(() => page.getByRole('button', { name: 'Download PowerPoint' }).click());
    assert.equal(deck.slides.length, 1);
    assert.match(deck.slides[0], /Baltic Partner/);
    await shot('downloaded');
  },
  async 'typing on the chart'() {
    await fresh(); await template('Heron');
    await card('Heron Logistik').dblclick();
    await type('Heron Cargo GmbH'); await press('Enter');
    await card('Heron Cargo GmbH').waitFor();
    assert.ok(idOf(await model(), 'Heron Cargo'));
    const pct = page.locator('.pct.hit[data-edge$="iberica"], .pct.hit').first();
    await pct.dblclick(); await type('999'); await press('Enter');
    await page.locator('#inlineHint').waitFor(); await shot('bad-percent');
    await press('Escape');
    // Escape on a company just added takes it away again.
    const n = await cards();
    await card('Heron Cargo').click(); await press('Enter'); await page.locator('.inline-edit').waitFor(); await press('Escape');
    await saved(); await page.waitForTimeout(300);
    assert.equal(await cards(), n);
  },
  async 'names typed quickly are each kept'() {
    await fresh();
    await page.getByRole('button', { name: 'Blank chart' }).click(); await page.locator('#typingHint').waitFor();
    await type('Wren Limited'); await press('Enter'); await card('Wren Limited').click();
    await page.locator('#selbar').getByRole('button', { name: 'Subsidiary' }).click();
    for (const n of ['One', 'Two', 'Three']) { await type(`Wren ${n}`); await press('Tab'); }
    await press('Escape');
    assert.deepEqual((await model()).entities.map((e) => e.name), ['Wren Limited', 'Wren One', 'Wren Two', 'Wren Three'], 'only the unnamed one goes');
    await press('Control+z');
    assert.equal((await model()).entities.length, 3, 'and undo takes back one at a time');
  },
  async 'finding an owner by name'() {
    await fresh(); await template('Heron');
    await card('Heron Polska').click();
    const box = page.getByRole('combobox', { name: 'Add another owner' });
    await box.click(); await type('group'); await page.getByRole('option', { name: 'New company “group”' }).waitFor(); await shot('finder');
    await press('Enter');
    let m = await model();
    assert.deepEqual(ownersOf(m, 'Heron Polska'), { 'Heron Europe Holdings B.V.': 100, 'Heron Group Holdings Limited': undefined }, 'half a name finds the company');
    // Half a name left behind does not become a company; Escape clears it.
    const n = m.entities.length;
    await box.click(); await type('heron fin'); await card('Heron Services').click();
    assert.equal((await model()).entities.length, n);
    // The name of a company already on the chart joins that one up.
    await page.locator('#selbar').getByRole('button', { name: 'Owner' }).click();
    await type('Heron Finance Limited'); await press('Enter'); await page.waitForTimeout(300);
    m = await model();
    assert.equal(m.entities.length, n);
    assert.ok('Heron Finance Limited' in ownersOf(m, 'Heron Services'));
  },
  async 'two owners stay at 100%'() {
    await fresh(); await seven();
    await card('Falcon Polska').click();
    const field = page.locator('#pane-details .holders input').first();
    await field.fill('75%'); await press('Enter');
    assert.deepEqual(ownersOf(await model(), 'Falcon Polska'), { 'Falcon BidCo Limited': 75, 'Baltic Partner S.A.': 25 });
    await shot('share');
  },
  async 'side panel fields save themselves'() {
    await fresh(); await template('Heron');
    await card('Heron Polska').click();
    const name = page.locator('#pane-details').getByLabel('Name', { exact: true });
    await name.fill('Heron Gdynia sp. z o.o.');
    await card('Heron Europe').click(); // leaving by clicking elsewhere keeps it
    assert.ok(idOf(await model(), 'Heron Gdynia'));
    // Undo inside a field is the field's own.
    await name.click(); await press('End'); await type(' X'); await press('Control+z');
    await saved(); assert.ok(idOf(await model(), 'Heron Gdynia'));
    await press('Escape'); await card('Heron Europe').click();
    // Something half typed survives a new drawing arriving.
    await name.fill('Half typed');
    await page.evaluate(() => document.querySelector('#btnUndo').onclick());
    await page.waitForTimeout(400);
    assert.equal(await name.inputValue(), 'Half typed');
    await press('Escape');
    await page.locator('#pane-details').getByLabel('Country').fill('Luxembourg'); await press('Enter');
    assert.equal((await model()).entities.find((e) => e.name.startsWith('Heron Europe')).jurisdiction, 'LU');
    const add = async (what, words) => { await page.locator('#pane-details').getByRole('button', { name: what }).click(); await type(words); await press('Enter'); };
    await add('Footnote', 'Subject to consent.'); await add('Callout', 'Sale agreed');
    const m = await model();
    assert.ok(m.footnotes.some((f) => f.text === 'Subject to consent.'));
    assert.equal(m.callouts[0].text, 'Sale agreed');
    await shot('note-callout');
  },
  async 'drag to another owner, then undo and redo'() {
    await fresh(); await template('Heron');
    await drag(await middle(card('Heron Ibérica')), await middle(card('Heron Group')));
    await shot('dragging');
    await page.mouse.up();
    assert.deepEqual(ownersOf(await model(), 'Heron Ibérica'), { 'Heron Group Holdings Limited': 75 });
    await shot('dropped');
    await press('Control+z');
    assert.deepEqual(ownersOf(await model(), 'Heron Ibérica'), { 'Heron Europe Holdings B.V.': 75 });
    await press('Control+y');
    assert.deepEqual(ownersOf(await model(), 'Heron Ibérica'), { 'Heron Group Holdings Limited': 75 });
    await page.reload(); await card('Heron').first().waitFor();
    await page.locator('#btnUndo:not([disabled])').click(); // the way back survives a refresh
    await page.waitForTimeout(200);
    assert.deepEqual(ownersOf(await model(), 'Heron Ibérica'), { 'Heron Europe Holdings B.V.': 75 });
    // A company cannot be put under its own subsidiary.
    await drag(await middle(card('Heron Finance')), await middle(card('Heron Logistik')));
    await page.locator('#dragTip.no').waitFor(); await page.mouse.up();
    await page.waitForTimeout(200);
    assert.deepEqual(ownersOf(await model(), 'Heron Finance'), { 'Heron Group Holdings Limited': 100 });
  },
  async 'moving a card by hand'() {
    await fresh(); await template('Falcon');
    const [x, y] = await middle(card('Falcon France'));
    await drag([x, y], [x + 14, y + 2]); await page.mouse.up(); await saved();
    assert.equal((await model()).pins, undefined, 'a small slip moves nothing');
    await drag([x, y], [x + 14, y + 2], { alt: true }); await page.mouse.up(); await page.keyboard.up('Alt');
    const m = await model();
    assert.equal(m.pins?.length, 1);
    await shot('nudged');
    await card('Falcon France').click();
    await page.locator('#selbar').getByRole('button', { name: 'Reset position' }).click();
    assert.equal((await model()).pins?.length ?? 0, 0);
  },
  async 'changing the order along a row'() {
    await fresh(); await template('Heron');
    const row = async () => (await model()).entities.map((e) => e.name).filter((n) => /Services|Logistik|Polska|Ibérica|Terminals/.test(n)).map((n) => n.split(' ')[1]).join(' ');
    const across = async () => (await Promise.all(['Heron Services', 'Heron Logistik', 'Heron Polska', 'Heron Ibérica'].map(async (n) => [(await middle(card(n)))[0], n.split(' ')[1]]))).sort((a, b) => a[0] - b[0]).map((x) => x[1]).join(' ');
    const settle = async () => { await saved(); await page.waitForTimeout(350); };
    // Several steps are taken one after another, with a pause between two saves.
    const comes = async (want) => { for (let i = 0; i < 40 && await across().catch(() => null) !== want; i++) await page.waitForTimeout(100); assert.equal(await across(), want); };
    const edge = async (name, side) => { const b = await card(name).boundingBox(); return [side < 0 ? b.x - 7 : b.x + b.width + 7, b.y + b.height / 2]; };
    assert.equal(await across(), 'Services Logistik Polska Ibérica');
    // Dropped between two cards.
    await drag(await middle(card('Heron Polska')), await edge('Heron Ibérica', 1));
    await page.locator('.insert[visibility=visible]').waitFor(); await shot('insertion');
    await page.mouse.up(); await settle();
    assert.equal(await across(), 'Services Logistik Ibérica Polska');
    await press('Control+z'); await settle(); assert.equal(await across(), 'Services Logistik Polska Ibérica');
    await press('Control+y'); await settle(); assert.equal(await across(), 'Services Logistik Ibérica Polska');
    assert.equal(await row(), 'Services Logistik Ibérica Polska Example');
    await tab('Table');
    const names = await page.locator('#pane-table .name input').evaluateAll((all) => all.map((x) => x.value));
    assert.ok(names.findIndex((n) => /Ibérica/.test(n)) < names.findIndex((n) => /Polska/.test(n)), 'the table is in the same order');
    // An outline is kept in one piece, and the page says so rather than doing nothing.
    const before = await model();
    await drag(await middle(card('Heron Services')), await edge('Heron Ibérica', 1)); await page.mouse.up();
    await page.locator('#toast').getByText('Guarantor Group').waitFor(); await shot('order-kept');
    assert.deepEqual(await model(), before);
    await page.locator('#toast').getByRole('button', { name: 'Move all 2 together' }).click(); await settle();
    assert.equal(await across(), 'Ibérica Services Logistik Polska');
    // By keyboard, stepping over the outline in one go.
    await card('Heron Polska').click(); await press('Shift+ArrowLeft', 'Shift+ArrowLeft'); await settle();
    await comes('Polska Ibérica Services Logistik');
    // The same while saving is slow: the second press counts from the first.
    await page.route('**/api/edit', async (r) => { await page.waitForTimeout(400); await r.continue(); });
    await press('Shift+ArrowRight', 'Shift+ArrowRight'); await settle();
    await comes('Ibérica Services Logistik Polska'); await page.unroute('**/api/edit');
    await press('Shift+ArrowLeft', 'Shift+ArrowLeft'); await comes('Polska Ibérica Services Logistik');
    await page.locator('#selbar').getByRole('button', { name: 'Move right' }).click(); await settle();
    assert.equal(await across(), 'Ibérica Polska Services Logistik');
    // A company with a second owner is drawn beside it: the page says which.
    const was = await model();
    await card('Heron Example Terminals').click(); await press('Shift+ArrowLeft');
    await page.locator('#toast').getByText('its other owner, Example Ports Holding B.V.').waitFor(); await shot('order-partner');
    assert.deepEqual(await model(), was);
  },
  async 'dropping between another owner’s companies'() {
    await fresh(); await template('Kestrel');
    const a = await card('Kestrel Belgium').boundingBox(), b = await card('Kestrel Italia').boundingBox();
    await drag(await middle(card('Kestrel Wales')), [(a.x + a.width + b.x) / 2, a.y + a.height / 2]);
    assert.match(await page.locator('#dragTip').textContent(), /^Move under Kestrel Europe Holdings B\.V\., (after|before) /);
    await page.mouse.up();
    const m = await model(), at = (n) => m.entities.findIndex((e) => e.name.startsWith(n));
    assert.deepEqual(ownersOf(m, 'Kestrel Wales'), { 'Kestrel Europe Holdings B.V.': 100 });
    assert.ok(at('Kestrel Belgium') < at('Kestrel Wales') && at('Kestrel Wales') < at('Kestrel Italia'));
  },
  async 'what changed between two versions'() {
    await fresh(); await template('Heron');
    const csv = join(data, 'later.csv');
    await writeFile(csv, `Company,Country,Role,Owned by,%\n${['Heron Group Holdings Limited,GB,,,', 'Heron Finance Limited,GB,Borrower,Heron Group Holdings Limited,100', 'Heron Nordic AB,SE,,Heron Finance Limited,60'].join('\n')}\n`);
    await page.getByRole('button', { name: 'All charts' }).click();
    await page.getByRole('button', { name: /^More for Project Heron/ }).first().click(); await page.getByRole('menuitem', { name: 'Duplicate' }).click();
    await page.locator('.recent .name').getByText('(copy)').first().click(); await card('Heron Polska').click(); await press('Delete');
    await card('Heron Europe').click(); await press('Enter'); await type('Heron Nordic AB'); await press('Enter'); await saved(); await press('Escape');
    await page.getByRole('button', { name: 'Compare…' }).click(); await shot('compare-choose');
    await page.locator('.choices button').first().click();
    const list = page.locator('.changes');
    await list.locator('section', { hasText: 'Added' }).getByRole('button', { name: /^Heron Nordic AB/ }).click();
    await list.locator('section', { hasText: 'Removed' }).getByRole('button', { name: /^Heron Polska/ }).waitFor(); await shot('compare');
    const box = page.getByRole('dialog');
    const deck = await pptx(() => box.getByRole('button', { name: 'Download PowerPoint' }).click());
    assert.match(deck.name, /what changed\.pptx$/); assert.ok(['Nordic', 'Polska'].every((n) => deck.slides[0].includes(n)));
    const [d] = await Promise.all([page.waitForEvent('download'), box.getByRole('button', { name: /^List of/ }).click()]);
    assert.match(await readFile(await d.path(), 'utf8'), /Added,Heron Nordic AB/);
    await box.getByRole('button', { name: 'Swap' }).click();
    await list.locator('section', { hasText: 'Removed' }).getByRole('button', { name: /^Heron Nordic AB/ }).waitFor();
    await press('Escape');
    // Against a spreadsheet: its ids are its own, so companies are matched by name.
    await page.getByRole('button', { name: 'Compare…' }).click();
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), box.getByRole('button', { name: /^Choose a file/ }).click()]);
    await chooser.setFiles(csv);
    await list.locator('section', { hasText: 'Changed' }).getByRole('button', { name: /^Heron Nordic AB No longer owned by Heron Finance Limited \(was 60%\)/ }).waitFor(); await shot('compare-file');
    assert.equal(await list.getByText('Restricted Group').count(), 0, 'a spreadsheet says nothing about outlines');
  },
  async 'group boxes and outlines'() {
    await fresh(); await seven();
    await card('Falcon BidCo').click();
    for (const n of ['Falcon UK', 'Falcon Deutschland']) await card(n).click({ modifiers: ['Shift'] });
    await page.locator('#selbar').getByRole('button', { name: 'Role' }).click();
    await page.getByRole('menuitem', { name: 'Guarantor', exact: true }).or(page.getByRole('menuitemradio', { name: 'Guarantor', exact: true })).first().click();
    await page.locator('#selbar').getByRole('button', { name: 'Outline' }).click();
    await type('Obligors'); await press('Enter');
    let m = await model();
    assert.equal(m.overlays[0].label, 'Obligors'); assert.equal(m.overlays[0].members.length, 3);
    await shot('perimeter');
    await press('Escape'); await page.locator('#viewport').click({ position: { x: 20, y: 80 } });
    await press('Control+a'); await press('Control+g');
    m = await model(); assert.equal(m.groups.length, 1);
    await shot('group');
    await press('Escape'); await page.locator('#viewport').click({ position: { x: 20, y: 80 } });
    await press('Control+z'); m = await model(); assert.equal(m.groups?.length ?? 0, 0);
  },
  async 'import a file'() {
    await fresh();
    const csv = join(data, 'group list.csv');
    await writeFile(csv, 'Company,Country,Role,Owned by,%\nAlder Holdings Limited,GB,,,\nAlder Finance plc,GB,Issuer,Alder Holdings Limited,100\nAlder Operations GmbH,DE,Guarantor,Alder Finance plc,60\nAlder Operations GmbH,DE,Guarantor,Alder Holdings Limited,40\n');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Import a spreadsheet' }).click()]);
    await chooser.setFiles(csv);
    await card('Alder Operations').waitFor();
    assert.deepEqual(ownersOf(await model(), 'Alder Operations'), { 'Alder Finance plc': 60, 'Alder Holdings Limited': 40 });
    await shot('imported');
    // Dropping one works from anywhere, and a bad one says why.
    const drop = (name, text) => page.evaluate(([n, t]) => { const d = new DataTransfer(); d.items.add(new File([t], n)); for (const e of ['dragenter', 'dragover', 'drop']) dispatchEvent(new DragEvent(e, { dataTransfer: d, cancelable: true, bubbles: true })); }, [name, text]);
    await drop('birch.csv', 'Company,Owned by,%\nBirch Limited,,\nBirch Sub Limited,Birch Limited,100\n');
    await card('Birch Sub').waitFor();
    // One with things to correct opens on the list of them.
    await drop('teal.csv', 'Company,Country,Owned by,%\nTeal Limited,United Kingdom,,\nTeal Sub Limited,UK,Teal Limited,70\nTeal Sub Limited,UK,Other Limited,60\n');
    await page.locator('#pane-checks').getByText('add up to 130%').waitFor(); await shot('to-correct');
    assert.equal((await model()).entities[0].jurisdiction, 'GB');
    await drop('bad.csv', 'Colour,Size\nred,4\n');
    await page.getByRole('dialog').getByText('could not be turned into a chart').waitFor();
    await shot('import-refused');
  },
  async 'paste from Excel'() {
    await fresh();
    await page.getByRole('button', { name: 'Paste from Excel' }).click();
    await page.getByLabel('Rows copied from Excel').fill('Cedar Group plc\t\t\nCedar Bidco Limited\tCedar Group plc\t80%\nCedar Bidco Limited\tManagement\t20%\nManagement\t\t\nCedar Trading Limited\tCedar Bidco Limited\t100%');
    await shot('paste');
    await page.getByRole('button', { name: 'Make the chart' }).click();
    await card('Cedar Trading').waitFor();
    assert.deepEqual(ownersOf(await model(), 'Cedar Bidco'), { 'Cedar Group plc': 80, Management: 20 });
  },
  async 'the table'() {
    await fresh(); await template('Heron'); await tab('Table');
    const cell = (n, c) => page.locator('#pane-table').getByLabel(`${c}, row ${n}`, { exact: true });
    await cell(6, '%').click(); await type('80'); await press('ArrowDown');
    await type('70'); await press('Enter');
    let m = await model();
    assert.deepEqual(Object.values(ownersOf(m, 'Heron Polska')), [80]);
    assert.deepEqual(Object.values(ownersOf(m, 'Heron Ibérica')), [70]);
    await page.locator('#pane-table').getByPlaceholder('Add or paste rows…').click();
    await type('Heron Nordic AB'); await press('Tab'); await type('Sweden'); await press('Tab', 'Tab'); await type('Heron Europe Holdings B.V.'); await press('Tab'); await type('100'); await press('Enter');
    m = await model();
    assert.deepEqual(ownersOf(m, 'Heron Nordic'), { 'Heron Europe Holdings B.V.': 100 });
    assert.equal(m.entities.find((e) => e.name === 'Heron Nordic AB').jurisdiction, 'SE');
    await page.evaluate(() => navigator.clipboard.writeText('Heron One Limited\tGB\t\tHeron Nordic AB\t100\nHeron Two Limited\tGB\t\tHeron Nordic AB\t100'));
    await page.locator('#pane-table').getByPlaceholder('Add or paste rows…').click(); await press('Control+v');
    m = await model();
    assert.ok(idOf(m, 'Heron One') && idOf(m, 'Heron Two'));
    await shot('table');
  },
  async 'checks and their fixes'() {
    await fresh(); await template('Falcon');
    await card('Falcon Ireland').click();
    await page.locator('#pane-details .holders input').first().fill('60'); await press('Enter');
    await page.locator('#statusChip.warn, #statusChip.bad').click();
    await shot('checks');
    await page.locator('#pane-checks').getByRole('button', { name: 'Set to 100%' }).first().click();
    await page.locator('#statusChip.ok').waitFor();
    assert.deepEqual(Object.values(ownersOf(await model(), 'Falcon Ireland')), [100]);
    await shot('checks-clear');
  },
  async 'finding out why a chart cannot be downloaded'() {
    for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await fresh(size);
      await page.getByRole('button', { name: 'Paste from Excel' }).click();
      await page.getByLabel('Rows copied from Excel').fill('Alder Limited\t\t\nBirch Limited\tAlder Limited\t80%\nBirch Limited\tCedar Limited\t30%\nElm Limited\tAlder Limited\t75%');
      await page.getByRole('button', { name: 'Make the chart' }).click(); await card('Birch').waitFor();
      // The count is the same wherever it is shown, and is there on a phone too.
      await page.locator('#statusChip.bad').getByText('1', { exact: false }).first().waitFor(); assert.equal(await page.locator('#checksCount').textContent(), '1');
      if (size.width < 900) await page.getByRole('button', { name: 'Close the side panel' }).click();
      await page.locator('#btnExport').click();
      await page.getByRole('dialog', { name: 'Fix this before downloading' }).getByRole('button', { name: 'Show me' }).click();
      await page.locator('.check.about').getByRole('button', { name: 'Edit the shares' }).click(); await type('70'); await press('Enter');
      assert.deepEqual(ownersOf(await model(), 'Birch'), { 'Alder Limited': 70, 'Cedar Limited': 30 });
      await page.locator('#statusChip.warn').click(); await shot(`fixing-${size.width}`);
      await page.getByRole('button', { name: 'Set to 100%' }).click(); await page.locator('#statusChip.ok').waitFor({ state: 'attached' });
    }
  },
  async 'settings folded away are named, and work'() {
    await fresh(); await template('Heron');
    const pane = page.locator('#pane-details'), unfold = (p = pane) => p.locator('summary').click();
    await card('Heron Services').click(); await unfold();
    await pane.getByLabel('Type').selectOption('branch'); await pane.getByLabel('Short name').fill('Services'); await press('Enter');
    let m = await model(), e = m.entities.find((x) => x.name.startsWith('Heron Services'));
    assert.deepEqual([e.kind, e.short], ['branch', 'Services']);
    assert.match(await pane.locator('summary').textContent(), /Branch, Services$/);
    await page.locator('#overlay .pct.hit').nth(3).click(); await unfold();
    await pane.getByLabel('Voting, %').fill('51'); await press('Enter'); await pane.getByRole('radio', { name: 'Dashed' }).click();
    assert.ok((await model()).holdings.some((x) => x.voting_pct === 51 && x.style === 'dashed'));
    await tab('Design'); await unfold(page.locator('#pane-layouts'));
    await page.getByRole('radio', { name: 'In the card' }).click(); await page.getByLabel('Most cards in a row').fill('4'); await press('Enter');
    m = await model(); assert.deepEqual([m.diagram.pct_position, m.diagram.comb_max, m.diagram.dual_pct], ['box', 4, true]);
    // With another panel open, a selected company says how to get to its details.
    await card('Heron Logistik').click(); await page.locator('#selbar').getByRole('button', { name: 'Edit' }).click();
    assert.equal(await pane.getByLabel('Name', { exact: true }).inputValue(), 'Heron Logistik GmbH');
  },
  async 'no more on show than docs/ui-principles.md allows'() {
    const count = (where) => page.evaluate((sel) => {
      const host = document.querySelector(sel), seen = (el) => el.checkVisibility({ checkVisibilityCSS: true }) && !el.closest('svg, .charts li, .figures, .bars'); // what is in the charts is not the interface's words
      const all = [...host.querySelectorAll('*')].filter(seen), words = (t) => t.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
      const text = all.filter((el) => !el.matches('option')).flatMap((el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data)).concat(all.filter((el) => el.matches('input, textarea')).map((el) => el.placeholder));
      return { words: words(text.join(' ')), controls: all.filter((el) => el.matches('button:enabled, input, select, textarea, summary')).length, headings: all.filter((el) => el.matches('h1, h2, h3')).length, primary: all.filter((el) => el.matches('.primary')).length };
    }, where);
    const within = async (where, most) => { const n = await count(where); for (const [k, max] of Object.entries(most)) assert.ok(n[k] <= max, `${where}: ${n[k]} ${k}, and the most allowed is ${max}`); };
    await fresh({ width: 1440, height: 800 });
    await within('.ways', { controls: 4, primary: 1 }); await within('#start', { words: 60, headings: 3, primary: 1 });
    await template('Heron');
    await within('#tabs', { controls: 4 }); await within('#pane-details', { words: 40, controls: 8, headings: 4 });
    await card('Heron Polska').click();
    await within('#pane-details', { words: 60, controls: 16, headings: 5 }); await within('#selbar', { controls: 8 });
    assert.ok(await page.locator('#pane-details').evaluate((el) => el.scrollHeight <= el.clientHeight), 'a company fits without scrolling');
    await card('Heron Finance').click(); await within('#pane-details', { headings: 6 }); // owned, owns, part of something and with a footnote
  },
  async 'layouts'() {
    await fresh(); await template('Falcon'); await tab('Design');
    await page.locator('button.layout').first().click();
    await page.getByRole('button', { name: 'Go back to the automatic layout' }).waitFor(); await shot('layouts');
    assert.ok((await model()).layout_hint);
  },
  async 'downloads'() {
    await fresh(); await template('Heron');
    const more = async (name) => { await page.getByRole('button', { name: 'More ways to download' }).click(); await shot('menu'); await page.getByRole('menuitem', { name }).click(); };
    const get = async (name) => { const [d] = await Promise.all([page.waitForEvent('download'), more(name)]); return { name: d.suggestedFilename(), bytes: await readFile(await d.path()), path: await d.path() }; };
    const svg = await get(/^Drawing/); assert.match(svg.name, /\.svg$/); assert.match(svg.bytes.toString(), /<svg/);
    const png = await get(/^Picture/); assert.match(png.name, /\.png$/); assert.equal(png.bytes.readUInt32BE(16), 1920);
    const yaml = await get(/^Chart file/); assert.match(yaml.bytes.toString(), /entities:/);
    // Put a changed chart back into the deck it came from.
    const [deck] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download PowerPoint' }).click()]);
    const file = join(data, 'deck.pptx'); await writeFile(file, await readFile(await deck.path()));
    await card('Heron Logistik').dblclick(); await type('Heron Cargo GmbH'); await press('Enter'); await saved();
    await more(/^Update a chart/);
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: /Choose a deck/ }).click()]);
    await chooser.setFiles(file); await shot('update-deck');
    const updated = await pptx(() => page.getByRole('button', { name: 'Update and download' }).click());
    assert.ok(updated.slides.some((s) => s.includes('Heron Cargo')));
  },
  async 'a group too large for one slide'() {
    await fresh(); await template('Kestrel');
    await shot('large');
    if (await page.locator('#statusChip.bad').count() === 0) return;
    await page.getByRole('button', { name: 'Download PowerPoint' }).click();
    await page.getByRole('dialog').waitFor(); await shot('large-refused');
    const draft = await pptx(() => page.getByRole('button', { name: 'Download a watermarked draft' }).click()); assert.match(draft.slides[0], /DRAFT/);
    await page.getByRole('button', { name: 'Download PowerPoint' }).click();
    const deck = await pptx(() => page.getByRole('button', { name: 'Split into several slides' }).click());
    assert.ok(deck.slides.length > 1);
  },
  async 'renaming, copying and deleting charts'() {
    await fresh(); await template('Falcon');
    await page.locator('#titleBox input').fill('Alpha chart'); await press('Enter'); await saved();
    await page.getByRole('button', { name: 'All charts' }).click();
    const recent = page.locator('.recent li');
    await recent.filter({ hasText: 'Alpha chart' }).waitFor(); await shot('recent');
    const act = async (chart, what) => { await page.getByRole('button', { name: `More for ${chart}`, exact: true }).click(); await page.getByRole('menuitem', { name: what }).click(); };
    await act('Alpha chart', 'Rename'); await page.getByRole('dialog').getByRole('textbox').fill('Beta chart'); await press('Enter');
    await recent.filter({ hasText: 'Beta chart' }).waitFor();
    await act('Beta chart', 'Duplicate'); await recent.filter({ hasText: 'Beta chart (copy)' }).waitFor();
    await act('Beta chart (copy)', 'Delete'); await shot('delete');
    const gone = () => recent.filter({ hasText: 'Beta chart (copy)' }).waitFor({ state: 'detached' });
    await gone(); await page.locator('#toast').getByRole('button', { name: 'Undo' }).click();
    await recent.filter({ hasText: 'Beta chart (copy)' }).waitFor();
    await act('Beta chart (copy)', 'Delete'); await gone();
    await page.getByRole('button', { name: /^Bin/ }).click(); await shot('bin');
    await page.getByRole('dialog').getByRole('listitem').filter({ hasText: 'Beta chart (copy)' }).getByRole('button', { name: 'Put back' }).click();
    await recent.filter({ hasText: 'Beta chart (copy)' }).waitFor({ state: 'attached' });
  },
  async 'the list says what is in each chart, and the panel selects it'() {
    await fresh(); await template('Heron'); await saved();
    const bar = (name) => page.locator('#pane-details .bars').getByRole('button', { name });
    await bar(/^Guarantor/).click(); assert.equal(await page.locator('#overlay .card.on').count(), 3);
    await page.locator('#pane-details h2').getByText('3 companies').waitFor();
    await card('Heron Polska').click(); await page.locator('#pane-details .holders input').first().fill('60'); await press('Enter'); await saved();
    await page.getByRole('button', { name: 'All charts' }).click();
    const row = page.locator('.recent li').first();
    await row.locator('.state.warn').waitFor(); assert.match(await row.innerText(), /9\s[\s\S]*GB NL[\s\S]*4 of 9[\s\S]*1 to check/); await shot('list');
    await row.locator('.state').click(); await page.getByRole('button', { name: 'Set to 100%' }).waitFor(); // what is wrong is one press away
    await page.getByRole('button', { name: 'All charts' }).click();
    const names = () => page.locator('.recent .name > span').allInnerTexts(), sort = page.locator('.heads').getByRole('button', { name: 'Name' });
    await sort.click(); const up = await names(); await sort.click(); assert.deepEqual((await names()).reverse(), up);
    assert.deepEqual(up, [...up].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })));
  },
  async 'two tabs'() {
    await fresh(); await template('Falcon');
    const other = await page.context().newPage(); watch(other);
    await other.goto(page.url()); await card('Falcon BidCo', other).waitFor();
    await card('Falcon France').dblclick(); await type('Falcon Lyon SAS'); await press('Enter'); await saved();
    await other.locator('#banner').getByText('changed').waitFor();
    await card('Falcon BidCo', other).dblclick(); await other.keyboard.type('Mine Limited'); await other.keyboard.press('Enter');
    await other.getByRole('dialog').waitFor();
    if (shots) await other.screenshot({ path: join(shots, 'conflict.png') });
    await other.getByRole('dialog').getByRole('button', { name: 'Keep mine as a copy' }).click();
    await card('Mine Limited', other).waitFor();
    await saved(other);
  },
  async 'keyboard alone'() {
    await fresh(); await template('Heron');
    await card('Heron Group').focus();
    await press('ArrowDown', 'ArrowDown'); await shot('keyboard');
    assert.match(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), /^Heron Europe/);
    await press('F2'); await type('Heron EU B.V.'); await press('Enter');
    assert.ok(idOf(await model(), 'Heron EU'));
    await press('?'); await page.getByRole('dialog').getByText('Shortcuts').waitFor(); await press('Escape');
    const zoom = page.locator('#zoomLevel'), was = await zoom.textContent();
    await press('Control+='); assert.notEqual(await zoom.textContent(), was);
    await press('Control+0'); assert.equal(await zoom.textContent(), was);
  },
  async 'names cannot run as code'() {
    await fresh(); await seven();
    const nasty = '<img src=x onerror="window.pwned=1"><script>window.pwned=1</script>';
    await card('Falcon UK').click(); await page.locator('#pane-details').getByLabel('Name', { exact: true }).fill(nasty); await press('Enter'); await saved();
    await tab('Table'); await page.locator('#statusChip').click(); await page.getByRole('button', { name: 'All charts' }).click(); await page.locator('.recent .thumb.drawn').first().waitFor();
    assert.equal(await page.evaluate(() => window.pwned), undefined);
  },
  async 'the first screen fits any width'() {
    const own = files ? { base, stop() {} } : await serve(join(data, 'empty'));
    try {
      await fresh(undefined, {}, own.base);
      for (const width of [1440, 900, 621, 390, 320]) {
        await page.setViewportSize({ width, height: 800 });
        const past = await page.evaluate(() => { const box = document.querySelector('.drop').getBoundingClientRect(); return [...document.querySelectorAll('.drop button')].filter((b) => b.getBoundingClientRect().right > box.right).map((b) => b.textContent); });
        assert.deepEqual(past, [], `buttons inside their box at ${width}`);
      }
    } finally { own.stop(); }
  },
  async 'a small laptop, a tablet and a phone'() {
    for (const [width, height] of [[1280, 720], [800, 900], [390, 844]]) {
      const touch = width < 500;
      await fresh({ width, height }, touch ? { hasTouch: true, isMobile: true } : {});
      await page.locator('.thumb.drawn').first().waitFor(); await shot(`${width}-start`);
      await template('Falcon'); await shot(`${width}-chart`);
      const go = (l) => (touch ? l.tap() : l.click());
      await go(card('Falcon BidCo'));
      if (width < 900) await go(page.locator('#selbar').getByRole('button', { name: 'Edit' }));
      await page.locator('#pane-details').getByLabel('Name', { exact: true }).waitFor(); await shot(`${width}-details`);
      await go(page.getByRole('tab', { name: 'Table' })); await shot(`${width}-table`);
      if (width < 900) await go(page.getByRole('button', { name: 'Close the side panel' }));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scrolling at ${width}`);
    }
  },
  async 'a drawing changed in place is the drawing the renderer makes'() {
    await fresh(); await template('Heron');
    const at = await page.evaluate(() => document.querySelector('script[type=module]').src.replace(/app\.mjs$/, ''));
    /** What differs between the screen and a drawing made afresh, and whether it was redrawn whole. */
    const look = () => page.evaluate(async (at) => {
      const [{ S }, { parseSVG }, { renderSVG }] = await Promise.all(['js/state.mjs', 'js/dom.mjs'].map((f) => import(at + f)).concat(import(`${at}engine/render/svg.mjs`)));
      const on = document.querySelector('#paper svg'), text = (e) => new XMLSerializer().serializeToString(e), whole = on !== window.lastDrawing;
      window.lastDrawing = on;
      return { same: text(on) === text(parseSVG(renderSVG(S.geometry))), whole };
    }, at);
    const settle = async () => { await saved(); await page.waitForTimeout(300); return look(); };
    await settle();
    await card('Heron Logistik').dblclick(); await type('Heron Logistica GmbH'); await press('Enter');
    assert.deepEqual(await settle(), { same: true, whole: false });
    for (const name of ['Smith & "Sons" <Holdings> Ltd', 'A Rather Longer Company Name That Has to Wrap Limited', 'B']) {
      await page.locator('#overlay .card.on').dblclick(); await press('Control+A'); await type(name); await press('Enter');
      assert.equal((await settle()).same, true, name);
    }
    await press('Control+Z', 'Control+Z');
    assert.equal((await settle()).same, true);
    await page.locator('#overlay .card').last().click(); await press('Delete');
    assert.equal((await settle()).same, true);
  },
  async 'loans, status and registration numbers'() {
    await fresh(); await template('Heron');
    await card('Heron Polska').click();
    const pane = page.locator('#pane-details');
    await pane.getByRole('button', { name: 'Loan or security' }).click(); await shot('loan-add');
    await pane.getByRole('combobox', { name: 'Who is it with?' }).fill('Heron Finance'); await press('Enter');
    await saved();
    let m = await model(); const [loan] = m.links;
    assert.deepEqual([loan.from, loan.to].sort(), [idOf(m, 'Heron Finance'), idOf(m, 'Heron Polska')].sort());
    await shot('loan');
    await pane.getByLabel('Text on the line').fill('EUR 12m'); await press('Enter');
    m = await model(); assert.equal(m.links[0].label, 'EUR 12m');
    await pane.getByRole('button', { name: 'Remove it' }).click();
    m = await model(); assert.ok(!m.links?.length);
    await card('Heron Polska').click(); await pane.getByText('Type, status, number and position').click();
    await pane.getByLabel('Status').selectOption('dormant'); await pane.getByLabel('Registration number').fill('KRS 0000123'); await press('Enter');
    await pane.getByRole('button', { name: 'Show registration numbers on the chart' }).click();
    m = await model(); const e = m.entities.find((x) => x.name.startsWith('Heron Polska'));
    assert.deepEqual([e.status, e.number, m.diagram.show_numbers], ['dormant', 'KRS 0000123', true]);
    await page.locator('#paper').getByText('KRS 0000123').waitFor(); await shot('numbers');
  },
  async 'companies shown as one box'() {
    await fresh(); await template('Heron');
    const all = await cards();
    await card('Heron Europe').click();
    const pane = page.locator('#pane-details');
    await pane.getByText('Type, status, number and position').click();
    await pane.getByRole('button', { name: 'Hide the companies below it' }).click(); await saved();
    await page.waitForFunction((n) => document.querySelectorAll('#overlay .card').length < n, all); await shot('hidden-below');
    assert.equal((await model()).collapse.length, 1);
    await pane.getByRole('button', { name: 'Show the companies below it' }).click();
    await page.waitForFunction((n) => document.querySelectorAll('#overlay .card').length === n, all);
    // Companies alike, side by side, as one box.
    await card('Heron Polska').click(); await card('Heron Logistik').click({ modifiers: ['Shift'] });
    const one = page.locator('#selbar').getByRole('button', { name: 'Show as one box' });
    assert.equal(await one.count(), 0, 'one of them is a guarantor, so they cannot share a box');
    await card('Heron Ibérica').click(); await card('Heron Polska').click({ modifiers: ['Shift'] }); await shot('pair');
    await one.click(); await saved(); await page.waitForFunction((n) => document.querySelectorAll('#overlay .card').length === n - 1, all); await shot('one-box');
    await page.locator('#selbar').getByRole('button', { name: 'Show each company' }).click();
    await page.waitForFunction((n) => document.querySelectorAll('#overlay .card').length === n, all);
  },
  async 'changes made while another is being saved, and a chart deleted somewhere else'() {
    await fresh(); await template('Heron');
    await card('Heron Europe').click(); await page.locator('#pane-details').getByText('Type, status, number and position').click();
    await page.locator('#pane-details').getByRole('button', { name: 'Hide the companies below it' }).click(); await saved();
    await page.route('**/api/edit', async (r) => { await page.waitForTimeout(500); await r.continue(); });
    await tab('Design'); await page.getByRole('button', { name: 'Show every company' }).click();
    await page.getByLabel('Arrangement').selectOption('columns'); await saved(); await page.unroute('**/api/edit');
    const m = await model(); assert.deepEqual([m.collapse, m.diagram.arrangement], [undefined, 'columns']);
    await page.evaluate((path) => fetch('/api/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path }) }), decodeURIComponent(new URL(page.url()).hash.slice(2)));
    await page.getByRole('dialog').getByText('This chart was deleted').waitFor({ timeout: 9000 });
    await page.getByRole('button', { name: 'Keep mine as a copy' }).click(); await page.locator('#overlay .card').first().waitFor(); await saved();
    assert.match((await model()).diagram.title, /my copy/);
  },
  async 'a larger page, and a PDF'() {
    await fresh(); await template('Heron'); await tab('Design');
    await page.getByLabel(/^Page/).selectOption('a3'); await saved(); await shot('page-a3');
    assert.equal((await model()).diagram.page, 'a3');
    const [d] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download PDF' }).click()]);
    const bytes = await readFile(await d.path()); assert.match(d.suggestedFilename(), /\.pdf$/); assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    await page.getByLabel('Arrangement').selectOption('columns'); await saved(); await shot('columns');
    assert.equal((await model()).diagram.arrangement, 'columns');
    await page.getByLabel('Arrangement').selectOption('auto');
    await page.getByText('Percentages, numbers and card size').click();
    await page.getByLabel(/^Effective share/).selectOption({ label: 'Heron Group Holdings Limited' }); await saved(); await shot('effective');
    assert.ok((await model()).diagram.effective);
  },
  async 'a group far too large for a slide'() {
    await fresh();
    const rows = ['Company,Country,Role,Owned by,%', 'Atlas Holdings plc,GB,,,'];
    for (let i = 1; i <= 240; i++) rows.push(`Atlas ${['Trading', 'Services', 'Property', 'Finance'][i % 4]} ${i} Limited,${['GB', 'DE', 'FR', 'NL'][i % 4]},,${i <= 8 ? 'Atlas Holdings plc' : `Atlas ${['Trading', 'Services', 'Property', 'Finance'][(1 + ((i - 9) >> 3)) % 4]} ${1 + ((i - 9) >> 3)} Limited`},100`);
    const csv = join(data, 'atlas.csv'); await writeFile(csv, rows.join('\n'));
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: /Open a file|spreadsheet/i }).first().click()]);
    await chooser.setFiles(csv); await page.locator('#overlay .card').first().waitFor({ timeout: 20_000 }); await shot('atlas');
    await page.locator('#statusChip').click(); await page.getByRole('button', { name: 'See what would fit' }).click();
    const box = page.getByRole('dialog', { name: 'Make it fit' }); await box.waitFor({ timeout: 25_000 }); await shot('fit');
    await box.getByRole('button', { name: /group|one box/i }).first().click(); await saved(); await page.waitForTimeout(400); await shot('fitted');
    await page.locator('#statusChip:not(.bad)').waitFor({ timeout: 15_000 });
  },
  async 'on the desktop, files are saved beside the chart'() {
    const charts = join(data, 'Org Charts'), own = await serve(join(data, 'desk'), { STRUCTCHART_DESKTOP: '1', CHARTS_DIR: charts });
    try {
      await fresh(undefined, {}, own.base); await template('Falcon');
      await card('Falcon France').dblclick(); await type('Falcon Lyon SAS'); await press('Enter'); await saved();
      await page.getByRole('button', { name: 'Save PowerPoint' }).click();
      await page.locator('#toast').getByRole('button', { name: 'Show in folder' }).waitFor(); await shot('desktop-saved');
      const [day] = await readdir(charts), files = (await readdir(join(charts, day))).filter((f) => !f.startsWith('.'));
      assert.match(day, /^\d{4}-\d\d-\d\d$/);
      assert.deepEqual(files.sort(), ['Project Falcon - buyout holding structure.pptx', 'Project Falcon - buyout holding structure.yaml']);
      await page.getByRole('button', { name: 'All charts' }).click(); await page.getByRole('button', { name: 'Where charts are saved' }).click();
      const box = page.getByRole('dialog', { name: 'Where charts are saved' }); await box.getByText(charts).waitFor(); await shot('desktop-where');
      await box.getByRole('radio', { name: /The company at the top/ }).check(); await press('Escape');
      await template('Heron'); await saved(); assert.match(decodeURIComponent(page.url()), /charts\/Heron Group Holdings\/Project Heron.* \d{4}-\d\d-\d\d\.yaml$/);
    } finally { own.stop(); }
  },
  async 'two people on one server'() {
    const own = await serve(join(data, 'team'), { USER_HEADER: 'x-user', TRUST_PROXY: '1' });
    try {
      const as = (name) => fresh(undefined, { extraHTTPHeaders: { 'x-user': name } }, own.base);
      await as('Ann'); await template('Falcon'); await saved(); await page.getByRole('button', { name: 'All charts' }).click();
      await page.locator('#start').getByText('Ann', { exact: true }).waitFor(); await shot('team');
      await as('Ben'); assert.equal(await page.locator('.recent li').count(), 0, 'Ben does not see Ann’s chart');
      await as('Ann'); await page.getByRole('button', { name: /^More for Project Falcon/ }).click(); await page.getByRole('menuitem', { name: /shared charts/ }).click();
      await page.locator('.recent').getByText(/^Shared/).waitFor();
      await as('Ben'); await page.locator('.recent').getByText(/^Shared/).waitFor(); await shot('team-shared');
      await page.locator('.recent li button').first().click(); await card('Falcon BidCo').waitFor();
    } finally { own.stop(); }
  },
  async 'earlier versions'() {
    await fresh(); await template('Falcon'); await saved();
    await card('Falcon France').dblclick(); await type('Falcon Lyon SAS'); await press('Enter'); await saved();
    await page.locator('#overlay').click({ position: { x: 5, y: 5 } });
    await page.getByRole('button', { name: 'Earlier versions…' }).click(); await shot('versions');
    const box = page.getByRole('dialog', { name: 'Earlier versions' });
    await box.getByRole('listitem').last().getByRole('button', { name: 'Go back' }).click();
    await page.getByRole('dialog', { name: 'Go back to this version?' }).getByRole('button', { name: 'Go back' }).click();
    await card('Falcon France').waitFor(); assert.ok(idOf(await model(), 'Falcon France'));
  },
};

/** What only a server does or, for the last, only separate modules can show; and what only the browser edition does. */
const SERVER = ['on the desktop', 'two people', 'a drawing changed in place'];
const inBrowser = {
  async 'browser edition: charts stay in the browser, for every tab'() {
    await fresh(); await template('Falcon'); await card('Falcon France').dblclick(); await type('Falcon Lyon SAS'); await press('Enter'); await saved();
    await page.reload(); await card('Falcon Lyon').waitFor();
    const other = await page.context().newPage(); watch(other);
    await other.goto(base); await other.locator('.recent .name').getByText('Project Falcon').waitFor(); await other.getByText('Kept in this browser only').waitFor();
    await other.goto(page.url()); await card('Falcon Lyon', other).dblclick(); await other.keyboard.type('Falcon Nice SAS'); await other.keyboard.press('Enter'); await saved(other);
    await page.bringToFront(); await page.evaluate(() => dispatchEvent(new Event('focus')));
    await page.getByText('This chart was just changed somewhere else.').waitFor().catch(() => {});
    await page.reload(); await card('Falcon Nice').waitFor();
    assert.deepEqual([...new Set(asked.map((u) => u.replace(/-[0-9a-f]{10}/, '')))].filter((u) => !/^\/structchart\/((app|worker)\.js|style\.css|font-(regular|bold)\.ttf)?$/.test(u)), [], 'it asks its host for nothing but its own files');
  },
};
for (const name of Object.keys(tests)) if (files && SERVER.some((w) => name.includes(w))) delete tests[name];
if (files) Object.assign(tests, inBrowser);

/* ------------------------------------------------------------------- run -- */
let failed = 0;
for (const [i, [name, run]] of Object.entries(tests).entries()) {
  if ((only && !name.includes(only)) || i % parts !== part - 1) continue;
  troubles = [];
  const t0 = Date.now();
  try {
    await run();
    if (troubles.length) throw new Error(troubles.join('\n'));
    console.log(`ok    ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n${String(e.stack ?? e).split('\n').slice(0, 14).map((l) => `      ${l}`).join('\n')}${troubles.length ? `\n      ${troubles.join('\n      ')}` : ''}`);
    await page?.screenshot({ path: join(shots ?? tmpdir(), `failed-${name.replace(/\W+/g, '-')}.png`) }).catch(() => {});
  }
}
await browser.close();
stop();
await rm(data, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
