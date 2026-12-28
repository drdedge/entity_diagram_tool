// Small controls over the canvas: "+" buttons on the card under the pointer, and a bar
// of actions for whatever is selected.
import { S, on, emit, select, selectedCompanies, onlySelected, company, companies, nameOf, holding, groups, perimeters, cardOf, linkOf } from './state.mjs';
import { $, h, icon, iconButton, menu, render, plural } from './dom.mjs';
import { screenBox, textSize } from './canvas.mjs';
import { newSubsidiary, newOwner, editShare } from './inline.mjs';
import { setRole, removeSelected, createOutline, setOutline, align, resetPosition, isMoved, rowOf, moveAlong, canGroup, groupAsOne, showAll } from './actions.mjs';
import { ROLES, LINK_TYPES, roleOf, roleWord, roleSwatch, pctText } from './words.mjs';

let hovered = null, hideTimer, busy = false;

/** On a large chart the names are too small to read, so say whose card this is. */
function nameTip(id) {
  const tip = $('nameTip'), b = id && !busy && textSize(id) < 9 && screenBox('node', id);
  tip.hidden = !b;
  if (!b) return;
  tip.textContent = [nameOf(id), roleOf(company(id)) && roleWord(roleOf(company(id)))].filter(Boolean).join(' · ');
  const room = $('viewport').clientWidth, w = tip.offsetWidth;
  tip.style.left = `${Math.max(8, Math.min(room - w - 8, b.x + b.w / 2 - w / 2))}px`;
  tip.style.top = `${b.y > 60 ? b.y - tip.offsetHeight - 20 : b.y + b.h + 20}px`;
}

function placePlus() {
  const host = $('plus');
  const id = hovered && cardOf(hovered) ? hovered : onlySelected('node');
  const b = id && !busy && screenBox('node', id);
  host.hidden = !b || b.h < 28; // too small to share with buttons; the bar at the foot has the same two
  if (!b) return;
  host.dataset.id = id;
  const [up, down] = host.children;
  const named = companies().length < 2; // on the first card, say what each of them does
  const out = b.h < 80 || named ? 11 : 0; // on a small card they sit outside, clear of the name and of the % beside the line
  host.classList.toggle('named', named);
  up.style.left = down.style.left = `${b.x + b.w / 2 - (named ? 0 : out)}px`;
  up.style.top = `${b.y - out}px`;
  down.style.top = `${b.y + b.h + out}px`;
  up.title = `Add an owner of ${nameOf(id)}`; down.title = `Add a subsidiary of ${nameOf(id)}`;
}

const roleMenu = (btn, ids) => {
  const now = new Set(ids.map((id) => roleOf(company(id))));
  menu(btn, ROLES.map(([v, label]) => ({ label, swatch: v ? roleSwatch(v, S.theme) : ['transparent', '#c9ced6'], checked: now.size === 1 && now.has(v), run: () => setRole(ids, v) })));
};
const outlineMenu = (btn, type, ids) => {
  const list = type === 'group' ? groups() : perimeters();
  if (!list.length) { createOutline(type, ids); emit('show', { tab: 'details', field: 'label' }); return; }
  menu(btn, [...list.map((g) => ({ label: `Add to ${g.label}`, run: () => setOutline(type, g.id, { members: [...new Set([...g.members, ...ids])] }) })),
    '-', { label: type === 'group' ? 'New group box' : 'New guarantor outline', icon: 'plus', run: () => { createOutline(type, ids); emit('show', { tab: 'details', field: 'label' }); } }]);
};

function drawBar() {
  const bar = $('selbar'), ids = selectedCompanies();
  bar.hidden = !S.sel.length || busy;
  if (bar.hidden) return;
  const b = (label, name, fn, cls = '') => h(`button${cls}`, { type: 'button', onclick: (e) => fn(e.currentTarget) }, name && icon(name), h('span', label));
  const rule = () => h('i.rule');
  const del = iconButton('trash', 'Delete', () => removeSelected(), { class: 'danger' });
  const along = () => (rowOf(ids).length ? [iconButton('left', 'Move left (Shift + ←)', () => moveAlong(ids, -1)), iconButton('right', 'Move right (Shift + →)', () => moveAlong(ids, 1))] : []);
  const details = h('button.to-details', { type: 'button', onclick: () => emit('show', { tab: 'details' }) }, 'Edit');
  let items;
  if (ids.length === 1 && S.sel.length === 1) {
    const [id] = ids, row = along();
    items = [b('Subsidiary', 'plus', () => newSubsidiary(id)), b('Owner', 'plus', () => newOwner(id)), row.length ? [rule(), row] : null,
      isMoved(id) ? b('Reset position', null, () => resetPosition(ids)) : null, details, rule(), del];
  } else if (ids.length > 1) {
    items = [h('span.count-text', plural(ids.length, 'company', 'companies')), rule(), b('Role', 'down', (e) => roleMenu(e, ids), '.flip'), b('Group box', 'group', (e) => outlineMenu(e, 'group', ids)), b('Guarantor outline', 'ring', (e) => outlineMenu(e, 'overlay', ids)), canGroup(ids) ? b('Show as one box', null, () => groupAsOne(ids)) : null,
      b('Line up', 'down', (e) => menu(e, [{ label: 'In one row', run: () => align('row') }, { label: 'On one centre line', run: () => align('centre') },
        ids.length > 2 ? { label: 'Space evenly', run: () => align('spread') } : null, ids.some(isMoved) ? { label: 'Reset positions', run: () => resetPosition(ids) } : null]), '.flip'), along(), details, rule(), del];
  } else {
    const one = S.sel.length === 1 ? S.sel[0] : null, x = one?.type === 'edge' && holding(one.id);
    const line = one?.type === 'link' && linkOf(one.id);
    items = line ? [h('span.count-text', `${LINK_TYPES.find(([v]) => v === line.type)[1]}: ${nameOf(line.from)} → ${nameOf(line.to)}`), rule(), details, del]
      : one?.type === 'box' ? [h('span.count-text', nameOf(one.id)), rule(), b('Show each company', null, () => showAll(one.id)), details]
      : x ? [h('span.count-text', `${nameOf(x.parent)} owns ${pctText(x.pct) || 'a share'} of ${nameOf(x.child)}`), rule(), b('Change %', null, () => editShare(one.id)), details, del]
      : [h('span.count-text', one ? [...groups(), ...perimeters()].find((g) => g.id === one.id)?.label ?? '' : plural(S.sel.length, 'item')), rule(),
        one && b('Select companies', null, () => select([...groups(), ...perimeters()].find((g) => g.id === one.id).members.map((id) => ({ type: 'node', id })))), details, del];
  }
  render(bar, items);
}

export function mount() {
  $('plus').append(iconButton('plus', 'Add an owner', () => newOwner($('plus').dataset.id), { tabindex: -1 }), iconButton('plus', 'Add a subsidiary', () => newSubsidiary($('plus').dataset.id), { tabindex: -1 }));
  for (const [i, words] of ['Owner', 'Subsidiary'].entries()) $('plus').children[i].append(h('span', words));
  $('plus').addEventListener('pointerenter', () => clearTimeout(hideTimer));
  $('plus').addEventListener('pointerover', () => clearTimeout(hideTimer));
  on('hover', (id) => {
    clearTimeout(hideTimer);
    nameTip(id);
    if (id) { hovered = id; placePlus(); } else hideTimer = setTimeout(() => { hovered = null; placePlus(); }, 220);
  });
  const quiet = (on) => { busy = on; nameTip(null); placePlus(); drawBar(); };
  on('dragging', quiet); on('editing', quiet);
  on('view', () => { placePlus(); nameTip(null); });
  on('doc', () => { placePlus(); drawBar(); });
  on('select', () => { placePlus(); drawBar(); });
}
