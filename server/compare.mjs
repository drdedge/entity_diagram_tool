// Saying in words what changed between two versions of a chart.
import { linkStyle } from '../src/core/layout/links.mjs';
import { STATUS } from '../src/core/layout/cards.mjs';
import { SHAPE_NAME } from '../src/core/shapes.mjs';

const regions = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
const country = (c) => { try { return regions.of(c) ?? c; } catch { return c; } };
const join = (names) => names.join(', ').replace(/, ([^,]*)$/, ' and $1');
const shown = (h) => h.label ?? (typeof h.pct === 'number' ? `${h.pct}%` : null);

/**
 * What a person would say changed: one row per company or outline, as
 * { type: 'added' | 'removed' | 'changed', id, title, lines }. Without `outlines`, only companies.
 */
export function describe(from, to, { outlines = true } = {}) {
  const was = new Map(from.entities.map((e) => [e.id, e])), now = new Map(to.entities.map((e) => [e.id, e]));
  const name = (id) => (now.get(id) ?? was.get(id))?.name ?? id;
  const holders = (m, id) => m.holdings.filter((h) => h.child === id);
  const heldBy = (list) => list.map((h) => `${name(h.parent)}${shown(h) ? ` (${shown(h)})` : ''}`);
  const rows = [];
  for (const e of to.entities) {
    if (was.has(e.id)) continue;
    const held = holders(to, e.id);
    rows.push({ type: 'added', id: e.id, title: e.name, lines: held.length ? [`Owned by ${join(heldBy(held))}`] : [] });
  }
  for (const e of from.entities) {
    if (now.has(e.id)) continue;
    const held = holders(from, e.id);
    rows.push({ type: 'removed', id: e.id, title: e.name, lines: held.length ? [`Was owned by ${join(heldBy(held))}`] : [] });
  }
  for (const e of to.entities) {
    const o = was.get(e.id);
    if (!o) continue;
    const lines = [], a = holders(from, e.id), b = holders(to, e.id);
    if (o.name !== e.name) lines.push(`Renamed from ${o.name}`);
    const gone = a.filter((h) => !b.some((x) => x.parent === h.parent)), fresh = b.filter((h) => !a.some((x) => x.parent === h.parent));
    if (gone.length === 1 && fresh.length === 1 && shown(gone[0]) === shown(fresh[0])) lines.push(`Moved from ${name(gone[0].parent)} to ${name(fresh[0].parent)}${shown(fresh[0]) ? ` (${shown(fresh[0])})` : ''}`);
    else {
      for (const h of gone) lines.push(`No longer owned by ${name(h.parent)}${shown(h) ? ` (was ${shown(h)})` : ''}`);
      for (const h of fresh) lines.push(`Now owned by ${name(h.parent)}${shown(h) ? ` (${shown(h)})` : ''}`);
    }
    for (const h of b) {
      const old = a.find((x) => x.parent === h.parent);
      if (!old) continue;
      if (shown(old) !== shown(h)) lines.push(`${name(h.parent)}: ${shown(old) ?? 'no %'} → ${shown(h) ?? 'no %'}`);
      if (old.voting_pct !== h.voting_pct) lines.push(`${name(h.parent)}, votes: ${old.voting_pct ?? '–'}% → ${h.voting_pct ?? '–'}%`);
    }
    const word = (label, x, y) => { if ((x ?? '') !== (y ?? '')) lines.push(`${label}: ${x || 'none'} → ${y || 'none'}`); };
    word('Country', o.jurisdiction && country(o.jurisdiction), e.jurisdiction && country(e.jurisdiction));
    word('Number', o.number, e.number);
    word('Status', STATUS[o.status], STATUS[e.status]);
    word('Shown as', SHAPE_NAME[o.kind], SHAPE_NAME[e.kind]);
    word('Role', (o.tags ?? []).join(', '), (e.tags ?? []).join(', '));
    word('Rest held by', o.other_holders, e.other_holders);
    const notes = (m, x) => (x.footnotes ?? []).map((n) => (m.footnotes ?? []).find((f) => f.id === n)?.text).filter(Boolean).join(' / ');
    word('Note', notes(from, o), notes(to, e));
    if (lines.length) rows.push({ type: 'changed', id: e.id, title: e.name, lines });
  }
  const key = (l) => `${l.from}->${l.to}:${l.type}`, about = (l) => `${name(l.from)} to ${name(l.to)}${l.label ? `: ${l.label}` : ''}`;
  const had = new Map((from.links ?? []).map((l) => [key(l), l])), has = new Map((to.links ?? []).map((l) => [key(l), l]));
  for (const [k, l] of outlines ? has : []) {
    const o = had.get(k), title = linkStyle(l.type).name;
    if (!o) rows.push({ type: 'added', id: l.from, title, lines: [about(l)] });
    else if ((o.label ?? '') !== (l.label ?? '')) rows.push({ type: 'changed', id: l.from, title, lines: [about(l), `Was: ${o.label ?? 'no words'}`] });
  }
  for (const [k, l] of outlines ? had : []) if (!has.has(k)) rows.push({ type: 'removed', id: l.from, title: linkStyle(l.type).name, lines: [about(l)] });
  for (const key of outlines ? ['groups', 'overlays'] : []) {
    const old = from[key] ?? [], cur = to[key] ?? [];
    for (const g of cur) {
      const o = old.find((x) => x.id === g.id);
      if (!o) { rows.push({ type: 'added', id: g.id, outline: true, title: g.label, lines: [`Around ${join(g.members.map(name))}`] }); continue; }
      const joined = g.members.filter((m) => !o.members.includes(m)), left = o.members.filter((m) => !g.members.includes(m) && now.has(m));
      const lines = [o.label !== g.label && `Renamed from ${o.label}`, joined.length && `Joined: ${join(joined.map(name))}`, left.length && `Left: ${join(left.map(name))}`].filter(Boolean);
      if (lines.length) rows.push({ type: 'changed', id: g.id, outline: true, title: g.label, lines });
    }
    for (const o of old) if (!cur.some((g) => g.id === o.id)) rows.push({ type: 'removed', id: o.id, outline: true, title: o.label, lines: [`Was around ${join(o.members.map(name))}`] });
  }
  const order = ['added', 'removed', 'changed'];
  return rows.sort((x, y) => order.indexOf(x.type) - order.indexOf(y.type));
}
