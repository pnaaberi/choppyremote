// Clipboard panel. Text moves only when a button here is pressed:
//   - "Paste from this computer" reads the local clipboard into the text box,
//     where it can be checked before it is sent;
//   - text copied on ChoppyMini is held in this page and reaches the local
//     clipboard only through "Copy to this computer".
// Nothing is stored beyond the open page.

import { ENGINE, MACHINE } from './settings.js';
import { byId, writeClipboard } from './dom.js';
import { keysymForCharacter } from './keyhints.js';

const KEYSYM_RETURN = 0xff0d;
const KEYSYM_TAB = 0xff09;
const MAX_TYPED_CHARACTERS = 10000;
// Pause after each key press and release. The real server kept every
// character at 8 ms in scripts/x11vnc-keytest.py; this leaves a margin.
const TYPE_PAUSE_MS = 12;

// The key symbol for one character, or null for characters that are not typed.
function keysymFor(character) {
  const code = character.codePointAt(0);
  if (character === '\n') return KEYSYM_RETURN;
  if (character === '\t') return KEYSYM_TAB;
  if (code < 0x20 || code === 0x7f) return null;
  return keysymForCharacter(character);
}

function pause(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function countOutsideLatin1(text) {
  let count = 0;
  for (const character of text) {
    if (character.codePointAt(0) > 0xff) count += 1;
  }
  return count;
}

export function createClipboard({ session, canSendInput }) {
  const outgoing = byId('clip-out');
  const outgoingStatus = byId('clip-out-status');
  const incoming = byId('clip-in');
  const incomingStatus = byId('clip-in-status');
  const pasteLocalButton = byId('clip-paste-local');
  const sendButton = byId('clip-send');
  const typeButton = byId('clip-type');
  const copyLocalButton = byId('clip-copy-local');
  const mark = byId('clipboard-mark');
  let typingRun = 0;

  pasteLocalButton.addEventListener('click', async () => {
    try {
      // Browsers ask for permission, or show their own paste confirmation.
      outgoing.value = await navigator.clipboard.readText();
      outgoingStatus.textContent = 'Pasted. Check the text, then send it.';
    } catch {
      outgoing.focus();
      outgoingStatus.textContent =
        'The browser did not allow reading the clipboard. Paste into the box with Ctrl+V instead.';
    }
  });

  sendButton.addEventListener('click', () => {
    const text = outgoing.value;
    if (text === '' || !canSendInput()) return;
    session.rfb.clipboardPasteFrom(text);
    const lost = ENGINE.latin1ClipboardOnly ? countOutsideLatin1(text) : 0;
    outgoingStatus.textContent =
      lost > 0
        ? `Sent, but ${lost} character${lost === 1 ? '' : 's'} outside Western European text became "?". ` +
          `${MACHINE}'s desktop server carries Latin-1 clipboard text only; use Type as keystrokes for those.`
        : `Sent. Paste on ${MACHINE} with Ctrl+V.`;
  });

  typeButton.addEventListener('click', async () => {
    const characters = [...outgoing.value];
    if (characters.length === 0 || !canSendInput()) return;
    if (characters.length > MAX_TYPED_CHARACTERS) {
      outgoingStatus.textContent = `Typing is limited to ${MAX_TYPED_CHARACTERS.toLocaleString()} characters. Send longer text to the clipboard.`;
      return;
    }
    const run = ++typingRun;
    typeButton.disabled = true;
    let typed = 0;
    for (const character of characters) {
      if (run !== typingRun || !canSendInput()) break;
      const keysym = keysymFor(character);
      if (keysym !== null) {
        // Modifiers the layout needs are added in keyhints.js.
        session.rfb.sendKey(keysym, null, true);
        await pause(TYPE_PAUSE_MS);
        session.rfb?.sendKey(keysym, null, false);
        await pause(TYPE_PAUSE_MS);
      }
      typed += 1;
      if (typed % 25 === 0) outgoingStatus.textContent = `Typing… ${typed} of ${characters.length}`;
    }
    typeButton.disabled = !canSendInput();
    outgoingStatus.textContent =
      typed === characters.length
        ? `Typed ${typed} character${typed === 1 ? '' : 's'} on ${MACHINE}.`
        : `Stopped after ${typed} of ${characters.length} characters.`;
  });

  copyLocalButton.addEventListener('click', async () => {
    if (await writeClipboard(incoming.value)) {
      incomingStatus.textContent = "Copied to this computer's clipboard.";
    } else {
      incoming.focus();
      incoming.select();
      incomingStatus.textContent = 'The browser did not allow writing the clipboard. The text is selected: press Ctrl+C.';
    }
  });

  session.addEventListener('remoteclipboard', (event) => {
    incoming.value = event.detail.text;
    copyLocalButton.disabled = event.detail.text === '';
    incomingStatus.textContent = '';
    // A dot on the toolbar button says new remote text is waiting.
    if (byId('pop-clipboard').hidden) mark.hidden = false;
  });

  function refresh() {
    const enabled = canSendInput();
    sendButton.disabled = !enabled;
    typeButton.disabled = !enabled;
    if (!enabled) typingRun += 1; // stops a run in progress
  }

  // Forgets remote text when the connection that delivered it ends.
  function reset() {
    incoming.value = '';
    copyLocalButton.disabled = true;
    incomingStatus.textContent = '';
    mark.hidden = true;
  }

  function opened() {
    mark.hidden = true;
  }

  return { refresh, reset, opened };
}
