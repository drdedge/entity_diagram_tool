// Deterministic font metrics and text fitting.
// Widths are the standard Adobe AFM advance widths for Helvetica / Helvetica-Bold
// in 1/1000 em. Arial is metric-compatible with Helvetica, and LibreOffice
// substitutes Liberation Sans (also metric-compatible), so the SVG master, the
// PPTX text frames and the headless render all agree on measurement.
// No font files are read at runtime.

const R = {
  ' ': 278, '!': 278, '"': 355, '#': 556, $: 556, '%': 889, '&': 667, "'": 191,
  '(': 333, ')': 333, '*': 389, '+': 584, ',': 278, '-': 333, '.': 278, '/': 278,
  0: 556, 1: 556, 2: 556, 3: 556, 4: 556, 5: 556, 6: 556, 7: 556, 8: 556, 9: 556,
  ':': 278, ';': 278, '<': 584, '=': 584, '>': 584, '?': 556, '@': 1015,
  A: 667, B: 667, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278, J: 500,
  K: 667, L: 556, M: 833, N: 722, O: 778, P: 667, Q: 778, R: 722, S: 667, T: 611,
  U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611,
  '[': 278, '\\': 278, ']': 278, '^': 469, _: 556, '`': 333,
  a: 556, b: 556, c: 500, d: 556, e: 556, f: 278, g: 556, h: 556, i: 222, j: 222,
  k: 500, l: 222, m: 833, n: 556, o: 556, p: 556, q: 556, r: 333, s: 500, t: 278,
  u: 556, v: 500, w: 722, x: 500, y: 500, z: 500,
  '{': 334, '|': 260, '}': 334, '~': 584,
  ' ': 278, '’': 222, '‘': 222, '“': 333, '”': 333,
  '–': 556, '—': 1000, '…': 1000, '°': 400, '·': 278,
  '€': 556, '£': 556, '§': 556, '©': 737, '®': 737,
};
const B = {
  ' ': 278, '!': 333, '"': 474, '#': 556, $: 556, '%': 889, '&': 722, "'": 238,
  '(': 333, ')': 333, '*': 389, '+': 584, ',': 278, '-': 333, '.': 278, '/': 278,
  0: 556, 1: 556, 2: 556, 3: 556, 4: 556, 5: 556, 6: 556, 7: 556, 8: 556, 9: 556,
  ':': 333, ';': 333, '<': 584, '=': 584, '>': 584, '?': 611, '@': 975,
  A: 722, B: 722, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278, J: 556,
  K: 722, L: 611, M: 833, N: 722, O: 778, P: 667, Q: 778, R: 722, S: 667, T: 611,
  U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611,
  '[': 333, '\\': 278, ']': 333, '^': 584, _: 556, '`': 333,
  a: 556, b: 611, c: 556, d: 611, e: 556, f: 333, g: 611, h: 611, i: 278, j: 278,
  k: 556, l: 278, m: 889, n: 611, o: 611, p: 611, q: 611, r: 389, s: 556, t: 333,
  u: 611, v: 556, w: 778, x: 556, y: 556, z: 500,
  '{': 389, '|': 280, '}': 389, '~': 584,
  ' ': 278, '’': 278, '‘': 278, '“': 500, '”': 500,
  '–': 556, '—': 1000, '…': 1000, '€': 556, '£': 556,
};

// Accented Latin letters fall back to their base letter's advance width.
const FOLD = {
  'à': 'a', 'á': 'a', 'â': 'a', 'ã': 'a', 'ä': 'a', 'å': 'a',
  'è': 'e', 'é': 'e', 'ê': 'e', 'ë': 'e',
  'ì': 'i', 'í': 'i', 'î': 'i', 'ï': 'i',
  'ò': 'o', 'ó': 'o', 'ô': 'o', 'õ': 'o', 'ö': 'o', 'ø': 'o',
  'ù': 'u', 'ú': 'u', 'û': 'u', 'ü': 'u',
  'ý': 'y', 'ÿ': 'y', 'ñ': 'n', 'ç': 'c', 'ş': 's', 'š': 's',
  'ž': 'z', 'č': 'c', 'ř': 'r', 'ě': 'e', 'ů': 'u', 'þ': 'b',
  'ł': 'l', 'ć': 'c', 'ą': 'a', 'ę': 'e', 'ś': 's', 'ż': 'z',
  'ź': 'z', 'ń': 'n', 'À': 'A', 'Á': 'A', 'Ä': 'A', 'Å': 'A',
  'È': 'E', 'É': 'E', 'Ë': 'E', 'Í': 'I', 'Ó': 'O', 'Ö': 'O',
  'Ø': 'O', 'Ú': 'U', 'Ü': 'U', 'Ñ': 'N', 'Ç': 'C', 'Ş': 'S',
  'Š': 'S', 'Ž': 'Z', 'Č': 'C', 'Ł': 'L', 'ß': 'b',
};

// Scripts the tables do not cover. Ideographs, kana, hangul and full-width forms are
// one em wide; combining marks take no room; the rest are close to an average letter.
const WIDE = /[\u1100-\u115F\u2E80-\uA4CF\uA960-\uA97F\uAC00-\uD7FF\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]|[\u{1F000}-\u{3FFFF}]/u;
const MARK = /\p{M}/u;
const LETTER = /\p{Lu}/u;

const cache = [new Map(), new Map()];
function advance(ch, bold) {
  const known = cache[+bold].get(ch);
  if (known !== undefined) return known;
  const T = bold ? B : R;
  const u = T[ch] ?? T[FOLD[ch]] ?? (WIDE.test(ch) || (ch >= '\u2190' && ch <= '\u21FF') ? 1000 : MARK.test(ch) ? 0
    : T[ch.normalize('NFD')[0]] ?? (LETTER.test(ch) ? 740 : bold ? 611 : 580));
  cache[+bold].set(ch, u);
  return u;
}

/** Advance width of `s` in points at `size` pt. */
export function measure(s, size, bold = false) {
  let u = 0;
  for (const ch of String(s)) u += advance(ch, bold);
  return (u * size) / 1000;
}

const SUFFIXES = new Set([
  'Ltd', 'Ltd.', 'Limited', 'plc', 'PLC', 'LLC', 'L.L.C.', 'Inc', 'Inc.', 'Corp', 'Corp.',
  'GmbH', 'AG', 'KG', 'mbH', 'B.V.', 'BV', 'N.V.', 'NV', 'BVBA', 'ApS', 'A/S', 'AB', 'AS',
  'Oy', 'Oyj', 'SA', 'S.A.', 'S.A.S.', 'SAS', 'SARL', 'S.à', 'r.l.', 'S.r.l.', 'S.p.A.',
  'SpA', 'SCSp', 'S.C.A.', 'S.L.U.', 'S.L.', 'Lda', 'Kft.', 'S.R.L.', 'sp.', 'z', 'o.o.',
  'Pty', 'Pte.', 'Pte', 'Sdn.', 'Bhd.', 'K.K.', 'A.Ş.', 'A.E.', 'PT', 'ULC', 'DAC', 'LP',
  'Unipessoal', 'Co.,', 'Co.', 'Company', 'S.', 'de', 'R.L.', 'Ltda.', 'S.A.C.', 'AŞ',
]);

// Legal forms written with a space inside must not be split across two lines.
const GLUED = /\b(S\.?à|sp\. z|S\. de|Pte\.?|Pty\.?|Sdn\.?|Co\.,?|& Co\.?|mbH &|\(No\.|No\.) (?=\S)/giu;

/** A last line holding only a legal suffix or a scrap of a word reads as a mistake. */
export function isWidow(line) {
  if (WIDE.test(line)) return [...line.trim()].length < 2;
  const words = line.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  if (words.length > 2) return false;
  return words.every((w) => SUFFIXES.has(w)) || (words.length === 1 && words[0].length <= 3);
}

/**
 * Text as breakable pieces, measured once at 1000pt so the same pieces can be wrapped
 * at any size and width. A piece is a word, or a single ideograph.
 */
const pieceCache = [new Map(), new Map()];
function pieces(text, bold) {
  const kept = pieceCache[+bold], known = kept.get(text);
  if (known) return known;
  const out = [];
  const add = (t, space) => out.push({ t, space, w: measure(t, 1000, bold) });
  for (const word of String(text).trim().replace(GLUED, '$1\u0000').split(/\s+/).filter(Boolean)) {
    const w = word.replaceAll('\u0000', ' ');
    if (!WIDE.test(w)) { add(w, true); continue; }
    let run = '', first = true;
    const flush = () => { if (run) { add(run, first); first = false; run = ''; } };
    for (const ch of w) {
      if (WIDE.test(ch)) { flush(); add(ch, first); first = false; } else run += ch;
    }
    flush();
  }
  if (kept.size > 2500) kept.clear();
  kept.set(text, out);
  return out;
}
const SPACE = R[' '];

/** Greedy lines at `room` (in 1/1000 em), or null when one piece is wider than that. */
function greedy(ps, room) {
  const lines = [];
  let cur = '', used = 0;
  for (const p of ps) {
    if (p.w > room) return null;
    const need = p.w + (cur && p.space ? SPACE : 0);
    if (cur && used + need > room) { lines.push(cur); cur = p.t; used = p.w; } else {
      cur += (cur && p.space ? ' ' : '') + p.t; used += need;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

/** How many lines greedy() would give, or Infinity where it would give null. */
function countLines(ps, room) {
  let n = 0, used = 0;
  for (const p of ps) {
    if (p.w > room) return Infinity;
    const need = p.w + (n && p.space ? SPACE : 0);
    if (n && used + need > room) { n++; used = p.w; } else { n ||= 1; used += need; }
  }
  return n;
}

/** Break any piece that is wider than the line: after punctuation if it has some, else with a hyphen. */
function split(ps, room, bold) {
  const hyphen = R['-'];
  return ps.flatMap((p) => {
    if (p.w <= room) return [p];
    const out = [];
    let run = '', used = 0, space = p.space;
    const cut = (t) => { out.push({ t, space, w: measure(t, 1000, bold) }); space = false; run = ''; used = 0; };
    const chars = [...p.t];
    chars.forEach((ch, i) => {
      const w = measure(ch, 1000, bold);
      const next = i + 1 < chars.length ? measure(chars[i + 1], 1000, bold) : 0;
      run += ch; used += w;
      if (i === chars.length - 1) cut(run);
      else if (/[_/\-.&]/.test(ch) && used > room * 0.45) cut(run);
      else if (used + next + hyphen > room) cut(/[\p{L}\p{N}]/u.test(ch) ? `${run}-` : run);
    });
    return out;
  });
}

/** Narrowest wrap with the same number of lines, so no line is much longer than the rest. */
function balance(ps, room, lines) {
  let lo = room * 0.5, hi = room;
  for (let i = 0; i < 6; i++) {
    const mid = (lo + hi) / 2;
    if (countLines(ps, mid) === lines.length) hi = mid; else lo = mid;
  }
  const best = hi < room ? greedy(ps, hi) : lines;
  return isWidow(best[best.length - 1]) && !isWidow(lines[lines.length - 1]) ? lines : best;
}

/** Wrap to `maxW`. Words too wide for a line are broken, so nothing ever overflows. */
export function wrap(text, maxW, size, bold = false) {
  const room = (maxW * 1000) / size;
  const ps = pieces(text, bold);
  return greedy(ps, room) ?? greedy(split(ps, room, bold), room) ?? [String(text)];
}

/** Balanced lines when every word fits whole at this size, else null. */
export function wrapWhole(text, maxW, size) {
  const room = (maxW * 1000) / size;
  const ps = pieces(text, false);
  const lines = greedy(ps, room);
  return lines && lines.length > 1 ? balance(ps, room, lines) : lines;
}

/** How many lines wrapWhole gives, or Infinity when a word does not fit whole. */
export const wholeLines = (text, maxW, size) => countLines(pieces(text, false), (maxW * 1000) / size);

/** Shorten to `maxW` with an ellipsis. */
export function clip(text, maxW, size, bold = false) {
  if (measure(text, size, bold) <= maxW) return text;
  const chars = [...text];
  while (chars.length > 1 && measure(`${chars.join('').trimEnd()}…`, size, bold) > maxW) chars.pop();
  return `${chars.join('').trimEnd()}…`;
}
