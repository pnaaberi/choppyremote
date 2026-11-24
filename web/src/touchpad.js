// Touch input that works like a laptop touchpad instead of a mouse.
//
// noVNC treats a touch as a mouse at the finger: the remote pointer jumps to
// wherever the finger lands, so a second stroke makes it jump, and a
// one-finger drag holds the left button. In touchpad mode:
//   - one finger moves the pointer by the distance moved, from where it is,
//     a little faster for quick strokes; no button is held;
//   - a tap clicks where the pointer is; two fingers right-click; three middle;
//     two taps in a row double-click;
//   - tap, then touch again and move: drag with the left button held, as on a
//     laptop touchpad. The button goes down as the finger starts to move, so
//     programs that treat a still, held button as something else (Pegline's
//     hold-to-annotate) see a drag;
//   - press and hold, then move: also a drag with the left button held;
//   - two-finger drag scrolls, at the pointer.
// Pinch zooms this page's view (onPinch), in either mode.
//
// noVNC turns touches into gesture events on its canvas (gesturestart,
// gesturemove, gestureend with detail.type). This module listens for them in
// the capture phase on the screen element, before noVNC's own handler, and
// either acts on them itself or hands noVNC a copy placed at the pointer.
// It uses three noVNC 1.7 internals: _handleMouseMove and _handleMouseButton,
// the same calls noVNC's own gesture code makes, and _cursor.move for the
// pointer image shown on touch devices.

const BUTTON = Object.freeze({ left: 0x1, middle: 0x2, right: 0x4, none: 0x0 });
const TAP_BUTTONS = Object.freeze({ onetap: BUTTON.left, twotap: BUTTON.right, threetap: BUTTON.middle });

// Pointer distance per finger distance: 1 for slow, careful strokes, rising
// to MAX_GAIN for quick ones, like a touchpad's acceleration.
const MAX_GAIN = 2.5;
const GAIN_PER_SPEED = 1.5; // extra gain per (page pixel per millisecond)

// A tap waits this long for a second touch: a drag then becomes tap-and-drag,
// a second tap a double-click. Typical of touchpads (libinput uses 180-300).
const TAP_WAIT_MS = 250;

// noVNC recognises a drag only after the finger has moved 50 page pixels.
// That movement is counted from where the finger came down, if recent.
const TOUCH_ORIGIN_MAX_AGE_MS = 1500;

export function createTouchpad({ screen, session, prefs, onPointerMove, onPinch }) {
  const copies = new WeakSet(); // events this module dispatched itself
  let pointer = null; // the remote pointer, in page coordinates
  let stroke = null; // { x, y, time } of the finger at the last move
  let touchOrigin = null; // { x, y, time } where the last single finger came down
  let pendingTap = null; // timer for a tap that may still become tap-and-drag
  let dragHeld = false; // the left button is down for a drag

  function target() {
    const rfb = session.rfb;
    const canvas = screen.querySelector('canvas');
    if (!rfb || !canvas || session.state !== 'connected') return null;
    return { rfb, canvas };
  }

  // The part of the desktop visible in the window. In 2× zoom the canvas is
  // larger than the window; the pointer stays where it can be seen.
  function visibleArea(canvas) {
    const shown = canvas.getBoundingClientRect();
    const frame = screen.parentElement.getBoundingClientRect();
    return {
      left: Math.max(shown.left, frame.left),
      top: Math.max(shown.top, frame.top),
      right: Math.min(shown.right, frame.right) - 1,
      bottom: Math.min(shown.bottom, frame.bottom) - 1,
    };
  }

  function clampTo(area, x, y) {
    return {
      x: Math.min(Math.max(x, area.left), area.right),
      y: Math.min(Math.max(y, area.top), area.bottom),
    };
  }

  // Moves the remote pointer to page position (x, y).
  function moveTo({ rfb, canvas }, x, y) {
    pointer = clampTo(visibleArea(canvas), x, y);
    // 2× zoom pans first, so the mapping below uses the panned canvas.
    onPointerMove?.(pointer.x, pointer.y);
    pointer = clampTo(visibleArea(canvas), pointer.x, pointer.y);
    const shown = canvas.getBoundingClientRect();
    rfb._handleMouseMove(pointer.x - shown.left, pointer.y - shown.top);
    rfb._cursor.move(pointer.x, pointer.y);
  }

  function button({ rfb, canvas }, mask) {
    const shown = canvas.getBoundingClientRect();
    rfb._handleMouseButton(pointer.x - shown.left, pointer.y - shown.top, mask);
  }

  function ensurePointer(context) {
    if (pointer) return;
    // First touch of a connection: start in the middle of what is visible.
    const area = visibleArea(context.canvas);
    moveTo(context, (area.left + area.right) / 2, (area.top + area.bottom) / 2);
  }

  function startStroke(detail) {
    stroke = { x: detail.clientX, y: detail.clientY, time: performance.now() };
  }

  // Moves the pointer by the finger's movement since the last event.
  function followStroke(context, detail) {
    if (!stroke) {
      startStroke(detail);
      return;
    }
    const now = performance.now();
    const dx = detail.clientX - stroke.x;
    const dy = detail.clientY - stroke.y;
    const speed = Math.hypot(dx, dy) / Math.max(now - stroke.time, 1);
    const gain = Math.min(1 + speed * GAIN_PER_SPEED, MAX_GAIN);
    stroke = { x: detail.clientX, y: detail.clientY, time: now };
    moveTo(context, pointer.x + dx * gain, pointer.y + dy * gain);
  }

  // Lets noVNC handle scrolling and pinching, at the pointer, not the finger.
  function forward(context, event) {
    const copy = new CustomEvent(event.type, {
      detail: { ...event.detail, clientX: pointer.x, clientY: pointer.y },
    });
    copies.add(copy);
    context.canvas.dispatchEvent(copy);
  }

  function click(context, mask) {
    button(context, mask);
    button(context, BUTTON.none);
  }

  // Sends a waiting tap's click now. Returns true if there was one.
  function flushTap(context) {
    if (!pendingTap) return false;
    clearTimeout(pendingTap);
    pendingTap = null;
    click(context, BUTTON.left);
    return true;
  }

  // Starts a one-finger stroke, counting the movement noVNC needed to
  // recognise it from where the finger came down.
  function beginStroke(context, detail) {
    const origin = touchOrigin && performance.now() - touchOrigin.time < TOUCH_ORIGIN_MAX_AGE_MS ? touchOrigin : null;
    startStroke(origin ? { clientX: origin.x, clientY: origin.y } : detail);
    if (origin) followStroke(context, detail);
  }

  function endDrag(context) {
    stroke = null;
    if (dragHeld) {
      dragHeld = false;
      button(context, BUTTON.none);
    }
  }

  // Safari has its own pinch events with the same names (gesturestart,
  // gesturechange, gestureend) and a number as detail. Over the desktop they
  // would zoom the whole page and confuse noVNC, so they stop here.
  function isSafariGesture(event) {
    return !(event instanceof CustomEvent) || event.detail === null || typeof event.detail !== 'object';
  }

  function onGesture(event) {
    if (copies.has(event)) return;
    if (isSafariGesture(event)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const context = target();
    if (!context) return;
    const { type } = event;
    const { detail } = event;

    // Pinch zooms this page in both modes.
    if (detail.type === 'pinch') {
      event.stopPropagation();
      const anchor = prefs.touchpad && pointer ? pointer : { x: detail.clientX, y: detail.clientY };
      onPinch?.(type, Math.hypot(detail.magnitudeX, detail.magnitudeY), anchor);
      return;
    }
    if (!prefs.touchpad) return;
    event.stopPropagation(); // noVNC's absolute handling does not see it
    ensurePointer(context);

    switch (detail.type) {
      case 'onetap':
        if (type !== 'gesturestart') break;
        // A second tap while the first waits: a double-click.
        if (flushTap(context)) click(context, BUTTON.left);
        else pendingTap = setTimeout(() => flushTap(context), TAP_WAIT_MS);
        break;
      case 'twotap':
      case 'threetap':
        if (type !== 'gesturestart') break;
        flushTap(context);
        click(context, TAP_BUTTONS[detail.type]);
        break;
      case 'drag':
        if (type === 'gesturestart') {
          // Right after a tap: tap-and-drag. The tap's click is dropped and
          // the button goes down as the finger starts to move.
          if (pendingTap) {
            clearTimeout(pendingTap);
            pendingTap = null;
            button(context, BUTTON.left);
            dragHeld = true;
          }
          beginStroke(context, detail);
        } else if (type === 'gesturemove') {
          followStroke(context, detail);
        } else {
          endDrag(context);
        }
        break;
      case 'longpress':
        if (type === 'gesturestart') {
          flushTap(context);
          startStroke(detail);
          button(context, BUTTON.left);
          dragHeld = true;
        } else if (type === 'gesturemove') {
          followStroke(context, detail);
        } else {
          endDrag(context);
        }
        break;
      default:
        // twodrag: scrolling, at the pointer
        flushTap(context);
        forward(context, event);
    }
  }

  // Where the last single finger came down; see beginStroke.
  screen.addEventListener(
    'touchstart',
    (event) => {
      touchOrigin =
        event.touches.length === 1
          ? { x: event.touches[0].clientX, y: event.touches[0].clientY, time: performance.now() }
          : null;
    },
    { capture: true, passive: true },
  );

  for (const type of ['gesturestart', 'gesturemove', 'gestureend', 'gesturechange']) {
    screen.addEventListener(type, onGesture, { capture: true, passive: false });
  }

  // A new connection starts with the pointer in the middle again.
  session.addEventListener('change', () => {
    if (session.state !== 'connected') {
      pointer = null;
      stroke = null;
      clearTimeout(pendingTap);
      pendingTap = null;
      dragHeld = false;
    }
  });

  // After using a mouse, touch continues from where the mouse left the
  // pointer. Touches themselves produce no mousemove (noVNC prevents them).
  screen.addEventListener('mousemove', (event) => {
    pointer = { x: event.clientX, y: event.clientY };
  });
}
