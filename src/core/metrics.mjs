// Deterministic font metrics + text fitting (FR-9, FR-10, R4).
// Widths are the standard Adobe AFM advance widths for Helvetica / Helvetica-Bold
// in 1/1000 em. Arial is metric-compatible with Helvetica, and LibreOffice
// substitutes Liberation Sans (also metric-compatible), so the SVG master, the
// PPTX text frames and the headless render all agree on measurement.
// No font files are read at runtime (NFR-1: no network, no I/O surprises).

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

/** Advance width of `s` in points at `size` pt. */
export function measure(s, size, bold = false) {
  const T = bold ? B : R;
  let u = 0;
  for (const ch of s) {
    const key = T[ch] !== undefined ? ch : (FOLD[ch] !== undefined ? FOLD[ch] : null);
    u += key === null ? (bold ? 611 : 556) : T[key];
  }
  return (u * size) / 1000;
}

/** Cap height / ascent-descent box used for vertical fitting. */
export const LINE_ASCENT = 0.905;
export const LINE_DESCENT = 0.212;

const SUFFIXES = new Set([
  'Ltd', 'Ltd.', 'Limited', 'plc', 'PLC', 'LLC', 'L.L.C.', 'Inc', 'Inc.', 'Corp', 'Corp.',
  'GmbH', 'AG', 'KG', 'mbH', 'B.V.', 'BV', 'N.V.', 'NV', 'BVBA', 'ApS', 'A/S', 'AB', 'AS',
  'Oy', 'Oyj', 'SA', 'S.A.', 'S.A.S.', 'SAS', 'SARL', 'S.à', 'r.l.', 'S.r.l.', 'S.p.A.',
  'SpA', 'SCSp', 'S.C.A.', 'S.L.U.', 'S.L.', 'Lda', 'Kft.', 'S.R.L.', 'sp.', 'z', 'o.o.',
  'Pty', 'Pte.', 'Pte', 'Sdn.', 'Bhd.', 'K.K.', 'A.Ş.', 'A.E.', 'PT', 'ULC', 'DAC', 'LP',
  'Unipessoal', 'Co.,', 'Co.', 'Company', 'S.', 'de', 'R.L.', 'Ltda.', 'S.A.C.', 'AŞ',
]);

/** R4.4 widow rule: a final line must not be only a legal suffix or a ≤3-char word. */
export function isWidow(line) {
  const toks = line.trim().split(/\s+/).filter(Boolean);
  if (toks.length === 0) return true;
  if (toks.length > 2) return false;
  if (toks.every((t) => SUFFIXES.has(t))) return true;
  if (toks.length === 1 && toks[0].length <= 3) return true;
  return false;
}

/**
 * Greedy word-boundary wrap. Never splits a token (R4.2).
 * Returns null when any single token cannot fit the available width.
 */
export function wrap(text, maxW, size, bold = false) {
  const toks = String(text).split(/\s+/).filter(Boolean);
  if (!toks.length) return [];
  for (const t of toks) if (measure(t, size, bold) > maxW) return null;
  const lines = [];
  let cur = toks[0];
  for (let i = 1; i < toks.length; i++) {
    const cand = cur + ' ' + toks[i];
    if (measure(cand, size, bold) <= maxW) cur = cand;
    else { lines.push(cur); cur = toks[i]; }
  }
  lines.push(cur);
  return lines;
}

/**
 * Pull a word down from the penultimate line to cure a widow, if that keeps
 * both lines inside maxW. Returns a new array or null when it cannot be cured.
 */
export function cureWidow(lines, maxW, size, bold = false) {
  if (lines.length < 2 || !isWidow(lines[lines.length - 1])) return lines;
  const out = lines.slice();
  const i = out.length - 2;
  const prev = out[i].split(' ');
  if (prev.length < 2) return null;
  const moved = prev.pop();
  const newPrev = prev.join(' ');
  const newLast = moved + ' ' + out[i + 1];
  if (measure(newLast, size, bold) > maxW) return null;
  if (isWidow(newLast)) return null;
  out[i] = newPrev;
  out[i + 1] = newLast;
  return out;
}

/**
 * FR-10 shrink-to-fit then short-name fallback.
 * Returns { lines, size, usedShort, ok } — never a silently truncated string.
 */
export function fitText(full, short, box, theme) {
  const { w, h } = box;
  const t = theme.type;
  const maxW = w - 2 * theme.box.padding_x;
  const jurisH = box.hasJurisdiction ? t.jurisdiction_size * t.line_height : 0;
  const maxH = h - 2 * theme.box.padding_y - jurisH;

  const sizes = [];
  for (let s = t.name_size_max; s >= t.name_size_min - 1e-9; s -= 0.5) sizes.push(Math.round(s * 100) / 100);

  for (const candidate of [full, short].filter(Boolean)) {
    for (const size of sizes) {
      let lines = wrap(candidate, maxW, size);
      if (!lines) continue;
      const cured = cureWidow(lines, maxW, size);
      if (cured === null) continue;
      lines = cured;
      const textH = lines.length * size * t.line_height;
      if (textH <= maxH + 1e-9) {
        return { lines, size, usedShort: candidate !== full, ok: true, fullName: full };
      }
    }
  }
  return { lines: wrap(short || full, maxW, t.name_size_min) || [String(short || full)], size: t.name_size_min, usedShort: !!short, ok: false, fullName: full };
}

export const __suffixes = SUFFIXES;
