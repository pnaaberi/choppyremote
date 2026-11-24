// Display preferences kept in this browser. Nothing sensitive is stored:
// no password, no clipboard text, no connection history.

const STORAGE_KEY = 'choppyremote.prefs.v1';
// Releases before 0.10.0 kept the same preferences under the old project
// name. They are read once when the new key is empty, so nobody loses
// their settings; savePrefs then writes the new key and removes the old one.
const LEGACY_STORAGE_KEY = 'choppymini-remote.prefs.v1';

export const DISPLAY_MODES = ['fit', 'actual', 'zoom', 'remote'];

const DEFAULTS = Object.freeze({
  displayMode: 'fit',
  viewOnly: false,
  connectOnOpen: true,
  touchpad: true, // touch moves the pointer like a touchpad (touchpad.js)
  zoomFactor: 2, // zoom mode: this many times the Fit size (pinch or 2× button)
  cursorMode: 'local', // 'host', 'local' or 'both' (cursor.js)
});

export const CURSOR_MODES = ['host', 'local', 'both'];

export const ZOOM_LIMITS = Object.freeze({ min: 1.05, max: 4 });

export function loadPrefs() {
  let stored = {};
  try {
    stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? localStorage.getItem(LEGACY_STORAGE_KEY)) ?? {};
  } catch {
    // Unreadable or blocked storage falls back to the defaults.
  }
  return {
    displayMode: DISPLAY_MODES.includes(stored.displayMode) ? stored.displayMode : DEFAULTS.displayMode,
    viewOnly: typeof stored.viewOnly === 'boolean' ? stored.viewOnly : DEFAULTS.viewOnly,
    connectOnOpen: typeof stored.connectOnOpen === 'boolean' ? stored.connectOnOpen : DEFAULTS.connectOnOpen,
    touchpad: typeof stored.touchpad === 'boolean' ? stored.touchpad : DEFAULTS.touchpad,
    // 0.8 stored a yes/no "desktop cursor"; yes meant the host cursor.
    cursorMode: CURSOR_MODES.includes(stored.cursorMode)
      ? stored.cursorMode
      : stored.desktopCursor === true
        ? 'host'
        : DEFAULTS.cursorMode,
    zoomFactor:
      Number.isFinite(stored.zoomFactor) && stored.zoomFactor >= ZOOM_LIMITS.min && stored.zoomFactor <= ZOOM_LIMITS.max
        ? stored.zoomFactor
        : DEFAULTS.zoomFactor,
  };
}

export function savePrefs(prefs) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // Preferences are a convenience; the session works without them.
  }
}
