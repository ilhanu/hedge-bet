'use strict';

const { openLinkedPositionStore } = require('../src/position-store.cjs');
const { localStatusService } = require('../src/local-status-service.cjs');
const [directory, genesis] = process.argv.slice(2);
const port = Number(process.env.PORT ?? 43919);
if (!directory || !genesis || !Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error('usage: node scripts/serve-position-status.cjs <linked-status-dir> <genesis>');
const origin = new URL(`http://127.0.0.1:${port}`).origin;
const store = openLinkedPositionStore(directory, { readOnly: true });
try {
  const server = localStatusService({ origin, genesis, positionStatus: store.positionStatus, listPositions: store.listPositions });
  server.once('close', () => store.close());
  server.once('error', () => {
    console.error('Unable to bind local position status');
    store.close();
    process.exitCode = 1;
  });
  const stop = () => server.close();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  server.listen(port, '127.0.0.1', () => console.log(`Read-only wallet-authenticated status on ${origin}`));
} catch (error) {
  store.close();
  throw error;
}
