// Moving from one drawing to the next. Both ends come from the engine; this only fills
// in the frames between them, matching parts by their identity.
const idOf = (x) => (x && typeof x === 'object' ? x.id ?? x.child ?? x.label : undefined);
const KEEP = new Set(['manifest', 'diagnostics', 'canvas', 'text_colour', 'legend']);

export function between(a, b, t) {
  if (typeof b === 'number') return typeof a === 'number' ? a + (b - a) * t : b;
  if (!b || typeof b !== 'object' || !a || typeof a !== 'object') return b;
  if (Array.isArray(b)) {
    if (!Array.isArray(a)) return b;
    if (b.length && idOf(b[0]) !== undefined) {
      const from = new Map(a.map((x) => [idOf(x), x]));
      return b.map((x) => (from.has(idOf(x)) ? between(from.get(idOf(x)), x, t) : x));
    }
    return a.length === b.length ? b.map((x, i) => between(a[i], x, t)) : b;
  }
  const out = {};
  for (const k of Object.keys(b)) out[k] = KEEP.has(k) ? b[k] : between(a[k], b[k], t);
  if (b.canvas && a.canvas) out.canvas = { ...b.canvas, transform: between(a.canvas.transform, b.canvas.transform, t) };
  return out;
}
export const ease = (t) => 1 - (1 - t) ** 3;
