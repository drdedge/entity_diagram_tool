import test from 'node:test';
import assert from 'node:assert/strict';
import { lint, geometry } from '../src/engine.mjs';
import { buildGraph } from '../src/core/model.mjs';
import { readFileSync } from 'node:fs';

const E = (id, x) => ({ id, name: `${id.toUpperCase()} Limited`, ...x });
const model = (ids, holdings, x) => ({ diagram: { title: 'T' }, entities: ids.map((i) => (typeof i === 'string' ? E(i) : i)),
  holdings: holdings.map(([parent, child, pct]) => ({ parent, child, ...(pct === undefined ? {} : { pct }) })), ...x });
const check = async (m) => {
  const { payload } = await lint({ name: 'm.json', text: JSON.stringify(m) });
  return { payload, of: (code) => payload.findings.filter((f) => f.code === code) };
};

test('a clean chart has no findings', async () => {
  const r = await check(model(['a', 'b'], [['a', 'b', 100]]));
  assert.deepEqual([r.payload.ok, r.payload.findings], [true, []]);
});

test('the same holding twice is an error naming both figures', async () => {
  const r = await check(model(['a', 'b'], [['a', 'b', 60], ['a', 'b', 40]]));
  const [f] = r.of('duplicate-holding');
  assert.equal(f.severity, 'error');
  assert.equal(f.subject, 'a->b');
  assert.match(f.message, /A Limited is listed twice as an owner of B Limited \(60% and 40%\).*100%/);
});

test('cross-holdings warn; the smaller stake points back up', async () => {
  const m = model(['g', 'a', 'b'], [['g', 'b', 10], ['g', 'a', 90], ['b', 'a', 10], ['a', 'b', 90]]);
  const r = await check(m);
  assert.equal(r.payload.ok, true);
  assert.equal(r.of('ownership-cycle')[0].severity, 'warn');
  const g = buildGraph(m);
  assert.deepEqual([...g.back].map((h) => h.id), ['b->a']);
  assert.deepEqual([g.rank.get('g'), g.rank.get('a'), g.rank.get('b')], [0, 1, 2]);
  assert.equal((await check(model(['a'], [['a', 'a', 5]]))).of('self-holding')[0].severity, 'error');
});

test('a long chain of loops is untangled quickly', () => {
  const ids = Array.from({ length: 300 }, (_, i) => `n${i}`);
  const holdings = ids.slice(1).flatMap((id, i) => [{ parent: `n${i}`, child: id, pct: 90 }, { parent: id, child: `n${i}`, pct: 10 }]);
  const started = performance.now();
  const g = buildGraph({ entities: ids.map((id) => E(id)), holdings });
  assert.equal(g.rank.get('n299'), 299);
  assert.ok(performance.now() - started < 1500);
});

test('group nesting: unknown parents and circles are errors, and still draw', async () => {
  const groups = [{ id: 'x', label: 'X', members: ['a'], parent: 'y' }, { id: 'y', label: 'Y', members: ['b'], parent: 'x' }, { id: 'z', label: 'Z', members: ['a'], parent: 'nope' }];
  const m = model(['a', 'b'], [['a', 'b', 100]], { groups });
  const r = await check(m);
  assert.match(r.of('circular-group')[0].message, /"X" and "Y"/);
  assert.equal(r.of('unknown-group-parent')[0].subject, 'z');
  assert.ok((await geometry({ name: 'm.json', text: JSON.stringify(m) })).geometry);
});

test('totals allow for rounding and name the owners', async () => {
  const three = (p) => model(['a', 'b', 'c', 'd'], [['a', 'd', p], ['b', 'd', p], ['c', 'd', p]]);
  assert.deepEqual((await check(three(33.33))).payload.findings, []);
  assert.deepEqual((await check(three(33.3))).payload.findings, []);
  assert.match((await check(three(40))).of('ownership-sum-over')[0].message, /add up to 120%.*A Limited 40%/);
  assert.match((await check(model(['a', 'b'], [['a', 'b', 75]]))).of('ownership-sum-under')[0].message, /other 25%/);
  assert.deepEqual((await check(model(['a', E('b', { other_holders: 'staff' })], [['a', 'b', 75]]))).payload.findings, []);
});

test('references to things that are not there', async () => {
  const r = await check(model(['a', E('b', { footnotes: [3] })], [['a', 'b', 100], ['a', 'zed', 100]], {
    groups: [{ id: 'g', label: 'G', members: ['q'] }], pins: [{ id: 'gone' }], routes: [{ parent: 'gone' }], callouts: [{ target: 'gone', text: 'x' }] }));
  for (const code of ['unknown-entity-ref', 'unknown-group-member', 'dangling-footnote', 'unknown-pin-target', 'unknown-route-parent', 'unknown-callout-target']) assert.equal(r.of(code)[0]?.severity, 'error', code);
});

test('limits', async () => {
  const many = (await check(model(Array.from({ length: 1001 }, (_, i) => `e${i}`), []))).payload;
  assert.equal(many.code, 'schema-invalid');
  assert.match(many.reason, /1,001 companies; the limit is 1,000/);
  assert.equal((await check(model([E('a', { rank_hint: 41 })], []))).payload.ok, false);
});

test('schema problems read as sentences', async () => {
  const m = model(['a', 'b'], [['a', 'b', '75%']], { extra: 1 });
  m.diagram.density = 7;
  const { payload } = await check(m);
  const all = payload.findings.map((f) => f.message).join('\n');
  assert.match(all, /holding A Limited → B Limited must be a plain number.*Write 75/);
  assert.match(all, /field called "extra"/);
  assert.match(all, /comfortable, compact, dense, or a number from 0 to 1/);
  assert.equal(payload.findings.length, 3);
});

test('the schemas are themselves valid', async () => {
  // The program skips this check when it starts.
  const { default: Ajv } = await import('ajv');
  for (const name of ['model', 'nested-tree', 'geometry']) {
    const ajv = new Ajv({ strict: false });
    const schema = JSON.parse(readFileSync(new URL(`../schemas/${name}.schema.json`, import.meta.url), 'utf8'));
    assert.ok(ajv.validateSchema(schema), `${name}: ${ajv.errorsText()}`);
  }
});
