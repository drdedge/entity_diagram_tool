// Company cards are rectangles. A person, a trust and a branch each have an outline of
// their own, so that nobody has to read the small print to see that they are not companies.
// Each is also one of PowerPoint's own shapes, so that lines there can be glued to it, and
// is flat in the middle of every side, where lines arrive.

/** Room an outline takes from the text on each side of a card `w` wide, in points. */
export const shapeInset = (kind, w) => ({ person: 7, trust: 3, branch: w / 8 }[kind] ?? 0);
/** How far along the top or bottom a line may arrive, as a share of the width. */
export const flatFrom = (kind, { w, h }) => Math.max(0.15, kind === 'person' ? (h / 2 + 2) / w : kind === 'trust' ? (cutOf({ w, h }) + 2) / w : 0);
export const SHAPE_NAME = { person: 'Individual', trust: 'Trust', branch: 'Branch' };
export const cutOf = ({ w, h }) => Math.min(9, w * 0.25, h * 0.3);

/** { points } for an outline of straight lines, { bars } for lines inside a rectangle. A
 * `line` is not a card: it stands for a loan or the like in the key. */
export function outlineOf(kind, { x, y, w, h }) {
  const c = cutOf({ w, h });
  if (kind === 'trust') { // corners scooped out, each a quarter circle in six steps
    const scoop = (cx, cy, from) => Array.from({ length: 7 }, (_, i) => { const t = ((from - i * 15) * Math.PI) / 180; return { x: x + cx + c * Math.cos(t), y: y + cy + c * Math.sin(t) }; });
    return { points: [...scoop(0, 0, 90), ...scoop(w, 0, 180), ...scoop(w, h, 270), ...scoop(0, h, 360)] };
  }
  if (kind === 'branch') return { bars: [x + w / 8, x + w - w / 8] };
  if (kind === 'line') return { points: [{ x, y: y + h / 2 }, { x: x + w, y: y + h / 2 }], open: true };
  return {};
}
