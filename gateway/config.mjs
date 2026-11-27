// Loads and validates the gateway configuration.
//
// The gateway refuses to start on a configuration that could expose the
// desktop: it only binds loopback, it only bridges to one fixed unix socket,
// and it needs an explicit allowlist of Tailscale logins and devices, or, in
// local mode (no Tailscale), a localhost origin that only this computer and
// SSH tunnels to it can reach.

import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
const LOCAL_TEST_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

// The machine this gateway serves, as the page names it and in the commands
// it suggests. The defaults describe ChoppyMini, the first installation.
const MACHINE_DEFAULTS = Object.freeze({
  name: 'ChoppyMini',
  sshHost: 'choppymini',
  gatewayUnit: 'choppyremote-gateway',
  vncUnit: 'choppyremote-vnc',
});

// The VNC server behind the socket. It decides details the page has to know:
// x11vnc maps bare key symbols through the first loaded X layout and carries
// Latin-1 clipboard text; krfb sends key symbols to KWin, which resolves them
// in the active layout, and carries UTF-8 clipboard text.
const ENGINES = new Set(['x11vnc', 'krfb']);

// How callers are identified. 'tailscale': through Tailscale Serve, by login
// and device. 'local': no Tailscale; the page is opened on this computer or
// through an SSH tunnel to its loopback port, and whoever can log in over SSH
// is the allowed caller (access.mjs).
const ACCESS_MODES = new Set(['tailscale', 'local']);

// Shown to the user inside suggested shell commands, so only plain names.
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;
const COMMAND_WORD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,79}$/;

const DEFAULTS = {
  tailscaleSocket: '/var/run/tailscale/tailscaled.sock',
  maxSessions: 3,
  connectRate: { max: 20, windowSeconds: 60 },
  // Wrong desktop passwords per device before it is locked out (lockout.mjs).
  lockout: { maxFailures: 5, windowSeconds: 900, lockSeconds: 900, maxLockSeconds: 86400 },
};

export class ConfigError extends Error {}

function requireStringList(value, name) {
  const valid =
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === 'string' && item.trim() !== '');
  if (!valid) {
    throw new ConfigError(`${name} must be a non-empty list of strings`);
  }
  return value.map((item) => item.trim().toLowerCase());
}

function requirePositiveInteger(value, name) {
  if (!Number.isInteger(value) || value < 1) {
    throw new ConfigError(`${name} must be a positive integer`);
  }
  return value;
}

function validateMachine(raw) {
  if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
    throw new ConfigError('machine must be an object');
  }
  const machine = { ...MACHINE_DEFAULTS, ...(raw ?? {}) };
  if (typeof machine.name !== 'string' || !NAME_PATTERN.test(machine.name)) {
    throw new ConfigError('machine.name must be 1 to 40 letters, digits, spaces, dots, dashes or underscores');
  }
  for (const key of ['sshHost', 'gatewayUnit', 'vncUnit']) {
    if (typeof machine[key] !== 'string' || !COMMAND_WORD_PATTERN.test(machine[key])) {
      throw new ConfigError(`machine.${key} must be a plain name (letters, digits, @ . _ -)`);
    }
  }
  return Object.freeze({
    name: machine.name,
    sshHost: machine.sshHost,
    gatewayUnit: machine.gatewayUnit,
    vncUnit: machine.vncUnit,
  });
}

// The computers the page offers to choose from: this installation and its
// peers, each { name, origin, node }. Peers' pages may read this gateway's
// /healthz and /api/status (CORS for their exact origins only), so the chooser
// can show whether each computer is ready.
function validateComputers(raw, publicOrigin, machineName, isLocalTestOrigin) {
  if (raw === undefined) return Object.freeze([]);
  if (!Array.isArray(raw)) throw new ConfigError('computers must be a list');
  const computers = raw.map((computer, index) => {
    const where = `computers[${index}]`;
    if (computer === null || typeof computer !== 'object') throw new ConfigError(`${where} must be an object`);
    const { name, origin, node, broadcast = false } = computer;
    // broadcast: that computer's gateway runs Broadcast, and this page may
    // use it (the launcher's app window shows one computer's page while the
    // broadcast relay runs on another).
    if (typeof broadcast !== 'boolean') throw new ConfigError(`${where}.broadcast must be true or false`);
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) throw new ConfigError(`${where}.name must be a plain name`);
    if (typeof node !== 'string' || !COMMAND_WORD_PATTERN.test(node)) {
      throw new ConfigError(`${where}.node must be the computer's Tailscale device name`);
    }
    let url;
    try {
      url = new URL(origin);
    } catch {
      throw new ConfigError(`${where}.origin must be a URL`);
    }
    if (url.origin !== origin) throw new ConfigError(`${where}.origin must be a bare origin`);
    if (url.protocol !== 'https:' && !(isLocalTestOrigin && LOCAL_TEST_HOSTNAMES.has(url.hostname))) {
      throw new ConfigError(`${where}.origin must use https`);
    }
    return Object.freeze({ name, origin, node: node.toLowerCase(), broadcast });
  });
  const self = computers.filter((computer) => computer.origin === publicOrigin);
  if (self.length !== 1) throw new ConfigError('computers must list this installation (publicOrigin) exactly once');
  if (self[0].name !== machineName) throw new ConfigError("computers: this installation's name must equal machine.name");
  if (new Set(computers.map((computer) => computer.origin)).size !== computers.length) {
    throw new ConfigError('computers must not repeat an origin');
  }
  return Object.freeze(computers);
}

export function validateConfig(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('configuration must be a JSON object');
  }

  const listen = raw.listen ?? {};
  if (!LOOPBACK_HOSTS.has(listen.host)) {
    throw new ConfigError('listen.host must be 127.0.0.1 or ::1; the gateway never binds a routable address');
  }
  if (!Number.isInteger(listen.port) || listen.port < 0 || listen.port > 65535) {
    throw new ConfigError('listen.port must be a TCP port number');
  }

  let origin;
  try {
    origin = new URL(raw.publicOrigin);
  } catch {
    throw new ConfigError('publicOrigin must be a URL such as https://host.example.ts.net:3590');
  }
  if (origin.origin !== raw.publicOrigin) {
    throw new ConfigError('publicOrigin must be a bare origin: scheme, host and optional port only');
  }
  const isLocalTestOrigin = LOCAL_TEST_HOSTNAMES.has(origin.hostname);
  if (origin.protocol !== 'https:' && !isLocalTestOrigin) {
    throw new ConfigError('publicOrigin must use https unless it is a localhost test origin');
  }

  const access = raw.access ?? 'tailscale';
  if (!ACCESS_MODES.has(access)) {
    throw new ConfigError(`access must be one of: ${[...ACCESS_MODES].join(', ')}`);
  }
  if (access === 'local') {
    // Plain http on a localhost name is a secure context in browsers, and
    // nothing but this computer and tunnels to it can reach it.
    if (!isLocalTestOrigin || origin.protocol !== 'http:') {
      throw new ConfigError('access "local" needs a publicOrigin such as http://localhost:3590');
    }
    for (const key of ['allowedLogins', 'allowedNodes', 'computers', 'devIdentity']) {
      if (raw[key] !== undefined) {
        throw new ConfigError(`${key} belongs to Tailscale access and cannot be combined with access "local"`);
      }
    }
  }

  if (typeof raw.vncSocket !== 'string' || !isAbsolute(raw.vncSocket)) {
    throw new ConfigError('vncSocket must be an absolute path to the VNC server unix socket');
  }

  const machine = validateMachine(raw.machine);

  const engine = raw.engine ?? 'x11vnc';
  if (!ENGINES.has(engine)) {
    throw new ConfigError(`engine must be one of: ${[...ENGINES].join(', ')}`);
  }
  // The ChoppyPC launcher (launcher/) registers a choppyremote: link for
  // ChoppyMini's address only. Other installations do not offer it.
  const launcher = raw.launcher ?? true;
  if (typeof launcher !== 'boolean') {
    throw new ConfigError('launcher must be true or false');
  }

  // A fixed identity exists only for automated tests on localhost. It can
  // never be combined with a real tailnet origin.
  let devIdentity = null;
  if (raw.devIdentity !== undefined) {
    if (!isLocalTestOrigin) {
      throw new ConfigError('devIdentity is only accepted with a localhost publicOrigin');
    }
    const { login, node } = raw.devIdentity ?? {};
    if (typeof login !== 'string' || typeof node !== 'string') {
      throw new ConfigError('devIdentity needs string fields login and node');
    }
    devIdentity = { login: login.toLowerCase(), node: node.toLowerCase() };
  }

  // Broadcast (stream/): the relay's owner socket. The gateway bridges the
  // owner's /broadcast WebSocket to it after the same identity and Origin
  // checks as /ws. Absent: the page offers no Broadcast button.
  let broadcast = null;
  if (raw.broadcast !== undefined && raw.broadcast !== null) {
    const socket = raw.broadcast?.socket;
    if (typeof socket !== 'string' || !isAbsolute(socket)) {
      throw new ConfigError('broadcast.socket must be an absolute path to the broadcast relay owner socket');
    }
    if (socket === raw.vncSocket) throw new ConfigError('broadcast.socket must not be the VNC socket');
    broadcast = Object.freeze({ socket });
  }

  const connectRate = { ...DEFAULTS.connectRate, ...(raw.connectRate ?? {}) };
  const lockout = { ...DEFAULTS.lockout, ...(raw.lockout ?? {}) };
  for (const key of Object.keys(DEFAULTS.lockout)) requirePositiveInteger(lockout[key], `lockout.${key}`);
  if (lockout.maxLockSeconds < lockout.lockSeconds) {
    throw new ConfigError('lockout.maxLockSeconds must be at least lockout.lockSeconds');
  }

  return Object.freeze({
    listen: Object.freeze({ host: listen.host, port: listen.port }),
    publicOrigin: origin.origin,
    publicHost: origin.host,
    access,
    vncSocket: raw.vncSocket,
    machine,
    computers: validateComputers(raw.computers, origin.origin, machine.name, isLocalTestOrigin),
    engine,
    launcher,
    allowedLogins: access === 'local' ? Object.freeze([]) : requireStringList(raw.allowedLogins, 'allowedLogins'),
    allowedNodes: access === 'local' ? Object.freeze([]) : requireStringList(raw.allowedNodes, 'allowedNodes'),
    tailscaleSocket: raw.tailscaleSocket ?? DEFAULTS.tailscaleSocket,
    maxSessions: requirePositiveInteger(raw.maxSessions ?? DEFAULTS.maxSessions, 'maxSessions'),
    connectRate: Object.freeze({
      max: requirePositiveInteger(connectRate.max, 'connectRate.max'),
      windowSeconds: requirePositiveInteger(connectRate.windowSeconds, 'connectRate.windowSeconds'),
    }),
    lockout: Object.freeze({
      maxFailures: lockout.maxFailures,
      windowSeconds: lockout.windowSeconds,
      lockSeconds: lockout.lockSeconds,
      maxLockSeconds: lockout.maxLockSeconds,
    }),
    devIdentity,
    broadcast,
  });
}

export function loadConfig(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new ConfigError(`cannot read configuration ${path}: ${error.code ?? error.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`configuration ${path} is not valid JSON: ${error.message}`);
  }
  return validateConfig(raw);
}
