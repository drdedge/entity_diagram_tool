// The parts of the slide that are not the chart: title, date, legend, footnotes, source.
// They take the room they need and the chart gets what is left.
import { measure, wrap, clip } from '../metrics.mjs';
import { resolveNodeStyle, outlineLooks } from '../theme.mjs';
import { SHAPE_NAME } from '../shapes.mjs';
import { linkStyle } from './links.mjs';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function formatDate(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d));
  return m && MONTHS[m[2] - 1] ? `${Number(m[3])} ${MONTHS[m[2] - 1]} ${m[1]}` : String(d);
}

const ROLE = { borrower: 'Borrower', issuer: 'Issuer', guarantor: 'Guarantor', non_guarantor: 'Non-Guarantor', external: 'Third party', jv: 'Joint venture' };

function legendItems(raw, entities, theme, key) {
  const out = [], seen = new Set();
  const add = (label, swatch, dash, shape) => {
    const look = `${swatch.fill}|${swatch.stroke}|${dash}|${shape}`;
    // Two entries that look the same tell the reader nothing.
    if (!seen.has(look)) { seen.add(look); out.push({ label, swatch, dash, ...(shape && { shape }) }); }
  };
  const styles = entities.map((e) => resolveNodeStyle(e, theme)).sort((a, b) => (a.role < b.role ? -1 : a.role > b.role ? 1 : 0));
  if (key) for (const i of key) add(i.label, i.swatch, i.dash);
  else {
    for (const s of styles) if (!s.shape || ROLE[s.role]) add(ROLE[s.role] ?? 'Group company', { fill: s.fill, stroke: s.stroke }, s.dash);
    for (const kind of Object.keys(SHAPE_NAME)) if (styles.some((s) => s.shape === kind)) add(SHAPE_NAME[kind], { fill: theme.colour.role.default, stroke: theme.colour.role_stroke.default }, 'none', kind);
  }
  for (const type of ['loan', 'security', 'guarantee', 'other']) {
    const st = linkStyle(type);
    if (raw.links?.some((l) => l.type === type)) add(st.name, { fill: 'none', stroke: st.stroke }, st.dash, 'line');
  }
  const looks = outlineLooks(raw, theme);
  (raw.overlays || []).forEach((o, i) => add(o.label, { fill: 'none', stroke: looks[i].stroke }, looks[i].dash));
  return out;
}

/** Returns { furniture, region }: `region` is where the chart may go. `key` replaces the
 * role entries of the legend, for a chart whose colours mean something else. */
export function layFurniture(raw, entities, theme, given, key) {
  const fs = theme.type.furniture_size, margin = theme.furniture.margin;
  const k = theme.furniture.scale ?? 1; // larger sheets have larger titles and keys
  const W = theme.slide.width, H = theme.slide.height, x = margin * 2;
  const d = raw.diagram || {};
  const region = { ...given };
  const shrinkTop = (y) => { if (y > region.y) { region.h -= y - region.y; region.y = y; } };
  const shrinkBottom = (y) => { if (y < region.y + region.h) region.h = y - region.y; };

  let as_at;
  if (d.as_at) {
    const text = `As at ${formatDate(d.as_at)}`, w = Math.max(160, measure(text, fs) + 2);
    as_at = { text, x: W - x - w, y: 30 * k, w, h: fs * 1.5, font_size: fs, colour: theme.colour.ink_soft, align: 'right' };
  }
  const titleW = W - 2 * x - (as_at ? measure(as_at.text, fs) + 16 : 0);
  const text = String(d.title ?? '');
  let size = theme.type.title_size;
  while (size > theme.type.title_size * 0.78 && measure(text, size, true) > titleW) size -= 1;
  // Two lines at full size read better than a full line of small type and a word below it.
  if (measure(text, size, true) > titleW) size = theme.type.title_size;
  let lines = wrap(text, titleW, size, true);
  while (lines.length > 2 && size > 12) { size -= 1; lines = wrap(text, titleW, size, true); }
  if (lines.length > 3) lines = [...lines.slice(0, 2), clip(lines.slice(2).join(' '), titleW, size, true)];
  const title = { text, x, y: 24 * k, w: titleW, h: Math.max(1.4, lines.length * 1.2) * size, font_size: size, colour: theme.colour.ink, align: 'left', ...(lines.length > 1 ? { lines, line_height: size * 1.2 } : {}) };
  shrinkTop(title.y + title.h + 8);

  const small = fs - 0.5, step = small * 1.35;
  let floor = H - margin, source, footnotes;
  const below = [d.effective_of && `Effective: the share ${d.effective_of} holds through every route.`, d.source && `Source: ${d.source}`].filter(Boolean).join(' ');
  if (below) {
    const said = wrap(below, W - 2 * x, small), h = Math.max(1.4, said.length * 1.35) * small;
    source = { text: below, x, y: floor - h, w: W - 2 * x, h, font_size: small, colour: theme.colour.ink_soft, align: 'left', ...(said.length > 1 ? { lines: said, line_height: step } : {}) };
    floor = source.y;
  }
  if ((raw.footnotes || []).length) {
    const items = raw.footnotes.map((f) => { const t = `${f.id}. ${f.text}`, said = wrap(t, W - 2 * x, small); return { id: f.id, text: t, ...(said.length > 1 ? { lines: said } : {}) }; });
    const h = items.reduce((a, i) => a + (i.lines?.length ?? 1), 0) * step;
    footnotes = { x, y: floor - h - 2, w: W - 2 * x, h, line_height: step, font_size: small, colour: theme.colour.ink_soft, items };
    floor = footnotes.y;
  }
  shrinkBottom(floor - 6);

  let legend;
  const items = legendItems(raw, entities, theme, key);
  if (items.length >= (theme.furniture.legend_min_styles || 2)) {
    const rowH = fs * 2.1, right = region.x + region.w;
    const rows = [[]];
    let used = 0;
    for (const i of items) {
      i.label = clip(i.label, region.w - 20 * k, fs);
      i.tw = measure(i.label, fs);
      const w = i.tw + 28 * k;
      if (used + w - 14 * k > region.w && rows[rows.length - 1].length) { rows.push([]); used = 0; }
      rows[rows.length - 1].push(i); used += w;
    }
    const h = rowH * rows.length, top = region.y + region.h - h;
    let left = right;
    rows.forEach((row, j) => {
      let cx = right - row.reduce((a, i) => a + 28 * k + i.tw, -14 * k);
      const mid = top + rowH * (j + 0.5);
      left = Math.min(left, cx);
      for (const i of row) {
        i.swatch_box = { x: cx, y: mid - fs * 0.5, w: 10 * k, h: fs * 0.95 };
        i.text_box = { x: cx + 14 * k, y: mid - fs * 0.65, w: i.tw, h: fs * 1.3 };
        cx += 28 * k + i.tw;
      }
    });
    legend = { x: left, y: top, w: right - left, h, font_size: fs, items };
    shrinkBottom(top - 6);
  }
  return { furniture: { title, as_at, footnotes, source, legend }, region };
}
