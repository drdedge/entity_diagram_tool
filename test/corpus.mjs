// Realistic group structures, generated from a fixed seed so that every run sees the
// same ones: operating trees, joint ventures, co-investors, level-skipping stakes, and
// the containers, outlines, brackets, notes and dividers people draw round them.
export function random(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6D2B79F5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const STEM = ['Alder', 'Birch', 'Cedar', 'Heron', 'Kestrel', 'Lomond', 'Osprey', 'Quarry', 'Rowan', 'Tarn'];
const WORK = ['Holdings', 'Finance', 'Services', 'Logistics', 'Property', 'Trading', 'Energy', 'Infrastructure', 'Water', 'Operations'];
const FORM = [['Limited', 'GB'], ['GmbH', 'DE'], ['S.à r.l.', 'LU'], ['B.V.', 'NL'], ['SAS', 'FR'], ['S.p.A.', 'IT'], ['sp. z o.o.', 'PL'], ['LLC', 'US']];

export function structure(seed) {
  const rnd = random(seed), pick = (n) => Math.floor(rnd() * n), chance = (p) => rnd() < p, one = (l) => l[pick(l.length)];
  const entities = [], holdings = [], up = new Map(), down = new Map(), depth = new Map();
  const company = (id, extra = {}) => {
    const [form, jurisdiction] = one(FORM);
    entities.push({ id, name: `${one(STEM)} ${one(WORK)} ${chance(0.4) ? `${1 + pick(9)} ` : ''}${form}`, jurisdiction, ...extra });
    up.set(id, []); down.set(id, []);
  };
  const own = (parent, child, pct, more = {}) => { holdings.push({ parent, child, pct, ...more }); up.get(child).push(parent); down.get(parent).push(child); };
  const n = 4 + pick(20), chain = 1 + pick(3);
  company('e0'); depth.set('e0', 0);
  for (let i = 1; i < n; i++) {
    const id = `e${i}`;
    company(id);
    // A holding chain at the top, then a few owners with most of the subsidiaries.
    const pool = i <= chain ? [`e${i - 1}`] : [...depth].filter(([, d]) => d >= chain - 1 && d < chain + 3).map(([k]) => k).slice(0, 1 + pick(6));
    const p = pool.length ? one(pool) : 'e0';
    own(p, id, chance(0.75) ? 100 : one([51, 60, 75, 80, 99.9]));
    depth.set(id, depth.get(p) + 1);
  }
  const all = [...depth.keys()], under = (id) => { const out = [], q = [id]; while (q.length) { const c = q.pop(); if (!out.includes(c)) { out.push(c); q.push(...down.get(c)); } } return out; };
  const leaves = () => all.filter((id) => !down.get(id).length);
  // A joint venture with an outside partner, a minority owner at the top, a stake that skips a level.
  if (chance(0.45)) {
    const j = one(leaves()), h = holdings.find((x) => x.child === j);
    if (h && h.parent !== 'e0') { h.pct = 50; company('jvp', { external: true }); own('jvp', j, 50, chance(0.5) ? { style: 'dashed' } : {}); }
  }
  if (chance(0.4) && n > 4) { holdings[0].pct = 90; company('mgmt'); own('mgmt', 'e1', 10); }
  if (chance(0.2)) {
    const c = one(all.filter((id) => depth.get(id) >= 3)), h = c && holdings.find((x) => x.child === c);
    if (h && !up.get(c).includes('e0')) { h.pct = 90; own('e0', c, 10); }
  }
  const m = { diagram: { title: `Generated group ${seed}`, as_at: '2026-06-30', theme: 'house-default@1.0' }, entities, holdings };
  if (chance(0.3)) m.diagram.label_policy = one(['show', 'suppress-100']);
  if (chance(0.15)) m.diagram.pct_position = 'box';
  const inner = all.filter((id) => depth.get(id) >= 1 && down.get(id).length > 1);
  if (chance(0.45) && inner.length) {
    const top = one(inner.slice(0, 3)), members = under(top).filter((id) => !id.startsWith('jv'));
    m.groups = [{ id: 'rg', label: 'Restricted Group', members }];
    const sub = inner.filter((id) => id !== top && members.includes(id));
    // An unrestricted branch, left out of the container it would otherwise sit in.
    const out = members.filter((id) => id !== top && depth.get(id) > depth.get(top));
    if (chance(0.3) && out.length > 2) { const gone = under(one(out)); if (gone.length < members.length - 1) m.groups[0].members = members.filter((id) => !gone.includes(id)); }
    else if (chance(0.35) && sub.length) m.groups.push({ id: 'silo', label: one(['European Silo', 'Property', 'UK Operating Group']), parent: 'rg', members: under(one(sub)) });
  }
  if (chance(0.45)) {
    const start = one(all.slice(0, Math.min(5, all.length))), members = [start];
    for (const id of under(start)) if (id !== start && up.get(id).some((p) => members.includes(p)) && chance(0.65)) members.push(id);
    if (members.length > 1) m.overlays = [{ id: 'og', label: 'Guarantor Group', members, style: 'dashed-accent' }];
    if (m.overlays && chance(0.2)) m.overlays.push({ id: 'sec', label: 'Security Perimeter', members: under(one(inner.length ? inner : ['e0'])), style: 'dashed-green' });
  }
  for (const id of all) { const e = entities.find((x) => x.id === id); if (m.overlays?.[0].members.includes(id)) e.tags = [id === m.overlays[0].members[0] ? 'Borrower' : 'Guarantor']; }
  if (chance(0.2)) {
    const p = one(inner.length ? inner : ['e0']), kids = down.get(p).filter((k) => !down.get(k).length && up.get(k).length === 1);
    if (kids.length > 1) m.groups = [...(m.groups || []), { id: 'br', label: one(['Dormant companies', 'Non-guarantor subsidiaries', 'Held for sale']), device: 'brace', side: chance(0.7) ? 'right' : 'left', members: kids.slice(-(1 + pick(kids.length))) }];
  }
  if (chance(0.3)) m.callouts = Array.from({ length: 1 + pick(3) }, () => ({ target: one(all), text: one(['Sale agreed, completing in Q3', 'Borrower under the term loan', 'Dormant', 'Share pledge granted to the security agent']) })).filter((c, i, l) => l.findIndex((o) => o.target === c.target) === i);
  if (chance(0.3)) { m.footnotes = [{ id: 1, text: 'Borrower under the senior facilities.' }, { id: 2, text: 'Unrestricted subsidiary.' }]; entities[1].footnotes = [1]; entities[entities.length - 1].footnotes = [2]; }
  return m;
}

/** A large group of `n` companies in up to eight tiers: holding companies, divisions,
 * regions and operating companies, with some minority interests. */
export function group(n, seed = 1) {
  const rnd = random(seed), pick = (k) => Math.floor(rnd() * k), one = (l) => l[pick(l.length)];
  const REGION = ['Europe', 'Americas', 'Asia', 'Africa', 'UK', 'Nordics'], TRADE = ['Trading', 'Operations', 'Holdings', 'Leasing', 'Services', 'Projects', 'Supply', 'Assets'];
  const entities = [], holdings = [];
  const add = (parent, name, pct = 100) => {
    const [form, jurisdiction] = one(FORM), id = `c${entities.length}`;
    entities.push({ id, name: `${name} ${form}`, jurisdiction });
    if (parent) holdings.push({ parent, child: id, pct });
    return id;
  };
  const top = add(add(add(null, 'Atlas Group Holdings'), 'Atlas Midco'), 'Atlas Finance');
  const open = WORK.slice(1, 1 + Math.min(8, Math.max(2, Math.ceil(n / 40)))).map((d) => ({ id: add(top, `Atlas ${d}`), name: d, tier: 1 }));
  while (entities.length < n) {
    const { id, name, tier } = open.shift(), kids = Math.min(n - entities.length, tier === 1 ? 3 + pick(4) : 2 + pick(7));
    for (let i = 0; i < kids; i++) {
      const called = tier === 1 ? `${name} ${REGION[i % 6]}` : `${name.split(' ').slice(0, 2).join(' ')} ${one(TRADE)} ${1 + pick(99)}`;
      const child = add(id, called, rnd() < 0.85 ? 100 : one([51, 60, 75, 80]));
      if (tier < 7 && (rnd() < 0.45 || open.length < 3)) open.push({ id: child, name: called, tier: tier + 1 });
    }
  }
  return { diagram: { title: `Atlas group, ${n} companies`, as_at: '2026-06-30' }, entities, holdings };
}
