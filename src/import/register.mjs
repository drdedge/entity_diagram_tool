// Entity register (CSV, tab-separated text, or spreadsheet rows) to the canonical model.
//
// A register is what people already keep: a row per company, or per company and owner,
// with a percentage and whatever else the deal team added. The reader is tolerant about
// shape and strict about loss. Column names, order, delimiter, encoding, title rows and
// spelling of names may vary; but anything it cannot use is reported, and a file that
// would silently lose its ownership is refused.
//
// Lines starting with # above the header may set what a table has nowhere to put, for
// example "# title: Project Falcon". Output order follows the file, so the same register
// always gives the same model.
import YAML from 'yaml';
import { deriveId } from './json.mjs';

/* --------------------------------------------------------------- decoding -- */

/** Text from the bytes of a file: UTF-8, UTF-16 with or without a mark, or the Windows
 * encoding Excel still writes when asked for plain CSV. */
export function decodeText(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const as = (encoding) => new TextDecoder(encoding).decode(b);
  if (b[0] === 0xff && b[1] === 0xfe) return as('utf-16le');
  if (b[0] === 0xfe && b[1] === 0xff) return as('utf-16be');
  const head = b.subarray(0, 400);
  let even = 0, odd = 0;
  head.forEach((x, i) => { if (x === 0) { if (i % 2) odd++; else even++; } });
  if (odd > head.length / 5 && !even) return as('utf-16le');
  if (even > head.length / 5 && !odd) return as('utf-16be');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return as('windows-1252'); }
}

/** Delimited text to rows of strings. Quoted fields may span lines. A quote mark that is
 * not a pair around a whole field is ordinary text, so one stray mark cannot swallow the
 * rows that follow it. */
export function parseDelimited(text, d) {
  const rows = [];
  let row = [], field = '', unclosed = 0;
  const ends = (ch) => ch === undefined || ch === d || ch === '\n' || ch === '\r';
  /** The quoted field starting at `i` as { value, next }, or null. */
  const quoted = (i) => {
    let value = '';
    for (let from = i + 1; ;) {
      const at = text.indexOf('"', from);
      if (at < 0) { unclosed++; return null; }
      value += text.slice(from, at);
      if (text[at + 1] !== '"') return ends(text[at + 1]) ? { value, next: at + 1 } : null;
      value += '"';
      from = at + 2;
    }
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === d) { row.push(field); field = ''; } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      rows.push([...row, field]);
      row = [];
      field = '';
    } else {
      const q = ch === '"' && field === '' && unclosed < 20 ? quoted(i) : null;
      if (q) { field = q.value; i = q.next - 1; } else field += ch;
    }
  }
  if (field !== '' || row.length) rows.push([...row, field]);
  return rows;
}

/* ---------------------------------------------------------------- columns -- */

const fold = (s) => String(s ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const norm = (s) => String(s ?? '').replace(/[\uFEFF\u200b]/g, '').replace(/\u00a0/g, ' ').trim();
/** "Ownership (%)", "% Ownership" and "Percentage ownership" all become "ownership %". */
const headerKey = (s) => {
  const words = fold(norm(s)).replace(/\bper ?cent(age)?\b|\bpct\b|%/g, ' % ').replace(/#/g, ' no ').replace(/[^a-z0-9%]+/g, ' ').trim().split(' ');
  return [...words.filter((w) => w !== '%'), ...(words.includes('%') ? ['%'] : [])].join(' ');
};

/** Names people use for each field, after headerKey. An exact match beats a rule below. */
const ALIASES = {
  parent_id: ['parent id', 'parent code', 'parent ref', 'owner id', 'parent entity id'],
  parent: ['parent', 'parent company', 'parent entity', 'parent name', 'immediate parent', 'direct parent', 'held by', 'holder',
    'shareholder', 'owner', 'owned by', 'investor', 'holding company', 'member of', 'partner'],
  child: ['investee', 'investee company', 'subsidiary', 'subsidiary name', 'subsidiary company', 'child', 'child entity', 'child company',
    'owned entity', 'owned company', 'held entity', 'held company', 'portfolio company', 'undertaking'],
  name: ['entity', 'name', 'entity name', 'company', 'company name', 'legal name', 'legal entity', 'legal entity name', 'entity legal name', 'full name', 'member', 'vehicle'],
  id: ['id', 'entity id', 'entityid', 'company id', 'code', 'entity code', 'company code', 'ref', 'reference', 'key', 'short id'],
  number: ['no', 'number', 'row', 'line', 'company number', 'company no', 'registration number', 'registration no', 'registered number', 'reg no', 'crn', 'lei'],
  voting_pct: ['voting', 'voting %', 'votes %', 'voting rights', 'voting rights %', 'voting interest', 'voting interest %'],
  pct: ['%', 'ownership', 'ownership %', 'holding', 'stake', 'shareholding', 'interest', 'equity', 'share', 'equity interest', 'ownership interest',
    'economic', 'economic %', 'economic interest', 'economic interest %'],
  jurisdiction: ['jurisdiction', 'juris', 'jur', 'country', 'country of incorporation', 'incorporation', 'place of incorporation', 'domicile', 'coi', 'location'],
  tags: ['tags', 'tag', 'role', 'roles', 'classification', 'credit role'],
  kind: ['kind', 'type', 'entity type', 'company type', 'legal form', 'category'],
  status: ['status', 'entity status', 'company status'],
  guarantor: ['guarantor', 'guarantor y n', 'guarantor yes no', 'is guarantor'],
  borrower: ['borrower', 'borrower y n', 'borrower yes no', 'is borrower'],
  issuer: ['issuer', 'issuer y n', 'issuer yes no', 'is issuer'],
  short: ['short', 'short name', 'display name', 'abbrev', 'abbreviation', 'abbreviated name'],
  group: ['group', 'groups', 'group box', 'grouping', 'containment'],
  group_id: ['group id', 'group ref', 'group key'],
  overlay: ['overlay', 'overlays', 'perimeter', 'perimeters', 'guarantor group'],
  footnote: ['footnote', 'footnotes', 'note', 'notes', 'footnote text'],
  external: ['external', 'external y n', 'third party', 'third party flag', 'third party y n'],
  wide: ['wide'],
  other_holders: ['other holders', 'other shareholders', 'minority', 'balance', 'residual holders'],
  style: ['style', 'line style', 'edge style', 'holding style'],
  label: ['label', '% label', 'edge label'],
};
const EXACT = new Map(Object.entries(ALIASES).flatMap(([field, names]) => names.map((n) => [n, field])));

// For headers in nobody's list. Checked in order; null means "recognised as something this
// chart does not use", so that "Date of incorporation" is not read as a country.
const PARENTISH = /\b(parent|owner|shareholder|holder|investor)s?\b|\b(held|owned) by\b/;
const RULES = [
  [/\b(ultimate|effective|indirect|look through|tax|vat|rate|margin|ebitda|assets|revenue|turnover|coverage|growth|ltv|loan to value|coupon|yield|irr|discount|occupancy)\b/, null],
  [/\bvot(es?|ing)\b/, 'voting_pct'],
  [/%/, 'pct'],
  [/\b(date|address|currency|directors?|secretary|description|comments?|email|auditor|year|level|tier|shares|capital|value|amount)\b/, null],
  [/\b(ownership|shareholding|stake|interest)\b/, 'pct'],
  [(k) => PARENTISH.test(k) && /\b(id|code|no|number|ref|reference)\b/.test(k), 'parent_id'],
  [(k) => PARENTISH.test(k) && /\b(type|country|jurisdiction|domicile|other|minority|status|role)\b/.test(k), null],
  [PARENTISH, 'parent'],
  [/\b(jurisdiction|domicile[d]?|country|incorporated in|registered in|place of (incorporation|registration|formation))\b/, 'jurisdiction'],
  [/\bguarantors?\b/, 'guarantor'], [/\bborrowers?\b/, 'borrower'],
  [/\b(type|form)\b/, 'kind'], [/\bstatus\b/, 'status'], [/\broles?\b/, 'tags'],
  [/\b(no|number|lei)\b/, 'number'], [/\b(id|code|ref|reference)\b/, 'id'],
  [/\b(investee|subsidiary)\b/, 'child'],
  [/\bgroup\b/, null],
  [/\b(entity|company|name|vehicle|spv)\b/, 'name'],
];

function fieldOf(header) {
  const key = headerKey(header);
  if (!key || key.length > 60) return {};
  if (EXACT.has(key)) return { field: EXACT.get(key), exact: true };
  if (/\d/.test(key)) return {};
  const hit = RULES.find(([test]) => (typeof test === 'function' ? test(key) : test.test(key)));
  return { field: hit?.[1] ?? undefined };
}

/** Of several columns that say the same kind of thing, the direct and current one is wanted. */
const PAST = /\b(prior|previous|previously|former|old|opening|before|historic(al)?|last|original|pre)\b/;
const WHOLE = /\b(group|total|overall|consolidated|aggregate|combined)\b/;
const PRESENT = /\b(current|direct|immediate|now|new|closing|latest|after|post)\b/;
const standing = (x) => { const k = headerKey(x.title); return (PAST.test(k) || WHOLE.test(k) ? -1 : 0) + (PRESENT.test(k) ? 1 : 0); };

/** What each column of a would-be header row holds. */
function mapHeader(row) {
  const columns = row.map((raw, c) => ({ c, title: norm(raw), ...fieldOf(raw) })).filter((x) => x.title);
  const at = {}, repeated = [];
  for (const exact of [true, false]) {
    for (const x of columns.filter((c) => c.field && !!c.exact === exact).sort((a, b) => standing(b) - standing(a))) {
      if (at[x.field] === undefined) at[x.field] = x; else repeated.push(x);
    }
  }
  // "Company | Investee | %": the plain company column is then the owner.
  if (at.child) {
    if (!at.name) { at.name = at.child; delete at.child; }
    else if (!at.parent && !at.parent_id) { at.parent = at.name; at.name = at.child; delete at.child; }
    else { repeated.push(at.child); delete at.child; }
  }
  const names = !!(at.name || at.id);
  return { at, repeated, unused: columns.filter((x) => !x.field), columns, score: Object.keys(at).length + (names ? 0.5 : 0), names };
}

const isBlankRow = (row) => row.every((c) => norm(c) === '');
const EXCEL_ERROR = /^#(n\/a|ref!|value!|name\?|div\/0!|null!|num!)/i;
/** "# title: …" is a comment; "#1", "#N/A" or a column headed "#" is not. */
const isComment = (row) => { const s = norm(row[0]); return /^#+(\s|[a-z]|$)/i.test(s) && !EXCEL_ERROR.test(s) && (s !== '#' || row.slice(1).every((c) => norm(c) === '')); };

/**
 * Headings over two rows, such as "Ownership" across "Voting" and "Economic", as one row.
 * Null unless the second row is plainly more of the heading: empty or repeated above the
 * names, and nothing but words used in headings elsewhere.
 */
const SUBHEAD = /^(%|voting|votes|economic|legal|beneficial|direct|indirect|effective|current|prior|previous|new|old|name|no|number|code|type|country|before|after)( %)?$/;
function twoRows(row, next) {
  if (!next || isBlankRow(next) || isComment(next)) return null;
  const { at } = mapHeader(row);
  const names = [at.name, at.id, at.parent, at.parent_id].filter(Boolean).map((x) => x.c);
  let more = 0;
  const both = Array.from({ length: Math.max(row.length, next.length) }, (_, c) => {
    const above = norm(row[c]), below = norm(next[c]);
    if (!below || below === above) return above;
    more = names.includes(c) || !(fieldOf(below).field || SUBHEAD.test(headerKey(below))) ? NaN : more + 1;
    return `${above} ${below}`.trim();
  });
  return more > 0 ? both : null;
}

/** The header is the row that reads most like one, near the top; title rows may precede it. */
function findHeader(rows) {
  let best = null, looked = 0;
  for (let r = 0; r < rows.length && looked < 40; r++) {
    if (isBlankRow(rows[r]) || isComment(rows[r])) continue;
    looked++;
    const m = mapHeader(rows[r]);
    if (m.score < 1 || (best && m.score <= best.score)) continue;
    const both = twoRows(rows[r], rows[r + 1]);
    best = both ? { ...mapHeader(both), r, end: r + 1 } : { ...m, r, end: r };
  }
  return best;
}

/** The delimiter that yields the most convincing header. */
function sniffDelimiter(text) {
  const head = text.slice(0, 40_000);
  let best = [',', -1];
  for (const d of ['\t', ';', ',', '|']) {
    if (!head.includes(d)) continue;
    const rows = parseDelimited(head, d);
    const score = (findHeader(rows)?.score ?? 0) + Math.min(0.4, Math.max(0, ...rows.slice(0, 40).map((r) => r.length)) / 100);
    if (score > best[1]) best = [d, score];
  }
  return best[0];
}

/* ----------------------------------------------------------------- values -- */

const EMPTY = new Set(['', '-', '–', '—', '.', '?', 'n/a', 'n.a.', 'n.a', 'na', 'none', 'null', 'nil', 'not applicable', '(blank)', 'blank',
  'ultimate parent', 'top company', 'top of group', 'no parent']);
const cell = (v) => { const s = norm(v); return EMPTY.has(s.toLowerCase()) || EXCEL_ERROR.test(s) ? '' : s; };
const yes = (v) => /^(true|yes|y|1|x|on|✓|✔)$/i.test(v);
const no = (v) => /^(false|no|n|0|off|✗|✘)$/i.test(v);

/** Company names that differ only in case, spacing or typographic marks are one name. */
const nameKey = (s) => norm(s).normalize('NFKC').toLowerCase().replace(/[‘’`]/g, "'").replace(/[‐-―]/g, '-').replace(/\s+/g, ' ').replace(/[.,\s]+$/, '');
/** Looser: ignores punctuation, accents and spelled-out legal forms. A match is reported. */
const looseKey = (s) => fold(s).replace(/&/g, 'and').replace(/\blimited\b/g, 'ltd').replace(/\bincorporated\b/g, 'inc')
  .replace(/\bcorporation\b/g, 'corp').replace(/\bcompany\b/g, 'co').replace(/[^\p{L}\p{N}]+/gu, '');

/** The name without its legal form: "Falcon Bidco" may well be "Falcon Bidco Limited". */
const bareKey = (s) => looseKey(fold(s).replace(/[.,]/g, '').replace(/\s+(limited|ltd|plc|llp|lp|llc|inc|corp|gmbh|ag|sa|sas|sarl|scsp|bv|nv|srl|spa|ab|as|oy)$/, ''));

/** Number written with either decimal mark. */
function readNumber(text) {
  let s = text.replace(/\s/g, '');
  const comma = s.lastIndexOf(','), dot = s.lastIndexOf('.');
  if (comma >= 0 && dot >= 0) s = comma > dot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (comma >= 0) s = s.indexOf(',') === comma ? s.replace(',', '.') : s.replace(/,/g, '');
  else if (dot >= 0 && s.indexOf('.') !== dot) s = s.replace(/\./g, '');
  return Number(s);
}

const LIMIT = String.raw`>=|<=|>|<|≥|≤|at least|more than|over|up to|less than|under|min\.?|max\.?`;
const ABOUT = String.raw`~|≈|c\.?|ca\.?|circa|approx\.?|approximately|about|around`;
const PCT_RE = new RegExp(String.raw`^(?:(${LIMIT})|(${ABOUT}))?\s*(\d[\d.,\s]*|[.,]\d+)\s*(%|percent|per cent|pct)?\s*(\+)?\s*(\([^)]*\))?$`, 'i');

/** One percentage cell: { num, signed, fuzzy: 'limit' | 'about', text } or { text } when it is words. */
function readPct(raw) {
  const m = PCT_RE.exec(raw);
  const num = m ? readNumber(m[3]) : NaN;
  if (!Number.isFinite(num)) return { text: raw };
  return { num, digits: m[3].trim(), signed: !!m[4], fuzzy: m[1] || m[5] ? 'limit' : m[2] ? 'about' : undefined,
    words: /\p{L}/u.test(m[6] ?? '') ? m[6] : '', text: raw.replace(/\s*\([^)]*\)$/, '').replace(/(\d)(\+?)$/, '$1%$2') };
}

const ROLES = ['Borrower', 'Issuer', 'Guarantor', 'Non-Guarantor', 'Sponsor', 'Management', 'JV Partner'];
const ROLE_OF = new Map([...ROLES.map((r) => [looseKey(r), r]), ['mgmt', 'Management'], ['jointventurepartner', 'JV Partner'], ['coborrower', 'Borrower']]);
const KIND_OF = [[/\bjv\b|joint venture/i, 'jv'], [/\b(individual|natural person|person)\b/i, 'person'], [/^management( team)?$/i, 'management'],
  [/^sponsor$/i, 'sponsor'], [/\bbranch\b/i, 'branch'], [/\btrust\b(?! (co|ltd|limited))/i, 'trust'], [/^entity$/i, 'entity']];

/** What a status column can say that the chart shows. */
const STATUS_OF = [[/\bdormant\b/i, 'dormant'], [/\b(proposed|to be (formed|incorporated)|newco|not yet)\b/i, 'proposed'], [/\bliquidation|liquidating|winding up\b/i, 'in-liquidation'],
  [/\badministration|receivership|insolven/i, 'in-administration'], [/\b(dissolved|struck off|closed|liquidated|deregistered)\b/i, 'dissolved'], [/^(active|trading|live|good standing|registered|normal)$/i, 'active']];

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** The date in a line such as "As at 30 June 2026", or null. "03/04/2026" is a day either way, so it is left. */
function dateIn(line) {
  const m = /\bas (?:at|of|on)\b[\s:]*(?:(\d{4})-(\d\d)-(\d\d)|(\d{1,2})(?:st|nd|rd|th)?[\s-]+([a-z]{3})[a-z]*\.?,?[\s-]+(\d{4})|([a-z]{3})[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})|(\d{1,2})[/.](\d{1,2})[/.](\d{4}))/i.exec(line);
  if (!m) return null;
  const month = (w) => MONTHS.indexOf(w.toLowerCase()) + 1;
  let [y, mo, d] = m[1] ? [m[1], m[2], m[3]] : m[4] ? [m[6], month(m[5]), m[4]] : m[7] ? [m[9], month(m[7]), m[8]] : [m[12], m[11], m[10]];
  if (m[10] && Number(mo) > 12) [mo, d] = [d, mo]; else if (m[10] && Number(d) <= 12 && d !== mo) return null;
  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`, t = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === iso ? iso : null;
}

const quote = (s) => `"${String(s).length > 60 ? `${String(s).slice(0, 60)}…` : s}"`;
const list = (xs) => (xs.length < 3 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const some = (xs, n = 6) => (xs.length > n ? `${xs.slice(0, n).join(', ')} and ${xs.length - n} more` : list(xs));
const round = (n) => Math.round(n * 1e8) / 1e8; // clears what binary arithmetic adds, and nothing else

/** Whether two names are a slip of one or two letters apart. Different numbers never are. */
function closeTo(a, b) {
  const most = Math.min(a.length, b.length) < 12 ? 1 : 2;
  if (Math.abs(a.length - b.length) > most || Math.min(a.length, b.length) < 6 || a.replace(/\D/g, '') !== b.replace(/\D/g, '')) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (Math.min(...cur) > most) return false;
    prev = cur;
  }
  return prev[b.length] <= most;
}

/* ------------------------------------------------------------- directives -- */

const DIRECTIVE_RE = /^([a-z_][a-z0-9_]*(?:\.[a-z_]+)?|(?:footnote|group|overlay)\s+[^:]+?)\s*:\s*(.*)$/i;
const DIAGRAM_KEYS = ['title', 'subtitle', 'as_at', 'theme', 'source', 'label_policy', 'dual_pct', 'comb_max'];
const TARGET_KEYS = ['template', 'layout', 'region', 'slide'];

function readDirectives(rows, delimiter, add) {
  const out = { diagram: {}, footnotes: new Map(), groups: [], overlays: [] };
  const target = {};
  for (const row of rows) {
    if (!isComment(row)) continue;
    // The line was split on commas it may contain, so put it back together first.
    const body = row.join(delimiter).replace(/[\s,;\t]+$/, '').trim().replace(/^#+\s*/, '');
    const m = DIRECTIVE_RE.exec(body);
    if (!m) continue;
    const key = m[1].trim(), lower = key.toLowerCase(), value = m[2].trim();
    const [, what, id] = /^(footnote|group|overlay)\s+(.+)$/i.exec(key) || [];
    if (DIAGRAM_KEYS.includes(lower)) {
      if (value) out.diagram[lower] = lower === 'dual_pct' ? yes(value) : lower === 'comb_max' ? Number(value) : value;
    } else if (lower.startsWith('target.') && TARGET_KEYS.includes(lower.slice(7))) {
      if (value) target[lower.slice(7)] = lower === 'target.slide' ? Number(value) : value;
    } else if (what?.toLowerCase() === 'footnote') {
      if (/^[1-9]\d*$/.test(id)) out.footnotes.set(Number(id), value);
      else add('register-bad-directive', 'warn', key, `The line "# ${key}: …" was ignored: a footnote needs a number, as in "# footnote 1: …".`);
    } else if (what?.toLowerCase() === 'group') out.groups.push({ id, label: value || id });
    else if (what) {
      const [label, style] = value.split('|').map((s) => s.trim());
      out.overlays.push({ id, label: label || id, style: style || undefined });
    } else add('register-unknown-directive', 'warn', key, `The line "# ${key}: …" is not a setting that is recognised and was ignored.`);
  }
  if (Object.keys(target).length) out.diagram.target = Object.fromEntries(TARGET_KEYS.filter((k) => k in target).map((k) => [k, target[k]]));
  return out;
}

/* ----------------------------------------------------------- rows to model -- */

const MAX_ROWS = 20_000;

/** Returns { model, findings }; model is null when the table cannot be read at all. */
export function importRows(rows, opts = {}) {
  const findings = [];
  const add = (code, severity, subject, message, more) => findings.push({ code, severity, subject, message, ...more });
  const stop = (code, message) => { add(code, 'error', '(file)', message); return { model: null, findings }; };

  /* header */
  if (!rows.some((r) => !isBlankRow(r))) return stop('register-empty', 'The file is empty.');
  if (rows.length > MAX_ROWS) return stop('register-too-long', `The file has ${rows.length.toLocaleString('en')} rows; the limit is ${MAX_ROWS.toLocaleString('en')}. Keep only the companies you want on the chart.`);
  const header = findHeader(rows);
  const wanted = 'The register needs a column naming each company, a column naming its owner (for example "Parent"), and usually a "%" column.';
  if (!header || !header.names) {
    const first = rows.find((r) => !isBlankRow(r) && !isComment(r)) ?? [];
    const seen = (header?.columns ?? first.map((c) => ({ title: norm(c) }))).map((x) => x.title).filter(Boolean);
    return stop('register-no-header', `No column with company names was found${seen.length ? ` (the columns are ${some(seen.map(quote))})` : ''}. ${wanted}`);
  }
  const { at } = header;
  const directives = readDirectives(rows.slice(0, header.r), opts.delimiter ?? ',', add);
  const above = rows.slice(0, header.r).filter((r) => !isBlankRow(r) && !isComment(r));
  const dated = directives.diagram.as_at ? null : above.map((r) => ({ line: r.map(norm).filter(Boolean).join(' ') })).map((x) => ({ ...x, date: dateIn(x.line) })).find((x) => x.date);
  if (dated) {
    directives.diagram.as_at = dated.date;
    add('register-dated', 'warn', '(file)', `The chart is dated ${dated.date}, from the line ${quote(dated.line)}.`, { minor: true });
  }
  if (above.length) {
    add('register-preamble-row', 'warn', '(file)', `${above.length === 1 ? 'A line' : `${above.length} lines`} above the column headings ${above.length === 1 ? 'was' : 'were'} skipped: ${some(above.map((r) => quote(r.map(norm).filter(Boolean).join(' '))), 3)}.`, { minor: true });
  }
  if (!at.parent && !at.parent_id) {
    return stop('register-no-parent-column', `No column says who owns each company, so there is nothing to draw. The columns are ${some(header.columns.map((x) => quote(x.title)), 10)}. Rename the one that names the owner to "Parent", or add it.`);
  }
  // Several columns can each look like the ownership. Reading the wrong one would draw a
  // chart that adds up and is wrong, so either the headings settle it or nothing is drawn.
  const others = header.repeated.filter((x) => x.field === 'pct');
  const body = rows.slice(header.end + 1).filter((r) => !isBlankRow(r) && !isComment(r));
  const differs = (x) => body.some((r) => cell(r[x.c]) && cell(r[x.c]) !== cell(r[at.pct.c]));
  const rivals = at.pct?.exact ? [] : others.filter((x) => standing(x) === standing(at.pct) && differs(x));
  if (rivals.length) {
    return stop('register-which-percentage', `${list([at.pct, ...rivals].map((x) => quote(x.title)))} could each be the ownership percentage, and they differ. Rename the right one to "Ownership %", or remove the others.`);
  }
  if (others.length) {
    add('register-chosen-percentage', 'warn', at.pct.title, `The percentages on the chart are from the column ${quote(at.pct.title)}, not ${some(others.map((x) => quote(x.title)))}.`);
  }
  const owners2 = header.repeated.filter((x) => x.field === 'parent' && !PAST.test(headerKey(x.title)) && !WHOLE.test(headerKey(x.title)));
  const missed = owners2.filter((x) => body.some((r) => { const o = cell(r[x.c]); return o && at.parent && nameKey(o) !== nameKey(r[at.parent.c]); }));
  if (missed.length) {
    add('register-more-owners', 'warn', missed[0].title, `The owners in ${some(missed.map((x) => `${quote(x.title)} (column ${x.c + 1})`))} are not on the chart: only one owner is read from each row. Give each owner a row of its own.`);
  }
  const unused = [...header.unused, ...header.repeated.filter((x) => !others.includes(x) && !missed.includes(x))].sort((a, b) => a.c - b.c);
  if (unused.length) {
    add('register-unknown-column', 'warn', unused[0].title, `${unused.length === 1 ? 'The column' : 'The columns'} ${some(unused.map((x) => quote(x.title)), 12)} ${unused.length === 1 ? 'was' : 'were'} not used.`);
  }

  const get = (row, field) => (at[field] ? cell(row[at[field].c]) : '');

  /* records: one per usable row, with merged-cell gaps filled from the row above */
  const records = [];
  let above1 = null;
  const unseen = [];
  // Only a real registration number tells two companies apart: a plain "No." counts rows.
  const registered = at.number && /\b(company|registration|registered|reg|crn|lei)\b/.test(headerKey(at.number.title));
  for (let r = header.end + 1; r < rows.length; r++) {
    const row = rows[r], n = r + 1;
    if (isBlankRow(row) || isComment(row)) continue;
    let name = get(row, 'name'), id = get(row, 'id');
    const owner = get(row, 'parent') || get(row, 'parent_id');
    if (at.name && at.parent && nameKey(name) === nameKey(at.name.title) && nameKey(owner) === nameKey(at.parent.title)) {
      add('register-repeated-heading', 'warn', `row ${n}`, `Row ${n} repeats the column headings and was skipped.`, { minor: true });
      continue;
    }
    if (!name && !id) {
      if (owner && above1) {
        ({ name, id } = above1);
        add('register-filled-down', 'warn', `row ${n}`, `Row ${n} has an owner (${owner}) but no company, so it was read as another owner of ${name || id}, from the row above.`);
      } else {
        add('register-row-without-entity', 'warn', `row ${n}`, `Row ${n} has no company name and was skipped.`);
        continue;
      }
    }
    if (!owner && /^(grand |sub ?)?total\b/i.test(name)) {
      add('register-total-row', 'warn', `row ${n}`, `Row ${n} (${quote(name)}) looks like a total and was skipped.`);
      continue;
    }
    above1 = { name, id };
    if (opts.hiddenRows?.has(n)) unseen.push(`${name || id} (row ${n})`);
    records.push({ row, n, name, id });
  }
  if (unseen.length) {
    add('register-hidden-row', 'warn', '(file)', `${unseen.length === 1 ? 'A row is' : `${unseen.length} rows are`} hidden or filtered out in the spreadsheet, but ${unseen.length === 1 ? 'is' : 'are'} on the chart: ${some(unseen)}. Delete what does not belong.`);
  }
  if (!records.length) return stop('register-empty', 'There are column headings but no companies below them.');

  /* identity */
  const ents = new Map();       // model id -> entity, in order of first appearance
  const byRawId = new Map(), byName = new Map(), byLoose = new Map(), byNumber = new Map();
  const taken = new Set(records.map((x) => x.id).filter((x) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(x)));
  const note = (map, key, id) => { if (key && !map.get(key)?.includes(id)) map.set(key, [...(map.get(key) ?? []), id]); };
  const learnName = (name, id) => { if (name) { note(byName, nameKey(name), id); note(byLoose, looseKey(name), id); } };
  const freshId = (wantedId) => {
    let id = wantedId;
    for (let k = 2; taken.has(id) || ents.has(id); k++) id = `${wantedId}-${k}`;
    return id;
  };
  const create = (id, name) => { ents.set(id, { id, name }); learnName(name, id); return id; };
  const sameName = (name, n, what) => {
    const exact = byName.get(nameKey(name));
    if (exact) {
      if (exact.length > 1) add('register-ambiguous-name', 'warn', exact[0], `Row ${n}: ${exact.length} companies are called ${quote(name)}. The first was used as the ${what}; put its id in the owner column to be exact.`);
      return exact[0];
    }
    const near = byLoose.get(looseKey(name));
    if (!near || near.length > 1) return null;
    add('register-name-matched', 'warn', near[0], `Row ${n}: ${quote(name)} was taken to be ${quote(ents.get(near[0]).name)}.`);
    learnName(name, near[0]);
    return near[0];
  };
  const set = (e, key, value, n, what = key) => {
    if (value === '' || value === undefined || value?.length === 0) return;
    if (e[key] === undefined) { e[key] = value; return; }
    if (String(e[key]) !== String(value)) {
      add('register-conflicting-attribute', 'warn', e.id, `Row ${n} gives ${e.name} the ${what} ${quote([value].flat().join(', '))}, but an earlier row says ${quote([e[key]].flat().join(', '))}. The earlier one was kept.`);
    }
  };

  const leftOut = new Map(); // column title -> values that change nothing on the chart
  /** Role, type and status columns overlap in practice, so each is read for all three. */
  const classify = (field, value, out) => {
    for (const part of value.split(/[;|,\n]/).map((s) => s.trim()).filter(Boolean)) {
      const role = ROLE_OF.get(looseKey(part));
      if (role && !(field === 'kind' && /^(Management|Sponsor)$/.test(role))) { out.tags.push(role); continue; }
      if (/^(external|third[ -]party)$/i.test(part)) { out.external = true; continue; }
      const kind = KIND_OF.find(([re]) => re.test(part))?.[1];
      if (kind) { out.kind = kind; continue; }
      const status = field !== 'tags' && STATUS_OF.find(([re]) => re.test(part))?.[1];
      if (status) { out.status = status; continue; }
      const title = at[field].title;
      leftOut.set(title, (leftOut.get(title) ?? new Set()).add(part));
    }
  };

  /** The company of that name, unless its registration number says it is another one. */
  const numbers = new Map(); // model id -> registration number
  const known = (name, n, number) => {
    const all = number ? byName.get(nameKey(name)) ?? [] : [];
    const same = all.find((id) => numbers.get(id) === number) ?? all.find((id) => !numbers.has(id));
    if (same) return same;
    if (!all.length) return sameName(name, n, 'company');
    add('register-same-name', 'warn', all[0], `Row ${n}: ${quote(name)} has the number ${number}, but an earlier company of that name has ${numbers.get(all[0])}, so they are shown as two companies.`);
    return null;
  };
  for (const rec of records) {
    const { row, n, name } = rec;
    const number = registered ? get(row, 'number').toLowerCase().replace(/^0+(?=.)/, '') : '';
    let id = rec.id ? byRawId.get(rec.id.toLowerCase()) : known(name, n, number);
    if (!id) {
      const legal = taken.has(rec.id) && !ents.has(rec.id) ? rec.id : freshId(rec.id && /[a-z0-9]/i.test(rec.id) ? deriveId(rec.id) : deriveId(name || rec.id));
      id = create(legal, name || rec.id);
      if (rec.id) byRawId.set(rec.id.toLowerCase(), id);
    } else if (rec.id && name) { set(ents.get(id), 'name', name, n); learnName(name, id); }
    rec.eid = id;
    if (number && !numbers.has(id)) numbers.set(id, number);
    note(byNumber, get(row, 'number').toLowerCase(), id);

    const e = ents.get(id);
    set(e, 'short', get(row, 'short'), n, 'short name');
    set(e, 'jurisdiction', get(row, 'jurisdiction'), n);
    set(e, 'other_holders', get(row, 'other_holders'), n, 'other holders');
    const found = { tags: [] };
    for (const field of ['tags', 'kind', 'status']) if (get(row, field)) classify(field, get(row, field), found);
    for (const [field, is, isNot] of [['borrower', 'Borrower'], ['issuer', 'Issuer'], ['guarantor', 'Guarantor', 'Non-Guarantor']]) {
      const v = get(row, field);
      if (yes(v)) found.tags.push(is); else if (no(v)) { if (isNot) found.tags.push(isNot); } else if (v) classify(field, v, found);
    }
    set(e, 'tags', [...new Set(found.tags)], n, 'role');
    if (registered) set(e, 'number', get(row, 'number'), n, 'number');
    if (found.status && found.status !== 'active') set(e, 'status', found.status, n);
    if (found.kind && found.kind !== 'entity') set(e, 'kind', found.kind, n, 'type');
    if (found.external || yes(get(row, 'external'))) e.external = true;
    if (yes(get(row, 'wide'))) e.wide = true;
  }
  for (const [title, values] of leftOut) {
    add('register-value-not-used', 'warn', title, `Some values in ${quote(title)} make no difference to the chart and were left out: ${some([...values].map(quote))}. The roles it can show are ${list(ROLES)}.`);
  }

  /* percentages: what the numbers mean is decided for the whole column at once */
  const OWNER_SPLIT = /\s*[;|\n]\s*/;
  const splitPct = (text, count) => {
    if (count < 2) return [text];
    for (const re of [OWNER_SPLIT, /\s*\/\s*/, /\s*,\s*/, /\s+/]) {
      const parts = text.split(re).filter(Boolean);
      if (parts.length === count) return parts;
    }
    return null;
  };
  const scales = {};
  for (const field of ['pct', 'voting_pct']) {
    if (!at[field]) continue;
    const title = quote(at[field].title);
    const values = records.flatMap(({ row, n }) => get(row, field).split(OWNER_SPLIT).filter(Boolean).map((t) => ({ n, raw: t, ...readPct(t) })));
    const nums = values.filter((v) => v.num !== undefined);
    const bare = nums.filter((v) => !v.signed);
    const scale = { by: 1 };
    // "33,333" is a third in Germany and thirty-three thousand in Britain.
    const unclear = bare.filter((v) => /^\d{1,3},\d{3}$/.test(v.digits));
    const commaIsDecimal = nums.some((v) => /^\d+,(\d{1,2}|\d{4,})$/.test(v.digits) || (v.signed && /^\d+,\d+$/.test(v.digits)));
    const large = nums.filter((v) => v.num > 100);
    if (unclear.length && !commaIsDecimal && unclear.every((v) => v.digits.endsWith('0'))) {
      add('register-not-percentages', 'error', at[field].title, `The ${title} column has values such as ${quote(unclear[0].raw)} (row ${unclear[0].n}), which look like numbers of shares. Enter percentages, for example 75 or 75%.`);
      scale.off = true;
    } else if (large.length > 1 && large.length >= nums.length / 2) {
      add('register-not-percentages', 'error', at[field].title, `The ${title} column has numbers above 100, such as ${quote(large[0].raw)} (row ${large[0].n}), so they are not percentages. Enter percentages, for example 75 or 75%.`);
      scale.off = true;
    } else if (unclear.length && !commaIsDecimal) {
      add('register-decimal-comma', 'warn', at[field].title, `In ${title}, the comma was read as a decimal point: ${quote(unclear[0].raw)} is ${unclear[0].num}%.`);
    }
    if (!scale.off && bare.length && bare.length === nums.length && nums.every((v) => v.num <= 1)) {
      if (nums.some((v) => !Number.isInteger(v.num))) {
        scale.by = 100;
        const eg = nums.find((v) => !Number.isInteger(v.num));
        add('register-fractions', 'warn', at[field].title, `Every value in ${title} is 1 or less, so they were read as fractions: ${eg.raw} became ${round(eg.num * 100)}%. If they really are percentages below 1, add a % sign.`);
      } else if (nums.some((v) => v.num === 1)) {
        add('register-all-ones', 'warn', at[field].title, `Every value in ${title} is 1, which was read as 1%. If you mean 100%, enter 100%.`);
      }
    }
    scales[field] = scale;
  }
  const wordy = new Map();
  /** One stake as { pct } or { label }; nothing when the cell is blank. */
  const stakeOf = (text, field, n, who) => {
    const scale = scales[field] ?? { by: 1 };
    if (!text || scale.off) return {};
    const v = readPct(text);
    if (v.num === undefined) { wordy.set(text, n); return field === 'pct' ? { label: text } : {}; }
    const pct = round(v.num * scale.by);
    if (pct > 100) { add('register-bad-percentage', 'error', who, `Row ${n}: ${quote(text)} is more than 100%.`); return {}; }
    const words = v.words ? ` ${v.words}` : '';
    if (v.fuzzy === 'limit') return { label: v.text + words };
    // "30% (indirect)" is not the same fact as 30%, so the words stay with the figure.
    return v.fuzzy === 'about' ? { pct, label: v.text + words } : words ? { pct, label: `${pct}%${words}` } : { pct };
  };

  /* owners */
  const implied = [];
  const resolve = (ref, n, { quiet } = {}) => {
    const key = ref.toLowerCase();
    if (byRawId.has(key)) return byRawId.get(key);
    if (byName.has(nameKey(ref))) return quiet ? byName.get(nameKey(ref))[0] : sameName(ref, n, 'owner');
    if (byNumber.get(key)?.length === 1) return byNumber.get(key)[0];
    return quiet ? null : sameName(ref, n, 'owner');
  };
  const ownerOf = (ref, refId, n) => {
    const known = (refId && byRawId.get(refId.toLowerCase())) || (ref && resolve(ref, n));
    if (known) return known;
    const id = create(freshId(refId ? deriveId(refId) : deriveId(ref)), ref || refId);
    if (refId) byRawId.set(refId.toLowerCase(), id);
    implied.push({ id, n });
    return id;
  };
  /** The owners in a cell, each with a percentage if one was written beside the name. */
  const ownersIn = (text, n) => {
    if (!text || resolve(text, n, { quiet: true })) return text ? [{ ref: text }] : [];
    let parts = text.split(OWNER_SPLIT).filter(Boolean);
    if (parts.length === 1) {
      const loose = text.split(/\s*,\s*|\s+(?:and|&)\s+|\s*\/\s*/).filter(Boolean);
      if (loose.length > 1 && loose.every((p) => resolve(p, n, { quiet: true }))) parts = loose;
    }
    return parts.map((p) => {
      const m = /^(.+?)[\s:–-]*\(?\s*([<>~≥≤]?\s*\d[\d.,]*\s*%)\s*\)?$/.exec(p);
      return m && !resolve(p, n, { quiet: true }) ? { ref: m[1].trim(), stake: m[2] } : { ref: p };
    });
  };

  const stakes = new Map(); // "parent->child" -> [{ n, pct, label, voting_pct, style }]
  const groups = new Map(directives.groups.map((g) => [g.id, { id: g.id, label: g.label, members: [] }]));
  const overlays = new Map(directives.overlays.map((o) => [o.id, { ...o, members: [] }]));
  const footnotes = new Map([...directives.footnotes].sort((a, b) => a[0] - b[0]));
  const join = (map, label, id, wantedId) => {
    let c = wantedId ? map.get(wantedId) : [...map.values()].find((x) => x.id === label || nameKey(x.label) === nameKey(label));
    if (!c) {
      let key = wantedId ?? deriveId(label);
      while (map.has(key) || ents.has(key)) key += '-group';
      c = { id: key, label, members: [] };
      map.set(key, c);
    }
    if (!c.members.includes(id)) c.members.push(id);
  };

  /** A yes/no column names the group itself, as in "Guarantor group: Y". */
  const labelsIn = (row, field) => get(row, field).split(OWNER_SPLIT).filter((v) => v && !no(v)).map((v) => (yes(v) ? at[field].title : v));

  // One company at the top with "100%" and no owner is normal. Several mean that owners
  // were left out, often because the sheet names each owner only once.
  const hasOwner = (row) => !!(get(row, 'parent') || get(row, 'parent_id'));
  const owned = new Set(records.filter((x) => hasOwner(x.row)).map((x) => x.eid));
  const lost = records.filter((x) => !hasOwner(x.row) && get(x.row, 'pct'));
  const tops = new Set(lost.map((x) => x.eid));
  if (lost.length && (tops.size > 1 || owned.has(lost[0].eid) || readPct(get(lost[0].row, 'pct')).num !== 100)) {
    const each = lost.map((x) => `${ents.get(x.eid).name} (row ${x.n}, ${get(x.row, 'pct')})`);
    add('register-percentage-without-parent', 'warn', lost[0].eid, `${lost.length === 1 ? 'A row has' : `${lost.length} rows have`} a percentage but no owner, so ${lost.length === 1 ? 'that holding is' : 'those holdings are'} missing: ${some(each)}. If the owner is the one named further up, write it on every row.`);
  }

  for (const { row, n, eid } of records) {
    const e = ents.get(eid);
    const parentCell = get(row, 'parent'), parentIds = get(row, 'parent_id').split(OWNER_SPLIT).filter(Boolean);
    let owners = parentIds.length && (!parentCell || parentCell.split(OWNER_SPLIT).length === parentIds.length)
      ? parentIds.map((refId, i) => ({ refId, ref: parentCell ? parentCell.split(OWNER_SPLIT)[i] : '' })) : ownersIn(parentCell, n);
    const text = { pct: get(row, 'pct'), voting_pct: get(row, 'voting_pct') };
    const parts = {};
    for (const field of ['pct', 'voting_pct']) {
      parts[field] = splitPct(text[field], owners.length) ?? [];
      if (owners.length > 1 && text[field] && !parts[field].length) {
        add('register-shared-percentage', 'warn', eid, `Row ${n} lists ${owners.length} owners of ${e.name} but the percentage is ${quote(text[field])}, so no percentage was given to any of them. Write one for each, for example "60%; 40%".`);
      }
    }
    owners.forEach((o, i) => {
      const pid = ownerOf(o.ref, o.refId, n);
      const key = `${pid}->${eid}`;
      const stake = { n, ...stakeOf(o.stake ?? parts.pct[i], 'pct', n, key) };
      const vote = stakeOf(parts.voting_pct[i], 'voting_pct', n, key);
      if (vote.pct !== undefined) stake.voting_pct = vote.pct;
      const style = get(row, 'style').toLowerCase();
      if (['dashed', 'dotted'].includes(style)) stake.style = style;
      else if (style && style !== 'solid') add('register-bad-style', 'warn', key, `Row ${n}: the line style ${quote(style)} is not solid, dashed or dotted, so a solid line was used.`);
      if (get(row, 'label')) stake.label = get(row, 'label');
      if (pid === eid) {
        add('register-self-holding', 'warn', eid, `Row ${n} lists ${e.name} as its own owner${stake.pct !== undefined ? ` (${stake.pct}%)` : ''}. That holding was left out.`);
        return;
      }
      if (stakes.has(key)) stakes.get(key).push(stake); else stakes.set(key, [stake]);
    });

    const groupId = get(row, 'group_id');
    if (groupId) join(groups, get(row, 'group') || groupId, eid, /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(groupId) ? groupId : deriveId(groupId));
    else for (const g of labelsIn(row, 'group')) join(groups, g, eid);
    for (const o of labelsIn(row, 'overlay')) join(overlays, o, eid);

    // A footnote cell is either numbers referring to "# footnote" lines, or the text itself.
    const fn = get(row, 'footnote');
    const cite = (id) => { e.footnotes = [...new Set([...(e.footnotes ?? []), id])]; };
    if (/^\d+(\s*[;,]\s*\d+)*$/.test(fn)) {
      for (const id of fn.split(/\s*[;,]\s*/).map(Number)) {
        if (footnotes.has(id)) cite(id);
        else add('register-dangling-footnote-ref', 'warn', eid, `Row ${n}: ${e.name} refers to footnote ${id}, but the file does not give its text, so it was left out.`);
      }
    } else if (fn) {
      let id = [...footnotes].find(([, t]) => t === fn)?.[0];
      if (!id) { id = Math.max(0, ...footnotes.keys()) + 1; footnotes.set(id, fn); }
      cite(id);
    }
  }
  if (wordy.size) {
    add('register-worded-percentage', 'warn', at.pct?.title ?? '(file)', `${some([...wordy].map(([t, n]) => `${quote(t)} (row ${n})`))} ${wordy.size === 1 ? 'is' : 'are'} not a number, so the words are shown on the line instead of a percentage.`);
  }

  /* owners with no row of their own: normal for investors, but it is also what a typo looks like */
  const listed = [...ents.keys()].filter((id) => !implied.some((x) => x.id === id));
  const plain = implied.filter(({ id, n }) => {
    const { name } = ents.get(id);
    const twin = listed.find((other) => closeTo(looseKey(name), looseKey(ents.get(other).name)) || bareKey(name) === bareKey(ents.get(other).name));
    if (twin) add('register-implied-parent', 'warn', id, `Row ${n}: the owner ${quote(name)} is not in the list of companies, so it was added. Did you mean ${quote(ents.get(twin).name)}?`);
    return !twin;
  });
  if (plain.length) {
    add('register-implied-parent', 'warn', plain[0].id, `${some(plain.map(({ id }) => ents.get(id).name))} ${plain.length === 1 ? 'is named as an owner but has' : 'are named as owners but have'} no row of ${plain.length === 1 ? 'its' : 'their'} own, so ${plain.length === 1 ? 'it was' : 'they were'} added.`, { minor: true });
  }

  /* holdings: rows repeating the same owner and company are one holding */
  const total = (child, except) => [...stakes].reduce((sum, [key, s]) => sum + (key !== except && key.endsWith(`->${child}`) ? Math.max(0, ...s.map((x) => x.pct ?? 0)) : 0), 0);
  const holdings = [...stakes].map(([key, all]) => {
    const [parent, child] = key.split('->');
    const h = { parent, child, ...all[0] };
    if (all.length > 1) {
      const who = `${ents.get(parent).name} is listed ${all.length === 2 ? 'twice' : `${all.length} times`} as an owner of ${ents.get(child).name} (rows ${list(all.map((s) => String(s.n)))})`;
      for (const s of all) for (const [k, v] of Object.entries(s)) if (h[k] === undefined) h[k] = v;
      const pcts = all.map((s) => s.pct).filter((p) => p !== undefined);
      const sum = round(pcts.reduce((a, b) => a + b, 0));
      if (pcts.length < 2) add('register-duplicate-holding', 'warn', key, `${who}. They were combined into one holding${pcts.length ? ` of ${pcts[0]}%` : ''}.`);
      else if (sum + total(child, key) <= 100.5) {
        h.pct = sum;
        delete h.label;
        const votes = all.map((s) => s.voting_pct).filter((p) => p !== undefined);
        if (votes.length > 1) h.voting_pct = Math.min(100, round(votes.reduce((a, b) => a + b, 0)));
        add('register-duplicate-holding', 'warn', key, `${who}, with ${list(pcts.map((p) => `${p}%`))}. They were added together to make ${sum}%.`);
      } else if (new Set(pcts).size === 1) add('register-duplicate-holding', 'warn', key, `${who}, each time with ${pcts[0]}%. It was counted once.`);
      else add('register-duplicate-holding', 'error', key, `${who}, with ${list(pcts.map((p) => `${p}%`))}. Together with any other owners that is more than 100%. Keep the correct row.`);
    }
    return h;
  });
  if (!holdings.length && !findings.some((f) => f.severity === 'error')) {
    add('register-no-holdings', 'error', '(file)', `No company in the file has an owner: the ${quote((at.parent ?? at.parent_id).title)} column is empty. Fill it in with the name of the company that owns each one.`);
  }

  /* assemble, with a fixed key order */
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
  const model = {
    diagram: pick({ ...directives.diagram, title: directives.diagram.title || opts.title || 'Group structure' }, [...DIAGRAM_KEYS, 'target']),
    entities: [...ents.values()].map((e) => pick(e, ['id', 'name', 'short', 'jurisdiction', 'number', 'status', 'tags', 'kind', 'external', 'footnotes', 'other_holders', 'wide'])),
    holdings: holdings.map((h) => pick(h, ['parent', 'child', 'pct', 'voting_pct', 'style', 'label'])),
  };
  for (const [key, map, what] of [['groups', groups, 'group'], ['overlays', overlays, 'perimeter']]) {
    const used = [...map.values()].filter((x) => x.members.length);
    if (used.length) model[key] = used.map((x) => pick(x, ['id', 'label', 'members', 'style']));
    for (const x of map.values()) if (!x.members.length) add('register-empty-group', 'warn', x.id, `The ${what} ${quote(x.label)} has no companies in it and was left out.`);
  }
  if (footnotes.size) model.footnotes = [...footnotes].sort((a, b) => a[0] - b[0]).map(([id, text]) => ({ id, text }));
  return { model, findings };
}

/** Which column of a pasted table each part of the chart is read from, and where its rows start. */
export function columnsOf(source) {
  const rows = parseDelimited(String(source), ','), found = findHeader(rows);
  if (!found?.names) return null;
  return { from: found.end + 1, columns: Object.fromEntries(Object.entries(found.at).map(([field, x]) => [field, x.c])) };
}

/** Import delimited text: CSV, semicolon-separated, or cells pasted from a spreadsheet. */
export function importRegister(source, opts = {}) {
  const text = String(source).replace(/^\uFEFF/, '').replace(/^sep=.\r?\n/i, '');
  const delimiter = opts.delimiter ?? sniffDelimiter(text);
  return importRows(parseDelimited(text, delimiter), { ...opts, delimiter });
}

export const toYAML = (model) => YAML.stringify(model, { lineWidth: 0, defaultStringType: 'QUOTE_DOUBLE', defaultKeyType: 'PLAIN' });
