// Comparing two versions: matching companies by name, and saying what changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describe } from '../server/compare.mjs';
import { align } from '../src/core/align.mjs';
import { diff } from '../src/engine.mjs';
import { diffGeometry } from '../src/render/diff.mjs';
import { loadTheme } from '../src/core/theme.mjs';

const chart = (names, held, more = {}) => ({ diagram: { title: 'T' }, entities: Object.entries(names).map(([id, name]) => ({ id, name })),
  holdings: held.map(([parent, child, pct]) => ({ parent, child, pct })), ...more });
const june = () => chart({ 'company-1': 'Top Limited', 'company-2': 'Mid Limited', 'company-3': 'Op GmbH' }, [['company-1', 'company-2', 100], ['company-2', 'company-3', 100]],
  { overlays: [{ id: 'perimeter-1', label: 'Obligors', members: ['company-2', 'company-3'] }] });

test('the same names under other ids are the same companies', () => {
  const sept = chart({ 'company-1': 'Mid Ltd.', 'company-2': 'TOP  LIMITED', 'op-gmbh': 'Op GmbH', 'company-3': 'New SA' }, [['company-2', 'company-1', 100], ['company-1', 'op-gmbh', 60]],
    { overlays: [{ id: 'x', label: 'Obligors', members: ['company-1'] }] });
  const m = align([june(), sept], [])[1];
  assert.deepEqual(m.entities.map((e) => e.id).slice(0, 3), ['company-2', 'company-1', 'company-3']);
  assert.ok(!['company-1', 'company-2', 'company-3'].includes(m.entities[3].id));
  assert.equal(m.overlays[0].id, 'perimeter-1');
  assert.equal(new Set(m.entities.map((e) => e.id)).size, 4);
});

test('a company renamed in the same chart is a rename; two unrelated charts are not', () => {
  const later = june(); later.entities[2].name = 'Op Deutschland GmbH';
  assert.deepEqual(describe(june(), align([june(), later], [])[1]), [{ type: 'changed', id: 'company-3', title: 'Op Deutschland GmbH', lines: ['Renamed from Op GmbH'] }]);
  const other = chart({ 'company-1': 'Alder plc', 'company-2': 'Birch plc' }, [['company-1', 'company-2', 100]]);
  assert.deepEqual(describe(june(), align([june(), other], [])[1]).map((r) => r.type).sort(), ['added', 'added', 'removed', 'removed', 'removed', 'removed']);
});

test('changes are told company by company', () => {
  const later = june();
  later.entities.push({ id: 'jv', name: 'JV Limited' });
  later.entities[1].tags = ['Borrower']; later.entities[1].jurisdiction = 'GB';
  later.holdings = [{ parent: 'company-1', child: 'company-2', pct: 80 }, { parent: 'company-1', child: 'company-3', pct: 100 }, { parent: 'company-2', child: 'jv', pct: 50 }];
  later.overlays[0].members = ['company-2', 'jv'];
  assert.deepEqual(describe(june(), later).map((r) => [r.type, r.title, ...r.lines]), [
    ['added', 'JV Limited', 'Owned by Mid Limited (50%)'],
    ['changed', 'Mid Limited', 'Top Limited: 100% → 80%', 'Country: none → United Kingdom', 'Role: none → Borrower'],
    ['changed', 'Op GmbH', 'Moved from Mid Limited to Top Limited (100%)'],
    ['changed', 'Obligors', 'Joined: JV Limited', 'Left: Op GmbH']]);
  assert.deepEqual(describe(june(), june()), []);
});

test('what a spreadsheet cannot say does not count as removed', () => {
  const full = june(); full.entities[2].tags = ['Guarantor'];
  const sheet = chart({ a: 'Top Limited', b: 'Mid Limited' }, [['a', 'b', 100]]);
  const rows = describe(full, align([full, sheet], [false, true])[1]);
  assert.deepEqual(rows.map((r) => [r.type, r.title]), [['removed', 'Op GmbH']]);
});

test('the drawing marks the company whose ownership changed, not its owner', async () => {
  const at = (pct, votes) => ({ diagram: { title: 'T' }, entities: ['a', 'b', 'c'].map((id) => ({ id, name: `${id.toUpperCase()} Limited` })),
    holdings: [{ parent: 'a', child: 'b', pct }, { parent: 'a', child: 'c', pct: 100, voting_pct: votes }] });
  const { status } = await diffGeometry(at(100, 100), at(80, 60), loadTheme('house-default@1.0'));
  assert.deepEqual([...status], [['a', 'unchanged'], ['b', 'changed'], ['c', 'changed']]);
});

test('a spreadsheet is compared with a chart by name, whichever command asks', async () => {
  const was = june(); Object.assign(was.entities[1], { status: 'dormant', number: '123' });
  const { payload } = await diff({ name: 'a.json', model: was }, { name: 'b.csv', text: 'Company,Parent,%\nTop Limited,,\nMid Limited,Top Limited,80\nOp GmbH,Mid Limited,100\n' });
  assert.deepEqual([payload.entities.added, payload.entities.removed, payload.attributes], [[], [], []]);
  assert.deepEqual(payload.holdings.changed.map((c) => [c.from, c.to]), [[100, 80]]);
});

test('status, number, shape and loans are compared', async () => {
  const later = june(), was = june();
  Object.assign(later.entities[2], { status: 'dormant', number: '44', kind: 'branch' });
  was.links = [{ from: 'company-1', to: 'company-2', type: 'loan', label: '£5m' }];
  later.links = [{ from: 'company-1', to: 'company-2', type: 'loan', label: '£8m' }, { from: 'company-3', to: 'company-1', type: 'guarantee' }];
  const r = await diff({ name: 'a.json', model: was }, { name: 'b.json', model: later }, { render: true });
  assert.deepEqual(r.payload.links, { added: ['company-3->company-1:guarantee'], removed: [], changed: ['company-1->company-2:loan'] });
  assert.match(r.svg, /\(new\)/);
  assert.deepEqual(describe(was, later).map((x) => [x.title, ...x.lines]), [['Guarantee', 'Op GmbH to Top Limited'], ['Op GmbH', 'Number: none → 44', 'Status: none → Dormant', 'Shown as: none → Branch'],
    ['Loan', 'Top Limited to Mid Limited: £8m', 'Was: £5m']]);
});
