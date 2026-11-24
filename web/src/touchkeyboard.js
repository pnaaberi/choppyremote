// The phone's or tablet's own on-screen keyboard, for touch devices without a
// physical one.
//
// A touch screen shows its keyboard only for a focused text field, and the
// desktop is a canvas. The Keyboard button therefore focuses a hidden text
// box, and what is typed into it is sent to the remote computer as key
// presses: characters as their key symbols (through noVNC, so keyhints.js
// adds Finnish modifiers for x11vnc as for any typing), Backspace and Return
// as those keys. The box never keeps text; it holds two spaces so that
// Backspace always has something to delete and is reported.
//
// Phone keyboards send input events, not reliable key events, so this reads
// input events (inputType and data).

import { byId } from './dom.js';
import { keysymForCharacter } from './keyhints.js';

const KEYSYM = Object.freeze({ backspace: 0xff08, enter: 0xff0d });
const SENTINEL = '  ';

export function isTouchDevice() {
  return window.matchMedia('(any-pointer: coarse)').matches || navigator.maxTouchPoints > 0;
}

export function createTouchKeyboard({ session, canSendInput }) {
  const button = byId('btn-touch-keyboard');
  const input = byId('touch-keyboard-input');
  button.hidden = !isTouchDevice();

  function reset() {
    input.value = SENTINEL;
    input.setSelectionRange(SENTINEL.length, SENTINEL.length);
  }

  function tap(keysym) {
    session.rfb.sendKey(keysym, null, true);
    session.rfb.sendKey(keysym, null, false);
  }

  // Pressing the button must not take focus from the box: the keyboard would
  // close on press and reopen on release.
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'mouse') event.preventDefault();
  });

  // Must run inside the tap itself: phones open the keyboard only for a
  // focus that comes straight from a user's touch.
  button.addEventListener('click', () => {
    if (document.activeElement === input) {
      input.blur();
      return;
    }
    reset();
    input.focus({ preventScroll: true });
  });

  input.addEventListener('focus', () => button.setAttribute('aria-pressed', 'true'));
  input.addEventListener('blur', () => button.setAttribute('aria-pressed', 'false'));

  input.addEventListener('input', (event) => {
    if (canSendInput()) {
      switch (event.inputType) {
        case 'deleteContentBackward':
          tap(KEYSYM.backspace);
          break;
        case 'insertLineBreak':
        case 'insertParagraph':
          tap(KEYSYM.enter);
          break;
        case 'insertText':
        case 'insertReplacementText':
        case 'insertFromPaste':
        case 'insertCompositionText':
          for (const character of event.data ?? '') {
            if (character === '\n') {
              tap(KEYSYM.enter);
              continue;
            }
            const keysym = keysymForCharacter(character);
            if (keysym !== null) tap(keysym);
          }
          break;
        default:
          break;
      }
    }
    reset();
  });

  // A physical keyboard's Enter on some phones arrives only as a key event.
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && canSendInput()) {
      event.preventDefault();
      tap(KEYSYM.enter);
    }
  });

  function refresh() {
    button.disabled = !canSendInput();
    if (button.disabled && document.activeElement === input) input.blur();
  }

  return { refresh };
}
