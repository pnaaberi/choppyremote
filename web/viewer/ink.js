// Pointing and disappearing ink on the watch page.
//
// Positions travel as fractions (0..1) of the shared picture, so they mean
// the same spot on every screen size. The picture is letterboxed inside the
// video element (object-fit: contain), so every conversion goes through the
// picture's rectangle, not the element's.
//
// Other viewers' cursors and ink are drawn here only while the broadcaster's
// on-screen overlay is not showing them: when it is, they are already part of
// the picture, and drawing them again would show everything twice.

const SEND_EVERY_MS = 50; // pointer and ink updates, at most 20 a second
const INK_POINTS_PER_MESSAGE = 32;
const INK_HOLD_MS = 2500; // ink stays fully visible this long after the stroke ends
const INK_FADE_MS = 1000;
const OWN_INK_ECHO_MS = 700; // with the overlay, the picture shows our ink back soon
const CURSOR_IDLE_MS = 3000;
const CURSOR_GONE_MS = 15_000;
const INK_WIDTH = 3;
const MAX_POINTS_PER_STROKE = 2000;
const MAX_STROKES = 64;
const STROKE_OPEN_MS = 10_000; // a stroke that never ends still fades

export function createInk({ stage, video, canvas, cursorLayer, tool, handle, penButton, send }) {
  const context = canvas.getContext('2d');
  let enabled = false; // the broadcaster allows pointing and drawing
  let overlay = false; // the broadcaster's screen overlay draws everyone's
  let watching = false;
  let paused = false; // nothing to point at while the picture is paused
  let colour = '#ffffff';
  let penOn = false;
  let strokeCounter = 0;
  let drawing = null; // { id, points (all), pending (unsent) }
  let lastPointerSent = 0;
  let pointerTimer = 0;
  let pendingPointer = null;
  let frame = 0;
  // key "viewer:stroke" → { colour, points, endedAt, own }
  const strokes = new Map();
  // viewer → { element, x, y, seenAt }
  const cursors = new Map();

  // ----- geometry -----

  function pictureRect() {
    const box = video.getBoundingClientRect();
    const width = video.videoWidth || 16;
    const height = video.videoHeight || 9;
    const scale = Math.min(box.width / width, box.height / height);
    const shownWidth = width * scale;
    const shownHeight = height * scale;
    return {
      left: box.left + (box.width - shownWidth) / 2,
      top: box.top + (box.height - shownHeight) / 2,
      width: shownWidth,
      height: shownHeight,
    };
  }

  function toFraction(clientX, clientY) {
    const rect = pictureRect();
    const x = (clientX - rect.left) / rect.width;
    const y = (clientY - rect.top) / rect.height;
    return x < 0 || x > 1 || y < 0 || y > 1 ? null : [x, y];
  }

  // Layout is measured once per frame, not per point.
  let frameGeometry = null;
  function toStage([x, y]) {
    const { rect, base } = frameGeometry ?? { rect: pictureRect(), base: stage.getBoundingClientRect() };
    return [rect.left - base.left + x * rect.width, rect.top - base.top + y * rect.height];
  }

  function sizeCanvas() {
    const ratio = window.devicePixelRatio || 1;
    const { width, height } = stage.getBoundingClientRect();
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  // ----- drawing -----

  function strokeAlpha(stroke, now) {
    if (stroke.endedAt === null) return 1;
    const hold = stroke.own && overlay ? OWN_INK_ECHO_MS : INK_HOLD_MS;
    const age = now - stroke.endedAt - hold;
    return age <= 0 ? 1 : Math.max(0, 1 - age / INK_FADE_MS);
  }

  function draw() {
    frame = 0;
    sizeCanvas();
    const base = stage.getBoundingClientRect();
    frameGeometry = { rect: pictureRect(), base };
    context.clearRect(0, 0, base.width, base.height);
    const now = performance.now();
    for (const [key, stroke] of strokes) {
      if (stroke.endedAt === null && now - stroke.startedAt > STROKE_OPEN_MS) stroke.endedAt = now;
      const alpha = strokeAlpha(stroke, now);
      if (alpha <= 0) {
        strokes.delete(key);
        continue;
      }
      if (!stroke.own && overlay) continue; // already in the picture
      if (stroke.points.length === 0) continue;
      context.globalAlpha = alpha;
      context.strokeStyle = stroke.colour;
      context.lineWidth = INK_WIDTH;
      context.lineCap = 'round';
      context.lineJoin = 'round';
      context.shadowColor = 'rgb(0 0 0 / 0.6)';
      context.shadowBlur = 2;
      context.beginPath();
      stroke.points.forEach((point, index) => {
        const [x, y] = toStage(point);
        if (index === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
      });
      if (stroke.points.length === 1) {
        const [x, y] = toStage(stroke.points[0]);
        context.lineTo(x + 0.1, y);
      }
      context.stroke();
    }
    context.globalAlpha = 1;
    renderCursors(now);
    frameGeometry = null;
    if (strokes.size > 0 || cursors.size > 0) scheduleDraw();
  }

  function scheduleDraw() {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  function renderCursors(now) {
    for (const [id, cursor] of cursors) {
      if (now - cursor.seenAt > CURSOR_GONE_MS || cursor.x === null) {
        cursor.element.remove();
        cursors.delete(id);
        continue;
      }
      const hidden = overlay || !watching;
      cursor.element.hidden = hidden;
      if (hidden) continue;
      const [x, y] = toStage([cursor.x, cursor.y]);
      cursor.element.style.transform = `translate(${x}px, ${y}px)`;
      cursor.element.dataset.idle = String(now - cursor.seenAt > CURSOR_IDLE_MS);
    }
  }

  // ----- what arrives from other viewers -----

  function remotePointer(message) {
    let cursor = cursors.get(message.viewer);
    if (message.x === null) {
      if (cursor) cursor.x = null;
      scheduleDraw();
      return;
    }
    if (!cursor) {
      const element = document.createElement('div');
      element.className = 'cursor';
      const dot = document.createElement('span');
      dot.className = 'cursor-dot';
      const name = document.createElement('span');
      name.className = 'cursor-name';
      element.append(dot, name);
      cursorLayer.append(element);
      cursor = { element, name, x: 0, y: 0, seenAt: 0 };
      cursors.set(message.viewer, cursor);
    }
    cursor.name.textContent = message.name;
    cursor.element.style.setProperty('--cursor-colour', message.colour);
    cursor.x = message.x;
    cursor.y = message.y;
    cursor.seenAt = performance.now();
    scheduleDraw();
  }

  function remoteInk(message) {
    const key = `${message.viewer}:${message.stroke}`;
    let stroke = strokes.get(key);
    if (!stroke) {
      if (strokes.size >= MAX_STROKES) return;
      stroke = { colour: message.colour, points: [], endedAt: null, own: false, startedAt: performance.now() };
      strokes.set(key, stroke);
    }
    const room = MAX_POINTS_PER_STROKE - stroke.points.length;
    if (room > 0) stroke.points.push(...message.points.slice(0, room));
    if (message.end) stroke.endedAt = performance.now();
    scheduleDraw();
  }

  function forget(viewer) {
    const cursor = cursors.get(viewer);
    if (cursor) {
      cursor.element.remove();
      cursors.delete(viewer);
    }
    const now = performance.now();
    for (const [key, stroke] of strokes) if (key.startsWith(`${viewer}:`) && stroke.endedAt === null) stroke.endedAt = now;
    scheduleDraw();
  }

  // ----- what this viewer sends -----

  function flushPointer() {
    pointerTimer = 0;
    if (!pendingPointer) return;
    lastPointerSent = performance.now();
    send({ type: 'pointer', x: pendingPointer.x, y: pendingPointer.y });
    pendingPointer = null;
  }

  function queuePointer(position) {
    pendingPointer = position ? { x: round(position[0]), y: round(position[1]) } : { x: null, y: null };
    const wait = SEND_EVERY_MS - (performance.now() - lastPointerSent);
    if (wait <= 0) flushPointer();
    else if (!pointerTimer) pointerTimer = setTimeout(flushPointer, wait);
  }

  function round(value) {
    return Math.round(value * 1e4) / 1e4;
  }

  function flushInk(end = false) {
    if (!drawing) return;
    while (drawing.pending.length > INK_POINTS_PER_MESSAGE) {
      send({ type: 'ink', stroke: drawing.id, points: drawing.pending.splice(0, INK_POINTS_PER_MESSAGE) });
    }
    if (drawing.pending.length > 0 || end) {
      send({ type: 'ink', stroke: drawing.id, points: drawing.pending.splice(0), end });
    }
  }

  let inkTimer = 0;
  function startStroke(position) {
    strokeCounter += 1;
    const point = [round(position[0]), round(position[1])];
    drawing = { id: strokeCounter, pending: [point] };
    strokes.set(`me:${strokeCounter}`, { colour, points: [point], endedAt: null, own: true, startedAt: performance.now() });
    inkTimer = setInterval(() => flushInk(false), SEND_EVERY_MS);
    scheduleDraw();
  }

  function extendStroke(position) {
    if (!drawing) return;
    const point = [round(position[0]), round(position[1])];
    const own = strokes.get(`me:${drawing.id}`);
    // Long strokes are split, so each stays within the relay's limits.
    if (!own || own.points.length >= MAX_POINTS_PER_STROKE - 1 || performance.now() - own.startedAt > STROKE_OPEN_MS - 500) {
      endStroke();
      startStroke(position);
      return;
    }
    drawing.pending.push(point);
    own.points.push(point);
    scheduleDraw();
  }

  function endStroke() {
    if (!drawing) return;
    clearInterval(inkTimer);
    flushInk(true);
    const own = strokes.get(`me:${drawing.id}`);
    if (own) own.endedAt = performance.now();
    drawing = null;
    scheduleDraw();
  }

  function active() {
    return enabled && watching && !paused;
  }

  stage.addEventListener('pointermove', (event) => {
    if (!active()) return;
    const position = toFraction(event.clientX, event.clientY);
    queuePointer(position);
    if (drawing && position) extendStroke(position);
  });
  stage.addEventListener('pointerleave', () => {
    if (active()) queuePointer(null);
  });
  canvas.addEventListener('pointerdown', (event) => {
    if (!active() || !penOn) return;
    const position = toFraction(event.clientX, event.clientY);
    if (!position) return;
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    startStroke(position);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(type, endStroke);

  function setPen(on) {
    penOn = on && active();
    stage.dataset.pen = String(penOn);
    penButton.setAttribute('aria-pressed', String(penOn));
    if (!penOn) endStroke();
  }
  penButton.addEventListener('click', () => setPen(!penOn));
  document.addEventListener('keydown', (event) => {
    if (event.target instanceof HTMLInputElement) return;
    if (event.key === 'p' && active()) setPen(!penOn);
    if (event.key === 'Escape' && penOn) setPen(false);
  });

  // The tool can be moved out of the way by its handle.
  handle.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    const start = tool.getBoundingClientRect();
    const base = stage.getBoundingClientRect();
    const offsetX = event.clientX - start.left;
    const offsetY = event.clientY - start.top;
    const move = (moveEvent) => {
      const left = Math.min(Math.max(moveEvent.clientX - offsetX - base.left, 0), base.width - start.width);
      const top = Math.min(Math.max(moveEvent.clientY - offsetY - base.top, 0), base.height - start.height);
      tool.style.left = `${left}px`;
      tool.style.top = `${top}px`;
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });

  function refresh() {
    tool.hidden = !active();
    if (!active()) {
      setPen(false);
      for (const cursor of cursors.values()) cursor.element.hidden = true;
    }
    scheduleDraw();
  }

  window.addEventListener('resize', scheduleDraw);

  return {
    // From the relay's joined/status messages.
    configure({ interactive, overlay: showing, colour: mine, paused: isPaused }) {
      if (typeof interactive === 'boolean') enabled = interactive;
      if (typeof isPaused === 'boolean') paused = isPaused;
      if (typeof showing === 'boolean') overlay = showing;
      if (typeof mine === 'string') {
        colour = mine;
        stage.style.setProperty('--pen-colour', mine);
      }
      if (!enabled) {
        strokes.clear();
        for (const cursor of cursors.values()) cursor.element.remove();
        cursors.clear();
      }
      refresh();
    },
    setWatching(on) {
      watching = on;
      refresh();
    },
    message(message) {
      if (message.type === 'pointer') remotePointer(message);
      else if (message.type === 'ink') remoteInk(message);
      else if (message.type === 'gone') forget(message.viewer);
    },
    reset() {
      endStroke();
      strokes.clear();
      for (const cursor of cursors.values()) cursor.element.remove();
      cursors.clear();
      scheduleDraw();
    },
  };
}
