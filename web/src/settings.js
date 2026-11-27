// What this installation is: the machine's name, the commands that help with
// it, and which VNC server it runs. The gateway writes these into index.html
// (gateway/static.mjs); nothing here is secret.
//
// The defaults describe ChoppyMini, so a page served without settings (an
// older gateway) behaves as before.

const DEFAULTS = Object.freeze({
  machine: Object.freeze({
    name: 'ChoppyMini',
    sshHost: 'choppymini',
    gatewayUnit: 'choppyremote-gateway',
    vncUnit: 'choppyremote-vnc',
  }),
  engine: 'x11vnc',
  launcher: true,
  // 'tailscale', or 'local' when the page is reached on the computer itself
  // or through an SSH tunnel (no Tailscale).
  access: 'tailscale',
  // Every computer this page can open, this one included ({ name, origin,
  // node, self }). Empty or one entry: no chooser.
  computers: Object.freeze([]),
  // Whether this gateway has a broadcast relay (Broadcast button).
  broadcast: false,
});

function readSettings() {
  const content = document.querySelector('meta[name="cmr-settings"]')?.getAttribute('content');
  if (!content) return DEFAULTS;
  try {
    const parsed = JSON.parse(content);
    return Object.freeze({
      machine: Object.freeze({ ...DEFAULTS.machine, ...(parsed.machine ?? {}) }),
      engine: parsed.engine ?? DEFAULTS.engine,
      launcher: parsed.launcher ?? DEFAULTS.launcher,
      access: parsed.access === 'local' ? 'local' : 'tailscale',
      computers: Object.freeze(Array.isArray(parsed.computers) ? parsed.computers : []),
      broadcast: parsed.broadcast === true,
    });
  } catch {
    return DEFAULTS;
  }
}

export const SETTINGS = readSettings();

// Where the Broadcast button connects: this computer's gateway when it runs
// Broadcast, otherwise the first other listed computer that does. Null: no
// Broadcast button.
export const BROADCAST_HOST = (() => {
  if (SETTINGS.broadcast) return { name: SETTINGS.machine.name, origin: location.origin, self: true };
  const peer = SETTINGS.computers.find((computer) => computer.broadcast === true && !computer.self);
  return peer ? { name: peer.name, origin: peer.origin, self: false } : null;
})();

// True when this installation runs without Tailscale (gateway access "local").
export const LOCAL_ACCESS = SETTINGS.access === 'local';

// The machine's name as the page writes it, for example "ChoppyPC".
export const MACHINE = SETTINGS.machine.name;

// What the VNC server behind the gateway can and cannot do.
export const ENGINE = Object.freeze(
  SETTINGS.engine === 'krfb'
    ? {
        // KWin resolves each key symbol in the active layout itself.
        needsModifierHints: false,
        latin1ClipboardOnly: false,
        vncDownLayer:
          `Likely layer: Desktop Sharing (krfb) on ${MACHINE}. It runs only while someone is logged in to ` +
          "the desktop, and it needs the desktop's screen-sharing permission, which is given once at the machine.",
        vncDownNext:
          'Check the service. After a reboot, someone has to log in at the machine once. If KDE asks for ' +
          'screen-sharing permission there, allow it and tick "remember".',
      }
    : {
        // x11vnc maps bare symbols through the first loaded X layout.
        needsModifierHints: true,
        latin1ClipboardOnly: true,
        vncDownLayer:
          `Likely layer: the desktop service or session on ${MACHINE}. It stops when nobody is logged in ` +
          'to the desktop, for example after a reboot.',
        vncDownNext: 'Check the service. After a reboot, someone has to log in at the machine once.',
      },
);

// The commands the page suggests, run from another computer.
export function remoteCommand(command) {
  return `ssh ${SETTINGS.machine.sshHost} ${command}`;
}
