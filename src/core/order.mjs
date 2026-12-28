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
    for (let even = 2; even <= Math.min(cap, n - 1); even += 2) {
      const last = n - (rows - 1) * even;
      if (last < 1 || last > cap) continue;
      const key = Math.max(even, last) * 1e4 + Math.abs(even - last) * 100 - even;
      if (!best || key < best.key) best = { key, sizes: [...Array(rows - 1).fill(even), last] };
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
