'use strict';

const { Pool } = require('pg');
const { openPostgresPositionStore, inspectPostgresPairedWatermark,
  inspectPostgresInboxItem, inspectPostgresQueueSignal } = require('../src/postgres-position-store.cjs');
const { inspectPostgresWorkerDatabase } = require('../src/postgres-worker-preflight.cjs');
const { MAX_EVIDENCE_BYTES } = require('../src/position-projection.cjs');
const { readPrivateJson } = require('../src/private-json-file.cjs');

const commands = new Map([
  ['verify-restored-proofs', 3], ['preflight-restored-position', 3], ['preflight-restored-coverage', 0], ['preflight-restored-inbox', 0], ['preflight-restored-all', 0], ['health', 0], ['drain-one', 0], ['drain', 0], ['enqueue', 1], ['retry-exhausted', 2],
  ['indexer-cursor', 2], ['indexer-ingest', 3],
]);

const print = result => console.log(JSON.stringify(result));
const report = (result, ...ok) => {
  print(result);
  if (!ok.includes(result.state)) process.exitCode = 1;
};

async function main() {
  const [command, first, ...args] = process.argv.slice(2);
  const inspectWatermark = command === 'paired-watermark';
  const inspectInbox = command === 'inbox-item';
  const preflight = command === 'preflight';
  const signal = command === 'health-signal';
  const preflightRestored = ['preflight-restored-position', 'preflight-restored-coverage', 'preflight-restored-inbox', 'preflight-restored-all'].includes(command);
  const expectedArgs = inspectWatermark ? 2 : inspectInbox ? 0 : commands.get(command);
  if ((preflight || signal) ? first !== undefined : (!first || expectedArgs !== args.length)) {
    console.error('usage: postgres-position-worker.cjs <command> <private-intent-dir> [args]');
    console.error('       postgres-position-worker.cjs preflight | health-signal');
    console.error('       postgres-position-worker.cjs paired-watermark <genesis> <owner> <position-id>');
    console.error('       postgres-position-worker.cjs verify-restored-proofs <private-intent-dir> <genesis> <owner> <position-id>');
    console.error('       postgres-position-worker.cjs preflight-restored-position <private-intent-dir> <genesis> <owner> <position-id>');
    console.error('       postgres-position-worker.cjs preflight-restored-coverage <private-intent-dir>');
    console.error('       postgres-position-worker.cjs preflight-restored-inbox <private-intent-dir>');
    console.error('       postgres-position-worker.cjs preflight-restored-all <private-intent-dir>');
    console.error('       postgres-position-worker.cjs inbox-item <sha>');
    console.error('commands: health | drain-one | drain | enqueue <file> | retry-exhausted <sha> <file> | indexer-cursor <source> <genesis> | indexer-ingest <source> <genesis> <file>');
    process.exitCode = 2;
    return;
  }
  const port = process.env.PGPORT ?? '';
  if (!['PGHOST', 'PGUSER', 'PGDATABASE'].every(k => process.env[k]?.trim()) ||
      !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) {
    console.error('explicit PGHOST, PGPORT, PGUSER and PGDATABASE are required');
    process.exitCode = 2;
    return;
  }
  // Credentials are supplied through the worker environment/pgpass, never args.
  // Never run migrations or chain submission from this worker.
  const pool = new Pool({ max: 1, connectionTimeoutMillis: 3000,
    statement_timeout: 6000, query_timeout: 8000, application_name: 'hedge-bet-position-worker' });
  pool.on('error', () => console.error(JSON.stringify({ state: 'idle-connection-lost' })));
  let store;
  try {
    if (preflight || preflightRestored) {
      const database = await inspectPostgresWorkerDatabase(pool);
      if (preflight || database.state !== 'worker-database-ready') {
        report(database, 'worker-database-ready');
        return;
      }
    }
    if (inspectWatermark) {
      report(await inspectPostgresPairedWatermark(pool, { genesis: first, owner: args[0], id: args[1] }),
        'watermark', 'no-watermark', 'not-found');
      return;
    }
    if (signal) {
      try {
        const result = await inspectPostgresQueueSignal(pool);
        print(result);
        if (result.state === 'queue-needs-attention') process.exitCode = 3;
      } catch {
        // No snapshot exists for this check. Do not emit counts (including
        // zeroes), reuse the previous sample, or expose database diagnostics.
        console.error(JSON.stringify({ state: 'queue-status-unavailable' }));
        process.exitCode = 1;
      }
      return;
    }
    if (inspectInbox) {
      report(await inspectPostgresInboxItem(pool, first), 'ready', 'deferred', 'terminal', 'not-in-inbox');
      return;
    }
    // A restore diagnostic must pass the DB check before opening any proofs.
    try {
      store = openPostgresPositionStore(pool, { intentDirectory: first });
    } catch (error) {
      if (!preflightRestored) throw error;
      report({ state: 'restore-proof-store-unavailable' });
      return;
    }
    switch (command) {
      case 'preflight-restored-position': {
        const proof = await store.verifyRestoredProofs({ genesis: args[0], owner: args[1], id: args[2] });
        report(proof.state === 'restore-proof-verified'
          ? { state: 'restored-position-preflight-passed', throughSlot: proof.throughSlot }
          : proof, 'restored-position-preflight-passed');
        break;
      }
      case 'preflight-restored-coverage':
        report(await store.verifyRestoredPositionCoverage(), 'restore-position-coverage-verified');
        break;
      case 'preflight-restored-inbox':
        report(await store.verifyRestoredInboxCoverage(), 'restore-inbox-proof-coverage-verified');
        break;
      case 'preflight-restored-all':
        report(await store.verifyRestoredCoverage(), 'restore-proof-coverage-verified');
        break;
      case 'verify-restored-proofs':
        report(await store.verifyRestoredProofs({ genesis: args[0], owner: args[1], id: args[2] }),
          'restore-proof-verified');
        break;
      case 'health': print(await store.queueHealth()); break;
      case 'indexer-cursor':
        report(await store.indexerCursor({ source: args[0], genesis: args[1] }), 'cursor');
        break;
      case 'indexer-ingest':
        report(await store.ingestIndexerPage({ source: args[0], genesis: args[1] },
          readPrivateJson(args[2], MAX_EVIDENCE_BYTES)), 'indexed');
        break;
      case 'enqueue':
        report(await store.enqueue(readPrivateJson(args[0], MAX_EVIDENCE_BYTES)), 'queued', 'already-queued');
        break;
      case 'retry-exhausted':
        report(await store.retryExhausted(args[0], readPrivateJson(args[1], MAX_EVIDENCE_BYTES)), 'queued');
        break;
      case 'drain-one':
        report(await store.drainOne(), 'idle', 'recorded', 'unchanged', 'ignored-regression', 'deferred');
        break;
      case 'drain':
        for (let i = 0; i < 64; i++) {
          const result = await store.drainOne();
          if (result.state === 'idle') break;
          report(result, 'recorded', 'unchanged', 'ignored-regression', 'deferred');
        }
        break;
    }
  } finally {
    try { store?.close(); } finally { await pool.end(); }
  }
}

main().catch(error => {
  // Avoid echoing SQL details, evidence, file paths or environment values.
  const code = /^[A-Z0-9]{5}$/.test(error?.code ?? '') ? error.code : undefined;
  console.error(JSON.stringify({ state: 'worker-error', ...(code ? { code } : {}) }));
  process.exitCode = 1;
});
