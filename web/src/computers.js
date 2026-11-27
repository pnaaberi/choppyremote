// Choosing which computer to control: ChoppyMini, ChoppyPC, or any other
// installation listed in the gateway configuration (settings.computers).
//
// The same list appears in two places: in the centre panel when the page
// opens, and in a menu under the computer's name in the toolbar. Each row says
// whether that computer is ready for this device, read from its own gateway.
// Choosing this computer connects here; choosing another opens its page with
// #connect, which connects there at once. Each computer asks for its own
// password; nothing is carried between them.

import { fetchStatus } from './api.js';
import { byId, el } from './dom.js';
import { SETTINGS } from './settings.js';

const STATUS_TIMEOUT_MS = 4000;
export const CONNECT_MARKER = '#connect';

// What a row shows for one status answer.
function describe(result, isThisDevice) {
  if (isThisDevice) return { tone: 'idle', note: "This device: you're using it", usable: false };
  if (!result) return { tone: 'idle', note: 'Checking…', usable: true };
  switch (result.kind) {
    case 'ok': {
      const { vnc, lockout } = result.status;
      if (lockout?.locked) {
        const minutes = Math.max(1, Math.ceil(lockout.retryAfterSeconds / 60));
        return { tone: 'danger', note: `Locked out for about ${minutes} min after wrong passwords`, usable: true };
      }
      if (!vnc.available) return { tone: 'busy', note: 'Online, desktop not available', usable: true };
      return { tone: 'ok', note: 'Ready', usable: true };
    }
    case 'forbidden':
      return { tone: 'danger', note: 'Not allowed from this device', usable: false };
    case 'gateway-down':
      return { tone: 'danger', note: 'Online, remote service not running', usable: true };
    case 'unreachable':
      return { tone: 'danger', note: 'Offline or asleep', usable: true };
    default:
      return { tone: 'danger', note: 'Not answering as expected', usable: true };
  }
}

// onBroadcast: when set, the row of the computer this browser runs on offers
// Broadcast (share its screen read-only), since controlling it from itself
// makes no sense.
export function createComputers({ session, onConnectHere, onBroadcast }) {
  const computers = SETTINGS.computers;
  const hasChoice = computers.length > 1;
  const menuButton = byId('btn-computers');
  const menuList = byId('computer-list-menu');
  const results = new Map(); // origin -> latest fetchStatus result
  let myNode = null; // this device, from this computer's own status
  let refreshing = null;

  if (hasChoice) {
    menuButton.disabled = false;
    menuButton.dataset.tip = 'Choose a computer';
    // An SVG element has no hidden property; remove the attribute itself.
    menuButton.querySelector('.brand-chevron').removeAttribute('hidden');
  }

  function row(computer) {
    const result = results.get(computer.origin);
    // Also when this page is that computer's own: controlling a desktop from
    // itself only mirrors it, so that row offers Broadcast, not Connect.
    const isThisDevice = myNode !== null && computer.node === myNode;
    const view = describe(result, isThisDevice);
    let action = null;
    if (isThisDevice && onBroadcast) {
      action = el('button', { type: 'button', class: 'button', text: 'Broadcast' });
      action.addEventListener('click', onBroadcast);
    } else if (computer.self) {
      if (session.state === 'connected') view.note = 'Connected';
      else if (!session.isBusy && view.usable) {
        action = el('button', { type: 'button', class: 'button button-primary', text: 'Connect' });
        action.addEventListener('click', onConnectHere);
      }
    } else if (view.usable) {
      action = el('a', { class: 'button', href: `${computer.origin}/${CONNECT_MARKER}`, text: 'Open' });
    }
    const item = el('li', { class: 'computer', 'data-tone': view.tone, 'data-origin': computer.origin }, [
      el('span', { class: 'computer-dot', 'aria-hidden': 'true' }),
      el('span', { class: 'computer-text' }, [
        el('span', { class: 'computer-name', text: computer.name }),
        el('span', { class: 'computer-note', text: view.note }),
      ]),
      ...(action ? [action] : []),
    ]);
    if (computer.self) item.setAttribute('aria-current', 'true');
    return item;
  }

  function list() {
    return computers.map(row);
  }

  // Ask every computer's gateway, in parallel. Rows update as answers come in.
  function refresh(onUpdate) {
    if (!hasChoice) return Promise.resolve();
    if (refreshing) return refreshing;
    refreshing = Promise.all(
      computers.map(async (computer) => {
        const result = await fetchStatus(STATUS_TIMEOUT_MS, computer.self ? '' : computer.origin);
        results.set(computer.origin, result);
        if (computer.self && result.kind === 'ok') myNode = result.status.identity?.node ?? null;
        onUpdate();
      }),
    ).finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  function renderMenu() {
    menuList.replaceChildren(...list());
  }

  // The listed computer this browser runs on, once a status answer told us.
  function thisDevice() {
    return computers.find((computer) => myNode !== null && computer.node === myNode) ?? null;
  }

  return { hasChoice, list, refresh, renderMenu, thisDevice };
}

// True once if the page was opened by choosing it in another computer's
// chooser; the marker is removed so a reload does not count again.
export function consumeConnectMarker() {
  if (location.hash !== CONNECT_MARKER) return false;
  history.replaceState(null, '', location.pathname + location.search);
  return true;
}
