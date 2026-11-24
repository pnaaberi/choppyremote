// Adds the modifier a Finnish keyboard would hold when a symbol arrives
// without it.
//
// Why: ChoppyMini's desktop has two keyboard layouts loaded (Finnish, then
// US). x11vnc receives key symbols, not physical keys, and has to pick a key
// that produces the symbol. For a symbol sent with its modifier already held
// (AltGr+7 for "{"), it picks the Finnish key. For the same symbol sent bare,
// it picks the US layout's key while the Finnish layout is active, and the
// wrong character appears ("{" becomes "å"). Measured on the real server with
// scripts/x11vnc-keytest.py.
//
// Symbols arrive bare when no physical modifier is down at that moment:
// "Type as keystrokes", and characters composed with a dead key such as "~".
// Holding the Finnish modifier around the key makes both cases take the path
// that works. On a server with another layout the extra modifier is only a
// hint: x11vnc still adjusts modifiers to whatever its chosen key needs.

import keysymdef from '../../node_modules/@novnc/novnc/core/input/keysymdef.js';

const SHIFT_SYMBOLS = new Set('!"#¤%&/()=?`;:_>*^');
const ALTGR_SYMBOLS = new Set('@£$€{[]}\\~|');

const HINT_KEY = Object.freeze({
  shift: { keysym: 0xffe1, code: 'ShiftLeft' },
  altgr: { keysym: 0xfe03, code: 'AltRight' },
});

const SHIFT_KEYSYMS = new Set([0xffe1, 0xffe2]);
const ALTGR_KEYSYMS = new Set([0xfe03, 0xff7e]); // ISO_Level3_Shift, Mode_switch
// Control, Alt, Meta and Super: a shortcut is being typed, so leave it alone.
const SHORTCUT_KEYSYMS = new Set([0xffe3, 0xffe4, 0xffe7, 0xffe8, 0xffe9, 0xffea, 0xffeb, 0xffec]);

const UNICODE_KEYSYM_BASE = 0x01000000;
const KEYSYM_EURO = 0x20ac;

// The key symbol noVNC itself would send for a character.
export function keysymForCharacter(character) {
  return keysymdef.lookup(character.codePointAt(0));
}

function characterForKeysym(keysym) {
  if (keysym === KEYSYM_EURO) return '€';
  if (keysym >= 0x20 && keysym <= 0xff) return String.fromCharCode(keysym);
  if (keysym > UNICODE_KEYSYM_BASE) return String.fromCodePoint(keysym - UNICODE_KEYSYM_BASE);
  return null;
}

function hintFor(keysym) {
  const character = characterForKeysym(keysym);
  if (character === null) return null;
  if (SHIFT_SYMBOLS.has(character)) return 'shift';
  if (ALTGR_SYMBOLS.has(character)) return 'altgr';
  return null;
}

// Wraps rfb.sendKey for one connection. Every key the page sends goes
// through it: real typing, special keys and typed clipboard text.
export function installModifierHints(rfb) {
  const send = rfb.sendKey.bind(rfb);
  const held = new Set(); // modifier key symbols currently down

  function anyHeld(keysyms) {
    for (const keysym of held) {
      if (keysyms.has(keysym)) return true;
    }
    return false;
  }

  rfb.sendKey = (keysym, code, down) => {
    if (down === undefined) {
      rfb.sendKey(keysym, code, true);
      rfb.sendKey(keysym, code, false);
      return;
    }
    if (SHIFT_KEYSYMS.has(keysym) || ALTGR_KEYSYMS.has(keysym) || SHORTCUT_KEYSYMS.has(keysym)) {
      if (down) held.add(keysym);
      else held.delete(keysym);
      send(keysym, code, down);
      return;
    }

    const hint = down ? hintFor(keysym) : null;
    const modifierAlreadyChosen = anyHeld(SHIFT_KEYSYMS) || anyHeld(ALTGR_KEYSYMS) || anyHeld(SHORTCUT_KEYSYMS);
    if (hint && !modifierAlreadyChosen) {
      const modifier = HINT_KEY[hint];
      send(modifier.keysym, modifier.code, true);
      send(keysym, code, true);
      send(modifier.keysym, modifier.code, false);
      return;
    }
    send(keysym, code, down);
  };
}
