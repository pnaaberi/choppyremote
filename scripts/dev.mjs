// Local preview: the real gateway and frontend against a fake VNC server.
//   npm run build && npm run dev
// Then open the printed address. The fake desktop's password is "testpass".
// Set CMR_DEV_RESIZABLE=1 to preview a server that accepts resolution requests.

import { startStack, TEST_PASSWORD } from '../test/support/stack.mjs';

const stack = await startStack({
  port: Number(process.env.CMR_DEV_PORT ?? 4590),
  resizable: process.env.CMR_DEV_RESIZABLE === '1',
  log: console.log,
});
console.log(`preview at ${stack.origin} (fake desktop password: ${TEST_PASSWORD})`);
