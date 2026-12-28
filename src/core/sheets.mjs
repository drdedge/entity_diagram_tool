// The sheets a chart can be drawn for, landscape, in points. Print that can just be read on
// a slide can just be read on a wall chart too, so the least size of a name does not change;
// titles, margins and the key grow with the sheet.
export const SHEETS = {
  slide: { name: 'a slide' },
  a4: { name: 'A4', w: 842, h: 595, scale: 1 },
  a3: { name: 'A3', w: 1191, h: 842, scale: 1.3 },
  a2: { name: 'A2', w: 1684, h: 1191, scale: 1.7 },
  a1: { name: 'A1', w: 2384, h: 1684, scale: 2.2 },
  a0: { name: 'A0', w: 3370, h: 2384, scale: 2.8 },
};
export const sheetName = (sheet) => SHEETS[sheet ?? 'slide'].name;

/** A theme with its slide replaced by a sheet of paper. */
export function onSheet(theme, sheet) {
  const s = SHEETS[sheet ?? 'slide'];
  if (!s.w) return theme;
  const k = s.scale, edge = 28 * k;
  return { ...theme,
    slide: { ...theme.slide, width: s.w, height: s.h, region: { x: edge, y: 56 * k, w: s.w - 2 * edge, h: s.h - 56 * k - 24 * k } },
    type: { ...theme.type, title_size: theme.type.title_size * k, furniture_size: theme.type.furniture_size * k },
    furniture: { ...theme.furniture, margin: theme.furniture.margin * k, scale: k } };
}
