// A small RFB 3.8 (VNC) server for tests.
//
// It speaks enough of the protocol for noVNC to connect, authenticate, draw
// a test pattern and send input. Everything the client sends is recorded so
// tests can assert exact pointer coordinates, key symbols and resize requests.
// It is a test double only; the real server is x11vnc.

import net from 'node:net';
import { randomBytes } from 'node:crypto';
// noVNC's package exports only its RFB entry point, so reach the DES helper by path.
import { DESECBCipher } from '../../node_modules/@novnc/novnc/core/crypto/des.js';

const ENCODING_RRE = 2;
const PSEUDO_DESKTOP_SIZE = -223;
const PSEUDO_EXTENDED_DESKTOP_SIZE = -308;

const COLORS = {
  background: [0x2b, 0x30, 0x3a],
  grid: [0x3d, 0x44, 0x52],
  topLeft: [0xe5, 0x48, 0x4d],
  topRight: [0x46, 0xa7, 0x58],
  bottomLeft: [0x3e, 0x63, 0xdd],
  bottomRight: [0xf5, 0xd9, 0x0a],
};

function expectedAuthResponse(password, challenge) {
  const keyBytes = password.split('').map((char) => char.charCodeAt(0));
  const cipher = DESECBCipher.importKey(keyBytes, { name: 'DES-ECB' }, false, ['encrypt']);
  return Buffer.from(cipher.encrypt({ name: 'DES-ECB' }, new Uint8Array(challenge)));
}

class Connection {
  constructor(server, socket) {
    this.server = server;
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.stage = 'version';
    this.encodings = [];
    this.pixelShifts = { red: 16, green: 8, blue: 0 };
    this.updateRequested = false;
    this.needsFullFrame = true;
    this.pendingSizeNotice = null;
    this.announcedSize = false;

    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      try {
        while (this.step()) {
          // keep consuming complete messages
        }
      } catch (error) {
        server.protocolErrors.push(error.message);
        socket.destroy();
      }
    });
    socket.on('error', () => {});
    socket.write('RFB 003.008\n');
  }

  take(length) {
    if (this.buffer.length < length) return null;
    const bytes = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return bytes;
  }

  // Handles one protocol step. Returns false when more bytes are needed.
  step() {
    switch (this.stage) {
      case 'version': {
        if (!this.take(12)) return false;
        if (this.server.password === null) {
          this.socket.write(Buffer.from([1, 1])); // one type: None
        } else {
          this.socket.write(Buffer.from([1, 2])); // one type: VNC authentication
        }
        this.stage = 'security-choice';
        return true;
      }
      case 'security-choice': {
        const choice = this.take(1);
        if (!choice) return false;
        if (choice[0] === 1) {
          this.socket.write(Buffer.from([0, 0, 0, 0]));
          this.stage = 'client-init';
        } else {
          this.challenge = randomBytes(16);
          this.socket.write(this.challenge);
          this.stage = 'auth-response';
        }
        return true;
      }
      case 'auth-response': {
        const response = this.take(16);
        if (!response) return false;
        this.server.authAttempts += 1;
        if (this.server.stallAuthentication) {
          // Simulates a desktop that stops answering mid-handshake.
          this.stage = 'stalled';
          return false;
        }
        if (response.equals(expectedAuthResponse(this.server.password, this.challenge))) {
          this.socket.write(Buffer.from([0, 0, 0, 0]));
          this.stage = 'client-init';
        } else {
          const reason = Buffer.from('Authentication failed', 'latin1');
          const reply = Buffer.alloc(8 + reason.length);
          reply.writeUInt32BE(1, 0);
          reply.writeUInt32BE(reason.length, 4);
          reason.copy(reply, 8);
          this.socket.end(reply);
          this.stage = 'closed';
        }
        return true;
      }
      case 'client-init': {
        if (!this.take(1)) return false;
        this.socket.write(this.serverInit());
        this.stage = 'running';
        this.server.sessionsStarted += 1;
        return true;
      }
      case 'running':
        return this.readClientMessage();
      default:
        return false;
    }
  }

  serverInit() {
    const name = Buffer.from(this.server.name, 'utf8');
    const init = Buffer.alloc(24 + name.length);
    init.writeUInt16BE(this.server.width, 0);
    init.writeUInt16BE(this.server.height, 2);
    init[4] = 32; // bits per pixel
    init[5] = 24; // depth
    init[6] = 0; // little endian
    init[7] = 1; // true colour
    init.writeUInt16BE(255, 8);
    init.writeUInt16BE(255, 10);
    init.writeUInt16BE(255, 12);
    init[14] = 16;
    init[15] = 8;
    init[16] = 0;
    init.writeUInt32BE(name.length, 20);
    name.copy(init, 24);
    return init;
  }

  readClientMessage() {
    if (this.buffer.length < 1) return false;
    const type = this.buffer[0];
    switch (type) {
      case 0: {
        const message = this.take(20);
        if (!message) return false;
        this.pixelShifts = { red: message[14], green: message[15], blue: message[16] };
        return true;
      }
      case 2: {
        if (this.buffer.length < 4) return false;
        const count = this.buffer.readUInt16BE(2);
        const message = this.take(4 + 4 * count);
        if (!message) return false;
        this.encodings = [];
        for (let index = 0; index < count; index += 1) {
          this.encodings.push(message.readInt32BE(4 + 4 * index));
        }
        return true;
      }
      case 3: {
        const message = this.take(10);
        if (!message) return false;
        if (message[1] === 0) this.needsFullFrame = true;
        this.updateRequested = true;
        this.flush();
        return true;
      }
      case 4: {
        const message = this.take(8);
        if (!message) return false;
        this.server.keyEvents.push({ keysym: message.readUInt32BE(4), down: message[1] === 1 });
        return true;
      }
      case 5: {
        const message = this.take(6);
        if (!message) return false;
        this.server.pointerEvents.push({
          mask: message[1],
          x: message.readUInt16BE(2),
          y: message.readUInt16BE(4),
        });
        return true;
      }
      case 6: {
        if (this.buffer.length < 8) return false;
        const length = this.buffer.readUInt32BE(4);
        const message = this.take(8 + length);
        if (!message) return false;
        this.server.clipboardTexts.push(message.subarray(8).toString('latin1'));
        return true;
      }
      case 251: {
        if (this.buffer.length < 8) return false;
        const screens = this.buffer[6];
        const message = this.take(8 + 16 * screens);
        if (!message) return false;
        const width = message.readUInt16BE(2);
        const height = message.readUInt16BE(4);
        this.server.resizeRequests.push({ width, height });
        if (this.server.refuseResize) {
          // What x11vnc on a physical display does: it announces the
          // extension, then answers every request "prohibited" (status 1).
          this.pendingSizeNotice = { reason: 1, status: 1 };
          this.flush();
        } else if (this.server.resizable) {
          this.server.width = width;
          this.server.height = height;
          for (const connection of this.server.connections) {
            connection.pendingSizeNotice = { reason: connection === this ? 1 : 2 };
            connection.needsFullFrame = true;
            connection.flush();
          }
        }
        return true;
      }
      default:
        throw new Error(`fake RFB server: unsupported client message type ${type}`);
    }
  }

  supports(encoding) {
    return this.encodings.includes(encoding);
  }

  pixel([red, green, blue]) {
    const value =
      ((red << this.pixelShifts.red) | (green << this.pixelShifts.green) | (blue << this.pixelShifts.blue)) >>> 0;
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value, 0);
    return bytes;
  }

  rectHeader(x, y, width, height, encoding) {
    const header = Buffer.alloc(12);
    header.writeUInt16BE(x, 0);
    header.writeUInt16BE(y, 2);
    header.writeUInt16BE(width, 4);
    header.writeUInt16BE(height, 6);
    header.writeInt32BE(encoding, 8);
    return header;
  }

  sizeNoticeRect(reason, status = 0) {
    const { width, height } = this.server;
    if (this.server.resizable && this.supports(PSEUDO_EXTENDED_DESKTOP_SIZE)) {
      const body = Buffer.alloc(4 + 16);
      body[0] = 1; // one screen
      body.writeUInt32BE(1, 4); // screen id
      body.writeUInt16BE(width, 12);
      body.writeUInt16BE(height, 14);
      return Buffer.concat([this.rectHeader(reason, status, width, height, PSEUDO_EXTENDED_DESKTOP_SIZE), body]);
    }
    if (this.supports(PSEUDO_DESKTOP_SIZE)) {
      return this.rectHeader(0, 0, width, height, PSEUDO_DESKTOP_SIZE);
    }
    return null;
  }

  // A dark field with a grid and one coloured square in each corner, sent as
  // a single RRE rectangle so a full frame is a few hundred bytes.
  patternRect() {
    const { width, height } = this.server;
    const marker = 24;
    const subrects = [];
    for (let x = 100; x < width; x += 100) subrects.push([COLORS.grid, x, 0, 1, height]);
    for (let y = 100; y < height; y += 100) subrects.push([COLORS.grid, 0, y, width, 1]);
    subrects.push([COLORS.topLeft, 0, 0, marker, marker]);
    subrects.push([COLORS.topRight, width - marker, 0, marker, marker]);
    subrects.push([COLORS.bottomLeft, 0, height - marker, marker, marker]);
    subrects.push([COLORS.bottomRight, width - marker, height - marker, marker, marker]);

    const body = Buffer.alloc(8 + subrects.length * 12);
    body.writeUInt32BE(subrects.length, 0);
    this.pixel(COLORS.background).copy(body, 4);
    subrects.forEach(([color, x, y, w, h], index) => {
      const offset = 8 + index * 12;
      this.pixel(color).copy(body, offset);
      body.writeUInt16BE(x, offset + 4);
      body.writeUInt16BE(y, offset + 6);
      body.writeUInt16BE(w, offset + 8);
      body.writeUInt16BE(h, offset + 10);
    });
    return Buffer.concat([this.rectHeader(0, 0, width, height, ENCODING_RRE), body]);
  }

  // Sends a framebuffer update if the client asked for one and there is
  // something new to show.
  flush() {
    if (this.stage !== 'running' || !this.updateRequested) return;

    const rects = [];
    if (!this.announcedSize) {
      // Servers that support resizing announce it in the first update.
      this.announcedSize = true;
      if (this.server.resizable && this.supports(PSEUDO_EXTENDED_DESKTOP_SIZE)) {
        this.pendingSizeNotice ??= { reason: 0 };
      }
    }
    if (this.pendingSizeNotice) {
      const notice = this.sizeNoticeRect(this.pendingSizeNotice.reason, this.pendingSizeNotice.status);
      if (notice) rects.push(notice);
      this.pendingSizeNotice = null;
    }
    if (this.needsFullFrame) {
      rects.push(this.patternRect());
      this.needsFullFrame = false;
    }
    if (rects.length === 0) return;

    const header = Buffer.alloc(4);
    header.writeUInt16BE(rects.length, 2);
    this.socket.write(Buffer.concat([header, ...rects]));
    this.updateRequested = false;
  }

  sendCutText(text) {
    const data = Buffer.from(text, 'latin1');
    const message = Buffer.alloc(8 + data.length);
    message[0] = 3;
    message.writeUInt32BE(data.length, 4);
    data.copy(message, 8);
    this.socket.write(message);
  }
}

export class FakeRfbServer {
  constructor({ socketPath, password = null, width = 1280, height = 800, resizable = false, name = 'fake-desktop' }) {
    this.socketPath = socketPath;
    this.password = password;
    this.width = width;
    this.height = height;
    this.resizable = resizable;
    this.name = name;
    this.connections = new Set();
    this.server = null;
    this.stallAuthentication = false;
    this.refuseResize = false;
    this.reset();
  }

  reset() {
    this.keyEvents = [];
    this.pointerEvents = [];
    this.clipboardTexts = [];
    this.resizeRequests = [];
    this.protocolErrors = [];
    this.authAttempts = 0;
    this.sessionsStarted = 0;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = net.createServer((socket) => {
        const connection = new Connection(this, socket);
        this.connections.add(connection);
        socket.on('close', () => this.connections.delete(connection));
      });
      this.server.once('error', reject);
      this.server.listen(this.socketPath, resolve);
    });
  }

  // Connections that completed the handshake and are exchanging messages.
  get activeSessions() {
    return [...this.connections].filter((connection) => connection.stage === 'running').length;
  }

  dropConnections() {
    for (const connection of this.connections) connection.socket.destroy();
  }

  // Changes the desktop size from the server side, as a monitor mode change would.
  resize(width, height) {
    this.width = width;
    this.height = height;
    for (const connection of this.connections) {
      connection.pendingSizeNotice = { reason: 0 };
      connection.needsFullFrame = true;
      connection.flush();
    }
  }

  sendCutText(text) {
    for (const connection of this.connections) connection.sendCutText(text);
  }

  stop() {
    this.dropConnections();
    return new Promise((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
      this.server = null;
    });
  }
}
