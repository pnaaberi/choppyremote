// Entry point: node gateway.mjs --config <file> --public <directory>
//
// The build bundles this file and its imports into one gateway.mjs, so the
// server needs only Node itself at run time.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { ConfigError, loadConfig } from './config.mjs';
import { createGateway } from './server.mjs';
import { createWhoisClient } from './tailscale.mjs';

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
      public: { type: 'string', default: join(here, 'public') },
    },
  });
  if (!values.config) {
    throw new ConfigError('missing --config <file>');
  }

  const config = loadConfig(resolve(values.config));
  const version = readVersion();
  const gateway = createGateway({
    config,
    publicDirectory: resolve(values.public),
    version,
    whois: createWhoisClient({ socketPath: config.tailscaleSocket }),
  });

  const address = await gateway.listen();
  console.log(
    `listening address=${address.address}:${address.port} origin=${config.publicOrigin} version=${version}`,
  );

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      console.log(`stopping signal=${signal}`);
      gateway.close().then(() => process.exit(0));
    });
  }
}

main().catch((error) => {
  console.error(error instanceof ConfigError ? `configuration error: ${error.message}` : error);
  process.exit(1);
});
