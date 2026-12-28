// Shortcuts. They act on the chart only while the chart has the keyboard: never in a
// text field, a menu or a dialog.
import { S, emit, select, onlySelected, selectedCompanies, ownersOf, ownedBy, cardOf, nameOf, pickOf } from './state.mjs';
import { $, h, dialog, isTyping, toast, announce } from './dom.mjs';
import { undo, redo, canUndo, canRedo } from './edits.mjs';
import { fit, zoomBy, focusCard, reveal } from './canvas.mjs';
import { holdSpace } from './gestures.mjs';
import { newCompany, newSubsidiary, newSibling, editName, editShare } from './inline.mjs';
import { removeSelected, createOutline, moveAlong } from './actions.mjs';

const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const C = mac ? '⌘' : 'Ctrl';
const LIST = [
  ['Building the chart', [['Enter', 'Add a subsidiary of the selected company'], ['Tab', 'Add another company beside it'], ['N', 'Add a company'], ['F2', 'Rename, or change the %'], ['Delete', 'Delete what is selected'], [`${C} + G`, 'Put the selected companies in a group box'], ['Drag onto a company', 'Move it under that company'], ['Drag between two', 'Change the order'], ['Shift + ← →', 'Move it along its row'], ['Alt + drag', 'Place a card by hand']]],
  ['Getting around', [['Arrow keys', 'Move through owners and subsidiaries'], [`Shift or ${C} + click`, 'Select several'], ['Shift + drag', 'Select everything in an area'], [`${C} + A`, 'Select all companies'], ['Esc', 'Select nothing'], [`${C} and + − 0`, 'Zoom in, out, fit'], ['Space + drag', 'Move the view']]],
  ['Everywhere', [[`${C} + Z`, 'Undo'], [mac ? '⌘ + Shift + Z' : 'Ctrl + Y', 'Redo'], ['?', 'Show this list']]],
];
export const showHelp = () => dialog('Shortcuts', () => h('div.keys', LIST.map(([title, rows]) => h('section', h('h3', title), h('dl', rows.map(([k, what]) => [h('dt', h('kbd', k)), h('dd', what)]))))), { size: 'wide' });

function arrow(key) {
  const now = onlySelected('node') ?? onlySelected('box') ?? document.activeElement?.closest?.('[data-node]')?.dataset.node ?? selectedCompanies()[0];
  const cards = S.geometry?.nodes ?? [];
  const at = now && cardOf(now), mid = (n) => n.x + n.w / 2;
  let to;
  if (!at) [to] = cards;
  else if (key === 'ArrowUp') to = ownersOf(now).map((x) => cardOf(x.parent)).filter(Boolean).sort((a, b) => Math.abs(mid(a) - mid(at)) - Math.abs(mid(b) - mid(at)))[0];
  else if (key === 'ArrowDown') to = ownedBy(now).map((x) => cardOf(x.child)).filter(Boolean).sort((a, b) => a.y - b.y || a.x - b.x)[0];
  else {
    const dir = key === 'ArrowLeft' ? -1 : 1;
    to = cards.filter((n) => n !== at && Math.abs(n.y - at.y) < at.h && (mid(n) - mid(at)) * dir > 0).sort((a, b) => (mid(a) - mid(b)) * dir)[0];
  }
  if (!to) return;
  select(pickOf(to));
  reveal('node', to.id);
  focusCard(to.id);
}

function onKey(e) {
  if ($('editor').hidden || document.querySelector('dialog[open], .menu')) return;
  const cmd = e.ctrlKey || e.metaKey, k = e.key.length === 1 ? e.key.toLowerCase() : e.key, typing = isTyping(e.target);
  const act = (fn) => { e.preventDefault(); fn(); };
  if (cmd && k === 's') return act(() => toast('Your changes are saved as you make them.'));
  if (cmd && (k === '=' || k === '+')) return act(() => zoomBy(1.25));
  if (cmd && k === '-') return act(() => zoomBy(0.8));
  if (cmd && k === '0') return act(fit);
  if (typing) return undefined;
  if (cmd && (k === 'y' || (k === 'z' && e.shiftKey))) return act(() => { if (canRedo()) { redo(); announce('Redone'); } });
  if (cmd && k === 'z') return act(() => { if (canUndo()) { undo(); announce('Undone'); } });
  if (cmd && k === 'a') return act(() => select((S.geometry?.nodes ?? []).map(pickOf)));
  if (cmd && k === 'g') return act(() => { const ids = selectedCompanies(); if (ids.length) { createOutline('group', ids); emit('show', { tab: 'details', field: 'label' }); } else toast('Select the companies to group first.'); });
  if (cmd || e.altKey) return undefined;
  if (k === '?') return act(showHelp);
  if (k === 'Escape') { if (S.sel.length) act(() => select([])); return undefined; }

  // The rest belongs to the canvas; a button elsewhere keeps its own Enter and Tab.
  const onChart = e.target === document.body || !!e.target.closest?.('#viewport') && !e.target.closest('.canvas-ui');
  if (!onChart) return undefined;
  const node = onlySelected('node') ?? onlySelected('box'), edge = onlySelected('edge'), card = e.target.closest?.('[data-node]')?.dataset.node;
  if (k === ' ' && !card) return act(() => holdSpace(true));
  if ((k === 'Enter' || k === ' ') && card && card !== node) return act(() => { select(pickOf(cardOf(card))); announce(`${nameOf(card)} selected`); });
  if (k === ' ') return act(() => holdSpace(true));
  if (k === 'Enter' && node) return act(() => newSubsidiary(node));
  if (k === 'Enter' && edge) return act(() => editShare(edge));
  if (k === 'Tab' && !e.shiftKey && node) return act(() => newSibling(node));
  if (k === 'n') return act(newCompany);
  if (k === 'F2') return act(() => (node ? editName(node) : edge && editShare(edge)));
  if (k === 'Delete' || k === 'Backspace') return act(removeSelected);
  if (e.shiftKey && (k === 'ArrowLeft' || k === 'ArrowRight') && (card || selectedCompanies().length)) {
    const ids = selectedCompanies().length ? selectedCompanies() : [card];
    return act(() => moveAlong(ids, k === 'ArrowLeft' ? -1 : 1));
  }
  if (/^Arrow/.test(k)) return act(() => arrow(k));
  return undefined;
}
export function mount() {
  addEventListener('keydown', onKey);
  addEventListener('keyup', (e) => { if (e.key === ' ') holdSpace(false); });
  addEventListener('blur', () => holdSpace(false));
}
