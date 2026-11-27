// Running the remote view in its own window, and keeping two windows from
// holding the desktop at the same time.
//
// Three ways to a separate window, best first:
//   1. The launcher's app window (a dedicated Firefox profile or Chromium's
//      --app mode): no tabs, toolbars or menus. The page cannot create one
//      itself, so it follows a choppyremote: link, which the desktop
//      hands to the launcher.
//   2. A browser pop-up window, which keeps a small address bar.
//   3. A tab, when the browser is set to turn new windows into tabs.
// "Open in separate window" tries a pop-up, and if the browser blocks it or
// turns it into a tab, goes to the launcher. Installations without the
// launcher (settings.launcher false) explain instead.

import { byId, el } from './dom.js';
import { MACHINE, SETTINGS } from './settings.js';

const WINDOW_NAME = 'choppyremote-window';
const CHANNEL_NAME = 'choppyremote';
// "#app-broadcast": the launcher's "Broadcast this computer" (main.js).
const APP_MARKERS = new Set(['#app', '#app-broadcast']);
const APP_FLAG = 'choppyremote.app-window';
const LAUNCHER_LINK = 'choppyremote:open';
const HANDOFF_WAIT_MS = 700;
const HANDOFF_OFFER_MS = 15000;
const TAB_CHECK_DELAY_MS = 400;
const DEFAULT_WINDOW = Object.freeze({ width: 1280, height: 840, margin: 80 });

// The launcher opens the page with "#app". Remember that for this window
// (reloads keep sessionStorage) and tidy the address.
function detectAppWindow() {
  try {
    if (APP_MARKERS.has(location.hash)) {
      sessionStorage.setItem(APP_FLAG, '1');
      history.replaceState(null, '', location.pathname);
    }
    if (sessionStorage.getItem(APP_FLAG) === '1') return true;
  } catch {
    // Without sessionStorage, fall through to the other signals.
  }
  return window.matchMedia('(display-mode: standalone)').matches;
}

// A new "window" that has exactly this window's outer size is a tab in this
// window: the browser diverted the pop-up. A real pop-up has its own size.
function openedAsTab(child) {
  try {
    return child.outerWidth === window.outerWidth && child.outerHeight === window.outerHeight;
  } catch {
    return false;
  }
}

export function createWindowing({ session, notice }) {
  const openButton = byId('btn-window');
  const windowId = crypto.randomUUID();
  const channel = 'BroadcastChannel' in window ? new BroadcastChannel(CHANNEL_NAME) : null;
  const isPopup = window.name === WINDOW_NAME;
  const isSeparateWindow = isPopup || detectAppWindow();
  let announced = false;

  // A window that is already separate does not offer to open another one.
  openButton.hidden = isSeparateWindow;

  // When any window connects, the others let go. One viewer per browser
  // keeps input unambiguous and avoids duplicate connections.
  session.addEventListener('change', () => {
    if (session.state === 'connected' && !announced) {
      announced = true;
      channel?.postMessage({ type: 'connected', windowId });
    } else if (session.state !== 'connected') {
      announced = false;
    }
  });
  channel?.addEventListener('message', (event) => {
    if (event.data?.type !== 'connected' || event.data.windowId === windowId) return;
    if (!session.isBusy) return;
    session.disconnect();
    notice.show(`The desktop is now open in another ChoppyRemote window. Connect here to bring it back.`, {
      sticky: true,
    });
  });

  // Asks the desktop to start the launcher, which opens the app window.
  // It must be a followed link: Firefox refuses custom-scheme links inside
  // frames (dom.block_external_protocol_in_iframes). Following one hands it to
  // the desktop and leaves this page loaded, connection included; measured in
  // Firefox 159 with and without a handler installed.
  function openThroughLauncher(reason) {
    if (!SETTINGS.launcher) {
      const tab = el('a', { href: location.pathname, target: '_blank', text: 'open a new tab' });
      notice.show([`${reason} Allow pop-ups for this page and try again, or `, tab, ' instead.'], { sticky: true });
      return;
    }
    const launcherLink = el('a', { href: LAUNCHER_LINK, hidden: '' });
    document.body.append(launcherLink);
    launcherLink.click();
    launcherLink.remove();
    const link = el('a', { href: location.pathname, target: '_blank', text: 'open a new tab instead' });
    notice.show(
      [
        `${reason} Starting the ChoppyRemote app window through the launcher; the browser may ask once ` +
          'whether to allow it. Enter the password in that window. This one stays connected until you ' +
          'disconnect it. If no window appears, the launcher is not installed on this computer: ',
        link,
        '.',
      ],
      { sticky: true },
    );
  }

  // Opens a pop-up and decides what it turned out to be.
  //
  // If this window knows the password, it is passed to a real pop-up once
  // that window asks, so it does not have to be typed again. It travels
  // between two windows of this same origin and is not stored. Nothing is
  // passed before the new window is known to be a pop-up and not a tab.
  openButton.addEventListener('click', () => {
    const width = Math.min(DEFAULT_WINDOW.width, screen.availWidth - DEFAULT_WINDOW.margin);
    const height = Math.min(DEFAULT_WINDOW.height, screen.availHeight - DEFAULT_WINDOW.margin);
    const child = window.open(location.pathname, WINDOW_NAME, `popup=yes,width=${width},height=${height}`);
    if (!child) {
      openThroughLauncher('The browser blocked the pop-up window.');
      return;
    }

    const password = session.peekPassword();
    let verdict = 'unknown'; // then 'popup' or 'tab'
    let childIsWaiting = false;

    const sendPassword = () => {
      if (password !== null) child.postMessage({ type: 'cmr-password', password }, location.origin);
    };
    const onMessage = (event) => {
      if (event.origin !== location.origin || event.source !== child) return;
      if (event.data?.type !== 'cmr-ready') return;
      if (verdict === 'popup') sendPassword();
      else childIsWaiting = true;
    };
    const stopListening = () => window.removeEventListener('message', onMessage);
    window.addEventListener('message', onMessage);
    setTimeout(stopListening, HANDOFF_OFFER_MS);

    // Give the browser a moment to place the new window, then see what it is.
    setTimeout(() => {
      if (openedAsTab(child)) {
        verdict = 'tab';
        stopListening();
        child.close();
        openThroughLauncher('This browser opens new windows as tabs.');
        return;
      }
      // A real pop-up carries on. This window stays connected until the new
      // one has connected and announced itself; then the handler above lets go.
      verdict = 'popup';
      if (childIsWaiting) sendPassword();
    }, TAB_CHECK_DELAY_MS);
  });

  // In a separate window: ask the window that opened this one for the
  // password it holds. Resolves to the password or null.
  function receivePassword() {
    const opener = window.opener;
    if (!isPopup || !opener) return Promise.resolve(null);
    return new Promise((resolve) => {
      const finish = (value) => {
        window.removeEventListener('message', onMessage);
        clearTimeout(timer);
        resolve(value);
      };
      const onMessage = (event) => {
        if (event.origin !== location.origin || event.source !== opener) return;
        if (event.data?.type !== 'cmr-password' || typeof event.data.password !== 'string') return;
        finish(event.data.password);
      };
      const timer = setTimeout(() => finish(null), HANDOFF_WAIT_MS);
      window.addEventListener('message', onMessage);
      try {
        opener.postMessage({ type: 'cmr-ready' }, location.origin);
      } catch {
        finish(null);
      }
    });
  }

  return { receivePassword, isSeparateWindow };
}
