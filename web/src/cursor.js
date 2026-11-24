// Which cursor you see: the host's real one, a local copy, or both.
//
//   local  noVNC asks the server for the cursor's shape (the Cursor and VMware
//          cursor pseudo-encodings) and draws a copy here, where the mouse or
//          finger is: instant, but a copy.
//   host   those encodings are left out of the request, so the server draws
//          its real cursor into the picture, at its true position, a frame
//          behind the hand. x11vnc does that, and so does libvncserver inside
//          the patched krfb on ChoppyPC (deploy/choppypc/krfb-choppypc.patch).
//   both   as host, plus noVNC's small dot where you point.
//
// noVNC always asks for the shapes, so the encoding list is filtered on its
// way out: RFB.messages.clientEncodings is wrapped once, and each connection
// decides through the function registered for its socket. Changing the mode
// sends the list again; servers accept a new list at any time, and
// libvncserver sends the shape again when a viewer asks for it anew.

import RFB from '@novnc/novnc';

const CURSOR_ENCODINGS = new Set([
  -239, // pseudoEncodingCursor
  0x574d5664, // pseudoEncodingVMwareCursor
]);

const modeFor = new WeakMap(); // noVNC socket -> () => 'host' | 'local' | 'both'

const sendEncodings = RFB.messages.clientEncodings;
RFB.messages.clientEncodings = (sock, encodings) => {
  const mode = modeFor.get(sock)?.() ?? 'local';
  const kept = mode === 'local' ? encodings : encodings.filter((encoding) => !CURSOR_ENCODINGS.has(encoding));
  return sendEncodings(sock, kept);
};

// Called for each new connection, before its handshake.
export function attachCursorChoice(rfb, currentMode) {
  modeFor.set(rfb._sock, currentMode);
  rfb.showDotCursor = currentMode() === 'both';
}

// Applies a changed mode to a live connection.
export function applyCursorChoice(rfb, mode) {
  if (!rfb) return;
  if (mode !== 'local') {
    // Drop the local copy; the server draws the cursor into the picture now.
    rfb._cursorImage = RFB.cursors.none;
  }
  // The dot shows only while there is no local copy, so 'both' gets it.
  rfb.showDotCursor = mode === 'both';
  if (rfb._rfbConnectionState === 'connected') rfb._sendEncodings();
}
