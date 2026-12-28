// Left-to-right order of siblings. The order in the model is the author's intent, so it
// is kept, except that companies sharing a container or a perimeter are brought
// together: a boundary can only be drawn cleanly round neighbours.

/**
 * `keysOf(item)` lists the item's memberships from outermost to innermost. Items with a
 * key in common move up to the first of them; the rest stay where they are.
 */
export function gather(items, keysOf, depth = 0) {
  const slots = [], bucket = new Map();
  for (const item of items) {
    const key = keysOf(item)[depth];
    if (key === undefined) { slots.push([item]); continue; }
    if (!bucket.has(key)) { bucket.set(key, { list: [] }); slots.push(bucket.get(key)); }
    bucket.get(key).list.push(item);
  }
  return slots.flatMap((s) => (Array.isArray(s) ? s : gather(s.list, keysOf, depth + 1)));
}

/**
 * Split n boxes under one owner into rows. The owner's line runs down the middle of the
 * block, so every row it passes needs an even number of boxes; the last row takes the
 * remainder. Returns `rowCount` rows or fewer, or more when `maxPer` demands it.
 */
export function wrapRows(list, rowCount, maxPer) {
  const n = list.length;
  const cap = Math.max(1, Math.min(maxPer || n, n));
  const cut = (sizes) => { let i = 0; return sizes.map((s) => list.slice(i, i += s)); };
  const bestFor = (rows) => {
    let best = null;
    for (let last = 1; last <= cap; last++) {
      const pairs = (n - last) / 2, base = Math.floor(pairs / (rows - 1)), extra = pairs - base * (rows - 1);
      if (!Number.isInteger(pairs) || base < 1) continue;
      // As level as even numbers allow, wider rows first.
      const sizes = [...Array(rows - 1).fill(0).map((_, i) => 2 * (base + (i < extra ? 1 : 0))), last];
      const most = Math.max(...sizes), grows = Math.max(0, last - sizes[rows - 2]);
      if (most > cap) continue;
      const key = most * 1e4 + (most - Math.min(...sizes)) * 100 + grows * 150;
      if (!best || key < best.key) best = { key, sizes };
    }
    return best;
  };
  const wanted = Math.max(1, Math.min(rowCount, n));
  for (let r = wanted; r > 1; r--) { const b = bestFor(r); if (b) return cut(b.sizes); }
  if (maxPer && cap < n && rowCount > 1) {
    for (let r = wanted + 1; r <= Math.ceil(n / 2); r++) { const b = bestFor(r); if (b) return cut(b.sizes); }
  }
  return [list.slice()];
}
