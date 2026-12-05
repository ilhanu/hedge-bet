'use strict';

const { Pool } = require('pg');
const { localStatusService } = require('../src/local-status-service.cjs');
const { openPostgresPositionStore, checkPostgresPositionReadiness } = require('../src/postgres-position-store.cjs');

async function main() {
  const [genesis, ...rest] = process.argv.slice(2);
  const port = process.env.PORT ?? '43919';
  const dbPort = process.env.PGPORT ?? '';
  const validPort = value => /^[1-9][0-9]{0,4}$/.test(value) && Number(value) <= 65535;
  if (rest.length || !genesis || !validPort(port) || Number(port) < 1024 ||
      !validPort(dbPort) || !['PGHOST', 'PGUSER', 'PGDATABASE'].every(k => process.env[k]?.trim())) {
    console.error('usage: node scripts/serve-postgres-position-status.cjs <genesis> (explicit PGHOST, PGPORT, PGUSER and PGDATABASE required)');
    process.exitCode = 2;
    return;
  }
  const pool = new Pool({
    max: 2, connectionTimeoutMillis: 1000, idleTimeoutMillis: 10_000,
    statement_timeout: 2500, query_timeout: 3500,
    options: '-c default_transaction_read_only=on',
    application_name: 'hedge-bet-position-api',
  });
  // pg emits errors for disconnected idle clients; it removes them itself.
  pool.on('error', () => console.error('Position status lost an idle database connection'));
  let store;
  try {
    store = openPostgresPositionStore(pool, { readOnly: true });
    const origin = `http://127.0.0.1:${port}`;
    const server = localStatusService({ origin, genesis, positionStatus: store.positionStatus,
      listPositions: store.listPositions });
    await checkPostgresPositionReadiness(pool);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(Number(port), '127.0.0.1', resolve);
    });
    const stop = () => server.close();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    console.log(`Read-only wallet-authenticated status on ${origin}`);
    await new Promise(resolve => server.once('close', resolve));
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  } finally {
    try { store?.close(); } finally { await pool.end(); }
  }
}

main().catch(() => {
  console.error('Unable to start PostgreSQL position status');
  process.exitCode = 1;
});
