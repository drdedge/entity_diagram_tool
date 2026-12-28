// A chart that is too full for its page: what would make it fit, each worked out by the server.
import { S } from './state.mjs';
import { $, h, dialog, toast } from './dom.mjs';
import { post } from './api.mjs';
import { commit, settled } from './edits.mjs';
import { download } from './export.mjs';

export async function makeItFit() {
  if (!await settled()) return;
  toast('Trying larger pages and grouping…', { ms: 30_000 });
  const r = await post('/api/advise', { path: S.doc.path });
  $('toast').hidden = true;
  if (!r.ok) { toast(r.reason, { kind: 'error' }); return; }
  if (r.fits) { toast(r.text); return; }
  if (!r.options.length) { toast('Nothing was found that would make it readable on one page.', { kind: 'warn' }); return; }
  const best = r.options.find((o) => o.id === r.recommend) ?? r.options[0], list = [best, ...r.options.filter((o) => o !== best)];
  const o = await dialog('Make it fit', (close) => [h('ul.choices', list.map((x) => h('li', h('button', { type: 'button', autofocus: x === best, onclick: () => close(x) }, h('span', x.text), x === best ? h('small', 'Suggested') : null)))),
    h('p.hint', 'Grouping only changes the drawing. Every company stays in the chart, and you can show them again at any time.')]);
  if (!o) return;
  if (o.patch) await commit(o.patch); else await download({ format: 'pptx', split: true });
}
