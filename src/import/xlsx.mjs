// Reads one worksheet of an .xlsx/.xlsm file into rows of strings.
//
// Only flattening happens here; what the columns mean is register.mjs's business,
// so a CSV and a workbook holding the same table import identically.
import { parseXml, stripIllegal } from '../export/xml.mjs';
import { readPackage, readRels, related } from '../export/package.mjs';

export const MAX_ROWS = 20000;
export const MAX_COLS = 200;
const LIMITS = { maxBytes: 100 * 1024 * 1024 };

class XlsxError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'XlsxError';
    this.code = code;
  }
}

const kids = (el, local) => el.children.filter((c) => c.local === local);
const kid = (el, local) => el?.children.find((c) => c.local === local) ?? null;
const DAY = 86400000;
const pad = (n, w = 2) => String(n).padStart(w, '0');

/* ------------------------------------------------------------- formats */

// Built-in number formats that show a date, a duration or a percentage.
const inRange = (id, ...ranges) => ranges.some(([a, b]) => id >= a && id <= b);
function builtinKind(id) {
  if (id === 9 || id === 10) return 'percent';
  if (id === 46) return 'duration';
  return inRange(id, [14, 22], [27, 36], [45, 47], [50, 58]) ? 'date' : null;
}
function formatKind(code) {
  // Only the first section applies to ordinary values; quoted and escaped text and
  // [colour] or [locale] tags are decoration, but [h], [mm], [ss] mean elapsed time.
  const s = code.replace(/"[^"]*"?|\\.|_./g, '').split(';')[0];
  if (/\[(h+|m+|s+)\]/i.test(s)) return 'duration';
  const bare = s.replace(/\[[^\]]*\]/g, '');
  if (bare.includes('%')) return 'percent';
  return /[dmyhs]/i.test(bare.replace(/general/ig, '')) ? 'date' : null;
}

function readStyles(parts, book) {
  const part = related(parts, book, 'styles');
  if (!part) return [];
  const { root } = parseXml(parts.get(part));
  const custom = new Map(kids(kid(root, 'numFmts') ?? { children: [] }, 'numFmt')
    .map((f) => [f.attr('numFmtId'), formatKind(f.attr('formatCode') || '')]));
  return kids(kid(root, 'cellXfs') ?? { children: [] }, 'xf').map((x) => {
    const id = x.attr('numFmtId') || '0';
    return custom.has(id) ? custom.get(id) : builtinKind(Number(id));
  });
}

/* -------------------------------------------------------------- values */

/** A number as people write it: no trailing .0, no floating-point tail. */
function plain(v) {
  const s = String(Number(v.toPrecision(15)));
  if (!s.includes('e')) return s;
  return Number.isInteger(v) ? BigInt(v).toString() : v.toFixed(10).replace(/\.?0+$/, '') || '0';
}

function clock(ms) {
  const s = Math.floor(ms / 1000);
  const frac = ms % 1000 ? `.${pad(ms % 1000, 3)}` : '';
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}${frac}`;
}

function dateText(serial, epoch1904) {
  const day = Math.floor(serial);
  const ms = Math.round((serial - day) * DAY);
  if (serial >= 0 && serial < 1 && ms < DAY) return clock(ms);
  // Excel's 1900 calendar has a 29 February that never happened.
  const shift = !epoch1904 && serial > 0 && serial < 60 ? 1 : 0;
  const t = new Date((epoch1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)) + (day + shift) * DAY + ms);
  const year = t.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) return '#VALUE!';
  const date = `${pad(year, 4)}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  const time = t.getTime() - Math.floor(t.getTime() / DAY) * DAY;
  return time >= 1000 ? `${date} ${clock(time)}` : date;
}

function numberText(raw, kind, epoch1904) {
  const s = raw.trim();
  const v = Number(s);
  if (s === '' || !Number.isFinite(v)) return raw;
  if (kind === 'percent') return `${plain(Number((v * 100).toPrecision(12)))}%`;
  if (kind === 'date') return dateText(v, epoch1904);
  if (kind === 'duration') {
    const ms = Math.round(v * DAY);
    return `${ms < 0 ? '-' : ''}${clock(Math.abs(ms))}`;
  }
  // Long identifiers stored as whole numbers keep every digit.
  return /^-?\d{16,}$/.test(s) ? s : plain(v);
}

// Excel spells characters XML cannot hold as _x000D_ and escapes a literal one.
const unescape = (s) => (s.includes('_x') ? stripIllegal(s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)))) : s);

/** Plain or rich text; phonetic guides are left out. */
const textOf = (el) => unescape(el.children.map((c) => (c.local === 't' ? c.text : c.local === 'r' ? kids(c, 't').map((t) => t.text).join('') : '')).join(''));

const isoText = (s) => s.replace(/Z$/, '').replace('T', ' ').replace(/ 00:00(:00(\.0+)?)?$/, '');

/* --------------------------------------------------------------- sheet */

function cellRef(ref) {
  const m = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/i.exec(ref);
  if (!m) throw new XlsxError('xlsx-corrupt', `"${ref}" is not a cell reference`);
  let col = 0;
  for (const ch of m[1].toUpperCase()) col = col * 26 + ch.charCodeAt(0) - 64;
  return { row: Number(m[2]), col };
}

function readSheet(bytes, { strings, kinds, epoch1904 }) {
  const rows = new Map();     // row number -> Map(column number -> text)
  const merges = [];
  const hidden = new Set();   // row numbers hidden by hand or by a filter
  let rowNo = 0;
  const value = (c) => {
    const type = c.attr('t') || 'n';
    if (type === 'inlineStr') { const is = kid(c, 'is'); return is ? textOf(is) : ''; }
    const raw = kid(c, 'v')?.text;
    if (!raw) return '';
    if (type === 's') return strings[Number(raw)] ?? '';
    if (type === 'b') return raw.trim() === '0' ? 'false' : 'true';
    if (type === 'str') return unescape(raw);
    if (type === 'd') return isoText(raw);
    if (type === 'e') return raw;
    return numberText(raw, kinds[Number(c.attr('s') || 0)], epoch1904);
  };
  const { root } = parseXml(bytes, { maxChildren: 200_000, onClose(el) {
    if (el.local === 'mergeCell') { merges.push(el.attr('ref') || ''); return false; }
    if (el.local !== 'row' || el.parent?.local !== 'sheetData') return true;
    rowNo = Number(el.attr('r')) || rowNo + 1;
    if (/^(1|true)$/.test(el.attr('hidden') || '')) hidden.add(rowNo);
    let col = 0;
    for (const c of kids(el, 'c')) {
      const at = c.attr('r') ? cellRef(c.attr('r')) : { row: rowNo, col: col + 1 };
      col = at.col;
      const text = value(c);
      if (text === '') continue;
      if (at.row > MAX_ROWS || at.col > MAX_COLS) {
        throw new XlsxError('sheet-too-large', `the sheet has data at row ${at.row}, column ${at.col}; the limit is ${MAX_ROWS} rows by ${MAX_COLS} columns`);
      }
      if (!rows.has(at.row)) rows.set(at.row, new Map());
      rows.get(at.row).set(at.col, text);
    }
    return false;
  } });
  if (root.local !== 'worksheet') throw new XlsxError('xlsx-corrupt', 'the sheet is not a worksheet');

  // A merged cell keeps its value in the top-left corner only. Copy it across, so
  // a label spanning five rows applies to all five.
  let budget = 500000;
  for (const ref of merges) {
    const [a, b = a] = ref.split(':').map(cellRef);
    const text = rows.get(a.row)?.get(a.col);
    const lastRow = Math.min(b.row, MAX_ROWS);
    const lastCol = Math.min(b.col, MAX_COLS);
    budget -= Math.max(0, lastRow - a.row + 1) * Math.max(0, lastCol - a.col + 1);
    if (budget < 0) throw new XlsxError('sheet-too-large', 'the merged cells cover too large an area');
    for (let r = a.row; r <= lastRow; r++) {
      if (text !== undefined && !rows.has(r)) rows.set(r, new Map());
      const cells = rows.get(r);
      for (let c = a.col; cells && c <= lastCol; c++) if (text === undefined) cells.delete(c); else cells.set(c, text);
    }
  }

  let height = 0;
  let width = 0;
  for (const [r, cells] of rows) for (const c of cells.keys()) { height = Math.max(height, r); width = Math.max(width, c); }
  return { hidden, rows: Array.from({ length: height }, (_, r) => {
    const cells = rows.get(r + 1);
    return Array.from({ length: width }, (_x, c) => cells?.get(c + 1) ?? '');
  }) };
}

/**
 * Read a worksheet: the one `sheet` names, or the first that is not hidden and, if `suits`
 * is given, that it accepts. A cover sheet is thus passed over. Cells come back as the
 * text a reader would recognise: percentages as "90%", dates as ISO, formulas as
 * their last calculated value.
 */
export function xlsxRows(bytes, { sheet, suits } = {}) {
  const parts = readPackage(bytes, LIMITS);
  const book = related(parts, '', 'officeDocument');
  if (!book || !/\.xml$/i.test(book)) throw new XlsxError('not-a-workbook', 'the file is not an Excel workbook (.xlsx or .xlsm)');
  const { root } = parseXml(parts.get(book));
  if (root.local !== 'workbook') throw new XlsxError('not-a-workbook', 'the file is not an Excel workbook (.xlsx or .xlsm)');

  const rels = new Map(readRels(parts, book).map((r) => [r.id, r]));
  const all = kids(kid(root, 'sheets') ?? { children: [] }, 'sheet').map((s) => {
    const id = s.attrs.find((a) => a.name.endsWith(':id'))?.value;
    return { name: s.attr('name') || '', rel: rels.get(id), hidden: /hidden$/i.test(s.attr('state') || '') };
  });
  const sheets = all.map((s) => s.name);
  const wanted = sheet === undefined || sheet === null || sheet === '' ? null : String(sheet);
  const usable = all.filter((s) => s.rel?.type === 'worksheet'), shown = usable.filter((s) => !s.hidden);
  const pick = wanted === null ? shown[0] ?? usable[0] : all.find((s) => s.name === wanted);
  if (!pick) {
    throw new XlsxError('sheet-not-found', wanted === null ? 'the workbook has no worksheets'
      : `sheet "${wanted}" not found; the workbook has ${sheets.map((s) => `"${s}"`).join(', ')}`);
  }
  if (pick.rel?.type !== 'worksheet' || !parts.has(pick.rel.target)) throw new XlsxError('sheet-not-found', `"${pick.name}" is not a worksheet`);

  const strings = [];
  const table = related(parts, book, 'sharedStrings');
  if (table) parseXml(parts.get(table), { onClose(el) { if (el.local !== 'si') return true; strings.push(textOf(el)); return false; } });
  const epoch1904 = /^(1|true)$/.test(kid(root, 'workbookPr')?.attr('date1904') || '');
  const about = { strings, kinds: readStyles(parts, book), epoch1904 };
  const take = (s) => ({ sheet: s.name, sheets, others: shown.filter((x) => x !== s).map((x) => x.name), ...readSheet(parts.get(s.rel.target), about) });
  const first = take(pick);
  if (wanted !== null || !suits || shown.length < 2 || suits(first)) return first;
  for (const s of shown.slice(1, 12)) {
    if (!parts.has(s.rel.target)) continue;
    const next = take(s);
    if (suits(next)) return next;
  }
  return first;
}
