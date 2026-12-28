// A field that finds a company as its name is typed, or adds a new one. What Enter will do
// is always the highlighted line, so half a name never becomes a company by accident.
import { companies } from './state.mjs';
import { h, icon, toast } from './dom.mjs';

const plain = (s) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();
/** Companies whose name matches, best first: from the start, from a word, then anywhere. */
export function search(list, text) {
  const q = plain(text);
  const rank = (e) => { const n = plain(e.name); return n === q ? 0 : n.startsWith(q) ? 1 : n.includes(` ${q}`) ? 2 : n.includes(q) ? 3 : 9; };
  return list.map((e, i) => [rank(e), i, e]).filter(([r]) => r < 9).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([, , e]) => e);
}

let open = null; // { input, box, items, at }
const close = () => { open?.box.remove(); open?.input.setAttribute('aria-expanded', 'false'); open?.input.removeAttribute('aria-activedescendant'); open = null; };
function light(at) {
  open.at = at;
  open.box.querySelectorAll('[role=option]').forEach((o, i) => { o.setAttribute('aria-selected', String(i === at)); if (i === at) o.scrollIntoView({ block: 'nearest' }); });
  open.input.setAttribute('aria-activedescendant', `found-${at}`);
}
function show(input, items, pick) {
  close();
  if (!items.length) return;
  const box = h('div.menu.found', { role: 'listbox', id: 'found' }, items.map((it, i) => h('div', { role: 'option', id: `found-${i}`,
    onpointerdown: (e) => { e.preventDefault(); pick(it); } }, it.fresh ? icon('plus') : null, h('span', it.fresh ? `New company “${it.fresh}”` : it.name))));
  document.body.append(box);
  open = { input, box, items, at: 0 };
  const r = input.getBoundingClientRect(), high = box.offsetHeight, below = r.bottom + 4 + high <= innerHeight || r.top < high;
  box.style.left = `${r.left}px`; box.style.width = `${r.width}px`; box.style.maxWidth = 'none';
  box.style.top = `${below ? r.bottom + 4 : r.top - high - 4}px`;
  input.setAttribute('aria-expanded', 'true');
  light(0);
}

/**
 * `may(id)` says which companies can be chosen; `choose(id, name)` is told the company, or
 * null and the name of a new one, which is only offered with `fresh`. `refuse(name)` says
 * why a company that is on the chart is not on offer.
 */
export function finder(key, placeholder, { may, choose, refuse, fresh = false }) {
  const options = () => companies().filter((e) => may(e.id));
  const list = (text) => {
    const t = text.trim(), hits = t ? search(options(), t) : options();
    const known = companies().some((e) => plain(e.name) === plain(t));
    return [...hits.map((e) => ({ id: e.id, name: e.name })), ...(fresh && t && !known ? [{ fresh: t }] : [])];
  };
  const take = (input, it) => { close(); input.value = ''; choose(it.id ?? null, it.fresh ?? it.name); };
  const look = (e) => show(e.target, list(e.target.value), (it) => take(e.target, it));
  const nothing = (input) => {
    const any = companies().find((c) => plain(c.name) === plain(input.value));
    toast(any && refuse ? refuse(any.name) : 'No company on the chart has that name.', { kind: 'warn' });
  };
  return h('input', { type: 'text', key, value: '', 'data-shown': '', placeholder, 'aria-label': placeholder, autocomplete: 'off', spellcheck: 'false',
    role: 'combobox', 'aria-expanded': 'false', 'aria-autocomplete': 'list', 'aria-controls': 'found',
    onfocus: look, onclick: (e) => { if (!open) look(e); }, oninput: look,
    onblur: (e) => { // a finished name is kept; half of one waits in the field
      close();
      const t = e.target.value.trim(), items = t ? list(t) : [];
      const sure = items.find((it) => it.id && plain(it.name) === plain(t)) ?? (items.length === 1 && items[0].fresh ? items[0] : null);
      if (sure) take(e.target, sure);
    },
    onkeydown: (e) => {
      if (e.isComposing) return;
      const n = open?.items.length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!n) look(e); else light((open.at + (e.key === 'ArrowDown' ? 1 : n - 1)) % n); }
      else if (e.key === 'Enter') { e.preventDefault(); if (!e.target.value.trim() && !(open?.at > 0)) return; if (n) take(e.target, open.items[open.at]); else nothing(e.target); }
      else if (e.key === 'Escape') { if (e.target.value) { e.target.value = ''; look(e); } else { close(); e.target.blur(); } }
    } });
}
addEventListener('resize', close);
document.addEventListener('scroll', (e) => { if (open && !open.box.contains(e.target)) close(); }, true);
