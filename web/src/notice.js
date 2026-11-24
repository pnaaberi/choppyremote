// One short message at the bottom of the viewer for things that happened
// outside the user's current focus: a fallback, a blocked pop-up, a takeover.

import { byId } from './dom.js';

const DEFAULT_VISIBLE_MS = 9000;

export function createNotice() {
  const box = byId('notice');
  const text = byId('notice-text');
  let timer = null;

  function hide() {
    clearTimeout(timer);
    box.hidden = true;
    text.replaceChildren();
  }

  // content: a string, or DOM nodes when the message carries a link.
  // sticky messages stay until dismissed.
  function show(content, { sticky = false } = {}) {
    clearTimeout(timer);
    text.replaceChildren(...(Array.isArray(content) ? content : [content]));
    box.hidden = false;
    if (!sticky) timer = setTimeout(hide, DEFAULT_VISIBLE_MS);
  }

  byId('notice-close').addEventListener('click', hide);
  return { show, hide };
}
