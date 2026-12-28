// What a chart holds, counted: for the list of charts and for the panel beside an open one.
import { ROLES, roleOf, countryName } from './words.mjs';

/** Members by a property, most first: [[value, [ids]], …]. Those without one are left out. */
function by(list, of) {
  const found = new Map();
  for (const e of list) { const k = of(e); if (k) (found.get(k) ?? found.set(k, []).get(k)).push(e.id); }
  return [...found].sort((a, b) => b[1].length - a[1].length || String(a[0]).localeCompare(b[0]));
}
/** How many companies there are on the longest way down from the top. */
function levels({ entities, holdings = [] }) {
  const below = new Map(), depth = new Map();
  for (const x of holdings) (below.get(x.parent) ?? below.set(x.parent, []).get(x.parent)).push(x.child);
  const deep = (id, way) => {
    if (depth.has(id)) return depth.get(id);
    if (way.has(id)) return 0; // owned in a circle, which the checks report
    way.add(id);
    const n = 1 + Math.max(0, ...(below.get(id) ?? []).map((c) => deep(c, way)));
    way.delete(id); depth.set(id, n);
    return n;
  };
  return Math.max(0, ...entities.map((e) => deep(e.id, new Set())));
}
export function factsOf(model) {
  const all = model.entities, order = ROLES.map(([v]) => v), roles = by(all, roleOf).sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
  const count = (...names) => roles.filter(([r]) => names.includes(r)).reduce((n, [, ids]) => n + ids.length, 0);
  return { companies: all.length, levels: levels(model), roles, countries: by(all, (e) => e.jurisdiction), borrowers: count('Borrower', 'Issuer'), guarantors: count('Guarantor') };
}
/** "GB 4, NL 3" in full, for a tooltip. */
export const countryList = (countries) => countries.map(([c, ids]) => `${countryName(c)} ${ids.length}`).join(', ');
