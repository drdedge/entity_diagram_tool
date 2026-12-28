// Hand-made adjustments: a box nudged by a pin, a bar shifted by a route. They are
// applied as asked and then checked, and a nudge that spoils the chart is reported
// against the nudge, so the person who made it knows what to undo.
import { hits } from './labels.mjs';
import { strokes } from './route.mjs';

const box = (s) => ({ x: Math.min(s.x1, s.x2), y: Math.min(s.y1, s.y2), w: Math.abs(s.x1 - s.x2), h: Math.abs(s.y1 - s.y2) });
const once = () => { const seen = new Set(), list = []; return { list, add: (f) => { const k = `${f.code}|${f.subject}`; if (!seen.has(k)) { seen.add(k); list.push(f); } } }; };

export function checkPins(raw, geo, name) {
  const { list, add } = once();
  const lines = strokes(geo.buses);
  for (const n of geo.nodes.filter((x) => x.pinned)) {
    const who = name(n.id);
    const say = (code, severity, text) => add({ code, severity, subject: n.id, message: `${who} was moved by hand, and ${text} Move it again or clear its position.` });
    const other = geo.nodes.find((o) => o.id !== n.id && hits(n, o));
    if (other) say('pin-overlaps-company', 'error', `it now covers ${name(other.id)}.`);
    const mine = new Set(geo.edges.filter((e) => e.parent === n.id || e.child === n.id).map((e) => e.bus));
    if (lines.some((s) => !s.nodes.includes(n.id) && hits(box(s), n, -0.4))) say('pin-breaks-connectors', 'error', 'an ownership line now runs through it.');
    else if (geo.buses.some((b) => mine.has(b.id) && b.drops.some((d) => d.y1 - d.y0 < 4))) say('pin-breaks-connectors', 'error', 'there is no longer room for its ownership line.');
    else if (lines.some((s) => mine.has(s.bus.id) && geo.nodes.some((o) => !s.nodes.includes(o.id) && hits(box(s), o, -0.4)))) say('pin-breaks-connectors', 'error', 'its ownership line now runs through another company.');
    for (const g of geo.groups) {
      const inside = n.x >= g.x - 0.01 && n.x + n.w <= g.x + g.w + 0.01 && n.y >= g.y - 0.01 && n.y + n.h <= g.y + g.h + 0.01;
      if (!g.members.includes(n.id) && hits(n, g)) say('pin-breaks-groups', 'error', `it now sits in “${g.label}”, which it does not belong to.`);
      else if (g.members.includes(n.id) && !inside) say('pin-breaks-groups', 'error', `it now sits outside “${g.label}”, which it belongs to.`);
    }
    if (geo.nodes.some((o) => o !== n && !o.pinned && o.rank === n.rank && o.row === n.row && Math.abs(o.y - n.y) > 0.01)) say('pin-breaks-alignment', 'warn', 'it no longer lines up with the companies beside it.');
  }
  return list;
}

export function checkRoutes(raw, geo, name) {
  const { list, add } = once();
  const last = new Map((raw.routes || []).filter((r) => r && typeof r.parent === 'string').map((r) => [`${r.parent}|${r.row ?? 0}`, r]));
  const all = strokes(geo.buses);
  for (const r of last.values()) {
    if (!geo.nodes.some((n) => n.id === r.parent)) continue;
    const subject = `route:${r.parent}`, who = `The line below ${name(r.parent)}`;
    const bus = geo.buses.find((b) => b.routed && b.parent === r.parent && b.row === (r.row ?? 0));
    if (!bus) {
      add({ code: 'unknown-route-parent', severity: 'warn', subject, message: `${who} was moved by hand, but it has no line of its own to move. Clear that adjustment.` });
      continue;
    }
    if (r.corridor) add({ code: 'route-corridor-ignored', severity: 'warn', subject, message: `${who} was asked to pass on the ${r.corridor}. Lines choose their own side, so that had no effect.` });
    if (!r.bar_shift) continue;
    const p = geo.nodes.find((n) => n.id === r.parent);
    const own = all.filter((s) => s.bus === bus);
    const say = (code, text) => add({ code, severity: 'error', subject, message: `${who} was moved by hand, and ${text} Move it back or clear the adjustment.` });
    if (bus.drops.some((d) => d.y1 - d.y0 < 4) || (!bus.row && bus.bar.y < p.y + p.h + 2)) say('route-breaks-connectors', 'it no longer reaches the companies it joins.');
    else if (own.some((s) => geo.nodes.some((n) => !s.nodes.includes(n.id) && hits(box(s), n, -0.4)))) say('route-breaks-connectors', 'it now runs through a company.');
    else if (own.some((s) => all.some((o) => o.bus !== bus && o.bus.parent !== bus.parent && (s.y1 === s.y2) === (o.y1 === o.y2) && hits(box(s), box(o), 2)))) say('route-breaks-connectors', 'it now runs on top of another line.');
    else if (geo.labels.some((l) => own.some((s) => hits(box(s), l, -0.2)))) say('route-breaks-labels', 'it now crosses a percentage.');
  }
  return list;
}
