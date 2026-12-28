// The chart as spreadsheet rows, and spreadsheet rows as a change to the chart. One row
// is one company and one of its owners. Pure functions: no page, no network.
import { parsePct, roleFrom, roleOf, COUNTRIES, ROLE_NAMES } from './words.mjs';

export const COLUMNS = ['name', 'country', 'role', 'owner', 'pct'];
export const COLUMN_TITLES = { name: 'Company', country: 'Country', role: 'Role', owner: 'Owned by', pct: '%' };

/** Rows for a model, in the order companies appear. `at` remembers what a row stands for. */
export function rowsOf(model) {
  const names = new Map(model.entities.map((e) => [e.id, e.name]));
  return model.entities.flatMap((e) => {
    const owners = model.holdings.filter((x) => x.child === e.id);
    const base = { name: e.name, country: e.jurisdiction ?? '', role: roleOf(e) };
    return (owners.length ? owners : [null]).map((x, i) => ({ ...base, owner: x ? names.get(x.parent) ?? '' : '', pct: x?.pct === undefined ? '' : String(x.pct),
      at: { id: e.id, owner: x?.parent ?? null, first: i === 0 } }));
  });
}

const key = (s) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/** The patch that turns `before` (rows from rowsOf) into `after` (the same rows, edited,
 * then any new ones). Returns { patch, problems }: cells that make no sense are reported
 * and left as they were. */
export function rowsToPatch(model, before, after) {
  const problems = [], entities = new Map(), upsert = new Map(), remove = new Map();
  const ids = new Set([...model.entities, ...(model.groups ?? []), ...(model.overlays ?? [])].map((x) => x.id));
  const byName = new Map(model.entities.map((e) => [key(e.name), e.id]));
  const pending = (id) => entities.get(id) ?? entities.set(id, { id }).get(id);
  const link = (p, c) => `${p} ${c}`;
  const freshId = () => { let i = 1; while (ids.has(`company-${i}`)) i++; ids.add(`company-${i}`); return `company-${i}`; };
  const create = (name) => { const id = freshId(); byName.set(key(name), id); pending(id).name = name.trim(); return id; };

  // Names first, so an owner can be defined further down than it is used.
  after.forEach((r, i) => {
    const was = before[i];
    if (was && key(r.name) !== key(was.name) && r.name.trim() && byName.get(key(r.name)) === undefined) {
      byName.set(key(r.name), was.at.id);
      pending(was.at.id).name = r.name.trim();
    } else if (was && r.name.trim() && r.name.trim() !== was.name && key(r.name) === key(was.name)) pending(was.at.id).name = r.name.trim();
  });
  const idOf = after.map((r, i) => {
    if (before[i]) {
      if (!r.name.trim()) problems.push(`Row ${i + 1}: a company needs a name.`);
      return before[i].at.id;
    }
    return r.name.trim() ? byName.get(key(r.name)) ?? create(r.name) : null;
  });

  after.forEach((r, i) => {
    const id = idOf[i], was = before[i];
    if (!id) { if (r.owner.trim() || r.pct.trim()) problems.push(`Row ${i + 1}: which company is this?`); return; }
    const old = model.entities.find((e) => e.id === id);
    if (r.country.trim() !== (was ? was.country : '')) pending(id).jurisdiction = countryCode(r.country) || null;
    if (r.role.trim() !== (was ? was.role : '')) {
      const role = r.role.trim() ? roleFrom(r.role) : '';
      if (role === null) problems.push(`Row ${i + 1}: “${r.role.trim()}” is not a role this chart can show.`);
      else { const tags = [...(role ? [role] : []), ...(old?.tags ?? []).filter((t) => !ROLE_NAMES.includes(t))]; pending(id).tags = tags.length ? tags : null; }
    }
    const pct = parsePct(r.pct);
    if (pct === undefined) problems.push(`Row ${i + 1}: “${r.pct.trim()}” is not a percentage.`);
    const ownerSame = was && key(r.owner) === key(was.owner);
    if (ownerSame && r.pct.trim() === was.pct) return;
    if (was?.at.owner && !ownerSame) remove.set(link(was.at.owner, id), { parent: was.at.owner, child: id });
    if (!r.owner.trim()) return;
    const parent = ownerSame ? was.at.owner : byName.get(key(r.owner)) ?? create(r.owner);
    if (parent === id) { problems.push(`Row ${i + 1}: a company cannot own itself.`); remove.delete(link(was?.at.owner, id)); return; }
    const kept = !ownerSame && was?.at.owner ? model.holdings.find((x) => x.parent === was.at.owner && x.child === id) : null;
    upsert.set(link(parent, id), { ...kept, parent, child: id, ...(pct === undefined ? {} : pct === null ? (was && ownerSame ? { pct: null } : {}) : { pct }) });
  });
  for (const k of upsert.keys()) remove.delete(k);
  const patch = {};
  if (entities.size) patch.entities = [...entities.values()];
  if (upsert.size) patch.holdings = [...upsert.values()];
  if (remove.size) patch.remove_holdings = [...remove.values()];
  return { patch, problems };
}

/** "Luxembourg" or "lu" → LU; anything unknown stays as typed. */
export function countryCode(text) {
  const t = String(text ?? '').trim();
  const hit = COUNTRIES.find(([c, n]) => c.toLowerCase() === t.toLowerCase() || n.toLowerCase() === t.toLowerCase());
  return (hit?.[0] ?? (/^uk$/i.test(t) ? 'GB' : t)).slice(0, 24);
}

/* ----------------------------------------------------------- pasted text -- */
/** Cells from what Excel, Sheets or a CSV puts on the clipboard. */
export function parseCells(text) {
  const src = String(text).replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  const d = src.includes('\t') ? '\t' : src.split('\n', 1)[0].includes(';') ? ';' : ',';
  const rows = [[]];
  let cell = '', quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) { if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c; }
    else if (c === '"' && cell === '') quoted = true;
    else if (c === d) { rows.at(-1).push(cell); cell = ''; }
    else if (c === '\n') { rows.at(-1).push(cell); cell = ''; rows.push([]); }
    else cell += c;
  }
  rows.at(-1).push(cell);
  return rows.map((r) => r.map((x) => x.trim())).filter((r) => r.some(Boolean));
}

const HEAD = { name: /^(company|entity|name|subsidiary|legal)/i, owner: /(owned by|parent|owner|shareholder|holder|held by)/i, pct: /(%|percent|pct|stake|share|interest|ownership)/i, country: /(country|juris|domicile|incorporat)/i, role: /(role|tag|classification)/i };
/** Which column holds what, from a heading row if there is one, else from the contents. */
export function readColumns(rows) {
  const head = rows[0] ?? [], map = {};
  head.forEach((c, i) => { for (const k of ['owner', 'country', 'role', 'pct', 'name']) if (map[k] === undefined && HEAD[k].test(c)) { map[k] = i; break; } });
  if (map.name !== undefined && (map.owner !== undefined || map.pct !== undefined || Object.keys(map).length > 1)) return { map, heading: true };
  const width = Math.max(0, ...rows.map((r) => r.length));
  const share = (i, test) => { const v = rows.map((r) => r[i]).filter(Boolean); return v.length ? v.filter(test).length / v.length : 0; };
  const out = {};
  for (let i = 0; i < width; i++) {
    if (out.pct === undefined && share(i, (v) => /\d/.test(v) && parsePct(v) !== undefined) > 0.7) out.pct = i;
    else if (out.country === undefined && share(i, (v) => /^[A-Z]{2}$/.test(v) || COUNTRIES.some(([, n]) => n === v)) > 0.7) out.country = i;
    else if (out.role === undefined && share(i, (v) => roleFrom(v) !== null) > 0.7) out.role = i;
    else if (out.name === undefined) out.name = i;
    else if (out.owner === undefined) out.owner = i;
  }
  return { map: out, heading: false };
}
/** Pasted cells as a CSV the importer understands, with headings added when missing. */
export function toRegister(rows) {
  const { map, heading } = readColumns(rows);
  const quote = (v) => (/[",\n]/.test(v ?? '') ? `"${v.replace(/"/g, '""')}"` : v ?? '');
  if (heading) return rows.map((r) => r.map(quote).join(',')).join('\n');
  const cols = COLUMNS.filter((c) => map[c] !== undefined);
  return [cols.map((c) => COLUMN_TITLES[c]), ...rows.map((r) => cols.map((c) => r[map[c]] ?? ''))].map((r) => r.map(quote).join(',')).join('\n');
}

export const EXAMPLE_CSV = `\uFEFF${[
  'Company,Country,Role,Owned by,%', 'Example Credit Fund IV SCSp,LU,Sponsor,,', 'Falcon TopCo S.à r.l.,LU,,Example Credit Fund IV SCSp,90', 'Falcon TopCo S.à r.l.,LU,,Management,10', 'Management,,Management,,',
  'Falcon BidCo Limited,GB,Borrower,Falcon TopCo S.à r.l.,100', 'Falcon Operations (UK) Limited,GB,Guarantor,Falcon BidCo Limited,100', 'Falcon Deutschland GmbH,DE,Guarantor,Falcon BidCo Limited,100', 'Falcon Polska sp. z o.o.,PL,Non-Guarantor,Falcon BidCo Limited,100'].join('\r\n')}\r\n`;
