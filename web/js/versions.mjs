// Earlier versions of a chart: look at what has changed since, or go back.
import { S, emit } from './state.mjs';
import { h, dialog, confirmBox, toast, icon } from './dom.mjs';
import { post } from './api.mjs';
import { settled, load } from './edits.mjs';

const when = (iso) => { const d = new Date(iso); return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}, ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`; };

/** `chart` is { path, title }. Resolves true if it was changed back to an earlier version. */
export async function versionsOf(chart) {
  const r = await post('/api/history', { path: chart.path });
  if (!r.ok) { toast(r.reason, { kind: 'error' }); return false; }
  const picked = await dialog('Earlier versions', (close) => [
    r.versions.length ? h('ul.choices.rows', r.versions.map((v) => h('li', h('span', when(v.at)),
      h('button.small', { type: 'button', onclick: () => close({ v, compare: true }) }, icon('compare'), 'What changed since'),
      h('button.small', { type: 'button', onclick: () => close({ v }) }, 'Go back to this'))))
      : h('p.hint', 'There are none yet. One is kept every ten minutes while a chart is being changed.')]);
  if (!picked) return false;
  const { v } = picked;
  if (picked.compare) { (await import('./compare.mjs')).compareVersion(chart, v.id, when(v.at)); return false; }
  if (!await confirmBox('Go back to this version?', `The chart will be as it was on ${when(v.at)}. How it is now will be kept as an earlier version.`, 'Go back', false)) return false;
  const now = await post('/api/open', { path: chart.path });
  const back = now.ok ? await post('/api/history/restore', { path: chart.path, rev: now.rev, id: v.id }) : now;
  if (!back.ok) { toast(back.reason, { kind: 'error' }); return false; }
  if (S.doc) { load(back); emit('moved'); }
  toast(`This is the chart as it was on ${when(v.at)}.`);
  return true;
}
export async function versionsOfThis() {
  if (await settled()) await versionsOf({ path: S.doc.path, title: S.model.diagram.title });
}
