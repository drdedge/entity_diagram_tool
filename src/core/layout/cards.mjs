// Cards: one width and one name size for the whole chart, so it reads as a set. Only a
// name that does not fit at that size is set smaller, and nothing is allowed to spill.
import { clip, measure, wrap, wrapWhole, wholeLines } from '../metrics.mjs';
import { resolveBadges } from '../theme.mjs';
import { shapeInset } from '../shapes.mjs';

export const STATUS = { dormant: 'Dormant', proposed: 'Proposed', 'in-liquidation': 'In liquidation', 'in-administration': 'In administration', dissolved: 'Dissolved' };

const up4 = (v) => Math.ceil(v / 4 - 1e-9) * 4;

/**
 * `tight` trades air inside the card for legibility: shorter cards and larger small
 * print, for charts that have to be scaled down to fit. `extra` gives a company more lines
 * of small print, and `least` a smaller box than the theme's for charts in columns.
 */
export function buildCards(entities, theme, base, tight, { extra, least: floor } = {}) {
  const T = theme.type, B = theme.box;
  const small = tight ? T.jurisdiction_size + 1.25 : T.jurisdiction_size;
  const padY = tight ? Math.max(3, B.padding_y - 1.5) : B.padding_y;
  const least = floor ?? (tight ? Math.min(36, B.height) : B.height);
  const items = entities.map((e) => {
    const badges = resolveBadges(e);
    const w = e.wide ? B.width_wide : base, side = shapeInset(e.kind, w);
    const parts = [e.jurisdiction, ...badges, STATUS[e.status]].filter(Boolean), more = extra?.get(e.id) ?? [];
    const fit = w - 6 - 2 * side;
    // Country, role and status go on one line, or on two when they do not fit.
    const first = parts.join(' \u00b7 ');
    const notes = [...(parts.length > 1 && measure(first, small) > fit ? [clip(parts.slice(0, -1).join(' \u00b7 '), fit, small), clip(parts.at(-1), fit, small)] : first ? [clip(first, fit, small)] : []),
      ...more.flatMap((t) => wrap(t, fit, small))];
    return { e, badges, notes, w, room: w - 2 * B.padding_x - 2 * side - ((e.footnotes || []).length ? 5 : 0), noteH: notes.length * small * T.line_height, most: B.height_max + Math.max(0, notes.length - 1) * small * T.line_height };
  });
  const fits = (it, text, size, maxLines) => {
    const n = wholeLines(text, it.room, size);
    return n <= maxLines && n * size * T.line_height + it.noteH + 2 * padY <= it.most + 0.01;
  };
  const linesAt = (it, text, size, maxLines = 9) => (fits(it, text, size, maxLines) ? wrapWhole(text, it.room, size) : null);
  const sizes = [];
  for (let s = T.name_size_max; s >= T.name_size_min - 1e-9; s -= 0.5) sizes.push(s);
  const lineCap = tight ? 3 : 2;
  const at = (it, s) => fits(it, it.e.name, s, lineCap) || (it.e.short && fits(it, it.e.short, s, lineCap));
  const need = Math.ceil(items.length * 0.9);
  const common = sizes.find((s) => { let n = 0; for (const it of items) if (at(it, s)) n++; return n >= need; }) ?? T.name_size_min;

  const cards = new Map(), clipped = [];
  for (const it of items) {
    const { e } = it;
    let lines = null, size = common, short = false;
    // A slightly smaller size beats a third line, and a third line beats an abbreviation.
    for (const s of sizes.filter((v) => v <= common && v >= common - 1)) { lines = linesAt(it, e.name, s, lineCap); if (lines) { size = s; break; } }
    if (!lines) for (const s of sizes.filter((v) => v <= common)) { lines = linesAt(it, e.name, s); if (lines) { size = s; break; } }
    if (!lines && e.short) for (const s of sizes.filter((v) => v <= common)) { lines = linesAt(it, e.short, s); if (lines) { size = s; short = true; break; } }
    if (!lines) {
      size = T.name_size_min;
      lines = wrap(e.name, it.room, size);
      const room = Math.floor((it.most + 24 - it.noteH - 2 * padY) / (size * T.line_height));
      if (lines.length > room) { lines = [...lines.slice(0, room - 1), clip(lines.slice(room - 1).join(' '), it.room, size)]; clipped.push(e); }
    }
    const textH = lines.length * size * T.line_height + it.noteH;
    cards.set(e.id, { id: e.id, entity: e, w: it.w, h: Math.max(least, up4(textH + 2 * padY)), lines, size, short, notes: it.notes, small, textH, badges: it.badges });
  }
  const deep = [...cards.values()].filter((c) => c.lines.length > 2).length / Math.max(1, cards.size);
  return { cards, clipped, deep, name: Math.min(...[...cards.values()].map((c) => c.size)), common, small, label: tight ? T.label_size + 1 : T.label_size };
}
