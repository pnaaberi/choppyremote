// Serves the built frontend from memory.
//
// The file list is read once at startup. A request can only ever name one of
// those files, so there is no path traversal to defend against at run time.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

// index.html carries {{machine}} where the machine's name goes, and an empty
// cmr-settings meta element for the settings the page code reads. Both are
// filled in here, once, from the validated configuration.
const MACHINE_TOKEN = '{{machine}}';
const SETTINGS_META = '<meta name="cmr-settings" content="">';

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

export function personalizeIndex(html, page) {
  if (!html.includes(SETTINGS_META)) {
    throw new Error('index.html has no cmr-settings meta element to fill in');
  }
  return html
    .replace(SETTINGS_META, `<meta name="cmr-settings" content="${escapeHtml(JSON.stringify(page))}">`)
    .replaceAll(MACHINE_TOKEN, escapeHtml(page.machine.name));
}

// What the page is told about this installation. No secrets live here.
export function pageSettings(config) {
  return {
    machine: config.machine,
    engine: config.engine,
    launcher: config.launcher,
    access: config.access,
    computers: config.computers.map(({ name, origin, node, broadcast }) => {
      const self = origin === config.publicOrigin;
      return { name, origin, node, self, broadcast: self ? config.broadcast !== null : broadcast };
    }),
    broadcast: config.broadcast !== null,
  };
}

function listFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

export function securityHeaders(publicOrigin, peerOrigins = []) {
  const webSocketOrigin = publicOrigin.replace(/^http/, 'ws');
  // The chooser reads the peers' status; nothing else leaves this origin.
  // Their /broadcast socket too, when a peer runs Broadcast for this page.
  const peers = peerOrigins.length > 0 ? ` ${peerOrigins.map((origin) => `${origin} ${origin.replace(/^http/, 'ws')}`).join(' ')}` : '';
  return {
    'Content-Security-Policy': [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data: blob:",
      `connect-src 'self' ${webSocketOrigin}${peers}`,
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    // Screen capture and the microphone are for Broadcast (broadcast.js),
    // which asks for them only when the owner starts it.
    'Permissions-Policy':
      'clipboard-read=(self), clipboard-write=(self), fullscreen=(self), display-capture=(self), microphone=(self), camera=()',
  };
}

export function loadStaticFiles(publicDirectory, page) {
  const files = new Map();
  for (const path of listFiles(publicDirectory)) {
    const urlPath = '/' + relative(publicDirectory, path).split('\\').join('/');
    let body = readFileSync(path);
    // page is null for the broadcast relay's watch page, which has no settings.
    if (urlPath === '/index.html' && page) body = Buffer.from(personalizeIndex(body.toString('utf8'), page));
    files.set(urlPath, {
      body,
      type: CONTENT_TYPES[extname(path)] ?? 'application/octet-stream',
      etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`,
      // Bundles carry a content hash in their name and never change.
      cacheControl: urlPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
  }
  if (!files.has('/index.html')) {
    throw new Error(`no index.html in ${publicDirectory}; build the frontend first`);
  }
  files.set('/', files.get('/index.html'));
  return files;
}

// Writes the file for this request and returns true, or returns false when
// the path is not a known file.
export function serveStatic(files, request, response, pathname) {
  const file = files.get(pathname);
  if (!file) return false;

  const headers = {
    'Content-Type': file.type,
    'Cache-Control': file.cacheControl,
    ETag: file.etag,
  };
  if (request.headers['if-none-match'] === file.etag) {
    response.writeHead(304, headers);
    response.end();
    return true;
  }
  headers['Content-Length'] = file.body.length;
  response.writeHead(200, headers);
  response.end(request.method === 'HEAD' ? undefined : file.body);
  return true;
}
