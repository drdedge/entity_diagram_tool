// Getting the chart out: PowerPoint first, then pictures and the chart's own file.
import { renderSVG } from '/engine/render/svg.mjs';
import { S, on, emit } from './state.mjs';
import { $, h, menu, dialog, toast, icon } from './dom.mjs';
import { postForFile, saveBlob, toBase64 } from './api.mjs';
import { settled } from './edits.mjs';
import { closeInline } from './inline.mjs';
import { problems, focusOn } from './checks.mjs';

export const fileNameFor = (title, ext) => `${title.replace(/[\\/:*?"<>|]+/g, '-').trim().slice(0, 100) || 'chart'}.${ext}`;
const fileName = (ext) => fileNameFor(S.model.diagram.title, ext);

async function ready() {
  closeInline(); emit('leaving');
  if (await settled()) return true;
  toast('The last changes are not saved yet, so nothing was downloaded.', { kind: 'error' });
  return false;
}
export async function download(options) {
  if (!S.doc || !await ready()) return;
  const btn = $('btnExport');
  btn.classList.add('working'); btn.disabled = true;
  try {
    const r = await postForFile('/api/export', { path: S.doc.path, rev: S.doc.rev, ...options });
    if (r.ok && r.blob) {
      saveBlob(r.blob, r.name);
      toast(options.format === 'pptx' ? 'PowerPoint downloaded.' : 'Downloaded.');
    } else await refused(r, options);
  } finally { btn.classList.remove('working'); btn.disabled = false; }
}
const splitOffer = () => S.payload?.split?.available === true;

async function refused(r, options) {
  if (r.code === 'conflict') { emit('elsewhere', { path: S.doc.path }); toast('Nothing was downloaded, because this chart was just changed somewhere else.', { kind: 'warn' }); return; }
  if (r.code === 'different-chart') {
    const go = await dialog('That slide holds another chart', (close) => [h('p', `${r.reason.replace(/^s/, 'S')}. Replace it with “${S.model.diagram.title}”?`),
      h('div.dialog-actions', h('button', { type: 'button', autofocus: true, onclick: () => close(false) }, 'Cancel'), h('button.primary', { type: 'button', onclick: () => close(true) }, 'Replace it'))]);
    if (go) await download({ ...options, replace: true });
    return;
  }
  const must = problems().filter((p) => p.error);
  if (!must.length || r.code !== 'gate-failed') { toast(`The download did not work. ${r.reason ?? ''}`, { kind: 'error' }); return; }
  const canSplit = splitOffer() && options.format === 'pptx' && !options.split;
  await dialog(must.length === 1 ? 'Fix this before downloading' : `Fix these ${must.length} things before downloading`, (close) => {
    const show = h('button.primary', { type: 'button', autofocus: true, onclick: () => { close(); focusOn(must[0]); emit('show', { tab: 'checks', about: must[0].about[0] }); } }, 'Show me');
    return [h('ul.plain', must.slice(0, 5).map((p) => h('li', p.message))),
      h('div.dialog-actions',
        h('button', { type: 'button', onclick: () => { close(); download({ ...options, draft: true }); } }, 'Download a watermarked draft'),
        canSplit ? h('button.primary', { type: 'button', autofocus: true, onclick: () => { close(); download({ ...options, split: true }); } }, 'Split into several slides') : show)];
  });
}

/* -------------------------------------------------------------- pictures -- */
export async function picture(geometry, times, draft) {
  const { w, h: high } = geometry.canvas;
  const svg = renderSVG(geometry, { draft });
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = Math.round(w * times); c.height = Math.round(high * times);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return await new Promise((ok) => { c.toBlob(ok, 'image/png'); });
  } finally { URL.revokeObjectURL(url); }
}
const now = (times) => picture(S.geometry, times, problems().some((p) => p.error));
async function png(times) {
  if (!await ready()) return;
  saveBlob(await now(times), fileName('png'));
  toast('Picture downloaded.');
}
export async function copyImage() {
  if (!await ready()) return;
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': now(3) })]);
    toast('Copied. Paste it into an email or a slide.');
  } catch {
    saveBlob(await now(3), fileName('png'));
    toast('The browser did not allow copying, so the picture was downloaded instead.', { kind: 'warn' });
  }
}

/* ---------------------------------------------------------- existing deck -- */
export function updateDeck(given) {
  let deck = given ?? null;
  return dialog('Update a chart in my existing deck', (close) => {
    const name = h('span', deck ? deck.name : 'Choose a deck (.pptx)…'), go = h('button.primary', { type: 'button', disabled: !deck }, 'Update and download');
    const file = h('input', { type: 'file', accept: '.pptx', hidden: true, onchange: () => { deck = file.files[0]; if (deck) { name.textContent = deck.name; go.disabled = false; } } });
    const slide = h('input', { type: 'text', inputmode: 'numeric', placeholder: 'Found automatically' });
    go.onclick = async () => {
      const n = slide.value.trim();
      if (n && !/^[1-9]\d*$/.test(n)) { slide.classList.add('bad'); slide.focus(); return; }
      close();
      await download({ format: 'pptx', into: await toBase64(deck), ...(n && { slide: Number(n) }) });
    };
    return [h('p', 'Only the chart’s own slide is redrawn, so changes made to the chart in PowerPoint are lost. You get a copy; your file is not changed.'),
      h('button.pick', { type: 'button', autofocus: true, onclick: () => file.click() }, icon('file'), name), file,
      h('label.field', h('span', 'Slide number (optional)'), slide),
      h('div.dialog-actions', h('button', { type: 'button', onclick: () => close() }, 'Cancel'), go)];
  });
}

export async function compareThis() {
  if (await ready()) (await import('./compare.mjs')).compareWith({ path: S.doc.path, title: S.model.diagram.title });
}

export function mount() {
  on('split', () => download({ format: 'pptx', split: true }));
  $('btnExport').onclick = () => download({ format: 'pptx' });
  $('btnExportMore').onclick = (e) => menu(e.currentTarget, [
    splitOffer() ? { label: 'PowerPoint, split into several slides', hint: S.payload.split.reason, icon: 'download', run: () => download({ format: 'pptx', split: true }) } : null,
    problems().some((p) => p.error) ? { label: 'Draft PowerPoint', hint: 'With a watermark', icon: 'download', run: () => download({ format: 'pptx', draft: true }) } : null,
    { label: 'Update a chart in my existing deck…', icon: 'file', run: () => updateDeck() }, '-',
    { label: 'Copy as a picture', icon: 'copy', run: copyImage },
    { label: 'Picture (PNG)', icon: 'image', run: () => png(2) }, { label: 'Large picture for print (PNG)', icon: 'image', run: () => png(4) },
    { label: 'Drawing (SVG)', icon: 'image', run: () => download({ format: 'svg', draft: problems().some((p) => p.error) }) }, '-',
    { label: 'Chart file, to open here later (YAML)', icon: 'file', run: () => download({ format: 'yaml' }) },
  ]);
}
