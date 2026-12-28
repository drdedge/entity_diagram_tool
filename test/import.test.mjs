import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { importRegister, decodeText } from '../src/import/register.mjs';
import { create } from '../src/engine.mjs';

const read = (text, opts) => {
  const r = importRegister(Array.isArray(text) ? text.join('\n') : text, opts);
  const has = (code) => r.findings.filter((f) => f.code === code);
  return { ...r, has, errors: r.findings.filter((f) => f.severity === 'error'),
    held: r.model && Object.fromEntries(r.model.holdings.map((h) => {
      const name = (id) => r.model.entities.find((e) => e.id === id).name;
      return [`${name(h.parent)} > ${name(h.child)}`, h.label ?? h.pct ?? null];
    })) };
};

test('header names, in any order, case and punctuation', () => {
  const sets = [
    ['Company Name,Parent Company,% Ownership', 'B,A,75%'],
    ['LEGAL ENTITY NAME,Immediate Parent,Percentage held', 'B,A,75%'],
    ['Entity;Held by;Ownership (%)', 'B;A;75'],
    ['% Held,Shareholder,Company', '75%,A,B'],
    ['Owner,Investee,Shareholding %', 'A,B,75'],
    ['Company,Investee,%', 'A,B,75'],
    ['Direct_Parent\tSubsidiary\tpct', 'A\tB\t75'],
    ['Vehicle,Owned by,Equity interest', 'B,A,75'],
    ['Name of company,Name of shareholder,% of shares held', 'B,A,75'],
  ];
  for (const rows of sets) assert.deepEqual(read(rows).held, { 'A > B': 75 }, rows[0]);
});

test('columns that look like something else are not mistaken for it', () => {
  const r = read(['Company,Company Number,Date of Incorporation,Country of Incorporation,Parent,Ultimate Parent,%,Effective %', 'A,1,2020-01-01,GB,,X,,', 'B,2,2020-01-01,LU,A,X,80,40']);
  assert.deepEqual(r.held, { 'A > B': 80 });
  assert.deepEqual(r.model.entities.map((e) => e.jurisdiction), ['GB', 'LU']);
  assert.match(r.has('register-unknown-column')[0].message, /Date of Incorporation.*Ultimate Parent.*Effective %/);
});

test('without a usable owner column the file is refused, not drawn as loose boxes', () => {
  const none = read(['Company,Country', 'A,GB', 'B,LU']);
  assert.equal(none.model, null);
  assert.equal(none.errors[0].code, 'register-no-parent-column');
  assert.match(none.errors[0].message, /"Company" and "Country"/);
  assert.equal(read(['Company,Parent', 'A,', 'B,n/a']).errors[0].code, 'register-no-holdings');
  assert.equal(read('').errors[0].code, 'register-empty');
  assert.equal(read(['foo,bar', '1,2']).errors[0].code, 'register-no-header');
});

test('title rows above the header, blank rows, comments and totals', () => {
  const r = read(['Project X group structure,,', 'As at 30 June 2026,,', '', 'Entity,Parent,%', 'A,,', '', 'B,A,100', '# checked by legal', 'Total,,100']);
  assert.deepEqual(r.held, { 'A > B': 100 });
  assert.equal(r.has('register-preamble-row').length, 1);
  assert.equal(r.has('register-total-row').length, 1);
});

test('fractions are scaled only when the whole column says so', () => {
  assert.deepEqual(read(['Entity,Parent,%', 'B,A,1', 'C,A,0.75']).held, { 'A > B': 100, 'A > C': 75 });
  assert.equal(read(['Entity,Parent,%', 'B,A,1', 'C,A,0.75']).has('register-fractions').length, 1);
  assert.deepEqual(read(['Entity,Parent,%', 'B,A,100', 'C,A,0.75']).held, { 'A > B': 100, 'A > C': 0.75 });
  assert.deepEqual(read(['Entity,Parent,%', 'B,A,0.5%', 'C,A,0.75%']).held, { 'A > B': 0.5, 'A > C': 0.75 });
  assert.equal(read(['Entity,Parent,%', 'B,A,1', 'C,B,1']).has('register-all-ones').length, 1);
});

test('decimal commas, and share counts mistaken for percentages', () => {
  assert.deepEqual(read(['Entity;Parent;%', 'B;A;75,5', 'C;A;33,333']).held, { 'A > B': 75.5, 'A > C': 33.333 });
  const third = read(['Entity,Parent,%', 'B,A,"33,333"']);
  assert.deepEqual(third.held, { 'A > B': 33.333 });
  assert.equal(third.has('register-decimal-comma').length, 1);
  assert.equal(read(['Entity,Parent,Holding', 'B,A,"1,000"', 'C,A,"8,500"']).errors[0].code, 'register-not-percentages');
  assert.equal(read(['Entity,Parent,Holding', 'B,A,1000', 'C,A,8500']).errors[0].code, 'register-not-percentages');
  assert.equal(read(['Entity,Parent,%', 'B,A,50', 'C,A,60', 'D,A,150']).errors[0].code, 'register-bad-percentage');
});

test('approximate and worded percentages are shown as written', () => {
  const r = read(['Entity,Parent,%', 'B,A,>50%', 'C,A,c. 75%', 'D,A,Majority', 'E,A,n/a']);
  assert.deepEqual(r.held, { 'A > B': '>50%', 'A > C': 'c. 75%', 'A > D': 'Majority', 'A > E': null });
  const [b, c] = r.model.holdings;
  assert.equal(b.pct, undefined);
  assert.equal(c.pct, 75);
  assert.equal(r.errors.length, 0);
});

test('several owners in one cell', () => {
  const both = { 'A > J': 60, 'B > J': 40 };
  assert.deepEqual(read(['Entity,Parent,%', 'J,A; B,60%; 40%']).held, both);
  assert.deepEqual(read(['Entity,Parent,%', 'J,"A\nB","60%\n40%"']).held, both);
  assert.deepEqual(read(['Entity,Parent,%', 'J,A; B,60/40']).held, both);
  assert.deepEqual(read(['Entity,Parent', 'J,A (60%); B (40%)']).held, both);
  assert.deepEqual(read(['Entity,Parent,%', 'A,,', 'B,,', 'J,"A, B",60%; 40%']).held, both);
  const short = read(['Entity,Parent,%', 'J,A; B,100']);
  assert.deepEqual(short.held, { 'A > J': null, 'B > J': null });
  assert.equal(short.has('register-shared-percentage').length, 1);
});

test('the same holding on two rows is never lost', () => {
  const added = read(['Entity,Parent,%', 'B,A,60', 'B,A,40']);
  assert.deepEqual(added.held, { 'A > B': 100 });
  assert.match(added.has('register-duplicate-holding')[0].message, /60% and 40%/);
  const again = read(['Entity,Parent,%', 'B,A,100', 'B,A,100']);
  assert.deepEqual(again.held, { 'A > B': 100 });
  assert.match(again.has('register-duplicate-holding')[0].message, /counted once/);
  const clash = read(['Entity,Parent,%', 'B,A,60', 'B,A,70']);
  assert.match(clash.errors[0].message, /60% and 70%/);
  assert.deepEqual(read(['Entity,Parent,%', 'B,A,50', 'B,A,50', 'B,C,50']).held, { 'A > B': 50, 'C > B': 50 });
});

test('owners are matched by id, name or number, with forgiving spelling', () => {
  const r = read(['ID,Company,Parent,%', 'T1,Alder  Holdings Limited,,', 'T2,Bidco,t1,100', 'T3,Opco,ALDER HOLDINGS LIMITED,100', 'T4,Propco,Alder Holdings Ltd.,100']);
  assert.equal(r.model.entities.length, 4);
  assert.deepEqual(r.model.holdings.map((h) => h.parent), ['T1', 'T1', 'T1']);
  assert.equal(r.has('register-name-matched').length, 1);
  assert.deepEqual(read(['#,Company,Parent', '1,A,', '2,B,1']).held, { 'A > B': null });
});

test('an owner with no row is added, with a hint when it looks like a slip', () => {
  const r = read(['Entity,Parent,%', 'Alder Holdings,,', 'Bidco,Alder Holding,100']);
  assert.equal(r.model.entities.length, 3);
  assert.match(r.has('register-implied-parent')[0].message, /Did you mean "Alder Holdings"/);
  const spv = read(['Entity,Parent,%', 'Alder SPV 1,,', 'Bidco,Alder SPV 2,100']);
  assert.doesNotMatch(spv.has('register-implied-parent')[0].message, /Did you mean/);
});

test('different companies never merge because their ids would clash', () => {
  const r = read(['Entity,Parent,%', '中信投资,,', '日本法人,中信投资,100', 'Отель,中信投资,100', 'A+B Ltd,中信投资,100', 'A-B Ltd,中信投资,100']);
  assert.equal(r.model.entities.length, r.has('register-name-matched').length ? 4 : 5);
  assert.equal(new Set(r.model.entities.map((e) => e.id)).size, r.model.entities.length);
});

test('role, type and status columns never refuse a file', () => {
  const r = read(['Entity,Entity Type,Role,Status,Guarantor Y/N,Parent', 'A,Limited Company,,Active,,', 'B,Joint Venture,Borrower,Dormant,N,A', 'C,LLP,,Active,Y,A', 'D,Trust,guarantor,Active,,A', 'P,,JV partner,,,']);
  const by = Object.fromEntries(r.model.entities.map((e) => [e.name, e]));
  assert.equal(by.B.kind, 'jv');
  assert.deepEqual(by.B.tags, ['Borrower', 'Non-Guarantor']);
  assert.deepEqual(by.C.tags, ['Guarantor']);
  assert.equal(by.D.kind, 'trust');
  assert.deepEqual(by.P.tags, ['JV Partner']);
  assert.equal(r.errors.length, 0);
  assert.match(r.has('register-value-not-used').map((f) => f.message).join(' '), /Limited Company/);
});

test('a row with an owner but no company continues the company above', () => {
  assert.deepEqual(read(['Entity,Parent,%', 'J,A,60', ',B,40']).held, { 'A > J': 60, 'B > J': 40 });
});

test('a stray quote does not swallow the rest of the file', () => {
  const r = read(['Entity\tParent\t%', '"Big Holdings\t\t', 'B\t"Big Holdings\t100', 'C\tB\t100']);
  assert.equal(r.model.entities.length, 3);
});

test('encodings', () => {
  const text = 'Entity,Parent,%\nÀlder S.à r.l.,,\nBidco,Àlder S.à r.l.,100';
  const utf16 = Buffer.from(text, 'utf16le');
  const cases = { utf8: Buffer.from(text), 'utf8 mark': Buffer.from(`\uFEFF${text}`), 'windows-1252': Buffer.from(text, 'latin1'), 'utf16 no mark': utf16,
    utf16le: Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]), utf16be: Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(utf16).swap16()]) };
  for (const [name, bytes] of Object.entries(cases)) assert.equal(decodeText(bytes), text, name);
});

test('bytes win over text that was decoded wrongly', async () => {
  const bytes = Buffer.from('Company,Owner\nÀlder,\nB,Àlder', 'latin1');
  assert.equal((await create({ name: 'a.csv', bytes, text: bytes.toString('utf8') })).model.entities[0].name, 'Àlder');
});

test('cells pasted from a spreadsheet, and the file name as title', async () => {
  const text = 'Company\tOwner\t% held\r\nA\t\t\r\nB, C & Co\tA\t100%\r\n';
  const pasted = await create({ name: 'pasted.tsv', text });
  assert.equal(pasted.payload.ok, true);
  assert.equal(pasted.payload.format, 'register');
  assert.equal(pasted.model.diagram.title, 'Group structure');
  assert.equal(pasted.model.entities[1].name, 'B, C & Co');
  assert.equal((await create({ name: 'Falcon_group-register.csv', text })).model.diagram.title, 'Falcon group register');
});

test('every form of the same chart gives the same model', async () => {
  const hash = async (f) => (await create({ name: f, bytes: readFileSync(new URL(`../test/fixtures/import/${f}`, import.meta.url)) })).payload.model_hash;
  const yaml = await hash('models/g1-holdco-stack.yaml');
  for (const f of ['register/falcon-register.csv', 'register/falcon-register.tolerant.csv', 'register/falcon-register.xlsx', 'json/c1-holdco-stack.json']) assert.equal(await hash(f), yaml, f);
  assert.equal(await hash('models/g7-nested-tree.json'), await hash('models/g3-jv-overlay.yaml'));
  assert.equal(await hash('json/d1-derived-ids.json'), await hash('json/d1-derived-ids.yaml'));
});

test('nested trees say in words what they cannot express', async () => {
  const tree = (doc) => create({ name: 't.json', text: JSON.stringify(doc) });
  const good = await tree({ name: 'A', children: [{ name: 'J', pct: 50, other_owners: [{ name: 'P', pct: 50 }] }] });
  assert.equal(good.payload.ok, true);
  assert.deepEqual(good.model.holdings, [{ parent: 'a', child: 'j', pct: 50 }, { parent: 'p', child: 'j', pct: 50 }]);
  const codes = async (doc) => (await tree(doc)).payload.findings.map((f) => f.code);
  assert.ok((await codes({ name: 'A', children: [{ name: 'X' }, { name: 'B', children: [{ name: 'X' }] }] })).includes('nested-duplicate-name'));
  assert.ok((await codes({ name: 'A', children: [{ name: 'X', id: 'x' }, { name: 'B', children: [{ name: 'X', id: 'x' }] }] })).includes('nested-duplicate-node'));
  assert.ok((await codes({ name: 'A', group: 'g' })).includes('nested-unknown-group'));
  assert.ok((await codes({ tree: { nme: 'A' } })).includes('nested-schema'));
});

test('samples read cleanly', async () => {
  const dir = new URL('../samples/', import.meta.url);
  const files = readdirSync(dir);
  assert.ok(files.length >= 6);
  for (const f of files) {
    const r = await create({ name: f, bytes: readFileSync(new URL(f, dir)) });
    assert.deepEqual([r.payload.ok, r.payload.findings], [true, []], f);
    assert.doesNotMatch(readFileSync(new URL(f, dir), 'utf8'), /^\s*#/m, f);
  }
});

test('of several percentage columns the current, direct one is drawn, or none', () => {
  const pick = (a, b) => read([`Company,Shareholder,${a},${b}`, 'T,Vendor,100,0', 'T,Buyer,0,100']);
  for (const heads of [['Prior ownership %', 'Current ownership %'], ['Group %', 'Direct %'], ['LTV %', 'Shareholding %'], ['Previous %', '%']]) {
    assert.deepEqual(pick(...heads).held, { 'Vendor > T': 0, 'Buyer > T': 100 }, heads.join());
  }
  assert.equal(pick('Prior ownership %', 'Current ownership %').has('register-chosen-percentage').length, 1);
  assert.equal(pick('Fund stake %', 'Deal stake %').errors[0].code, 'register-which-percentage');
  assert.deepEqual(pick('Deal stake %', 'Ownership %').held, { 'Vendor > T': 0, 'Buyer > T': 100 });
});

test('headings over two rows, and headings repeated further down', () => {
  const r = read(['Company,Shareholder,Ownership,Ownership', 'Company,Shareholder,Voting,Economic', 'T,Fund,90,60', 'Company,Shareholder,Voting,Economic', 'T,Mgmt,10,40']);
  assert.deepEqual(r.held, { 'Fund > T': 60, 'Mgmt > T': 40 });
  assert.deepEqual(r.model.holdings.map((h) => h.voting_pct), [90, 10]);
  assert.deepEqual(r.model.entities.map((e) => e.name), ['T', 'Fund', 'Mgmt']);
  assert.deepEqual(read(['Company,Owner,Ownership', ',,%', 'B,A,75']).held, { 'A > B': 75 });
});

test('percentages without an owner are reported, except for the one at the top', () => {
  assert.equal(read(['Company,Owner,%', 'A,,100', 'B,A,100']).has('register-percentage-without-parent').length, 0);
  const [f] = read(['Company,Owner,%', 'B,A,100', 'C,,100', 'D,,100']).has('register-percentage-without-parent');
  assert.match(f.message, /C \(row 3, 100\) and D \(row 4, 100\)/);
});

test('companies of one name with different registration numbers stay apart', () => {
  const r = read(['Company,Company number,Owner,%', 'Acme,01234567,X,60', 'Acme,1234567,Z,40', 'Acme,09876543,Y,100']);
  assert.equal(r.model.entities.filter((e) => e.name === 'Acme').length, 2);
  assert.equal(r.has('register-same-name').length, 1);
  assert.equal(read(['No,Company,Owner,%', '1,Acme,X,60', '2,Acme,Y,40']).model.entities.length, 3, 'a row number is not a registration number');
});

test('words and small fractions stay with a percentage', () => {
  assert.deepEqual(read(['Company,Owner,%', 'B,A,30% (indirect)', 'B,C,70 (60)', 'D,A,99.9999', 'D,C,0.0001']).held, { 'A > B': '30% (indirect)', 'C > B': 70, 'A > D': 99.9999, 'C > D': 0.0001 });
});

test('a date above the table dates the chart, unless it can be read two ways', () => {
  const at = (line) => read([line, 'Company,Owner,%', 'B,A,100']).model.diagram.as_at;
  assert.equal(at('Falcon group as at 30 June 2026,,'), '2026-06-30');
  assert.equal(at('As at: 31/12/2025,,'), '2025-12-31');
  assert.equal(at('As at 03/04/2026,,'), undefined);
  assert.equal(at('As of June 31 2026,,'), undefined);
});

test('a second owner column, and a name without its legal form, are pointed out', () => {
  assert.equal(read(['Company,Shareholder,%,Shareholder,%', 'B,A,70,C,30']).has('register-more-owners').length, 1);
  assert.match(read(['Company,Owner,%', 'Falcon Bidco Limited,A,100', 'Opco,Falcon Bidco,100']).has('register-implied-parent')[0].message, /Did you mean "Falcon Bidco Limited"/);
});

test('the status and the company number of a register are read', () => {
  const r = read(['Company,Company number,Status,Parent,%', 'A,00123,Active,,', 'B,00456,Dormant,A,100', 'C,00789,In liquidation,A,100']);
  assert.deepEqual(r.model.entities.map((e) => [e.number, e.status]), [['00123', undefined], ['00456', 'dormant'], ['00789', 'in-liquidation']]);
  assert.ok(!r.has('register-value-not-used').length);
});
