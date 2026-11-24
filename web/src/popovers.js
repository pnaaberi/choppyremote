// Toolbar popovers: one open at a time, anchored under its button.
//
// While a popover is open a scrim covers the remote screen, so the click that
// dismisses the popover is not also delivered to ChoppyMini.

import { byId, tokenPixels } from './dom.js';

export function createPopovers({ onOpen, onClose }) {
  const viewer = byId('viewer');
  const scrim = byId('scrim');
  let current = null; // { button, panel }

  function place() {
    if (!current) return;
    const gap = tokenPixels('--space-3');
    const anchor = current.button.getBoundingClientRect();
    const frame = viewer.getBoundingClientRect();
    const top = Math.max(anchor.bottom - frame.top + gap, gap);
    // Right-align with the button, but never let the panel leave the viewer.
    const widest = frame.width - current.panel.offsetWidth - gap;
    const right = Math.min(Math.max(frame.right - anchor.right, gap), Math.max(widest, gap));
    current.panel.style.top = `${top}px`;
    current.panel.style.right = `${right}px`;
    current.panel.style.maxHeight = `${frame.height - top - gap}px`;
  }

  function close({ focus = 'none' } = {}) {
    if (!current) return;
    const { button, panel } = current;
    current = null;
    panel.hidden = true;
    scrim.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (focus === 'button') button.focus();
    onClose?.({ focus });
  }

  function open(button, panel) {
    close();
    current = { button, panel };
    panel.hidden = false;
    scrim.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    place();
    onOpen?.(panel);
    const first = panel.querySelector('button:not(:disabled), input:not(:disabled), textarea:not(:disabled)');
    (first ?? panel).focus();
  }

  function register(buttonId, panelId) {
    const button = byId(buttonId);
    const panel = byId(panelId);
    panel.tabIndex = -1;
    button.addEventListener('click', () => {
      if (current?.panel === panel) close({ focus: 'button' });
      else open(button, panel);
    });
  }

  scrim.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    close({ focus: 'screen' });
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && current) {
      event.stopPropagation();
      close({ focus: 'button' });
    }
  });
  window.addEventListener('resize', place);

  return { register, close, isOpen: () => current !== null };
}
