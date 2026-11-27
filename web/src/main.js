// ChoppyRemote (any installation): wires the session, the screen view and the toolbar.

import { createBroadcast } from './broadcast.js';
import { createClipboard } from './clipboard.js';
import { consumeConnectMarker, createComputers } from './computers.js';
import { applyCursorChoice } from './cursor.js';
import { byId, el } from './dom.js';
import { createKeys } from './keys.js';
import { createNotice } from './notice.js';
import { createPanel } from './panel.js';
import { createPopovers } from './popovers.js';
import { loadPrefs, savePrefs } from './prefs.js';
import { RemoteSession } from './session.js';
import { BROADCAST_HOST, LOCAL_ACCESS } from './settings.js';
import { createTouchKeyboard } from './touchkeyboard.js';
import { createTouchpad } from './touchpad.js';
import { createView } from './view.js';
import { createWindowing } from './windowing.js';

const app = byId('app');
const connectButton = byId('btn-connect');
const viewOnlyInput = byId('opt-view-only');
const connectOnOpenInput = byId('opt-connect-on-open');
const touchpadInput = byId('opt-touchpad');
const detailsList = byId('details');

// The launcher's "Broadcast this computer" opens the page with this marker:
// no desktop connection, straight to Broadcast. Read before windowing.js
// tidies the address.
// Kept for this window (sessionStorage survives reloads), so a reload never
// turns a broadcast window into a remote-control one.
const BROADCAST_ONLY_FLAG = 'choppyremote.broadcast-only';
const BROADCAST_ONLY = (() => {
  try {
    if (location.hash === '#app-broadcast') sessionStorage.setItem(BROADCAST_ONLY_FLAG, '1');
    return sessionStorage.getItem(BROADCAST_ONLY_FLAG) === '1';
  } catch {
    return location.hash === '#app-broadcast';
  }
})();

const prefs = loadPrefs();
const notice = createNotice();

const session = new RemoteSession({
  screen: byId('screen'),
  webSocketUrl: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`,
  // Automated tests shorten the timeouts; nothing else reads this.
  timings: window.__CMR_TEST__?.timings,
  cursorMode: () => prefs.cursorMode,
});

function canSendInput() {
  return session.state === 'connected' && !prefs.viewOnly;
}

const computers = createComputers({
  session,
  onConnectHere: () => session.connect(),
  onBroadcast: BROADCAST_HOST ? () => openBroadcast() : null,
});
const keys = createKeys({ session, canSendInput });
const touchKeyboard = createTouchKeyboard({ session, canSendInput });
const clipboard = createClipboard({ session, canSendInput });
const popovers = createPopovers({
  onOpen: (panel) => {
    if (panel.id === 'pop-clipboard') clipboard.opened();
    if (panel.id === 'pop-settings') renderDetails();
    if (panel.id === 'pop-computers') refreshComputers();
  },
  onClose: ({ focus }) => {
    if (focus === 'screen') view.focusScreen();
  },
});
const view = createView({ app, session, prefs, notice, popovers });
const windowing = createWindowing({ session, notice });
createTouchpad({
  screen: byId('screen'),
  session,
  prefs,
  onPointerMove: (x, y) => view.panTo(x, y),
  onPinch: (phase, distance, anchor) => view.pinch(phase, distance, anchor),
});
const panel = createPanel({
  app,
  session,
  chooser: computers,
  onConnect: () => session.connect(),
  onCancel: () => session.disconnect(),
});

if (computers.hasChoice) popovers.register('btn-computers', 'pop-computers');
popovers.register('btn-cursor', 'pop-cursor');
popovers.register('btn-keys', 'pop-keys');
popovers.register('btn-clipboard', 'pop-clipboard');
popovers.register('btn-settings', 'pop-settings');

// Broadcast exists where this gateway, or another listed computer's, has a
// broadcast relay configured.
const broadcast = BROADCAST_HOST ? createBroadcast({ notice, host: BROADCAST_HOST }) : null;
if (broadcast) {
  byId('btn-broadcast').hidden = false;
  popovers.register('btn-broadcast', 'pop-broadcast');
}

function openBroadcast() {
  if (!broadcast || !byId('pop-broadcast').hidden) return;
  byId('btn-broadcast').click();
}

// Name the computer being broadcast once its own gateway says which device
// this is (in the app window on ChoppyPC: ChoppyPC).
function nameThisDevice() {
  const device = computers.thisDevice();
  // Only a name a status answer confirmed: from another device the page's own
  // computer is not the one whose screen would be shared.
  broadcast?.setDeviceName(device?.name ?? null);
}

// ----- computers -----

function refreshComputers() {
  const redraw = () => {
    nameThisDevice();
    if (!byId('pop-computers').hidden) computers.renderMenu();
    if (session.state === 'idle') panel.render({ force: true });
  };
  computers.renderMenu();
  computers.refresh(redraw);
}

// ----- connection details -----

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });

function renderDetails() {
  const status = session.gatewayStatus;
  const size = view.geometry();
  const connected = session.state === 'connected';
  const rows = [
    ['Address', location.host],
    ...(LOCAL_ACCESS
      ? [['Path', 'This computer or an SSH tunnel, no Tailscale']]
      : [
          ['Path', 'Tailscale, HTTPS and secure WebSocket'],
          ['Signed in as', status?.identity?.login ?? 'Not known until the first connection'],
          ['This device', status?.identity?.node ?? 'Not known until the first connection'],
        ]),
    ['Desktop', connected ? session.desktopName || 'Unnamed session' : 'Not connected'],
    ['Resolution', connected && size ? `${size.width} × ${size.height}` : 'Not connected'],
    ['Shown at', connected && size ? `${Math.round(size.scale * 100)}% of actual size` : 'Not connected'],
    ['Connected since', connected && session.connectedAt ? timeFormat.format(session.connectedAt) : 'Not connected'],
    ['Gateway version', status?.version ?? 'Not known until the first connection'],
  ];
  detailsList.replaceChildren(
    ...rows.flatMap(([name, value]) => [el('dt', { text: name }), el('dd', { text: value })]),
  );
}

// ----- toolbar -----

// The toolbar button always says what a click will do. It stays neutral:
// the emphasised action of each state is in the centre panel.
const CONNECT_BUTTON_LABEL = Object.freeze({ idle: 'Connect', failed: 'Connect', connected: 'Disconnect' });

function renderConnectButton() {
  connectButton.textContent = CONNECT_BUTTON_LABEL[session.state] ?? 'Cancel';
}

connectButton.addEventListener('click', () => {
  if (session.isBusy) session.disconnect();
  else session.connect();
});

viewOnlyInput.checked = prefs.viewOnly;
viewOnlyInput.addEventListener('change', () => {
  if (viewOnlyInput.checked) keys.releaseAll();
  view.setViewOnly(viewOnlyInput.checked);
  refreshInputTools();
});

// The cursor menu: choosing applies at once and closes it.
const cursorInputs = [...document.querySelectorAll('input[name="cursor-mode"]')];
for (const input of cursorInputs) {
  input.checked = input.value === prefs.cursorMode;
  input.addEventListener('change', () => {
    prefs.cursorMode = input.value;
    savePrefs(prefs);
    applyCursorChoice(session.rfb, prefs.cursorMode);
    popovers.close({ focus: 'screen' });
  });
}

touchpadInput.checked = prefs.touchpad;
touchpadInput.addEventListener('change', () => {
  prefs.touchpad = touchpadInput.checked;
  savePrefs(prefs);
});

connectOnOpenInput.checked = prefs.connectOnOpen;
connectOnOpenInput.addEventListener('change', () => {
  prefs.connectOnOpen = connectOnOpenInput.checked;
  savePrefs(prefs);
});

function refreshInputTools() {
  touchKeyboard.refresh();
  keys.refresh();
  clipboard.refresh();
}

// ----- session changes -----

let wasConnected = false;

session.addEventListener('change', () => {
  const connected = session.state === 'connected';
  if (wasConnected && !connected) {
    // The connection that carried held keys and clipboard text is gone.
    keys.reset();
    clipboard.reset();
  }
  wasConnected = connected;

  panel.render();
  view.sync();
  renderConnectButton();
  refreshInputTools();
  if (!byId('pop-settings').hidden) renderDetails();
  if (!byId('pop-computers').hidden) computers.renderMenu();
});

// Leaving the window must not leave a modifier held down on ChoppyMini.
window.addEventListener('blur', () => keys.releaseAll());
// Close the socket promptly when the page goes away. This only detaches the
// viewer; the desktop and its programs keep running.
window.addEventListener('pagehide', () => session.disconnect());

// ----- start -----

view.setViewOnly(prefs.viewOnly);
panel.render();
view.sync();
renderConnectButton();
refreshInputTools();

const openedToConnect = consumeConnectMarker();
const handedPassword = await windowing.receivePassword();
if (handedPassword !== null) session.adoptPassword(handedPassword);
// With more than one computer, a plain visit starts at the chooser. Arriving
// from another computer's chooser, from "Open in separate window" or in the
// launcher's app window means the choice is already made.
const choosing = computers.hasChoice && !openedToConnect && handedPassword === null && !windowing.isSeparateWindow;
nameThisDevice();
if (BROADCAST_ONLY) {
  // Broadcast only: show the chooser behind it, connect to nothing, ever.
  refreshComputers();
  if (broadcast) openBroadcast();
  else notice.show('Broadcast is not set up for this page. Nothing was connected.', { sticky: true });
} else if (choosing) refreshComputers();
else {
  // Learn this device's name for Broadcast without showing the chooser.
  if (broadcast) computers.refresh(nameThisDevice);
  if (prefs.connectOnOpen || openedToConnect || handedPassword !== null) session.connect();
}
