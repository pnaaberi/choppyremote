// How the remote screen is shown and focused: display modes, the resolution
// and scale read-out, keyboard capture, and fullscreen.
//
// Scaling and pointer mapping are noVNC's own. It observes its container, so
// window resizes, fullscreen, browser zoom and fractional display scaling all
// go through the same code path and the pointer stays aligned. This module
// only chooses the mode and reports what is actually on screen.

import { byId, tokenPixels } from './dom.js';
import { savePrefs, ZOOM_LIMITS } from './prefs.js';
import { MACHINE } from './settings.js';

const MODIFIER_KEYS = new Set(['Control', 'Alt', 'Shift']);

// How long to wait for the server to announce that it accepts resolution
// requests, and for a requested change to show up.
const RESIZE_SUPPORT_WAIT_MS = 1500;
const RESIZE_RESULT_WAIT_MS = 3000;
const RESIZE_TOLERANCE_PIXELS = 2;

const TOOLBAR_HIDE_DELAY_MS = 700;

// Share of the window, at each edge, where 2× zoom already shows that edge
// of the desktop in full.
const ZOOM_EDGE_ZONE = 0.1;

export function createView({ app, session, prefs, notice, popovers }) {
  const screen = byId('screen');
  const toolbar = byId('toolbar');
  const revealStrip = byId('toolbar-reveal');
  const statusMeta = byId('status-meta');
  const focusHint = byId('focus-hint');
  const viewOnlyBadge = byId('badge-view-only');
  const fitButton = byId('btn-fit');
  const actualButton = byId('btn-actual');
  const zoomButton = byId('btn-zoom');
  const frame = byId('screen-frame');
  const fullscreenButton = byId('btn-fullscreen');
  const fullscreenIcon = byId('fullscreen-icon');
  const remoteResizeHelp = byId('remote-resize-help');
  const modeInputs = [...document.querySelectorAll('input[name="display-mode"]')];

  let attachedRfb = null;
  let configuredRfb = null;
  let canvas = null;
  let canvasWatchers = [];
  let resizeCheckTimer = null;
  let chordArmed = false;
  let toolbarHideTimer = null;

  // ----- read-out -----

  function geometry() {
    if (!canvas || canvas.width === 0) return null;
    const shown = canvas.getBoundingClientRect();
    return { width: canvas.width, height: canvas.height, scale: shown.width / canvas.width };
  }

  function updateReadout() {
    const size = session.state === 'connected' ? geometry() : null;
    statusMeta.hidden = !size;
    if (size) {
      statusMeta.textContent = `${size.width}×${size.height} · ${Math.round(size.scale * 100)}%`;
    }
    viewOnlyBadge.hidden = !(session.state === 'connected' && prefs.viewOnly);
  }

  // ----- keyboard capture -----

  function updateFocusHint() {
    const connected = session.state === 'connected';
    const captured = connected && document.activeElement === canvas;
    if (captured) app.dataset.keyboard = 'captured';
    else delete app.dataset.keyboard;

    // Short text first, because the toolbar truncates it in narrow windows;
    // the full explanation is in the tooltip.
    let hint = '';
    let explanation = '';
    if (connected && prefs.viewOnly) {
      hint = 'View only: input is not sent';
    } else if (captured) {
      hint = 'Ctrl+Alt+Shift releases the keyboard';
      explanation = `Typing now goes to ${MACHINE}. Press and release Ctrl+Alt+Shift together to bring the keyboard back to this page.`;
    } else if (connected) {
      hint = 'Click the desktop to type there';
    }
    focusHint.textContent = hint;
    focusHint.title = explanation;
    focusHint.hidden = hint === '';
  }

  function releaseKeyboard() {
    session.rfb?.blur();
    showToolbar();
    fitButton.focus();
  }

  function focusScreen() {
    if (session.state === 'connected') session.rfb?.focus({ preventScroll: true });
  }

  // Ctrl+Alt+Shift, pressed and released with no other key, hands the
  // keyboard back to this page. Acting on release keeps longer remote
  // shortcuts such as Ctrl+Alt+Shift+Arrow usable.
  function watchReleaseChord(event) {
    if (event.type === 'keydown') {
      chordArmed = MODIFIER_KEYS.has(event.key) && event.ctrlKey && event.altKey && event.shiftKey && !event.metaKey;
    } else if (chordArmed && MODIFIER_KEYS.has(event.key)) {
      chordArmed = false;
      releaseKeyboard();
    }
  }

  function onCanvasBlur() {
    chordArmed = false;
    // noVNC releases held keys when the window loses focus, but not when
    // focus moves to the toolbar. Do it here so no key stays down remotely.
    attachedRfb?._keyboard?._allKeysUp?.();
    updateFocusHint();
  }

  // ----- display modes -----

  function serverAcceptsResize(rfb) {
    // noVNC records this when the server announces ExtendedDesktopSize.
    return rfb._supportsSetDesktopSize === true;
  }

  function matchesViewer() {
    const size = geometry();
    const frame = screen.getBoundingClientRect();
    return (
      size !== null &&
      Math.abs(size.width - frame.width) <= RESIZE_TOLERANCE_PIXELS &&
      Math.abs(size.height - frame.height) <= RESIZE_TOLERANCE_PIXELS
    );
  }

  function fallBackToFit(reason) {
    setMode('fit');
    notice.show(`${reason} Showing the desktop with Fit to window instead.`);
  }

  // Remote resizing is only real if the server takes the request and the
  // framebuffer then changes. Both are checked; neither is assumed.
  function startRemoteResize(rfb) {
    const deadline = Date.now() + RESIZE_SUPPORT_WAIT_MS;
    const waitForSupport = () => {
      if (rfb !== session.rfb || prefs.displayMode !== 'remote') return;
      if (serverAcceptsResize(rfb)) {
        rfb.resizeSession = true;
        resizeCheckTimer = setTimeout(() => {
          if (rfb !== session.rfb || prefs.displayMode !== 'remote') return;
          if (!matchesViewer()) {
            fallBackToFit(
              `${MACHINE}'s desktop server refused the resolution change. It shares the physical display, whose resolution stays as it is.`,
            );
          }
        }, RESIZE_RESULT_WAIT_MS);
      } else if (Date.now() < deadline) {
        resizeCheckTimer = setTimeout(waitForSupport, 150);
      } else {
        fallBackToFit(
          `This session shares ${MACHINE}'s physical display, and its desktop server does not change resolution on request.`,
        );
      }
    };
    waitForSupport();
  }

  function applyMode() {
    clearTimeout(resizeCheckTimer);
    const mode = prefs.displayMode;
    fitButton.setAttribute('aria-pressed', String(mode === 'fit'));
    actualButton.setAttribute('aria-pressed', String(mode === 'actual'));
    // A pinch can leave any factor; the button shows only its own, 2×.
    zoomButton.setAttribute('aria-pressed', String(mode === 'zoom' && prefs.zoomFactor === 2));
    app.dataset.displayMode = mode;
    app.style.setProperty('--zoom-factor', String(prefs.zoomFactor));
    if (mode !== 'zoom') {
      frame.scrollLeft = 0;
      frame.scrollTop = 0;
    }
    for (const input of modeInputs) input.checked = input.value === mode;

    const rfb = session.rfb;
    if (!rfb || session.state !== 'connected') return;
    rfb.clipViewport = false;
    if (mode === 'remote' && !prefs.viewOnly) {
      rfb.scaleViewport = true; // fit covers the moment before the resize lands
      startRemoteResize(rfb);
    } else {
      rfb.resizeSession = false;
      rfb.scaleViewport = mode !== 'actual';
    }
    updateReadout();
  }

  // In 2× mode the frame scrolls so the pointer's place in the window matches
  // its place on the desktop: toward the left of the window shows the left of
  // the desktop, the middle the middle. Two allowances make edges easy to see:
  //   - the last ZOOM_EDGE_ZONE of the window toward each edge already shows
  //     that edge of the desktop in full, so the pointer need not touch the
  //     window's edge;
  //   - the desktop's edge then stops one --size-zoom-margin inside the window.
  // The desktop's own edges count, not the zoomed area's, which has margins
  // when the shapes differ. Runs in the capture phase, before noVNC reads the
  // event, so noVNC maps the pointer on the already panned canvas and the
  // remote pointer lands under the local one.
  function panAxis(pointer, frameStart, frameSize, canvasStart, canvasSize, scroll, maxScroll) {
    const margin = tokenPixels('--size-zoom-margin');
    // Canvas start in the frame's scrolled content.
    const offset = canvasStart - frameStart + scroll;
    const travel = canvasSize + 2 * margin - frameSize;
    let target;
    if (travel <= 0) {
      target = offset - (frameSize - canvasSize) / 2; // fits: keep it centred
    } else {
      const zone = frameSize * ZOOM_EDGE_ZONE;
      const along = Math.min(Math.max((pointer - frameStart - zone) / (frameSize - 2 * zone), 0), 1);
      target = offset - margin + along * travel;
    }
    return Math.min(Math.max(target, 0), maxScroll);
  }

  function followPointer(event) {
    // In touchpad mode a finger is not the pointer: touchpad.js pans to the
    // remote pointer instead. Following the finger here too made every new
    // touch jump to where it landed for a moment.
    if (event.pointerType === 'touch' && prefs.touchpad) return;
    panTo(event.clientX, event.clientY);
  }

  // Also used by touchpad.js, whose pointer moves without mouse events.
  // The element that scrolls in the current mode: the frame in zoom mode,
  // noVNC's own container at 1:1 (it scrolls when the desktop is larger than
  // the window). Fit has nothing to pan.
  function panScroller() {
    if (prefs.displayMode === 'zoom') return frame;
    if (prefs.displayMode === 'actual') return screen.firstElementChild;
    return null;
  }

  function panTo(clientX, clientY) {
    const scroller = panScroller();
    if (!scroller || !canvas) return;
    const box = scroller.getBoundingClientRect();
    const shown = canvas.getBoundingClientRect();
    if (box.width === 0 || box.height === 0 || shown.width === 0) return;
    const maxLeft = scroller.scrollWidth - scroller.clientWidth;
    const maxTop = scroller.scrollHeight - scroller.clientHeight;
    scroller.scrollLeft = panAxis(clientX, box.left, box.width, shown.left, shown.width, scroller.scrollLeft, maxLeft);
    scroller.scrollTop = panAxis(clientY, box.top, box.height, shown.top, shown.height, scroller.scrollTop, maxTop);
  }

  // ----- pinch zoom -----

  let pinchStart = null; // { factor, distance } when the pinch began

  // The current scale as a multiple of Fit, whatever the mode.
  function factorOfFit() {
    const size = geometry();
    const box = frame.getBoundingClientRect();
    if (!size || box.width === 0) return 1;
    const fit = Math.min(box.width / size.width, box.height / size.height);
    return size.scale / fit;
  }

  // Pinch from touchpad.js: zooms between Fit and ZOOM_LIMITS.max, live,
  // keeping anchor (the pointer) in view. Saved when the fingers lift.
  function pinch(phase, distance, anchor) {
    if (phase === 'gesturestart') {
      pinchStart = { factor: factorOfFit(), distance: Math.max(distance, 1) };
      return;
    }
    if (!pinchStart) return;
    if (phase === 'gesturemove') {
      const factor = Math.min(pinchStart.factor * (distance / pinchStart.distance), ZOOM_LIMITS.max);
      if (factor < ZOOM_LIMITS.min) {
        prefs.displayMode = 'fit';
      } else {
        prefs.displayMode = 'zoom';
        prefs.zoomFactor = Math.round(factor * 100) / 100;
      }
      applyMode();
      panTo(anchor.x, anchor.y);
      return;
    }
    pinchStart = null;
    savePrefs(prefs);
  }

  function setMode(mode) {
    prefs.displayMode = mode;
    savePrefs(prefs);
    applyMode();
  }

  function setViewOnly(viewOnly) {
    prefs.viewOnly = viewOnly;
    savePrefs(prefs);
    if (session.rfb) session.rfb.viewOnly = viewOnly;
    remoteResizeHelp.textContent = viewOnly
      ? 'Not available while View only is on.'
      : `Ask ${MACHINE} to change its own resolution to match this window. This changes the real desktop, including its monitor.`;
    applyMode();
    updateFocusHint();
  }

  // ----- attaching to a new connection -----

  function detach() {
    for (const stop of canvasWatchers) stop();
    canvasWatchers = [];
    clearTimeout(resizeCheckTimer);
    canvas = null;
    attachedRfb = null;
  }

  // noVNC builds a fresh canvas for every connection. Watch it for size
  // changes (remote resolution) and layout changes (scale).
  function attach(rfb) {
    detach();
    attachedRfb = rfb;
    canvas = screen.querySelector('canvas');
    if (!canvas) return;

    const attributeObserver = new MutationObserver(updateReadout);
    attributeObserver.observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] });
    const layoutObserver = new ResizeObserver(updateReadout);
    layoutObserver.observe(canvas);
    canvas.addEventListener('focus', updateFocusHint);
    canvas.addEventListener('blur', onCanvasBlur);
    canvasWatchers.push(
      () => attributeObserver.disconnect(),
      () => layoutObserver.disconnect(),
    );
  }

  // Called on every session change.
  function sync() {
    if (session.rfb !== attachedRfb) {
      if (session.rfb) attach(session.rfb);
      else detach();
    }
    if (session.state === 'connected' && configuredRfb !== session.rfb) {
      // First change after the handshake: apply the saved preferences once.
      configuredRfb = session.rfb;
      session.rfb.viewOnly = prefs.viewOnly;
      applyMode();
      focusScreen();
    }
    syncToolbarVisibility();
    updateReadout();
    updateFocusHint();
  }

  // ----- fullscreen -----

  function showToolbar() {
    clearTimeout(toolbarHideTimer);
    app.classList.add('toolbar-shown');
  }

  function hideToolbarSoon() {
    clearTimeout(toolbarHideTimer);
    toolbarHideTimer = setTimeout(() => {
      const inUse = popovers.isOpen() || toolbar.contains(document.activeElement) || toolbar.matches(':hover');
      // The toolbar stays while there is a panel to act on.
      if (!inUse && session.state === 'connected') app.classList.remove('toolbar-shown');
    }, TOOLBAR_HIDE_DELAY_MS);
  }

  function syncToolbarVisibility() {
    if (!app.classList.contains('is-fullscreen')) return;
    if (session.state === 'connected') hideToolbarSoon();
    else showToolbar();
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await app.requestFullscreen({ navigationUI: 'hide' });
    } catch {
      notice.show('The browser did not allow fullscreen. Use the window manager or F11 instead.');
    }
  }

  function onFullscreenChange() {
    const on = document.fullscreenElement === app;
    app.classList.toggle('is-fullscreen', on);
    app.classList.remove('toolbar-shown');
    revealStrip.hidden = !on;
    fullscreenButton.setAttribute('aria-label', on ? 'Exit fullscreen' : 'Enter fullscreen');
    fullscreenButton.dataset.tip = on ? 'Exit fullscreen' : 'Fullscreen';
    fullscreenIcon.setAttribute('href', on ? '#i-fullscreen-exit' : '#i-fullscreen');
    // Where the browser supports it, fullscreen also captures shortcuts the
    // system would otherwise keep (Alt+Tab, the Super key, Ctrl+W).
    if (on) navigator.keyboard?.lock?.().catch(() => {});
    else navigator.keyboard?.unlock?.();
    syncToolbarVisibility();
    focusScreen();
  }

  // ----- wiring -----

  screen.addEventListener('keydown', watchReleaseChord, true);
  screen.addEventListener('keyup', watchReleaseChord, true);
  fitButton.addEventListener('click', () => setMode('fit'));
  actualButton.addEventListener('click', () => setMode('actual'));
  zoomButton.addEventListener('click', () => {
    prefs.zoomFactor = 2;
    setMode('zoom');
  });
  frame.addEventListener('pointermove', followPointer, { capture: true, passive: true });
  frame.addEventListener('mousemove', followPointer, { capture: true, passive: true });
  fullscreenButton.addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  revealStrip.addEventListener('pointerenter', showToolbar);
  toolbar.addEventListener('pointerleave', syncToolbarVisibility);
  toolbar.addEventListener('focusout', syncToolbarVisibility);
  for (const input of modeInputs) {
    input.addEventListener('change', () => setMode(input.value));
  }
  window.addEventListener('resize', updateReadout);

  return { sync, applyMode, setViewOnly, geometry, focusScreen, panTo, pinch };
}
