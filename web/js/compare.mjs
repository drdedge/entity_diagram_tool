// What changed between two versions: this chart and another one, or a file.
import { renderSVG } from '/engine/render/svg.mjs';
import { $, h, svgEl, dialog, icon, render, toast, parseSVG, plural } from './dom.mjs';
import { get, post, postForFile, saveBlob, toBase64 } from './api.mjs';
import { picture, fileNameFor } from './export.mjs';
import { longDate } from './words.mjs';
import { ago, twinsOf } from './start.mjs';

const READS = /\.(xlsx|csv|tsv|yaml|yml|json)$/i;
const HEADINGS = [['added', 'Added'], ['removed', 'Removed'], ['changed', 'Changed']];

/** Choose what to compare `chart` ({ path, title }) with, then show the result. */
export async function compareWith(chart) {
  const boot = await get('/api/bootstrap');
  if (!boot.ok) { toast(boot.reason, { kind: 'error' }); return; }
  const others = boot.charts.filter((c) => c.path !== chart.path), twins = twinsOf(others);
  const picked = await dialog('Compare with another version', (close) => {
    const list = h('ul.choices');
    const show = (q) => {
      const hits = others.filter((c) => c.title.toLowerCase().includes(q.trim().toLowerCase()));
      render(list, hits.map((c) => h('li', { key: c.path }, h('button', { type: 'button', onclick: () => close({ version: c.path, title: c.title }) }, h('span', c.title), h('small', [twins(c), `Edited ${ago(c.modified)}`].filter(Boolean).join(' · '))))), hits.length ? null : h('li.hint', 'No chart by that name.'));
    };
    show('');
    const file = h('input', { type: 'file', accept: '.xlsx,.csv,.tsv,.yaml,.yml,.json', hidden: true, onchange: async () => {
      const f = file.files[0];
      if (!f) return;
      if (!READS.test(f.name)) { toast('Choose an Excel (.xlsx), CSV or chart file.', { kind: 'warn' }); return; }
      close({ version: { name: f.name, data: await toBase64(f) }, title: f.name });
    } });
    return [h('p', `See what was added, removed and changed between “${chart.title}” and another version of it.`),
      others.length ? [others.length > 7 ? h('label.search', icon('search'), h('input', { type: 'search', placeholder: 'Find a chart', 'aria-label': 'Find a chart', oninput: (e) => show(e.target.value) })) : null, list]
        : h('p.hint', 'There are no other charts here yet. Before a round of changes, duplicate the chart from its ⋯ menu on the first screen, and you can compare the two later.'),
      h('button.pick', { type: 'button', onclick: () => file.click() }, icon('file'), 'Choose a file: Excel, CSV or a chart file'), file];
  });
  if (picked) await result({ version: picked.version, title: picked.title }, { version: chart.path, title: chart.title });
}

const ask = (from, to) => ({ from: from.version, to: to.version });
async function result(from, to, sorted = false) {
  toast('Comparing…', { ms: 20_000 });
  const r = await post('/api/compare', ask(from, to));
  $('toast').hidden = true;
  if (!r.ok) {
    const why = (r.findings ?? []).filter((f) => f.severity !== 'warn').map((f) => f.message);
    toast(`${r.side ? `“${(r.side === 'from' ? from : to).title}” could not be read. ` : ''}${why[0] ?? r.reason ?? ''}`, { kind: 'error' });
    return;
  }
  // The version with the later date is the later one, whichever was opened first.
  if (!sorted && r.from.as_at && r.to.as_at && r.from.as_at > r.to.as_at) { await result(to, from, true); return; }
  const again = await dialog('What changed', (close) => {
    const side = (word, x, about) => h('div.version', h('small', word), h('strong', x.title), about.as_at ? h('span', `As at ${longDate(about.as_at)}`) : null);
    const view = drawing(r), name = `${r.to.title || 'Chart'} - what changed`;
    const deck = h('button.primary', { type: 'button', autofocus: true, disabled: !r.geometry, onclick: async () => {
      deck.disabled = true;
      const f = await postForFile('/api/compare/deck', ask(from, to));
      deck.disabled = false;
      if (f.ok && f.blob) { saveBlob(f.blob, f.name); toast('PowerPoint downloaded.'); } else toast(`The download did not work. ${f.reason ?? ''}`, { kind: 'error' });
    } }, icon('download'), 'Download PowerPoint');
    return [h('div.versions', side('Earlier', from, r.from), icon('right'), side('Later', to, r.to), h('button.small', { type: 'button', onclick: () => close('swap') }, 'Swap')),
      !r.changes.length ? h('div.empty', icon('check', 28), h('h3', 'Nothing has changed'), h('p', 'Both versions have the same companies, owners, percentages, outlines and notes.'))
        : h('div.compare', view.box, h('div.changes', { tabindex: 0, role: 'region', 'aria-label': 'List of changes' }, HEADINGS.map(([type, words]) => {
          const rows = r.changes.filter((c) => c.type === type);
          return rows.length ? h('section', h(`h3.${type}`, h('i.dot'), `${words} `, h('span', String(rows.length))), h('ul', rows.map((c) => h('li', h('button.change', { type: 'button', onclick: (e) => {
            for (const b of e.currentTarget.closest('.changes').querySelectorAll('.on')) b.classList.remove('on');
            e.currentTarget.classList.add('on');
            view.show(c);
          } }, h('strong', c.title), c.outline ? h('small', 'Outline') : null, c.lines.map((l) => h('span', l))))))) : null;
        }))),
      r.changes.length ? h('div.dialog-actions', h('button', { type: 'button', onclick: () => saveBlob(new Blob([listCSV(r.changes)], { type: 'text/csv' }), fileNameFor(name, 'csv')) }, `List of ${plural(r.changes.length, 'change')} (CSV)`),
        r.geometry ? h('button', { type: 'button', onclick: async () => saveBlob(await picture(r.geometry, 3, r.draft), fileNameFor(name, 'png')) }, 'Picture (PNG)') : null, deck) : null];
  }, { size: 'full' });
  if (again === 'swap') await result(to, from, true);
}

/** Both versions drawn as one chart, which can be enlarged and shows where a change is. */
function drawing(r) {
  if (!r.geometry) return { box: h('div.drawing.none', h('p.hint', 'The two versions cannot be drawn together, but everything that changed is listed.')), show() {} };
  const svg = parseSVG(renderSVG(r.geometry, { draft: r.draft }));
  svg.removeAttribute('width'); svg.removeAttribute('height');
  svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'Both versions drawn as one chart');
  const { w, h: high, transform: t = { scale: 1, dx: 0, dy: 0 } } = r.geometry.canvas;
  const paper = h('div.drawing', { tabindex: 0, 'aria-label': 'Comparison drawing' }, svg);
  let k = 1;
  const zoom = (to) => {
    const fx = (paper.scrollLeft + paper.clientWidth / 2) / paper.scrollWidth, fy = (paper.scrollTop + paper.clientHeight / 2) / paper.scrollHeight;
    k = Math.min(6, Math.max(1, to));
    svg.style.width = `${k * 100}%`;
    paper.scrollTo(fx * paper.scrollWidth - paper.clientWidth / 2, fy * paper.scrollHeight - paper.clientHeight / 2);
  };
  const ring = svgEl('rect', { fill: 'none', stroke: '#1f5a8f', 'stroke-width': 2.5, 'vector-effect': 'non-scaling-stroke', rx: 5, visibility: 'hidden' });
  svg.append(svgEl('g', { transform: `translate(${t.dx} ${t.dy}) scale(${t.scale})` }, ring));
  const find = ({ id, outline }) => {
    if (!outline) return r.geometry.nodes.find((n) => n.id === id);
    const parts = [...r.geometry.groups, ...r.geometry.overlays].filter((g) => String(g.id).split('#')[0] === id);
    const xs = parts.flatMap((g) => g.points?.map((p) => p.x) ?? [g.x, g.x + g.w]), ys = parts.flatMap((g) => g.points?.map((p) => p.y) ?? [g.y, g.y + g.h]);
    return xs.length ? { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) } : null;
  };
  const show = (c) => {
    const b = find(c);
    ring.setAttribute('visibility', b ? 'visible' : 'hidden');
    if (!b) return;
    for (const [key, v] of Object.entries({ x: b.x - 6, y: b.y - 6, width: b.w + 12, height: b.h + 12 })) ring.setAttribute(key, v);
    const name = 9 * t.scale * paper.clientWidth / w; // how large the names are at full width
    if (!c.outline && name * k < 10) zoom(10 / name);
    const s = svg.getBoundingClientRect(), left = (t.dx + (b.x + b.w / 2) * t.scale) / w * s.width, top = (t.dy + (b.y + b.h / 2) * t.scale) / high * s.height;
    paper.scrollTo({ left: left - paper.clientWidth / 2, top: top - paper.clientHeight / 2 });
  };
  const button = (name, label, by) => h('button.icon-btn', { type: 'button', 'aria-label': label, title: label, onclick: () => zoom(by ? k * by : 1) }, icon(name));
  return { show, box: h('div.drawing-box', paper, h('div.drawing-zoom', button('minus', 'Smaller', 1 / 1.5), button('plus', 'Larger', 1.5), button('fit', 'Fit', 0))) };
}

export function listCSV(changes) {
  const quote = (v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const safe = (v) => quote(/^[=+\-@]/.test(v) ? `'${v}` : v); // Excel would run it as a formula
  return `\uFEFF${[['Change', 'Company or outline', 'What changed'], ...changes.flatMap((c) => (c.lines.length ? c.lines : ['']).map((l) => [HEADINGS.find(([t]) => t === c.type)[1], c.title, l]))].map((r) => r.map(safe).join(',')).join('\r\n')}\r\n`;
}
