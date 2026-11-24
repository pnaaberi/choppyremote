// Special keys: combinations the local browser or desktop would swallow, and
// modifiers that can be held down for the next keys or clicks.

import { MACHINE } from './settings.js';
import { byId, el } from './dom.js';

// X11 key symbols and the matching DOM codes.
const KEY = Object.freeze({
  ctrl: { keysym: 0xffe3, code: 'ControlLeft' },
  alt: { keysym: 0xffe9, code: 'AltLeft' },
  shift: { keysym: 0xffe1, code: 'ShiftLeft' },
  super: { keysym: 0xffeb, code: 'MetaLeft' },
  escape: { keysym: 0xff1b, code: 'Escape' },
  tab: { keysym: 0xff09, code: 'Tab' },
  delete: { keysym: 0xffff, code: 'Delete' },
  f4: { keysym: 0xffc1, code: 'F4' },
  f11: { keysym: 0xffc8, code: 'F11' },
  print: { keysym: 0xff61, code: 'PrintScreen' },
  l: { keysym: 0x6c, code: 'KeyL' },
  n: { keysym: 0x6e, code: 'KeyN' },
  t: { keysym: 0x74, code: 'KeyT' },
  w: { keysym: 0x77, code: 'KeyW' },
});

const LATCHES = [
  { id: 'ctrl', label: 'Ctrl' },
  { id: 'alt', label: 'Alt' },
  { id: 'shift', label: 'Shift' },
  { id: 'super', label: 'Super' },
];

// Ctrl+Alt+Backspace is deliberately absent: on ChoppyMini it ends the
// desktop session.
const COMBOS = [
  { label: 'Ctrl+Alt+Del', keys: ['ctrl', 'alt', 'delete'] },
  { label: 'Esc', keys: ['escape'] },
  { label: 'Tab', keys: ['tab'] },
  { label: 'Alt+Tab', keys: ['alt', 'tab'], hint: 'Switch window' },
  { label: 'Alt+F4', keys: ['alt', 'f4'], hint: 'Close window' },
  { label: 'Super', keys: ['super'], hint: 'Open the menu' },
  { label: 'Ctrl+W', keys: ['ctrl', 'w'] },
  { label: 'Ctrl+T', keys: ['ctrl', 't'] },
  { label: 'Ctrl+N', keys: ['ctrl', 'n'] },
  { label: 'F11', keys: ['f11'] },
  { label: 'PrtSc', keys: ['print'], hint: 'Print Screen' },
  { label: 'Ctrl+Alt+T', keys: ['ctrl', 'alt', 't'], hint: 'Open a terminal' },
  { label: 'Ctrl+Alt+L', keys: ['ctrl', 'alt', 'l'], hint: 'Lock the screen' },
];

export function createKeys({ session, canSendInput }) {
  const note = byId('keys-note');
  const latchButtons = new Map();
  const held = new Set();
  const buttons = [];

  function send(name, down) {
    const key = KEY[name];
    session.rfb?.sendKey(key.keysym, key.code, down);
  }

  function sendCombo(names) {
    for (const name of names) send(name, true);
    for (const name of [...names].reverse()) send(name, false);
  }

  function setLatch(id, down) {
    if (down === held.has(id)) return;
    send(id, down);
    if (down) held.add(id);
    else held.delete(id);
    latchButtons.get(id).setAttribute('aria-pressed', String(down));
  }

  // Lets go of every held modifier, on ChoppyMini and in this panel.
  function releaseAll() {
    for (const id of [...held]) setLatch(id, false);
  }

  // Forgets held modifiers without sending anything: the connection that
  // carried them is gone, and the server drops them with it.
  function reset() {
    held.clear();
    for (const button of latchButtons.values()) button.setAttribute('aria-pressed', 'false');
  }

  for (const latch of LATCHES) {
    const button = el('button', { type: 'button', class: 'key', 'aria-pressed': 'false', text: latch.label });
    button.addEventListener('click', () => setLatch(latch.id, !held.has(latch.id)));
    latchButtons.set(latch.id, button);
    buttons.push(button);
  }
  byId('key-latches').append(...latchButtons.values());

  for (const combo of COMBOS) {
    const button = el('button', { type: 'button', class: 'key', text: combo.label });
    if (combo.hint) button.title = combo.hint;
    button.addEventListener('click', () => sendCombo(combo.keys));
    buttons.push(button);
    byId('key-combos').append(button);
  }

  function refresh() {
    const enabled = canSendInput();
    for (const button of buttons) button.disabled = !enabled;
    if (enabled) note.textContent = `Sent to ${MACHINE}, not to this computer.`;
    else if (session.state === 'connected') note.textContent = 'View only is on, so keys are not sent.';
    else note.textContent = 'Connect first to send keys.';
  }

  return { refresh, releaseAll, reset };
}
