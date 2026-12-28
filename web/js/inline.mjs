// Typing straight onto the chart: a box over the name, the % or the title. It opens at
// once, even for a company the engine has not placed yet, and follows it into position.
import { S, on, emit, select, company, companies, holding, nameOf, ownersOf } from './state.mjs';
import { $, h, render, announce, toast } from './dom.mjs';
import { screenBox, textSize, focusCard, reveal } from './canvas.mjs';
import { commit, undo, settled } from './edits.mjs';
import { addCompany, addSubsidiary, addSibling, addOwner, setShare, canOwn } from './actions.mjs';
import { parsePct } from './words.mjs';

let open = null; // { el, place, finish }

function start({ type, id, near, value, label, placeholder, save, cancel, next, hint, multiline = true }) {
  open?.finish(true);
  const el = h(multiline ? 'textarea' : 'input', { class: `inline-edit ${type}`, 'aria-label': label, placeholder: placeholder ?? '', rows: multiline ? 1 : null, spellcheck: 'false', autocomplete: 'off' });
  el.value = value;
  const tip = $('typingHint');
  let closed = false, tried = false;
  const place = () => {
    const b = screenBox(type, id) ?? near;
    if (!b) return;
    const room = $('viewport').clientWidth, title = type === 'title';
    const wide = Math.min(room - 16, title ? Math.max(b.w * 0.7, 320) : type === 'node' ? Math.min(Math.max(b.w + 6, 168), 380) : 72);
    el.style.width = `${wide}px`;
    el.style.left = `${Math.max(8, Math.min(room - wide - 8, title ? b.x - 10 : b.x + b.w / 2 - wide / 2))}px`;
    if (type === 'node') { // cover the card, with the words where the card has them
      el.style.fontSize = `${Math.min(22, Math.max(room < 620 ? 16 : 14, textSize(id)))}px`;
      el.style.paddingBlock = '0'; el.style.height = '0';
      const words = el.scrollHeight, tall = Math.max(words + 12, Math.min(b.h + 6, 110));
      el.style.height = `${tall}px`; el.style.paddingBlock = `${(tall - 4 - words) / 2}px`;
    }
    const top = Math.max(4, b.y + b.h / 2 - el.offsetHeight / 2);
    el.style.top = `${top}px`;
    if (hint) {
      tip.style.left = `${Math.max(8, Math.min(room - tip.offsetWidth - 8, el.offsetLeft + (wide - tip.offsetWidth) / 2))}px`;
      tip.style.top = `${top + el.offsetHeight + 8}px`;
    }
  };
  /** Returns false, and stays open, if what was typed cannot be saved. */
  const finish = (keep, then) => {
    if (closed) return true;
    const text = el.value.replace(/\s+/g, ' ').trim();
    if (keep) {
      const bad = save.check?.(text);
      if (bad && !tried) { tried = true; el.classList.add('bad'); announce(bad); $('inlineHint').textContent = bad; $('inlineHint').hidden = false; el.select(); return false; }
      closed = true;
      if (!bad && text !== value) save(text);
    } else { closed = true; cancel?.(); }
    open = null;
    $('inlineHint').hidden = tip.hidden = true;
    el.remove();
    emit('editing', false);
    then?.();
    return true;
  };
  el.onkeydown = (e) => {
    if (e.isComposing) return;
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(!(cancel && !el.value.trim()), () => type === 'node' && company(id) && focusCard(id)); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false, () => type === 'node' && company(id) && focusCard(id)); }
    else if (e.key === 'Tab' && next && !e.shiftKey) { e.preventDefault(); const typed = el.value.trim(); finish(true, () => { if (typed) next(); }); }
  };
  el.oninput = () => { el.classList.remove('bad'); $('inlineHint').hidden = true; tried = false; place(); };
  el.onblur = () => { tried = true; finish(true); };
  $('viewport').append(el);
  open = { el, place, finish };
  emit('editing', true);
  tip.hidden = !hint;
  render(tip, hint);
  place();
  el.focus({ preventScroll: true });
  el.select();
}

/** Edit a company's name. `starter` is the first card of a blank chart. `fresh` marks one that was just added: its name joins the
 * same undo step, and Escape takes the company away again. `link` is how it was added:
 * the name of a company already on the chart then joins that one up instead. */
export function editName(id, { fresh = false, starter = false, near, link } = {}) {
  const e = company(id);
  if (!e) return;
  select({ type: 'node', id });
  if (!fresh) reveal('node', id);
  start({ type: 'node', id, near, value: fresh || starter ? '' : e.name, label: 'Company name', placeholder: starter ? 'Top company' : fresh ? 'Company name' : '',
    save: Object.assign((name) => (fresh && useExisting(id, name, link)) || commit({ entities: [{ id, name }] }, { amend: fresh }), { check: (t) => (t ? null : 'A company needs a name.') }),
    hint: fresh ? [h('kbd', 'Enter'), ' to finish', h('kbd', 'Tab'), ' to add another beside it', h('kbd', 'Esc'), ' to cancel'] : starter ? [h('kbd', 'Enter'), ' to finish'] : null,
    cancel: fresh ? undo : null,
    next: () => startNew(addSibling(id), id, 'beside', linkOf(id)) });
}
function useExisting(id, name, link) {
  const twin = companies().find((e) => e.id !== id && e.name.toLowerCase() === name.toLowerCase());
  if (!twin) return false;
  const [owner, child] = link?.owner ? [link.owner, twin.id] : [twin.id, link?.child];
  if (!child || !canOwn(owner, child) || ownersOf(child).some((o) => o.parent === owner)) {
    setTimeout(() => toast(`There are now two companies called ${name}.`, { kind: 'warn', actions: [['Undo', undo]] }));
    return false;
  }
  undo();
  settled().then((ok) => { if (ok) { addOwner(child, { owner }); select({ type: 'node', id: twin.id }); } });
  return true;
}
export function editShare(id) {
  const x = holding(id);
  if (!x) return;
  select({ type: 'edge', id });
  start({ type: 'edge', id, value: x.pct === undefined ? '' : String(x.pct), label: `Share of ${nameOf(x.child)} owned by ${nameOf(x.parent)}, in %`, placeholder: '%', multiline: false,
    save: Object.assign((t) => { const n = parsePct(t); if (n !== (x.pct ?? null)) setShare(x.parent, x.child, n); }, { check: (t) => (parsePct(t) === undefined ? 'Enter a number from 0 to 100.' : null) }) });
}
export function editTitle() {
  start({ type: 'title', id: '', value: S.model.diagram.title, label: 'Chart title', multiline: false,
    near: { x: 40, y: 20, w: 400, h: 30 },
    save: Object.assign((title) => commit({ diagram: { title } }), { check: (t) => (t ? null : 'The chart needs a title.') }) });
}

/* ----------------------------------------------- adding, then naming -- */
const linkOf = (id) => { const [o] = ownersOf(id); return o && { owner: o.parent }; };
/** Name something just added, starting roughly where it will appear. */
function startNew(id, from, where, link) {
  if (!id) return;
  const b = from && screenBox('node', from);
  const near = b && { ...b, x: where === 'beside' ? b.x + b.w + 16 : b.x, y: where === 'below' ? b.y + b.h + 30 : where === 'above' ? Math.max(8, b.y - b.h - 30) : b.y };
  editName(id, { fresh: true, link, near: near ?? { x: $('viewport').clientWidth / 2 - 80, y: 80, w: 160, h: 48 } });
}
export const newSubsidiary = (owner) => startNew(addSubsidiary(owner), owner, 'below', { owner });
export const newOwner = (child) => startNew(addOwner(child), child, 'above', { child });
export const newSibling = (of) => startNew(addSibling(of), of, 'beside', linkOf(of));
/** The toolbar button: under the selected company, or free-standing if none is. */
export function newCompany() {
  const [only, more] = S.sel;
  if (only?.type === 'node' && !more) newSubsidiary(only.id); else startNew(addCompany());
}

on('view', () => open?.place());
on('doc', () => open?.place());
on('leaving', () => open?.finish(true));
export const closeInline = () => open?.finish(true);
