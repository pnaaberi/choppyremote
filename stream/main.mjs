// Entry point: node stream.mjs --config <file> --public <directory>
//
// The build bundles this file into dist/stream.mjs with the watch page in
// dist/stream-public/.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { ConfigError, loadStreamConfig } from './config.mjs';
import { createStreamServer } from './server.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function readVersion() {
  try {
    return readFileSync(join(here, 'VERSION'), 'utf8').trim();
  } catch {
    return 'dev';
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      public: { type: 'string', default: join(here, 'stream-public') },
    },
  });
  if (!values.config) throw new ConfigError('missing --config <file>');

  const config = loadStreamConfig(resolve(values.config));
  const version = readVersion();
  const relay = createStreamServer({ config, publicDirectory: resolve(values.public), version });
  const address = await relay.listen();
  console.log(
    `listening address=${address.address}${address.port ? `:${address.port}` : ''} owner_socket=${config.ownerSocket} ` +
      `origin=${config.publicOrigin} funnel=${config.funnel ? config.funnel.port : 'unmanaged'} version=${version}`,
  );

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      console.log(`stopping signal=${signal}`);
      relay.close().then(() => process.exit(0));
    });
  }
}

main().catch((error) => {
  console.error(error instanceof ConfigError ? `configuration error: ${error.message}` : error);
  process.exit(1);
});
