// What a holding's percentage says, and where it is written. One place, so the line
// label, the chip on a card, the checks and the change report can never disagree.

/**
 * A percentage as text, with only as many decimals as it needs (three at most).
 * A real minority or a real shortfall is never rounded away: 0.0004 is "<0.001%",
 * and 99.9999 is ">99.999%".
 */
export function fmtPct(p) {
  if (p === null || p === undefined) return null;
  if (p > 0 && p < 0.001) return '<0.001%';
  if (p > 99.999 && p < 100) return '>99.999%';
  return `${Number(p.toFixed(3))}%`;
}

/** { text, muted } for a holding, or null when nothing should be written. */
export function labelTextFor(hold, policy, dual) {
  const pct = hold?.pct ?? null;
  const own = hold?.label ? String(hold.label) : null;
  if (pct === null && !own) return null;
  if (policy === 'suppress-100' && pct === 100) return null;
  const voting = hold?.voting_pct ?? null;
  const votes = !own && dual && voting !== null && voting !== pct ? ` (${fmtPct(voting)} voting)` : '';
  return { text: (own ?? fmtPct(pct)) + votes, muted: policy === 'grey-100' && pct === 100 };
}

/** What a further owner holds, where it is named in the company's box and not by a line. */
export const otherShare = (hold, dual) => labelTextFor(hold, '', dual)?.text ?? 'part';

/**
 * With `pct_position: box` the percentage is a chip on the owned company's card. A
 * company with several owners keeps labels on its lines, because one card cannot say
 * which percentage belongs to which owner.
 */
export function pctChipPlan(raw) {
  const mode = raw?.diagram?.pct_position === 'box' ? 'box' : 'line';
  const policy = raw?.diagram?.label_policy || 'grey-100';
  const dual = !!raw?.diagram?.dual_pct;
  const fallback = new Set(), chips = new Map();
  if (mode === 'line') return { mode, policy, dual, fallback, chips };
  const ids = new Set((raw.entities || []).map((e) => e.id));
  const owners = new Map();
  for (const h of raw.holdings || []) {
    if (!ids.has(h.parent) || !ids.has(h.child)) continue;
    if (!owners.has(h.child)) owners.set(h.child, []);
    owners.get(h.child).push(h);
  }
  for (const [id, hs] of [...owners].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (hs.length > 1) { fallback.add(id); continue; }
    const said = labelTextFor(hs[0], policy, dual);
    if (said) chips.set(id, { edge: `${hs[0].parent}->${id}`, ...said });
  }
  return { mode, policy, dual, fallback, chips };
}
