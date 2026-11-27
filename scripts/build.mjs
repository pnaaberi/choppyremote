// Builds everything that is deployed into dist/:
//   dist/gateway.mjs   the gateway and its one dependency (ws) in a single file
//   dist/public/       the frontend: index.html, hashed bundles, icons
//   dist/stream.mjs    the broadcast relay (stream/), same single-file form
//   dist/stream-public/ the public watch page the relay serves
//   dist/VERSION       package version plus the Git revision it was built from
//
// Run on ChoppyPC. ChoppyMini only receives the finished files.

import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const publicOut = join(dist, 'public');
const streamPublicOut = join(dist, 'stream-public');

function git(...args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function version() {
  const { version: packageVersion } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const revision = git('rev-parse', '--short=12', 'HEAD') || 'norev';
  const dirty = git('status', '--porcelain') === '' ? '' : '-dirty';
  return `${packageVersion}+${revision}${dirty}`;
}

function hashedOutput(result, extension) {
  const file = Object.keys(result.metafile.outputs).find((name) => name.endsWith(extension));
  return `/assets/${basename(file)}`;
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(publicOut, 'assets'), { recursive: true });
mkdirSync(join(streamPublicOut, 'assets'), { recursive: true });

const browserTargets = ['firefox128', 'chrome120'];

const script = await build({
  entryPoints: { app: join(root, 'web/src/main.js') },
  outdir: join(publicOut, 'assets'),
  entryNames: '[name]-[hash]',
  bundle: true,
  format: 'esm',
  minify: true,
  target: browserTargets,
  legalComments: 'eof',
  metafile: true,
});

const styles = await build({
  entryPoints: { app: join(root, 'web/styles/app.css') },
  outdir: join(publicOut, 'assets'),
  entryNames: '[name]-[hash]',
  bundle: true,
  minify: true,
  target: browserTargets,
  metafile: true,
});

const html = readFileSync(join(root, 'web/index.html'), 'utf8')
  .replace('/assets/app.js', hashedOutput(script, '.js'))
  .replace('/assets/app.css', hashedOutput(styles, '.css'));
writeFileSync(join(publicOut, 'index.html'), html);
cpSync(join(root, 'web/public'), publicOut, { recursive: true });
cpSync(join(root, 'THIRD-PARTY-NOTICES.txt'), join(publicOut, 'THIRD-PARTY-NOTICES.txt'));

// The watch page: its own bundle and styles, nothing shared with the app page.
const viewerScript = await build({
  entryPoints: { viewer: join(root, 'web/viewer/viewer.js') },
  outdir: join(streamPublicOut, 'assets'),
  entryNames: '[name]-[hash]',
  bundle: true,
  format: 'esm',
  minify: true,
  target: [...browserTargets, 'safari16'],
  metafile: true,
});
const viewerStyles = await build({
  entryPoints: { viewer: join(root, 'web/viewer/viewer.css') },
  outdir: join(streamPublicOut, 'assets'),
  entryNames: '[name]-[hash]',
  bundle: true,
  minify: true,
  target: [...browserTargets, 'safari16'],
  metafile: true,
});
writeFileSync(
  join(streamPublicOut, 'index.html'),
  readFileSync(join(root, 'web/viewer/index.html'), 'utf8')
    .replace('/assets/viewer.js', hashedOutput(viewerScript, '.js'))
    .replace('/assets/viewer.css', hashedOutput(viewerStyles, '.css')),
);
cpSync(join(root, 'web/public/favicon.svg'), join(streamPublicOut, 'favicon.svg'));
// The on-screen overlay (Python, PyQt6) runs from the release folder.
cpSync(join(root, 'overlay'), join(dist, 'overlay'), { recursive: true });

for (const [entry, outfile] of [
  ['gateway/main.mjs', 'gateway.mjs'],
  ['stream/main.mjs', 'stream.mjs'],
]) {
  await build({
    entryPoints: [join(root, entry)],
    outfile: join(dist, outfile),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    legalComments: 'eof',
    // ws loads these optional native speed-ups only if they are installed.
    external: ['bufferutil', 'utf-8-validate'],
    // ws is CommonJS; give its require() calls a real require in the ESM bundle.
    banner: { js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);" },
  });
}

const builtVersion = version();
writeFileSync(join(dist, 'VERSION'), `${builtVersion}\n`);
console.log(`built ${builtVersion}`);
