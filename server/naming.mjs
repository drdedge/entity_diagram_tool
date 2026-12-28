// What a chart's file and folder are called. A file says whose structure it is and what it
// shows, "Acme Holdings - Group structure", so that it can be found without opening it.
import { ownershipTree } from '../src/core/tree.mjs';

const FORM = /[\s,]+(limited|ltd|plc|llp|lp|llc|inc|corp|gmbh|ag|se|sa|sas|srl|spa|s\.p\.a|s\.à r\.l|sarl|bv|b\.v|nv|n\.v|oy|ab|as|a\/s|sp\. z o\.o)\.?$/iu;
/** Titles that do not say whose structure it is. */
const GENERAL = /^((untitled|new|simplified|full|current|proposed|legal|corporate|ownership|company|group|entity|org|organi[sz]ation(al)?) )*(structure|chart|diagram|group|untitled)( (chart|diagram))?( \(copy\)| \d+)*$/i;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i; // names Windows keeps for itself

/** Text as a file name every system accepts, cut at a word. */
export function clean(text, most = 80) {
  let s = String(text ?? '').normalize('NFC').replace(/\s*[:;/\\|\u2013\u2014]+\s*/gu, ' - ').replace(/\u2019/g, "'").replace(/,/g, '')
    .replace(/[^\p{L}\p{N} ()&+.'-]+/gu, ' ').replace(/\.{2,}/g, '.').replace(/\s+/g, ' ').replace(/^[^\p{L}\p{N}]+|[\s.-]+$/gu, '');
  if (s.length > most) s = s.slice(0, most + 1).replace(/\s+\S*$/, '').slice(0, most).replace(/[\s.-]+$/, '');
  return RESERVED.test(s) ? `${s} chart` : s;
}

/** The company at the head of the chart: the one with the most beneath it. */
export function headOf(model) {
  if (!model?.entities?.length) return undefined;
  const { kids, roots, g } = ownershipTree(model), size = (id) => 1 + kids.get(id).reduce((n, k) => n + size(k), 0);
  const top = roots.filter((id) => !g.byId.get(id).external).concat(roots).reduce((a, id) => (a === undefined || size(id) > size(a) ? id : a), undefined);
  const name = g.byId.get(top ?? model.entities[0].id).name;
  return name === 'New company' ? undefined : name.replace(FORM, '').trim() || name;
}

/** The name for a chart: its title, with the company in front where the title leaves it out. */
export function nameOf(model) {
  const title = clean(model?.diagram?.title) || 'Untitled structure', head = clean(headOf(model), 50);
  if (!head || !GENERAL.test(title) || title.toLowerCase().includes(head.toLowerCase())) return title;
  return `${head} - ${title.replace(/^untitled /i, '').replace(/^./, (c) => c.toUpperCase())}`;
}

const day = (d) => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
/** { folder, name } for a new chart. `by` is 'date' (the day it is made), 'company' or 'none'. */
export function fileUnder(model, by, now = new Date()) {
  const name = nameOf(model);
  if (by === 'company') return { folder: clean(headOf(model), 60) || 'Other charts', name: `${name} ${day(now)}` };
  return { folder: by === 'none' ? '' : day(now), name };
}
