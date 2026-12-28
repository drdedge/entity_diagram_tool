import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { xlsxRows, MAX_ROWS } from '../src/import/xlsx.mjs';

const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = (list) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map(([id, type, target]) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`).join('')}</Relationships>`;

/** Number formats by style index; 0 is General. */
const FORMATS = [[0], [9], [10], [164, '0.0%'], [165, '0 "% of total"'], [14], [22], [166, '[$-809]d mmmm yyyy'], [167, '[Red]#,##0.00'], [168, '[h]:mm'], [169, '0.0\\%'], [170, '#,##0;[Red]"d"0']];
const [GENERAL, PCT0, PCT2, PCT1, QUOTED, DATE, DATETIME, LONGDATE, MONEY, ELAPSED, ESCAPED, SECTION] = FORMATS.keys();

function book({ sheets = [['Sheet1', '']], strings = '', extra = '', prefix = '', files = {}, date1904 = false }) {
  const p = prefix ? `${prefix}:` : '';
  const ns = prefix ? `xmlns:${prefix}="${S}"` : `xmlns="${S}"`;
  const parts = {
    '[Content_Types].xml': '<Types/>',
    '_rels/.rels': rels([['rId1', 'officeDocument', '/xl/workbook.xml']]),
    'xl/workbook.xml': `<workbook xmlns="${S}" xmlns:r="${R}"><workbookPr${date1904 ? ' date1904="1"' : ''}/><sheets>${sheets.map(([n], i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="s${i}"${/^Hidden/.test(n) ? ' state="hidden"' : ''}/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': rels([...sheets.map((_, i) => [`s${i}`, 'worksheet', `worksheets/sheet${i + 1}.xml`]), ['st', 'styles', 'styles.xml'], ['ss', 'sharedStrings', 'sharedStrings.xml']]),
    'xl/styles.xml': `<styleSheet xmlns="${S}"><numFmts>${FORMATS.filter((f) => f[1]).map(([id, code]) => `<numFmt numFmtId="${id}" formatCode="${code.replace(/"/g, '&quot;')}"/>`).join('')}</numFmts><cellXfs>${FORMATS.map(([id]) => `<xf numFmtId="${id}"/>`).join('')}</cellXfs></styleSheet>`,
    'xl/sharedStrings.xml': `<sst xmlns="${S}">${strings}</sst>`,
    ...Object.fromEntries(sheets.map(([, rows], i) => [`xl/worksheets/sheet${i + 1}.xml`, `<${p}worksheet ${ns}><${p}sheetData>${rows}</${p}sheetData>${extra}</${p}worksheet>`])),
    ...files,
  };
  return zipSync(Object.fromEntries(Object.entries(parts).map(([n, v]) => [n, typeof v === 'string' ? strToU8(v) : v])));
}
const n = (ref, v, s = GENERAL) => `<c r="${ref}" s="${s}"><v>${v}</v></c>`;
const only = (cells, opts) => xlsxRows(book({ sheets: [['Sheet1', `<row r="1">${cells}</row>`]], ...opts })).rows;

test('percentages read as people see them', () => {
  const cells = [[0.9, PCT0], [0.145, PCT1], [0.3333, PCT2], [1, PCT0], [0.07, PCT0], [0.57, PCT2], [90, QUOTED], [51.5, ESCAPED], [0.9, GENERAL], ['1E-3', PCT2]];
  assert.deepEqual(only(cells.map(([v, s], i) => n(`${String.fromCharCode(65 + i)}1`, v, s)).join('')),
    [['90%', '14.5%', '33.33%', '100%', '7%', '57%', '90', '51.5', '0.9', '0.1%']]);
});

test('numbers carry no decoration and no floating-point noise', () => {
  assert.deepEqual(only(n('A1', '90') + n('B1', '0.30000000000000004') + n('C1', '1234.5', MONEY) + n('D1', '1E-7') + n('E1', '12345678901234567890') + n('F1', '-5', SECTION)),
    [['90', '0.3', '1234.5', '0.0000001', '12345678901234567890', '-5']]);
});

test('dates become ISO dates in both calendars', () => {
  const cells = n('A1', 46203, DATE) + n('B1', 46203.75, DATETIME) + n('C1', 46203, LONGDATE) + n('D1', 0.5, DATETIME) + n('E1', 1.25, ELAPSED) + n('F1', 1, DATE);
  assert.deepEqual(only(cells), [['2026-06-30', '2026-06-30 18:00:00', '2026-06-30', '12:00:00', '30:00:00', '1900-01-01']]);
  assert.deepEqual(only(n('A1', 46203 - 1462, DATE), { date1904: true }), [['2026-06-30']]);
  assert.deepEqual(only('<c r="A1" t="d"><v>2026-06-30T00:00:00Z</v></c>'), [['2026-06-30']]);
});

test('every kind of cell is read', () => {
  const strings = '<si><t xml:space="preserve"> Smith &amp; Sons </t></si><si><r><t>Fal</t></r><r><rPr/><t>con</t></r><rPh sb="0" eb="1"><t>phonetic</t></rPh></si><si><t>a_x000D_b_x005F_c</t></si>';
  const cells = '<c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="inlineStr"><is><t>inline</t></is></c>'
    + '<c r="E1" t="b"><v>1</v></c><c r="F1" t="b"><v>0</v></c><c r="G1" t="e"><v>#REF!</v></c><c r="H1" t="str"><f>A1&amp;"x"</f><v>joined</v></c><c r="I1"><f>1+1</f><v>2</v></c><c r="J1"><f>NOW()</f></c>';
  assert.deepEqual(only(cells, { strings }), [[' Smith & Sons ', 'Falcon', 'a\rb_c', 'inline', 'true', 'false', '#REF!', 'joined', '2']]);
});

test('gaps, missing references and prefixed markup', () => {
  assert.deepEqual(xlsxRows(book({ sheets: [['Sheet1', `<row r="2">${n('B2', 1)}</row><row><c><v>7</v></c><c><v>8</v></c></row>`]] })).rows, [['', ''], ['', '1'], ['7', '8']]);
  assert.deepEqual(xlsxRows(book({ prefix: 'x', sheets: [['Sheet1', '<x:row r="1"><x:c r="A1"><x:v>5</x:v></x:c></x:row>']] })).rows, [['5']]);
  assert.deepEqual(xlsxRows(book({})).rows, []);
});

test('a merged cell applies to everything it covers', () => {
  const rows = `<row r="1"><c r="A1" t="inlineStr"><is><t>Group</t></is></c>${n('C1', 1)}</row><row r="2">${n('C2', 2)}</row>`;
  assert.deepEqual(xlsxRows(book({ sheets: [['Sheet1', rows]], extra: '<mergeCells><mergeCell ref="A1:B2"/></mergeCells>' })).rows, [['Group', 'Group', '1'], ['Group', 'Group', '2']]);
});

test('sheets are chosen by name', () => {
  const bytes = book({ sheets: [['Notes &amp; more', `<row r="1">${n('A1', 1)}</row>`], ['Register', `<row r="1">${n('A1', 2)}</row>`]] });
  assert.deepEqual(xlsxRows(bytes), { sheet: 'Notes & more', sheets: ['Notes & more', 'Register'], others: ['Register'], hidden: new Set(), rows: [['1']] });
  assert.equal(xlsxRows(bytes, { suits: (s) => s.rows[0][0] === '2' }).sheet, 'Register', 'a cover sheet is passed over');
  assert.deepEqual(xlsxRows(bytes, { sheet: 'Register' }).rows, [['2']]);
  assert.throws(() => xlsxRows(bytes, { sheet: 'Missing' }), { code: 'sheet-not-found', message: /"Notes & more", "Register"/ });
});

test('a stray cell far away is refused without building the grid', () => {
  const far = (ref, row) => book({ sheets: [['Sheet1', `<row r="1">${n('A1', 1)}</row><row r="${row}">${n(ref, 1)}</row>`]] });
  const start = process.memoryUsage().heapUsed;
  assert.throws(() => xlsxRows(far('XFD1048576', 1048576)), { code: 'sheet-too-large' });
  assert.throws(() => xlsxRows(far(`A${MAX_ROWS + 1}`, MAX_ROWS + 1)), { code: 'sheet-too-large' });
  assert.throws(() => xlsxRows(far('GS2', 2)), { code: 'sheet-too-large' });
  assert.ok(process.memoryUsage().heapUsed - start < 50e6);
  assert.equal(xlsxRows(far(`GR${MAX_ROWS}`, MAX_ROWS)).rows.length, MAX_ROWS);
  // Formatting alone, as a whole-column fill leaves behind, does not count as data.
  assert.deepEqual(xlsxRows(book({ sheets: [['Sheet1', `<row r="1">${n('A1', 1)}</row><row r="1048576"><c r="XFD1048576" s="1"/></row>`]] })).rows, [['1']]);
  const merged = book({ sheets: [['Sheet1', `<row r="1">${n('A1', 1)}</row>`]], extra: `<mergeCells>${'<mergeCell ref="A1:XFD1048576"/>'.repeat(50)}</mergeCells>` });
  assert.throws(() => xlsxRows(merged), { code: 'sheet-too-large' });
});

test('files that are not safe or not workbooks are refused', () => {
  assert.throws(() => xlsxRows(book({ files: { 'xl/media/x.bin': new Uint8Array(101 * 1024 * 1024) } })), { code: 'zip-too-large' });
  assert.throws(() => xlsxRows(strToU8('a,b\n1,2')), { code: 'not-a-package' });
  assert.throws(() => xlsxRows(zipSync({ 'a.txt': strToU8('x') })), { code: 'not-a-package' });
  assert.throws(() => xlsxRows(book({ files: { 'xl/workbook.xml': '<document/>' } })), { code: 'not-a-workbook' });
  assert.throws(() => xlsxRows(Uint8Array.of(0xD0, 0xCF, 0x11, 0xE0, ...new Array(600).fill(0))), { code: 'encrypted-or-legacy' });
  assert.throws(() => xlsxRows(book({ files: { 'xl/sharedStrings.xml': '<!DOCTYPE sst [<!ENTITY a "aaaa">]><sst/>' } })), { code: 'xml-dtd' });
});

test('what Excel hides is noticed', () => {
  const bytes = book({ sheets: [['Hidden old', `<row r="1">${n('A1', 1)}</row>`], ['Now', `<row r="1">${n('A1', 2)}</row><row r="2" hidden="1">${n('A2', 3)}</row>`]] });
  const r = xlsxRows(bytes);
  assert.deepEqual([r.sheet, r.others, [...r.hidden]], ['Now', [], [2]]);
});

test('millions of empty cells are refused before they fill the memory', () => {
  assert.throws(() => xlsxRows(book({ sheets: [['Sheet1', `<row r="1">${'<c/>'.repeat(200_001)}</row>`]] })), /too many pieces/);
});
