// Building and updating the page. Data only ever enters as text or attribute values.
const SVGNS = 'http://www.w3.org/2000/svg';
export const $ = (id) => document.getElementById(id);

const HANDLERS = ['onclick', 'onchange', 'oninput', 'onblur', 'onfocus', 'onkeydown', 'onpaste', 'onpointerdown', 'ondblclick', 'onpointerenter', 'onpointerleave'];
const PROPS = new Set(['value', 'checked', 'disabled', 'hidden', 'selected', 'readOnly']);

function fill(e, kids) {
  for (const k of kids.flat(Infinity)) if (k !== null && k !== undefined && k !== false) e.append(k instanceof Node ? k : String(k));
}

/** Create an HTML element: h('button.primary', { onclick }, 'Save'). `key` identifies an
 * element across re-renders, so that a field being typed in is never replaced. */
export function h(spec, props, ...kids) {
  const [tag, ...classes] = spec.split('.');
  const e = document.createElement(tag || 'div');
  if (classes.length) e.className = classes.join(' ');
  if (props && (props instanceof Node || typeof props !== 'object' || Array.isArray(props))) { kids.unshift(props); props = null; }
  fill(e, kids); // options before `value`, or a select cannot take it
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) { if (PROPS.has(k) && v === false) e[k] = false; continue; }
    if (k === 'class') e.className = `${e.className} ${v}`.trim();
    else if (k === 'key') e.dataset.key = v;
    else if (k.startsWith('on')) e[k] = v;
    else if (PROPS.has(k)) e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  return e;
}

export function svgEl(name, attrs = {}, ...kids) {
  const e = document.createElementNS(SVGNS, name);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) e.setAttribute(k, v);
  fill(e, kids);
  return e;
}

/** The renderer's SVG text as a DOM node, with anything that could run removed. */
export function parseSVG(text) {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const root = doc.documentElement;
  if (root.localName !== 'svg') return svgEl('svg');
  for (const e of [root, ...root.querySelectorAll('*')]) {
    if (/^(script|foreignObject|iframe|a|use|image|style|animate|set)$/i.test(e.localName)) { e.remove(); continue; }
    for (const a of [...e.attributes]) if (/^on/i.test(a.name) || /href$/i.test(a.name)) e.removeAttribute(a.name);
  }
  return document.importNode(root, true);
}

/* ------------------------------------------------------- in-place update -- */
const same = (a, b) => a.nodeType === b.nodeType && a.nodeName === b.nodeName && (a.dataset?.key ?? '') === (b.dataset?.key ?? '') && a.type === b.type;

/** Make `live` look like `next` while keeping the nodes that already match, so focus,
 * half-typed text and the browser's own undo survive a re-render. */
function morph(live, next) {
  if (live.nodeType === Node.TEXT_NODE) { if (live.data !== next.data) live.data = next.data; return; }
  if (live.nodeType !== Node.ELEMENT_NODE) return;
  const draft = document.activeElement === live && live.dataset.shown !== undefined && live.value !== live.dataset.shown;
  for (const a of [...live.attributes]) if (!next.hasAttribute(a.name) && !(a.name === 'open' && live.nodeName === 'DETAILS')) live.removeAttribute(a.name);
  for (const a of next.attributes) if (live.getAttribute(a.name) !== a.value) live.setAttribute(a.name, a.value);
  for (const k of HANDLERS) if (live[k] !== next[k]) live[k] = next[k];
  if (live.nodeName !== 'SELECT') morphKids(live, next);
  else if (live.innerHTML !== next.innerHTML) live.replaceChildren(...next.childNodes);
  if ('disabled' in next && live.disabled !== next.disabled) live.disabled = next.disabled;
  if (live.nodeName === 'INPUT' || live.nodeName === 'TEXTAREA' || live.nodeName === 'SELECT') {
    if (live.type === 'checkbox' || live.type === 'radio') live.checked = next.checked;
    else {
      if (!draft && live.value !== next.value) live.value = next.value;
    }
  }
}
function morphKids(live, next) {
  const want = [...next.childNodes];
  const pool = [...live.childNodes];
  const keyed = new Map(pool.filter((n) => n.dataset?.key).map((n) => [n.dataset.key, n]));
  let at = live.firstChild;
  for (const w of want) {
    let hit = null;
    const k = w.dataset?.key;
    if (k) { const c = keyed.get(k); if (c && c.parentNode === live && same(c, w)) hit = c; }
    else if (at && !at.dataset?.key && same(at, w)) hit = at;
    if (!hit) { live.insertBefore(w, at); continue; }
    if (hit === at) at = at.nextSibling; else live.insertBefore(hit, at);
    morph(hit, w);
  }
  while (at) { const n = at.nextSibling; at.remove(); at = n; }
}
/** Render `kids` into `host`, reusing what is there. */
export function render(host, ...kids) {
  const next = host.cloneNode(false);
  fill(next, kids);
  morphKids(host, next);
}

/* ----------------------------------------------------------------- icons -- */
const ICONS = {
  home: 'M2.5 7.5 8 3l5.5 4.5M4 6.5V13h8V6.5M6.7 13V9.5h2.6V13',
  undo: 'M5.5 3.5 2.5 6.5l3 3M2.5 6.5H10a3.5 3.5 0 0 1 0 7H6.5',
  redo: 'M10.5 3.5l3 3-3 3M13.5 6.5H6a3.5 3.5 0 0 0 0 7h3.5',
  plus: 'M8 3v10M3 8h10', minus: 'M3 8h10', close: 'M4 4l8 8M12 4l-8 8', down: 'M4 6l4 4 4-4', check: 'M3 8.5 6.5 12 13 4.5',
  fit: 'M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M6.8 7v4M9.2 7v4',
  file: 'M4 2.5h5l3 3v8H4zM9 2.5v3h3', upload: 'M8 10.5V3M5 5.8 8 3l3 2.8M3 10v3h10v-3', download: 'M8 3v7.5M5 7.8l3 2.7 3-2.7M3 11v2.2h10V11',
  chart: 'M6 2.5h4v3H6zM2 10.5h4v3H2zM10 10.5h4v3h-4zM8 5.5v2.5M4 10.5V8h8v2.5',
  dots: 'M3.5 8h.01M8 8h.01M12.5 8h.01', panel: 'M2.5 3h11v10h-11zM9.5 3v10', help: 'M6 6a2 2 0 1 1 2.8 1.8c-.6.3-.8.7-.8 1.4M8 11.6h.01',
  pencil: 'M3 13l.6-2.6L10.8 3.2l2 2L5.6 12.4zM9.5 4.5l2 2', group: 'M2.5 2.5h11v11h-11zM5 6h2.5v2.5H5zM9 9h2v2H9z',
  ring: 'M3 4.5A1.5 1.5 0 0 1 4.5 3M7 3h2M11.5 3A1.5 1.5 0 0 1 13 4.5M13 7v2M13 11.5a1.5 1.5 0 0 1-1.5 1.5M9 13H7M4.5 13A1.5 1.5 0 0 1 3 11.5M3 9V7',
  up: 'M4 10l4-4 4 4', left: 'M13 8H3M6.5 4.5 3 8l3.5 3.5', right: 'M3 8h10M9.5 4.5 13 8l-3.5 3.5', copy: 'M5.5 5.5h7v7h-7zM3.5 10.5v-7h7', search: 'M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.3 10.3l3.2 3.2',
  compare: 'M2.5 3h4.5v10H2.5zM9 3h4.5v10H9zM11.2 6.2v3.6M9.7 8h3',
  image: 'M2.5 3h11v10h-11zM2.8 11.5 6 8l2.5 2.6L10.5 8.5l2.8 3M10 6h.01',
  stack: 'M8 2.5 14 5.5 8 8.5 2 5.5zM2 8.5l6 3 6-3', folder: 'M2.5 4.5v8h11V6H8L6.5 4.5z', people: 'M6 7.5a2.3 2.3 0 1 0 0-4.6 2.3 2.3 0 0 0 0 4.6zM2 13c0-2.2 1.8-3.6 4-3.6s4 1.4 4 3.6M10.6 3.2a2.2 2.2 0 0 1 0 4.1M11.8 9.7c1.4.5 2.2 1.7 2.2 3.3',
  note: 'M3 3h10v10H3zM5.5 6h5M5.5 8.5h5M5.5 11h2.5', callout: 'M2.5 3h11v7.5H7L4.5 13v-2.5h-2z', link: 'M6.8 9.2 9.2 6.8M7.2 5.2l1.5-1.5a2.5 2.5 0 0 1 3.6 3.6l-1.5 1.5M8.8 10.8l-1.5 1.5a2.5 2.5 0 0 1-3.6-3.6l1.5-1.5',
  alert: 'M8 2.8 14 13H2zM8 6.8v3M8 11.4h.01', table: 'M2.5 3h11v10h-11zM2.5 6.3h11M2.5 9.6h11M6.5 3v10',
};
export function icon(name, size = 16) {
  return svgEl('svg', { viewBox: '0 0 16 16', width: size, height: size, class: 'icon', 'aria-hidden': 'true' },
    svgEl('path', { d: ICONS[name], fill: 'none', stroke: 'currentColor', 'stroke-width': name === 'dots' ? 2 : 1.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
}
export const iconButton = (name, label, onclick, props = {}) => h('button.icon-btn', { type: 'button', 'aria-label': label, title: label, onclick, ...props }, icon(name));

/* -------------------------------------------------------------- messages -- */
export function announce(text) {
  const live = $('live');
  live.textContent = '';
  requestAnimationFrame(() => { live.textContent = text; });
}

let toastTimer;
/** A short message at the foot of the canvas. `actions` is [[label, fn], …]. */
export function toast(text, { kind = '', ms, actions = [] } = {}) {
  const t = $('toast');
  t.className = kind;
  t.replaceChildren(h('span', text),
    ...actions.map(([label, fn]) => h('button', { type: 'button', onclick: () => { hideToast(); fn(); } }, label)),
    iconButton('close', 'Dismiss', hideToast));
  t.hidden = false;
  announce(text);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, ms ?? Math.max(kind === 'error' ? 9000 : actions.length ? 7000 : 3500, text.length * 65));
}
export function hideToast() { $('toast').hidden = true; }

/* ------------------------------------------------------------ menu, dialog -- */
let openMenu = null;
function closeMenu() { openMenu?.(); }
/** A dropdown. Items: { label, hint, icon, run, danger, checked } or '-' for a rule. */
export function menu(anchor, items) {
  const again = openMenu?.anchor === anchor;
  closeMenu();
  if (again) return;
  const box = h('div.menu', { role: 'menu' }, items.filter(Boolean).map((it) => (it === '-' ? h('hr')
    : h(`button${it.danger ? '.danger' : ''}`, { type: 'button', role: it.checked === undefined ? 'menuitem' : 'menuitemradio', 'aria-checked': it.checked === undefined ? null : String(it.checked),
      onclick: () => { close(true); it.run(); } },
    it.swatch ? h('i.swatch', { style: `background:${it.swatch[0]};border-color:${it.swatch[1]}` }) : it.icon ? icon(it.icon) : null,
    h('span', it.label, it.hint ? h('small', it.hint) : null), it.checked ? icon('check') : null))));
  document.body.append(box);
  const r = anchor.getBoundingClientRect(), b = box.getBoundingClientRect();
  const below = r.bottom + 6 + b.height <= innerHeight || r.top < b.height + 12;
  box.style.top = `${below ? Math.min(r.bottom + 6, innerHeight - b.height - 8) : r.top - b.height - 6}px`;
  box.style.left = `${Math.max(8, Math.min(r.left, innerWidth - b.width - 8))}px`;
  anchor.setAttribute('aria-expanded', 'true');
  const buttons = [...box.querySelectorAll('button')];
  const away = (e) => { if (!box.contains(e.target) && !anchor.contains(e.target)) close(); };
  const key = (e) => {
    const i = buttons.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.stopPropagation(); close(true); }
    else if (e.key === 'ArrowDown') buttons[(i + 1) % buttons.length].focus();
    else if (e.key === 'ArrowUp') buttons[(i - 1 + buttons.length) % buttons.length].focus();
    else if (e.key === 'Tab') { close(); return; } else return;
    e.preventDefault();
  };
  function close(refocus) {
    box.remove();
    anchor.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', away, true);
    if (openMenu === close) openMenu = null;
    if (refocus) anchor.focus?.();
  }
  close.anchor = anchor;
  openMenu = close;
  box.addEventListener('keydown', key);
  document.addEventListener('pointerdown', away, true);
  buttons[0]?.focus({ focusVisible: false });
}

/** A modal box. `build(close)` returns its content; resolves with what close() is given. */
export function dialog(title, build, { size = '' } = {}) {
  return new Promise((resolve) => {
    let result;
    const close = (v) => { result = v; d.close(); };
    const d = h(`dialog${size && `.${size}`}`, { 'aria-label': title });
    d.append(h('header', h('h2', title), iconButton('close', 'Close', () => close())), h('div.dialog-body', build(close)));
    d.addEventListener('close', () => { d.remove(); resolve(result); });
    d.addEventListener('pointerdown', (e) => { if (e.target === d) close(); });
    document.body.append(d);
    d.showModal();
    d.querySelector('[autofocus]')?.focus();
  });
}
export const confirmBox = (title, text, yes, danger = true) => dialog(title, (close) => [
  h('p', text), h('div.dialog-actions', h('button', { type: 'button', onclick: () => close(false) }, 'Cancel'),
    h(`button.${danger ? 'danger-solid' : 'primary'}`, { type: 'button', autofocus: true, onclick: () => close(true) }, yes))]);
export const promptBox = (title, label, value, yes) => dialog(title, (close) => {
  const input = h('input', { type: 'text', value, autofocus: true, 'aria-label': label });
  setTimeout(() => input.select());
  return h('form', { method: 'dialog', onsubmit: null }, h('label.field', h('span', label), input),
    h('div.dialog-actions', h('button', { type: 'button', onclick: () => close() }, 'Cancel'),
      h('button.primary', { type: 'submit', onclick: (e) => { e.preventDefault(); if (input.value.trim()) close(input.value.trim()); } }, yes)));
});

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const isTyping = (e) => !!e?.closest?.('input:not([type=checkbox]):not([type=radio]):not([type=button]), textarea, select, [contenteditable]');
export const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
