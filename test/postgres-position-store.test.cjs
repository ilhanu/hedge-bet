'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { test } = require('node:test');
const { Pool } = require('pg');
const { Keypair } = require('@solana/web3.js');
const { openPostgresPositionStore, inspectPostgresPairedWatermark } = require('../src/postgres-position-store.cjs');
const { positionStatusHttp } = require('../src/position-status-http.cjs');

const fixture = process.env.HEDGE_POSTGRES_TEST_FIXTURE;
if (fixture) test('PostgreSQL restores exact archived paired receipts through the owner-scoped HTTP reader', async () => {
  // Use only the disposable database created by scripts/test-postgres-projection.sh.
  const data = JSON.parse(readFileSync(join(fixture, 'position-evidence.json'), 'utf8'));
  const scope = data.position.scope;
  const [entry, exit] = data.history;
  const initial = { ...data, history: [entry],
    snapshot: { ...data.snapshot, ...entry.after, slot: entry.slot, chainTs: entry.chainTs } };
  const writerPool = new Pool({ options: '-c role=hedge_worker', connectionTimeoutMillis: 3000 });
  const readerPool = new Pool({ options: '-c role=hedge_reader', connectionTimeoutMillis: 3000 });
  const writer = openPostgresPositionStore(writerPool, { intentDirectory: join(fixture, 'intents') });
  const pending = openPostgresPositionStore(readerPool, { readOnly: true });

  try {
    const bad = structuredClone(data);
    bad.history[1].messageHash = '0'.repeat(64);
    assert.equal((await writer.record(bad)).reason, 'paired-intent-mismatch');
    assert.equal((await pending.positionStatus(scope)).state, 'not-found');
    const writes = await Promise.all([writer.record(initial), writer.record(data), writer.record(data)]);
    assert.equal(writes.filter(x => x.state === 'unchanged').length, 1);
    assert.ok(writes.some(x => x.slot === data.snapshot.slot && x.state === 'recorded'));
    assert.equal((await writer.record(initial)).state, 'ignored-regression');
    assert.equal((await writer.record({ ...data, packet: 'not persisted' })).state, 'unchanged');
    await assert.rejects(readerPool.query('UPDATE hedge_bet.linked_positions SET slot = slot'), { code: '42501' });
    await assert.rejects(pending.record(data), /read-only/);
    const { rows } = await readerPool.query('SELECT evidence FROM hedge_bet.linked_positions');
    assert.equal(rows.length, 1);
    assert.equal(JSON.parse(rows[0].evidence).packet, undefined);
  } finally {
    writer.close();
    await Promise.all([writerPool.end(), readerPool.end()]);
  }
  // Fresh pool and no access to the original signed packet store on read.
  const restartedPool = new Pool({ options: '-c role=hedge_reader', connectionTimeoutMillis: 3000 });
  const reader = openPostgresPositionStore(restartedPool, { readOnly: true });
  const other = Keypair.generate().publicKey.toBase58();
  const server = createServer(positionStatusHttp({
    ...reader, genesis: scope.genesis, authenticate: req => ({ owner: req.url.includes('limit=2') ? other : scope.owner }),
  }));
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/v1/positions`;
    const list = await (await fetch(url)).json();
    assert.deepEqual(list.positions, [{ id: scope.id, lastAcceptedSlot: data.snapshot.slot, state: 'recorded' }]);
    assert.deepEqual((await (await fetch(url + '?limit=2')).json()).positions, []);
    const response = await fetch(url + '/' + scope.id);
    assert.equal(response.status, 200);
    const status = await response.json();
    assert.equal(status.state, 'paired-closed');
    assert.equal(status.remainingLots, '0');
    assert.equal(status.heldOutcomeRaw, '0');
    assert.equal(status.pairedReceipts.open.signature, entry.signature);
    assert.equal(status.pairedReceipts.close.signature, exit.signature);

    const conflicted = structuredClone(data);
    conflicted.snapshot.chainTs++;
    const pool = new Pool({ options: '-c role=hedge_worker', connectionTimeoutMillis: 3000 });
    const reopened = openPostgresPositionStore(pool, { intentDirectory: join(fixture, 'intents') });
    try {
      const lock = await pool.connect();
      try {
        await lock.query('BEGIN');
        await lock.query('SELECT id FROM hedge_bet.linked_positions FOR UPDATE');
        await assert.rejects(reopened.record(conflicted), { code: '55P03' });
        assert.equal((await reader.positionStatus(scope)).state, 'paired-closed');
      } finally {
        try { await lock.query('ROLLBACK'); } finally { lock.release(); }
      }
      assert.equal((await reopened.record(conflicted)).reason, 'finalized-evidence-conflict');
      assert.equal((await reopened.record(data)).reason, 'finalized-evidence-conflict');
      const conflict = await fetch(url + '/' + scope.id);
      assert.equal(conflict.status, 409);
      assert.equal((await conflict.json()).lastAcceptedSlot, data.snapshot.slot);
    } finally { reopened.close(); await pool.end(); }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await restartedPool.end();
  }
});

if (fixture) test('PostgreSQL inbox acknowledges projection atomically, defers missing proof and resumes after restart', async () => {
  const data = JSON.parse(readFileSync(join(fixture, 'position-evidence.json'), 'utf8'));
  const scope = data.position.scope;
  const admin = new Pool({ connectionTimeoutMillis: 3000 });
  const readerPool = new Pool({ options: '-c role=hedge_reader', connectionTimeoutMillis: 3000 });
  const reader = openPostgresPositionStore(readerPool, { readOnly: true });
  const workers = [];
  function worker() {
    const pool = new Pool({ options: '-c role=hedge_worker', connectionTimeoutMillis: 3000 });
    const store = openPostgresPositionStore(pool, { intentDirectory: join(fixture, 'intents') });
    const handle = { store, close: async () => { store.close(); await pool.end(); } };
    workers.push(handle);
    return handle;
  }

  try {
    await admin.query('TRUNCATE hedge_bet.linked_positions, hedge_bet.paired_chain_cursors, hedge_bet.position_inbox');
    await assert.rejects(readerPool.query('SELECT sha FROM hedge_bet.position_inbox'), { code: '42501' });
    await assert.rejects(reader.enqueue(data), /read-only/);
    const first = worker();
    const other = worker();
    const missing = structuredClone(data);
    missing.history[1].signature = require('bs58').encode(require('node:crypto').randomBytes(64));
    assert.equal((await first.store.enqueue(missing)).state, 'queued');
    const admissions = await Promise.all([first.store.enqueue(data), other.store.enqueue({ ...data, packet: 'ignored' })]);
    assert.deepEqual(admissions.map(x => x.state).sort(), ['already-queued', 'queued']);
    assert.equal(admissions[0].sha, admissions[1].sha);
    let next = await first.store.drainOne(0);
    assert.deepEqual({ state: next.state, attempts: next.attempts, due: next.retryAtMs },
      { state: 'deferred', attempts: 1, due: 30_000 });

    // A real database failure at acknowledgment, after the projection write.
    await admin.query(`
      CREATE FUNCTION hedge_bet.test_refuse_ack() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'injected acknowledgment failure'; END; $$;
      CREATE TRIGGER test_fail_ack BEFORE DELETE ON hedge_bet.position_inbox
      FOR EACH ROW EXECUTE FUNCTION hedge_bet.test_refuse_ack();
    `);
    try {
      await assert.rejects(first.store.drainOne(0), /injected acknowledgment failure/);
      assert.equal((await reader.positionStatus(scope)).state, 'not-found');
      const { rows } = await admin.query('SELECT sha,evidence FROM hedge_bet.position_inbox WHERE sha=$1', [admissions[0].sha]);
      assert.equal(rows.length, 1);
      assert.equal(JSON.parse(rows[0].evidence).packet, undefined);
    } finally { await admin.query('DROP TRIGGER test_fail_ack ON hedge_bet.position_inbox; DROP FUNCTION hedge_bet.test_refuse_ack()'); }

    await first.close();
    workers.shift();
    const restarted = worker();
    const results = await Promise.all([restarted.store.drainOne(1), other.store.drainOne(1)]);
    assert.deepEqual(results.map(x => x.state).sort(), ['idle', 'recorded']);
    const state = await reader.positionStatus(scope);
    assert.equal(state.state, 'paired-closed');
    assert.equal(state.remainingLots, '0');
    assert.equal(state.heldOutcomeRaw, '0');
    assert.equal(state.pairedReceipts.close.signature, data.history[1].signature);
    for (let i = 2; i <= 8; i++) {
      next = await restarted.store.drainOne(next.retryAtMs);
      assert.equal(next.attempts, i);
    }
    assert.equal(next.reason, 'finalized-proof-retry-exhausted');
    assert.equal((await restarted.store.enqueue(missing)).state, 'terminal');
    assert.equal((await other.store.drainOne()).state, 'idle');
    assert.equal((await other.store.enqueue(data)).state, 'queued');
    assert.equal((await restarted.store.drainOne()).state, 'unchanged');
    const resultsAtCapacity = await Promise.all(Array.from({ length: 65 }, (_, i) => {
      const candidate = { ...data, snapshot: { ...data.snapshot, chainTs: data.snapshot.chainTs + i + 1 } };
      return (i % 2 ? other : restarted).store.enqueue(candidate);
    }));
    assert.equal(resultsAtCapacity.filter(x => x.state === 'queued').length, 64);
    assert.equal(resultsAtCapacity.filter(x => x.state === 'inbox-full').length, 1);

  } finally {
    await Promise.all(workers.map(w => w.close()));
    await Promise.all([readerPool.end(), admin.end()]);
  }
});

if (fixture) test('PostgreSQL health, proof-gated retry and bounded terminal retention survive competing workers', async () => {
  const { copyFileSync, mkdtempSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { DatabaseSync } = require('node:sqlite');
  const data = JSON.parse(readFileSync(join(fixture, 'position-evidence.json'), 'utf8'));
  const closeSig = data.history[1].signature;
  const dir = mkdtempSync(join(tmpdir(), 'hedge-pg-proofs-'));
  const file = join(dir, 'intents.sqlite');
  const admin = new Pool({ connectionTimeoutMillis: 3000 });
  const readerPool = new Pool({ options: '-c role=hedge_reader', connectionTimeoutMillis: 3000 });
  const pool = new Pool({ options: '-c role=hedge_worker', connectionTimeoutMillis: 3000 });
  let worker, restarted, other;
  try {
    copyFileSync(join(fixture, 'intents/intents.sqlite'), file);
    const db = new DatabaseSync(file);
    try {
      const row = db.prepare('SELECT receipt FROM intents WHERE signature=?').get(closeSig);
      assert.ok(row?.receipt);
      db.prepare('UPDATE intents SET receipt=NULL WHERE signature=?').run(closeSig);
      await admin.query('TRUNCATE hedge_bet.linked_positions, hedge_bet.paired_chain_cursors, hedge_bet.position_inbox');
      const reader = openPostgresPositionStore(readerPool, { readOnly: true });
      await assert.rejects(reader.queueHealth(), /private/);
      await assert.rejects(reader.retryExhausted('0'.repeat(64), data), /read-only/);
      worker = openPostgresPositionStore(pool, { intentDirectory: dir });
      await assert.rejects(worker.queueHealth(-1), /invalid worker time/);
      const { sha } = await worker.enqueue(data);
      assert.equal((await worker.queueHealth(0)).ready, 1);
      const first = await worker.drainOne(0);
      assert.deepEqual(await worker.queueHealth(0), { capacity: 64, ready: 0, deferred: 1,
        terminal: 0, exhausted: 0, nextRetryAtMs: first.retryAtMs, recentTerminal: [], full: false });
      assert.equal((await worker.queueHealth(first.retryAtMs)).ready, 1);
      let next = first;
      for (let i = 2; i <= 8; i++) next = await worker.drainOne(next.retryAtMs);
      worker.close();
      worker = null;
      restarted = openPostgresPositionStore(pool, { intentDirectory: dir });
      other = openPostgresPositionStore(pool, { intentDirectory: dir });
      assert.deepEqual(await restarted.queueHealth(), { capacity: 64, ready: 0, deferred: 0,
        terminal: 1, exhausted: 1, nextRetryAtMs: null, recentTerminal: [{ sha, reason: next.reason, attempts: 8 }], full: false });
      assert.equal((await restarted.retryExhausted(sha, data)).reason, 'missing-finalized-intent');
      assert.equal((await restarted.retryExhausted('0'.repeat(64), data)).reason, 'inbox-digest-mismatch');
      await admin.query(`INSERT INTO hedge_bet.position_inbox(sha,evidence)
        SELECT lpad(i::text,64,'0'), '{}' FROM generate_series(1,64) AS i`);
      db.prepare('UPDATE intents SET receipt=? WHERE signature=?').run(row.receipt, closeSig);
      assert.equal((await restarted.queueHealth()).full, true);
      assert.equal((await restarted.retryExhausted(sha, data)).state, 'inbox-full');
      assert.equal((await restarted.queueHealth()).exhausted, 1);
      await admin.query("DELETE FROM hedge_bet.position_inbox WHERE evidence='{}'");
      const results = await Promise.all([restarted.retryExhausted(sha, data), other.retryExhausted(sha, data)]);
      assert.equal(results.filter(x => x.state === 'queued').length, 1);
      assert.equal(results.filter(x => x.reason === 'inbox-retry-not-eligible').length, 1);
      const { rows: [reset] } = await admin.query('SELECT attempts,retry_at FROM hedge_bet.position_inbox WHERE sha=$1', [sha]);
      assert.deepEqual(reset, { attempts: 0, retry_at: '0' });
      assert.equal((await restarted.drainOne()).state, 'recorded');
      assert.equal((await reader.positionStatus(data.position.scope)).state, 'paired-closed');
    } finally { db.close(); }
    await admin.query(`INSERT INTO hedge_bet.position_inbox(sha,reason)
      SELECT lpad(i::text,64,'0'), 'prior-test-refusal' FROM generate_series(1,64) AS i`);
    const conflicting = i => ({ ...data, snapshot: { ...data.snapshot, chainTs: data.snapshot.chainTs + i } });
    const [a, b] = await Promise.all([restarted.enqueue(conflicting(1)), other.enqueue(conflicting(2))]);
    const results = await Promise.all([restarted.drainOne(), other.drainOne()]);
    assert.ok(results.every(x => x.reason === 'finalized-evidence-conflict'));
    const health = await restarted.queueHealth();
    assert.equal(health.terminal, 64);
    assert.equal(health.recentTerminal.length, 10);
    assert.deepEqual(health.recentTerminal.slice(0, 2).map(x => x.sha).sort(), [a.sha, b.sha].sort());
    assert.equal((await restarted.retryExhausted(a.sha, conflicting(1))).reason, 'inbox-retry-not-eligible');
    const { rows: [old] } = await admin.query('SELECT count(*)::int AS n FROM hedge_bet.position_inbox WHERE sha IN ($1,$2)',
      ['1'.padStart(64, '0'), '2'.padStart(64, '0')]);
    assert.equal(old.n, 0);
  } finally {
    worker?.close();
    restarted?.close();
    other?.close();
    await Promise.all([pool.end(), readerPool.end(), admin.end()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

if (fixture) test('PostgreSQL indexer page and delivery cursor commit together across retries and restart', async () => {
  const close = JSON.parse(readFileSync(join(fixture, 'position-evidence.json'), 'utf8'));
  const [entry, exit] = close.history;
  const open = { ...close, history: [entry],
    snapshot: { ...close.snapshot, ...entry.after, slot: entry.slot, chainTs: entry.chainTs } };
  const binding = { source: 'archived-export', genesis: close.position.scope.genesis };
  const page = (after, ...evidence) => ({ version: 1, ...binding, after,
    rows: evidence.map((item, i) => ({ seq: after + i + 1, evidence: item })) });
  const admin = new Pool({ connectionTimeoutMillis: 3000 });
  const readerPool = new Pool({ options: '-c role=hedge_reader', connectionTimeoutMillis: 3000 });
  const pool = new Pool({ options: '-c role=hedge_worker', connectionTimeoutMillis: 3000 });
  const reader = openPostgresPositionStore(readerPool, { readOnly: true });
  const worker = () => openPostgresPositionStore(pool, { intentDirectory: join(fixture, 'intents') });
  let first = worker(), second = worker();
  try {
    await admin.query('TRUNCATE hedge_bet.linked_positions, hedge_bet.paired_chain_cursors, hedge_bet.position_inbox, hedge_bet.position_indexer_cursors');
    await assert.rejects(readerPool.query('SELECT seq FROM hedge_bet.position_indexer_cursors'), { code: '42501' });
    await assert.rejects(reader.indexerCursor(binding), /private/);
    await assert.rejects(reader.ingestIndexerPage(binding, page(0, open)), /read-only/);
    assert.deepEqual(await first.indexerCursor(binding), { state: 'cursor', ...binding, after: 0 });
    assert.deepEqual(await first.ingestIndexerPage(binding, page(1, close)), { state: 'indexer-gap', after: 0 });
    const broken = page(0, open, close);
    broken.rows[1].seq++;
    assert.equal((await first.ingestIndexerPage(binding, broken)).reason, 'noncontiguous-indexer-page');

    // With only one free slot, admission of the first row must roll back
    // when the second hits the shared capacity limit.
    await admin.query(`INSERT INTO hedge_bet.position_inbox(sha,evidence)
      SELECT lpad(i::text,64,'0'), '{}' FROM generate_series(1,63) AS i`);
    assert.deepEqual(await first.ingestIndexerPage(binding, page(0, open, close)),
      { state: 'inbox-full', after: 0, sequence: 2 });
    assert.equal((await first.queueHealth()).ready, 63);
    assert.equal((await first.indexerCursor(binding)).after, 0);
    await admin.query("DELETE FROM hedge_bet.position_inbox WHERE evidence='{}'");

    const results = await Promise.all([first.ingestIndexerPage(binding, page(0, open)),
      second.ingestIndexerPage(binding, page(0, open))]);
    assert.deepEqual(results.sort((a, b) => a.state.localeCompare(b.state)),
      [{ state: 'indexed', after: 1, queued: 1, duplicates: 0 }, { state: 'stale-indexer-page', after: 1 }]);
    first.close();
    first = worker();
    assert.equal((await first.indexerCursor(binding)).after, 1);
    assert.equal((await first.indexerCursor({ ...binding, genesis: Keypair.generate().publicKey.toBase58() })).reason,
      'indexer-cluster-mismatch');
    await admin.query(`
      CREATE FUNCTION hedge_bet.test_refuse_cursor() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'injected cursor failure'; END; $$;
      CREATE TRIGGER test_fail_cursor BEFORE UPDATE ON hedge_bet.position_indexer_cursors
      FOR EACH ROW EXECUTE FUNCTION hedge_bet.test_refuse_cursor();
    `);
    try {
      await assert.rejects(first.ingestIndexerPage(binding, page(1, open, close)), /injected cursor failure/);
      assert.equal((await first.indexerCursor(binding)).after, 1);
      assert.equal((await first.queueHealth()).ready, 1);
      assert.equal((await reader.positionStatus(close.position.scope)).state, 'not-found');
    } finally {
      await admin.query('DROP TRIGGER test_fail_cursor ON hedge_bet.position_indexer_cursors; DROP FUNCTION hedge_bet.test_refuse_cursor()');
    }
    assert.deepEqual(await second.ingestIndexerPage(binding, page(1, open, close)),
      { state: 'indexed', after: 3, queued: 1, duplicates: 1 });
    assert.equal((await first.drainOne()).state, 'recorded');
    assert.equal((await second.drainOne()).state, 'recorded');
    assert.equal((await first.drainOne()).state, 'idle');
    const status = await reader.positionStatus(close.position.scope);
    assert.equal(status.state, 'paired-closed');
    assert.equal(status.remainingLots, '0');
    assert.equal(status.heldOutcomeRaw, '0');
    assert.equal(status.pairedReceipts.open.signature, entry.signature);
    assert.equal(status.pairedReceipts.close.signature, exit.signature);
    assert.equal((await first.indexerCursor(binding)).after, 3);
  } finally {
    first.close();
    second.close();
    await Promise.all([admin.end(), readerPool.end(), pool.end()]);
  }
});

if (fixture) test('PostgreSQL CLI recovers a delivery cursor and an interrupted drain across worker processes', async () => {
  const { execFile } = require('node:child_process');
  const { mkdtempSync, writeFileSync, chmodSync, symlinkSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { setTimeout: delay } = require('node:timers/promises');
  const cli = join(__dirname, '../scripts/postgres-position-worker.cjs');
  const intentDir = join(fixture, 'intents');
  const env = { ...process.env, PGOPTIONS: '-c role=hedge_worker' };
  const admin = new Pool({ connectionTimeoutMillis: 3000, statement_timeout: 5000 });
  const readerPool = new Pool({ options: '-c role=hedge_reader', connectionTimeoutMillis: 3000 });
  const reader = openPostgresPositionStore(readerPool, { readOnly: true });
  const dir = mkdtempSync(join(tmpdir(), 'hedge-pg-worker-'));
  const close = JSON.parse(readFileSync(join(fixture, 'position-evidence.json'), 'utf8'));
  const [entry, exit] = close.history;
  const open = { ...close, history: [entry],
    snapshot: { ...close.snapshot, ...entry.after, slot: entry.slot, chainTs: entry.chainTs } };
  const scope = close.position.scope;
  const source = 'cross-process-export';
  const binding = [source, scope.genesis];
  const page = (name, after, evidence, mode = 0o600) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify({ version: 1, source, genesis: scope.genesis, after,
      rows: [{ seq: after + 1, evidence }] }), { flag: 'wx', mode });
    return path;
  };
  function launch(...args) {
    let child;
    const done = new Promise(resolve => {
      child = execFile(process.execPath, [cli, args[0], intentDir, ...args.slice(1)],
        { env, timeout: 12_000 }, (error, stdout) => resolve({
          code: error ? error.code : 0, signal: error?.signal, stdout,
        }));
    });
    return { child, done };
  }
  const parse = result => ({ ...result, output: result.stdout.trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line)) });
  const run = async (...args) => parse(await launch(...args).done);
  try {
    await admin.query('TRUNCATE hedge_bet.linked_positions, hedge_bet.paired_chain_cursors, hedge_bet.position_inbox, hedge_bet.position_indexer_cursors');
    const invalid = page('nonprivate.json', 0, open, 0o644);
    chmodSync(invalid, 0o644);
    const p0 = page('open.json', 0, open);
    const symlink = join(dir, 'symlink.json');
    symlinkSync(p0, symlink);
    for (const file of [invalid, symlink]) assert.equal((await run('indexer-ingest', ...binding, file)).code, 1);
    assert.equal((await run('indexer-cursor', ...binding)).output[0].after, 0);
    const [a, b] = [launch('indexer-ingest', ...binding, p0), launch('indexer-ingest', ...binding, p0)];
    const admitted = (await Promise.all([a.done, b.done])).map(parse);
    assert.deepEqual(admitted.map(x => x.code).sort(), [0, 1]);
    assert.deepEqual(admitted.map(x => x.output[0].state).sort(), ['indexed', 'stale-indexer-page']);
    assert.equal((await run('indexer-cursor', ...binding)).output[0].after, 1);

    // Block the first DELETE after the projection write. Keep the lock held
    // after SIGKILL until PG has unwound; a disconnected client might not be
    // noticed immediately, but the worker's bounded lock timeout still aborts.
    const gate = await admin.connect();
    let interrupted;
    try {
      await gate.query('SELECT pg_advisory_lock(781309550, 901)');
      await gate.query(`
        CREATE FUNCTION hedge_bet.test_block_cli_ack() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN PERFORM pg_advisory_xact_lock(781309550, 901); RETURN OLD; END; $$;
        CREATE TRIGGER test_block_cli_ack BEFORE DELETE ON hedge_bet.position_inbox
        FOR EACH ROW EXECUTE FUNCTION hedge_bet.test_block_cli_ack();
      `);
      interrupted = launch('drain');
      async function waitForBackend(present, predicate = '') {
        for (let i = 0; i < 180; i++) {
          const { rowCount } = await admin.query(`SELECT pid FROM pg_stat_activity
            WHERE application_name = 'hedge-bet-position-worker' ${predicate}`);
          if (Boolean(rowCount) === present) return;
          await delay(25);
        }
        assert.fail('interrupted worker did not reach the expected database state');
      }
      await waitForBackend(true, "AND wait_event_type = 'Lock' AND wait_event = 'advisory'");
      assert.equal((await reader.positionStatus(scope)).state, 'not-found');
      assert.ok(interrupted.child.kill('SIGKILL'));
      assert.equal((await interrupted.done).signal, 'SIGKILL');
      await waitForBackend(false);
      assert.equal((await reader.positionStatus(scope)).state, 'not-found');
    } finally {
      if (interrupted) {
        if (interrupted.child.exitCode === null && interrupted.child.signalCode === null) interrupted.child.kill('SIGKILL');
        await interrupted.done;
      }
      try {
        await gate.query('SELECT pg_advisory_unlock(781309550, 901)');
        await gate.query('DROP TRIGGER IF EXISTS test_block_cli_ack ON hedge_bet.position_inbox; DROP FUNCTION IF EXISTS hedge_bet.test_block_cli_ack()');
      } finally { gate.release(); }
    }

    assert.equal((await run('health')).output[0].ready, 1);
    const p1 = page('close.json', 1, close);
    const next = await run('indexer-ingest', ...binding, p1);
    assert.equal(next.code, 0);
    assert.deepEqual(next.output, [{ state: 'indexed', after: 2, queued: 1, duplicates: 0 }]);
    // Apply the two snapshots in order; redundant workers on a single ready
    // item are covered by the adapter race above and by the page race here.
    const drained = await run('drain');
    assert.equal(drained.code, 0);
    assert.deepEqual(drained.output.map(x => x.state), ['recorded', 'recorded']);
    assert.deepEqual((await run('drain')).output, []);
    const final = await reader.positionStatus(scope);
    assert.equal(final.state, 'paired-closed');
    assert.equal(final.remainingLots, '0');
    assert.equal(final.heldOutcomeRaw, '0');
    assert.equal(final.pairedReceipts.open.signature, entry.signature);
    assert.equal(final.pairedReceipts.close.signature, exit.signature);
    assert.equal((await run('indexer-cursor', ...binding)).output[0].after, 2);
    assert.equal((await run('health')).output[0].ready, 0);
  } finally {
    await Promise.all([admin.end(), readerPool.end()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

if (fixture) test('PostgreSQL commits the exact archived close and finalized chain watermark atomically', async (t) => {
  const { DatabaseSync } = require('node:sqlite');
  const { VersionedTransaction } = require('@solana/web3.js');
  const data = JSON.parse(readFileSync(join(fixture, 'position-evidence.json'), 'utf8'));
  const scope = data.position.scope;
  const [entry, exit] = data.history;
  const initial = { ...data, history: [entry],
    snapshot: { ...data.snapshot, ...entry.after, slot: entry.slot, chainTs: entry.chainTs } };
  const intentDirectory = join(fixture, 'intents');
  const archive = new DatabaseSync(join(intentDirectory, 'intents.sqlite'), { readOnly: true });
  let message;
  try {
    const { tx } = archive.prepare('SELECT tx FROM intents WHERE signature=?').get(exit.signature);
    message = VersionedTransaction.deserialize(tx).message;
  } finally { archive.close(); }
  const cursorTable = 'hedge_bet.paired_chain_cursors';
  const signatureRows = data.history.toReversed().map(({ signature, slot }) =>
    ({ signature, slot, err: null, confirmationStatus: 'finalized' }));
  function provider(transform = tx => tx, beforeScan = async () => {}) {
    return {
      async getGenesisHash() { await beforeScan(); return scope.genesis; },
      async getSignaturesForAddress(address, options, commitment) {
        assert.equal(address.toBase58(), scope.owner);
        assert.equal(commitment, 'finalized');
        return signatureRows;
      },
      async getTransaction(signature, options) {
        assert.deepEqual(options, { commitment: 'finalized', maxSupportedTransactionVersion: 1 });
        assert.equal(signature, exit.signature);
        return transform({ slot: exit.slot, blockTime: exit.chainTs, version: message.version,
          meta: { err: null }, transaction: { message, signatures: [signature] } });
      },
    };
  }
  const admin = new Pool({ connectionTimeoutMillis: 3000 });
  const readerPool = new Pool({ options: '-c role=hedge_reader', connectionTimeoutMillis: 3000 });
  const reader = openPostgresPositionStore(readerPool, { readOnly: true });
  const writers = [];
  function writer() {
    const pool = new Pool({ options: '-c role=hedge_worker', connectionTimeoutMillis: 3000 });
    const store = openPostgresPositionStore(pool, { intentDirectory });
    writers.push({ store, pool });
    return store;
  }
  const opts = { ...scope, throughSlot: data.snapshot.slot, evidence: data };
  const backfill = (store, primary = provider(), secondary = provider()) =>
    store.backfillPaired({ ...opts, primary, secondary });
  const checkpoints = async () =>
    (await admin.query(`SELECT anchor,anchor_slot,through_slot FROM ${cursorTable}`)).rows;
  try {
    await admin.query(`TRUNCATE hedge_bet.linked_positions, ${cursorTable}, hedge_bet.position_indexer_cursors`);
    await assert.rejects(readerPool.query(`SELECT anchor FROM ${cursorTable}`), { code: '42501' });
    await assert.rejects(backfill(reader), /read-only/);
    const store = writer();
    assert.equal((await backfill(store)).reason, 'no-healthy-paired-anchor');
    assert.equal((await store.record(initial)).state, 'recorded');
    assert.deepEqual(await inspectPostgresPairedWatermark(admin, scope),
      { state: 'no-watermark', lastAcceptedSlot: initial.snapshot.slot });
    const incomplete = provider();
    incomplete.getSignaturesForAddress = async () => [signatureRows.at(-1)];
    assert.equal((await backfill(store, provider(), incomplete)).state, 'provider-disagreement');
    assert.equal((await backfill(store, provider(), provider(() => null))).reason, 'receipt-unavailable');
    assert.equal((await backfill(store, provider(), provider(tx => ({ ...tx, blockTime: tx.blockTime + 1 })))).reason,
      'receipt-mismatch');
    await admin.query(`CREATE FUNCTION hedge_bet.reject_watermark() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'injected watermark failure'; END; $$;
      CREATE TRIGGER reject_watermark BEFORE INSERT OR UPDATE ON ${cursorTable}
      FOR EACH ROW EXECUTE FUNCTION hedge_bet.reject_watermark()`);
    try {
      await assert.rejects(backfill(store), { code: 'P0001', message: 'injected watermark failure' });
      assert.deepEqual(await checkpoints(), []);
      assert.equal((await reader.positionStatus(scope)).pairedReceipts.close, undefined);
    } finally {
      await admin.query(`DROP TRIGGER reject_watermark ON ${cursorTable}; DROP FUNCTION hedge_bet.reject_watermark()`);
    }
    const rival = writer();
    let arrive = 0;
    let ready;
    const barrier = new Promise(resolve => { ready = resolve; });
    async function bothReadCheckpoint() {
      if (++arrive === 2) ready();
      await barrier;
    }
    const race = await Promise.all([store, rival].map(x => backfill(x, provider(undefined, bothReadCheckpoint))));
    assert.deepEqual(race.map(r => r.state).sort(), ['paired-history-committed', 'stale-paired-checkpoint']);
    assert.equal(race.find(r => r.state === 'paired-history-committed').verifiedReceipts, 1);
    assert.deepEqual(await checkpoints(), [{ anchor: exit.signature, anchor_slot: String(exit.slot),
      through_slot: String(data.snapshot.slot) }]);

    const resumed = writer();
    const next = structuredClone(data);
    next.snapshot.slot++;
    assert.deepEqual(await resumed.backfillPaired({ ...opts, evidence: next, throughSlot: next.snapshot.slot,
      primary: provider(), secondary: provider() }),
    { state: 'paired-history-committed', throughSlot: next.snapshot.slot, verifiedReceipts: 0 });
    const status = await reader.positionStatus(scope);
    assert.equal(status.state, 'paired-closed');
    assert.equal(status.remainingLots, '0');
    assert.equal(status.heldOutcomeRaw, '0');
    assert.equal(status.pairedReceipts.open.signature, entry.signature);
    assert.equal(status.pairedReceipts.close.signature, exit.signature);
    assert.equal((await checkpoints())[0].through_slot, String(next.snapshot.slot));
    assert.deepEqual((await admin.query('SELECT source FROM hedge_bet.position_indexer_cursors')).rows, []);

    await t.test('disposable SQLite and PostgreSQL rebuild identical signed status and watermarks', async () => {
      const { mkdtempSync, rmSync } = require('node:fs');
      const { tmpdir } = require('node:os');
      const { execFileSync, spawnSync } = require('node:child_process');
      const { openLinkedPositionStore } = require('../src/position-store.cjs');
      const directory = mkdtempSync(join(tmpdir(), 'hedge-parity-'));
      const filename = join(directory, 'intent-linked-positions.sqlite');
      const db = openLinkedPositionStore(directory, { intentDirectory });
      const resumeOpts = { ...opts, evidence: next, throughSlot: next.snapshot.slot,
        primary: provider(), secondary: provider() };
      try {
        try {
          assert.equal(db.record(initial).state, 'recorded');
          assert.deepEqual(await backfill(db), { state: 'paired-history-committed',
            throughSlot: data.snapshot.slot, verifiedReceipts: 1 });
          assert.deepEqual(await db.backfillPaired(resumeOpts), { state: 'paired-history-committed',
            throughSlot: next.snapshot.slot, verifiedReceipts: 0 });
        } finally { db.close(); }
        const sqliteReader = openLinkedPositionStore(directory, { readOnly: true });
        try {
          assert.deepEqual(await reader.positionStatus(scope, next.snapshot.chainTs),
            sqliteReader.positionStatus(scope, next.snapshot.chainTs));
          assert.deepEqual(await reader.listPositions(scope), sqliteReader.listPositions(scope));
        } finally { sqliteReader.close(); }

        const cli = join(__dirname, '../scripts/postgres-position-worker.cjs');
        const args = ['paired-watermark', scope.genesis, scope.owner, scope.id];
        const workerEnv = { ...process.env, PGOPTIONS: '-c role=hedge_worker' };
        const inspected = JSON.parse(execFileSync(process.execPath, [cli, ...args],
          { env: workerEnv, timeout: 12_000, encoding: 'utf8' }));
        const raw = new DatabaseSync(filename, { readOnly: true });
        try {
          const saved = raw.prepare('SELECT anchor,anchor_slot,through_slot FROM paired_chain_cursors WHERE genesis=? AND owner=? AND id=?')
            .get(scope.genesis, scope.owner, scope.id);
          assert.deepEqual(inspected, { state: 'watermark', lastAcceptedSlot: next.snapshot.slot,
            anchor: { signature: saved.anchor, slot: saved.anchor_slot },
            throughSlot: saved.through_slot, projectionAhead: false });
        } finally { raw.close(); }

        assert.deepEqual(await inspectPostgresPairedWatermark(admin, { ...scope, owner: Keypair.generate().publicKey.toBase58() }),
          { state: 'not-found' });
        await assert.rejects(inspectPostgresPairedWatermark(readerPool, scope), { code: '42501' });
        const forbidden = spawnSync(process.execPath, [cli, ...args], { timeout: 12_000, encoding: 'utf8',
          env: { ...workerEnv, PGOPTIONS: '-c role=hedge_reader' } });
        assert.equal(forbidden.status, 1);
        assert.equal(forbidden.stdout, '');
        assert.deepEqual(JSON.parse(forbidden.stderr), { state: 'worker-error', code: '42501' });
        assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ${cursorTable}`)).rows[0].n, 1);
      } finally { rmSync(directory, { recursive: true, force: true }); }
    });
  } finally {
    reader.close();
    for (const { store } of writers) store.close();
    await Promise.all([admin.end(), readerPool.end(), ...writers.map(({ pool }) => pool.end())]);
  }
});

if (fixture) test('frozen SQLite cutover transfers all four stores atomically to disposable PostgreSQL', async (t) => {
  const { copyFileSync, mkdtempSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { createHash } = require('node:crypto');
  const { openLinkedPositionStore } = require('../src/position-store.cjs');
  const close = JSON.parse(readFileSync(join(fixture, 'position-evidence.json'), 'utf8'));
  const scope = close.position.scope;
  const [entry, exit] = close.history;
  const throughSlot = entry.slot + 1;
  assert.ok(throughSlot < exit.slot);
  const open = { ...close, history: [entry],
    snapshot: { ...close.snapshot, ...entry.after, slot: entry.slot, chainTs: entry.chainTs } };
  const withoutProof = byte => {
    const input = structuredClone(close);
    input.history[1].signature = require('bs58').encode(Buffer.alloc(64, byte));
    return input;
  };
  const binding = { source: 'cutover-fixture', genesis: scope.genesis };
  const another = { ...binding, source: 'cutover-other-fixture' };
  const page = (key, after, evidence) => ({
    version: 1, ...key, after, rows: [{ seq: after + 1, evidence }],
  });
  const dir = mkdtempSync(join(tmpdir(), 'hedge-cutover-'));
  const intentDirectory = join(fixture, 'intents');
  const admin = new Pool({ connectionTimeoutMillis: 3000 });
  const workerPool = new Pool({ options: '-c role=hedge_worker', connectionTimeoutMillis: 3000 });
  const inbox = 'hedge_bet.position_inbox';
  const cursors = 'hedge_bet.position_indexer_cursors';
  let pg;
  try {
    await admin.query(`TRUNCATE hedge_bet.linked_positions, hedge_bet.paired_chain_cursors, ${inbox}, ${cursors}`);
    const src = openLinkedPositionStore(dir, { intentDirectory });
    let deferred, terminal, expectedHealth, expectedOpen;
    try {
      assert.equal(src.ingestIndexerPage(binding, page(binding, 0, open)).after, 1);
      assert.equal(src.drainOne(0).state, 'recorded');
      const entryHistory = {
        async getGenesisHash() { return scope.genesis; },
        async getSignaturesForAddress() {
          return [{ signature: entry.signature, slot: entry.slot, err: null, confirmationStatus: 'finalized' }];
        },
      };
      assert.deepEqual(await src.backfillPaired({ ...scope, evidence: { ...open, snapshot: { ...open.snapshot, slot: throughSlot } }, throughSlot,
        primary: { ...entryHistory }, secondary: { ...entryHistory } }),
      { state: 'paired-history-committed', throughSlot, verifiedReceipts: 0 });
      expectedOpen = src.positionStatus(scope, entry.chainTs);
      const exhausted = withoutProof(1);
      assert.equal(src.ingestIndexerPage(another, page(another, 0, exhausted)).after, 1);
      terminal = src.drainOne(0);
      while (terminal.state === 'deferred') terminal = src.drainOne(terminal.retryAtMs);
      assert.equal(terminal.state, 'terminal');
      assert.equal(terminal.reason, 'finalized-proof-retry-exhausted');
      assert.equal(terminal.attempts, 8);
      const pendingProof = withoutProof(2);
      assert.equal(src.enqueue(pendingProof).state, 'queued');
      deferred = src.drainOne(0);
      assert.equal(deferred.retryAtMs, 30_000);
      assert.equal(src.ingestIndexerPage(binding, page(binding, 1, close)).after, 2);
      expectedHealth = src.queueHealth(1);
      assert.deepEqual([expectedHealth.ready, expectedHealth.deferred, expectedHealth.terminal], [1, 1, 1]);
    } finally { src.close(); }

    // Rehearsal only: read from a frozen, disposable SQLite fixture. Production
    // must quiesce all writers: a digest comparison is not a source write lock.
    const { DatabaseSync } = require('node:sqlite');
    const filename = join(dir, 'intent-linked-positions.sqlite');
    const fileDigest = (file = filename) => createHash('sha256').update(readFileSync(file)).digest('hex');
    const original = fileDigest();
    const raw = new DatabaseSync(filename, { readOnly: true });
    const positions = 'hedge_bet.linked_positions';
    const watermarks = 'hedge_bet.paired_chain_cursors';
    let rows, offsets, projections, anchors;
    try {
      raw.exec('BEGIN');
      projections = raw.prepare('SELECT * FROM positions ORDER BY genesis, owner, id').all();
      anchors = raw.prepare('SELECT * FROM paired_chain_cursors ORDER BY genesis, owner, id').all();
      rows = raw.prepare('SELECT sha,evidence,reason,attempts,retry_at FROM position_inbox ORDER BY seq').all();
      offsets = raw.prepare('SELECT source,genesis,seq FROM position_indexer_cursors ORDER BY source').all();
      raw.exec('COMMIT');
    } finally { raw.close(); }
    assert.equal(rows.length, 3);
    assert.deepEqual(offsets.map(({ source, genesis, seq }) => [source, genesis, seq]),
      [[binding.source, binding.genesis, 2], [another.source, another.genesis, 1]]);
    assert.equal(projections.length, 1);
    assert.deepEqual(anchors.map(({ anchor, anchor_slot, through_slot }) => [anchor, anchor_slot, through_slot]),
      [[entry.signature, entry.slot, throughSlot]]);
    assert.equal(createHash('sha256').update(projections[0].evidence).digest('hex'),
      projections[0].evidence_sha256);
    for (const row of rows) {
      if (row.evidence !== null)
        assert.equal(createHash('sha256').update(row.evidence).digest('hex'), row.sha);
    }

    pg = openPostgresPositionStore(workerPool, { intentDirectory });
    // Keep the transfer itself test-only; the live worker has no import route.
    // Allocate new queue IDs in source order; exporter offsets are NOT queue IDs.
    const tables = [positions, watermarks, inbox, cursors];
    const storeNames = ['projection', 'chain-watermark', 'receipt-inbox', 'exporter-offsets', 'queue-sequence'];
    const snapshot = async pool => {
      const conn = await pool.connect();
      try {
        await conn.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const orders = ['genesis,owner,id', 'genesis,owner,id', 'seq', 'source'];
        const result = [];
        for (const [i, table] of tables.entries())
          result.push((await conn.query(`SELECT * FROM ${table} ORDER BY ${orders[i]}`)).rows);
        result.push((await conn.query('SELECT last_value,is_called FROM hedge_bet.position_inbox_seq_seq')).rows);
        await conn.query('COMMIT');
        return result;
      } catch (error) {
        await conn.query('ROLLBACK');
        throw error;
      } finally { conn.release(); }
    };
    // Negative proof only: identical snapshots are not permission to start a
    // writer (e.g. changes can cancel out). Inspect with all writers stopped.
    const rollbackDiff = (baseline, current) => {
      const { isDeepStrictEqual } = require('node:util');
      return storeNames.filter((_, i) => !isDeepStrictEqual(baseline[i], current[i]));
    };
    const counts = async (client = admin) => (await client.query(
      tables.map((table, i) => `(SELECT ${i} AS ord, count(*)::int AS n FROM ${table})`)
        .join(' UNION ALL ') + ' ORDER BY ord')).rows.map(row => row.n);
    const stage = async (source = filename) => {
      const conn = await admin.connect();
      try {
        await conn.query('BEGIN');
        await conn.query(`SET LOCAL lock_timeout = '2s'`);
        await conn.query(`LOCK TABLE ${tables.join(', ')} IN ACCESS EXCLUSIVE MODE`);
        if ((await counts(conn)).some(Boolean)) throw new Error('target-not-pristine');
        if (fileDigest(source) !== original) throw new Error('source-changed');
        for (const row of projections) await conn.query(
          `INSERT INTO ${positions}(genesis,owner,id,entry,slot,evidence,evidence_sha256,conflict_slot,conflict_sha256)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [row.genesis, row.owner, row.id, row.entry, row.slot,
            row.evidence, row.evidence_sha256, row.conflict_slot, row.conflict_sha256]);
        for (const row of anchors) await conn.query(
          `INSERT INTO ${watermarks}(genesis,owner,id,anchor,anchor_slot,through_slot)
           VALUES($1,$2,$3,$4,$5,$6)`, [row.genesis, row.owner, row.id, row.anchor, row.anchor_slot, row.through_slot]);
        for (const row of rows) await conn.query(
          `INSERT INTO ${inbox}(sha,evidence,reason,attempts,retry_at,admitted_at_ms) VALUES($1,$2,$3,$4,$5,NULL)`,
          [row.sha, row.evidence, row.reason, row.attempts, row.retry_at]);
        for (const row of offsets) await conn.query(
          `INSERT INTO ${cursors}(source,genesis,seq) VALUES($1,$2,$3)`, [row.source, row.genesis, row.seq]);
        if (fileDigest(source) !== original) throw new Error('source-changed');
        await conn.query('COMMIT');
      } catch (error) {
        await conn.query('ROLLBACK');
        throw error;
      } finally { conn.release(); }
    };
    const changedFile = join(dir, 'changed-source.sqlite');
    copyFileSync(filename, changedFile);
    const changed = new DatabaseSync(changedFile);
    try { changed.prepare('UPDATE position_indexer_cursors SET seq=seq+1').run(); }
    finally { changed.close(); }
    await assert.rejects(stage(changedFile), /source-changed/);
    assert.deepEqual(await counts(), [0, 0, 0, 0]);
    // Even a target with only an exporter offset is not pristine.
    await admin.query(`INSERT INTO ${cursors}(source,genesis,seq) VALUES($1,$2,99)`,
      [binding.source, binding.genesis]);
    await assert.rejects(stage(), /target-not-pristine/);
    assert.deepEqual(await counts(), [0, 0, 0, 1]);
    assert.equal((await pg.indexerCursor(binding)).after, 99);
    await admin.query(`DELETE FROM ${cursors} WHERE source=$1`, [binding.source]);
    await admin.query(`ALTER TABLE ${cursors} ADD CONSTRAINT fixture_block_cursor CHECK (source <> 'cutover-other-fixture')`);
    try {
      await assert.rejects(stage(), { code: '23514' });
      assert.deepEqual(await counts(), [0, 0, 0, 0]);
      const health = await pg.queueHealth(1);
      assert.deepEqual([health.ready, health.deferred, health.terminal], [0, 0, 0]);
      assert.equal((await pg.indexerCursor(binding)).after, 0);
      assert.equal((await pg.indexerCursor(another)).after, 0);
    } finally { await admin.query(`ALTER TABLE ${cursors} DROP CONSTRAINT fixture_block_cursor`); }
    const race = await Promise.allSettled([stage(), stage()]);
    assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
    assert.match(race.find(result => result.status === 'rejected').reason.message, /target-not-pristine/);
    assert.deepEqual(await counts(), [1, 1, 3, 2]);
    const stagedBarrier = await snapshot(admin);

    pg.close();
    pg = openPostgresPositionStore(workerPool, { intentDirectory });
    assert.deepEqual(await pg.positionStatus(scope, entry.chainTs), expectedOpen);
    assert.deepEqual(await inspectPostgresPairedWatermark(workerPool, scope), {
      state: 'watermark', lastAcceptedSlot: throughSlot, anchor: { signature: entry.signature, slot: entry.slot },
      throughSlot, projectionAhead: false,
    });
    assert.deepEqual(await pg.queueHealth(1), expectedHealth);
    assert.equal((await pg.indexerCursor(binding)).after, 2);
    assert.equal((await pg.indexerCursor(another)).after, 1);
    assert.deepEqual(await pg.ingestIndexerPage(binding, page(binding, 1, close)),
      { state: 'stale-indexer-page', after: 2 });
    assert.deepEqual(await pg.ingestIndexerPage(binding, page(binding, 3, close)),
      { state: 'indexer-gap', after: 2 });
    await t.test('destination fences a stale PostgreSQL writer login and its in-flight session', async () => {
      const { Client } = require('pg');
      const { randomBytes } = require('node:crypto');
      const oldLogin = 'hedge_fence_old_worker';
      const nextLogin = 'hedge_fence_next_worker';
      const oldPassword = randomBytes(24).toString('hex');
      const nextPassword = randomBytes(24).toString('hex');
      const connectAs = (user, password) =>
        new Client({ user, password, connectionTimeoutMillis: 3000, query_timeout: 7000 });
      const stale = connectAs(oldLogin, oldPassword);
      // PostgreSQL sends a FATAL error to the terminated connection.
      stale.on('error', () => {});
      const before = await snapshot(admin);
      let stalePid;
      try {
        await admin.query(`CREATE ROLE ${oldLogin} LOGIN IN ROLE hedge_worker PASSWORD '${oldPassword}'`);
        await admin.query(`CREATE ROLE ${nextLogin} NOLOGIN IN ROLE hedge_worker PASSWORD '${nextPassword}'`);
        await stale.connect();
        stalePid = (await stale.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        await stale.query('BEGIN');

        // Deny new logins first; this does not fence existing sessions.
        await admin.query(`ALTER ROLE ${oldLogin} NOLOGIN`);
        const refusedLogin = async (user, password) => {
          const client = connectAs(user, password);
          try { await assert.rejects(client.connect(), { code: '28000' }); }
          finally { await client.end(); }
        };
        await refusedLogin(oldLogin, oldPassword);
        await refusedLogin(nextLogin, nextPassword);
        assert.equal((await stale.query(`UPDATE ${cursors} SET seq=seq+1 WHERE source=$1 AND genesis=$2`,
          [binding.source, binding.genesis])).rowCount, 1);
        assert.equal((await pg.indexerCursor(binding)).after, 2);

        // Terminate only the identified worker session and make the absence
        // check at the destination before allowing the replacement to log in.
        assert.equal((await admin.query(`SELECT pg_terminate_backend(pid,5000) AS stopped
          FROM pg_stat_activity WHERE pid=$1 AND usename=$2 AND datname=current_database()`,
          [stalePid, oldLogin])).rows[0]?.stopped, true);
        assert.equal((await admin.query('SELECT pid FROM pg_stat_activity WHERE usename=$1',
          [oldLogin])).rowCount, 0);
        await assert.rejects(stale.query('COMMIT'));
        assert.deepEqual(await snapshot(admin), before);

        await admin.query(`ALTER ROLE ${nextLogin} LOGIN`);
        await refusedLogin(oldLogin, oldPassword);
        const replacement = connectAs(nextLogin, nextPassword);
        try {
          await replacement.connect();
          assert.equal((await replacement.query(`UPDATE ${cursors} SET seq=seq
            WHERE source=$1 AND genesis=$2 AND seq=2`, [binding.source, binding.genesis])).rowCount, 1);
        } finally { await replacement.end(); }
        assert.deepEqual(await snapshot(admin), before);
      } finally {
        await stale.end();
        await admin.query(`DROP ROLE IF EXISTS ${oldLogin}, ${nextLogin}`);
      }
    });
    await t.test('same-host writer handoff fences a surviving source and stale restarts', async () => {
      const { spawn, spawnSync } = require('node:child_process');
      const { once } = require('node:events');
      const { writeFileSync } = require('node:fs');
      const { createInterface } = require('node:readline');
      const lock = join(dir, 'writer.lock');
      const mode = join(dir, 'writer-mode');
      const nextMode = join(dir, 'writer-mode.next');
      const pageFile = join(dir, 'handoff-page.json');
      writeFileSync(mode, 'sqlite\n', { mode: 0o600 });
      writeFileSync(nextMode, 'postgres\n', { mode: 0o600 });
      writeFileSync(pageFile, JSON.stringify(page(binding, 2, close)), { mode: 0o600 });

      // Test-only launcher. Keep the flock across exec, and check writer
      // selection inside the lock. Never unlink the shared lock inode.
      const gate = 'test "$(cat -- "$1")" = "$2" || exit 74; shift 2; exec "$@"';
      const fenced = (selected, ...args) =>
        ['-F', '-n', '-E', '73', lock, 'sh', '-c', gate, 'gate', mode, selected, ...args];
      const run = (selected, ...args) => {
        const result = spawnSync('flock', fenced(selected, ...args), {
          encoding: 'utf8', timeout: 12_000, env: { ...process.env, PGOPTIONS: '-c role=hedge_worker' },
        });
        assert.ifError(result.error);
        return result;
      };
      const source = [process.execPath, join(__dirname, '../scripts/position-worker.cjs'),
        'drain', dir, intentDirectory];
      const target = [process.execPath, join(__dirname, '../scripts/postgres-position-worker.cjs'),
        'indexer-ingest', intentDirectory, binding.source, binding.genesis, pageFile];
      assert.equal(run('postgres', ...target).status, 74);
      assert.equal((await pg.indexerCursor(binding)).after, 2);

      // Simulate an in-flight source process with a real SQLite transaction.
      // Exit only after the parent releases it, then independently reap it.
      const holder = spawn('flock', fenced('sqlite', process.execPath, '-e', `
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(process.argv[1]);
        db.exec('BEGIN IMMEDIATE');
        console.log('source-ready');
        process.stdin.resume();
        process.stdin.once('end', () => { db.exec('ROLLBACK'); db.close(); });
      `, filename), { stdio: ['pipe', 'pipe', 'ignore'] });
      const closed = once(holder, 'close');
      const lines = createInterface({ input: holder.stdout });
      try {
        const ready = await Promise.race([
          once(lines, 'line', { signal: AbortSignal.timeout(4000) }).then(([line]) => line),
          closed.then(([code]) => `early-exit:${code}`),
        ]);
        assert.equal(ready, 'source-ready');
        assert.equal(run('sqlite', ...source).status, 73);
        assert.equal(run('postgres', ...target).status, 73);
        assert.equal(run('sqlite', 'mv', '--', nextMode, mode).status, 73);
        assert.equal((await pg.indexerCursor(binding)).after, 2);
        holder.stdin.end();
        assert.deepEqual(await closed, [0, null]);

        // Atomic selection change under the same lock. The old source
        // launcher still exists but can't reopen as a writer.
        assert.equal(run('sqlite', 'mv', '--', nextMode, mode).status, 0);
        assert.equal(run('sqlite', ...source).status, 74);
        const admitted = run('postgres', ...target);
        assert.equal(admitted.status, 0, admitted.stderr);
        assert.deepEqual(JSON.parse(admitted.stdout),
          { state: 'indexed', after: 3, queued: 0, duplicates: 1 });
        assert.equal(run('sqlite', ...source).status, 74);
        assert.equal(fileDigest(), original);
      } finally {
        lines.close();
        if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
        await closed;
      }
    });
    assert.equal((await pg.indexerCursor(binding)).after, 3);
    assert.deepEqual(await pg.ingestIndexerPage(another, page(another, 1, withoutProof(1))),
      { state: 'terminal', sha: terminal.sha, reason: terminal.reason, after: 1, sequence: 2 });
    assert.equal((await pg.indexerCursor(another)).after, 1);
    assert.equal((await pg.drainOne(1)).state, 'recorded');
    assert.deepEqual(await pg.drainOne(deferred.retryAtMs - 1), { state: 'idle' });
    const retry = await pg.drainOne(deferred.retryAtMs);
    assert.deepEqual([retry.state, retry.sha, retry.attempts, retry.retryAtMs],
      ['deferred', deferred.sha, 2, deferred.retryAtMs + 60_000]);
    const status = await pg.positionStatus(scope, close.snapshot.chainTs);
    assert.equal(status.state, 'paired-closed');
    assert.equal(status.remainingLots, '0');
    assert.equal(status.heldOutcomeRaw, '0');
    assert.equal(status.pairedReceipts.open.signature, entry.signature);
    assert.equal(status.pairedReceipts.close.signature, exit.signature);
    const pendingChainProof = await inspectPostgresPairedWatermark(workerPool, scope);
    assert.equal(pendingChainProof.anchor.signature, entry.signature);
    assert.equal(pendingChainProof.projectionAhead, true);
    assert.equal((await pg.verifyRestoredProofs(scope)).reason, 'chain-checkpoint-not-current');

    // The exported close is projected, but the imported chain anchor still
    // needs independent verification of that same receipt.
    const { VersionedTransaction } = require('@solana/web3.js');
    const archive = new DatabaseSync(join(intentDirectory, 'intents.sqlite'), { readOnly: true });
    let message;
    try {
      const row = archive.prepare('SELECT tx FROM intents WHERE signature=?').get(exit.signature);
      message = VersionedTransaction.deserialize(row.tx).message;
    } finally { archive.close(); }

    const asRow = ({ signature, slot }) => ({ signature, slot, err: null, confirmationStatus: 'finalized' });
    const queriedReceipts = [];
    function provider({ omitClose = false, missingBody = false } = {}) {
      return {
        async getGenesisHash() { return scope.genesis; },
        async getSignaturesForAddress(address, opts, commitment) {
          assert.equal(address.toBase58(), scope.owner);
          assert.equal(commitment, 'finalized');
          return [!omitClose && asRow(exit), asRow(entry)].filter(Boolean);
        },
        async getTransaction(signature, opts) {
          queriedReceipts.push(signature);
          assert.equal(signature, exit.signature);
          assert.deepEqual(opts, { commitment: 'finalized', maxSupportedTransactionVersion: 1 });
          return missingBody ? null : { slot: exit.slot, blockTime: exit.chainTs, version: message.version,
            meta: { err: null }, transaction: { message, signatures: [signature] } };
        },
      };
    }
    const catchUp = (primary, secondary, evidence = close) =>
      pg.backfillPaired({ ...scope, primary, secondary, evidence, throughSlot: evidence.snapshot.slot });
    const queueBeforeCatchUp = await pg.queueHealth(1);
    const assertIndependentStores = async () => {
      assert.deepEqual(await pg.queueHealth(1), queueBeforeCatchUp);
      assert.equal((await pg.indexerCursor(binding)).after, 3);
      assert.equal((await pg.indexerCursor(another)).after, 1);
    };
    assert.deepEqual(await catchUp(provider(), provider({ omitClose: true })), { state: 'provider-disagreement' });
    assert.equal((await catchUp(provider({ omitClose: true }), provider({ omitClose: true }))).reason,
      'unattributed-history');
    assert.equal((await catchUp(provider(), provider({ missingBody: true }))).reason, 'receipt-unavailable');
    assert.deepEqual(queriedReceipts, [exit.signature, exit.signature]);
    assert.deepEqual(await inspectPostgresPairedWatermark(workerPool, scope), pendingChainProof);
    assert.deepEqual(await pg.positionStatus(scope, close.snapshot.chainTs), status);
    await assertIndependentStores();

    pg.close();
    pg = openPostgresPositionStore(workerPool, { intentDirectory });
    assert.deepEqual(await catchUp(provider(), provider()),
      { state: 'paired-history-committed', throughSlot: close.snapshot.slot, verifiedReceipts: 1 });
    assert.deepEqual(queriedReceipts, Array(4).fill(exit.signature));
    assert.deepEqual(await inspectPostgresPairedWatermark(workerPool, scope), {
      state: 'watermark', lastAcceptedSlot: close.snapshot.slot, anchor: { signature: exit.signature, slot: exit.slot },
      throughSlot: close.snapshot.slot, projectionAhead: false,
    });
    assert.deepEqual(await pg.positionStatus(scope, close.snapshot.chainTs), status);
    const next = { ...close, snapshot: { ...close.snapshot, slot: close.snapshot.slot + 1 } };
    assert.deepEqual(await catchUp(provider(), provider(), next),
      { state: 'paired-history-committed', throughSlot: next.snapshot.slot, verifiedReceipts: 0 });
    assert.deepEqual(queriedReceipts, Array(4).fill(exit.signature));
    await assertIndependentStores();

    // Run only when the harness owns a disposable PostgreSQL container.
    if (process.env.HEDGE_POSTGRES_TEST_CONTAINER) await t.test('logical backup restores caught-up state and resumes the worker', async () => {
      const { execFile, execFileSync, spawnSync } = require('node:child_process');
      const { setTimeout: delay } = require('node:timers/promises');
      const { chmodSync, mkdirSync, writeFileSync } = require('node:fs');
      const container = process.env.HEDGE_POSTGRES_TEST_CONTAINER;
      assert.match(container, /^[a-f0-9]{64}$/);
      const run = (args, options = {}) => execFileSync('docker',
        ['exec', '-i', container, ...args], { timeout: 15_000, maxBuffer: 8 * 1024 * 1024, ...options });
      const target = 'hedge_restore_rehearsal';
      const dumpPath = join(dir, 'position-backup.dump');
      // Include a ready replay of the archived close alongside the original
      // deferred and terminal rows when taking the backup.
      const queuedClose = await pg.enqueue(close);
      assert.equal(queuedClose.state, 'queued');
      // Keep the deferred item ineligible against the real clock used by
      // the child CLI; only this disposable fixture sets the deadline.
      const restoreRetryAt = Date.now() + 3_600_000;
      assert.equal((await admin.query(`UPDATE ${inbox} SET retry_at=$1 WHERE sha=$2 AND retry_at=$3`,
        [restoreRetryAt, deferred.sha, retry.retryAtMs])).rowCount, 1);
      const sourceState = await snapshot(admin);
      assert.deepEqual(rollbackDiff(stagedBarrier, sourceState), storeNames);
      const sourceHealth = await pg.queueHealth(Date.now());
      const sourceWatermark = await inspectPostgresPairedWatermark(workerPool, scope);
      const caughtUpStatus = await pg.positionStatus(scope, close.snapshot.chainTs);
      assert.deepEqual([sourceHealth.ready, sourceHealth.deferred, sourceHealth.terminal], [1, 1, 1]);
      writeFileSync(dumpPath, run(['pg_dump', '-U', 'postgres', '-Fc', '--schema=hedge_bet', 'postgres']),
        { mode: 0o600, flag: 'wx' });
      run(['createdb', '-U', 'postgres', '-T', 'template0', target]);
      run(['pg_restore', '-U', 'postgres', '--exit-on-error', '--single-transaction', '-d', target],
        { input: readFileSync(dumpPath) });

      const workerLogin = 'hedge_restore_worker_login';
      const workerPassword = require('node:crypto').randomBytes(24).toString('hex');
      await admin.query(`CREATE ROLE ${workerLogin} LOGIN IN ROLE hedge_worker CONNECTION LIMIT 1 PASSWORD '${workerPassword}'`);
      const restoredAdmin = new Pool({ database: target, connectionTimeoutMillis: 3000 });
      const restoredWorkerPool = new Pool({ database: target, options: '-c role=hedge_worker', connectionTimeoutMillis: 3000 });
      const restoredReaderPool = new Pool({ database: target, options: '-c role=hedge_reader', connectionTimeoutMillis: 3000 });
      const restored = openPostgresPositionStore(restoredWorkerPool, { intentDirectory });
      const reader = openPostgresPositionStore(restoredReaderPool, { readOnly: true });
      try {
        assert.deepEqual(await snapshot(restoredAdmin), sourceState);
        assert.deepEqual(await restored.queueHealth(1), sourceHealth);
        assert.deepEqual(await inspectPostgresPairedWatermark(restoredWorkerPool, scope), sourceWatermark);
        assert.deepEqual(await reader.positionStatus(scope, close.snapshot.chainTs), caughtUpStatus);
        const cli = join(__dirname, '../scripts/postgres-position-worker.cjs');
        const workerEnv = (role = 'hedge_worker') => ({
          ...process.env, PGDATABASE: target, ...(role === 'hedge_worker'
            ? { PGOPTIONS: '', PGUSER: workerLogin, PGPASSWORD: workerPassword }
            : { PGOPTIONS: `-c role=${role}` }),
        });
        const launch = (args, role) => {
          const proc = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 10_000,
            env: workerEnv(role) });
          assert.ifError(proc.error);
          assert.equal(proc.signal, null);
          return proc;
        };
        const verify = (proofDir, role) =>
          launch(['verify-restored-proofs', proofDir, scope.genesis, scope.owner, scope.id], role);
        const preflightRestore = (proofDir, role) =>
          launch(['preflight-restored-position', proofDir, scope.genesis, scope.owner, scope.id], role);
        const missing = join(dir, 'missing-original-proofs');
        const blockedDatabase = preflightRestore(missing, 'hedge_reader');
        assert.equal(blockedDatabase.status, 1);
        assert.equal(JSON.parse(blockedDatabase.stdout).state, 'worker-database-not-ready');
        const blockedStore = preflightRestore(missing);
        assert.equal(blockedStore.status, 1);
        assert.deepEqual(JSON.parse(blockedStore.stdout), { state: 'restore-proof-store-unavailable' });
        const refusedDrain = launch(['drain', missing]);
        assert.equal(refusedDrain.status, 1);
        assert.equal(refusedDrain.stdout, '');
        assert.match(refusedDrain.stderr, /"state":"worker-error"/);
        assert.equal(verify(missing).status, 1);

        // A readable but incomplete store is not equivalent to the original.
        const incomplete = join(dir, 'incomplete-restored-proofs');
        mkdirSync(incomplete, { mode: 0o700 });
        const incompletePath = join(incomplete, 'intents.sqlite');
        copyFileSync(join(intentDirectory, 'intents.sqlite'), incompletePath);
        chmodSync(incompletePath, 0o600);
        const proofDb = new DatabaseSync(incompletePath);
        try {
          assert.equal(proofDb.prepare('DELETE FROM intents WHERE signature=?').run(exit.signature).changes, 1);
        } finally { proofDb.close(); }
        const partial = verify(incomplete);
        assert.equal(partial.status, 1);
        assert.equal(JSON.parse(partial.stdout).reason, 'missing-finalized-intent');
        const blockedProof = preflightRestore(incomplete);
        assert.equal(blockedProof.status, 1);
        assert.equal(JSON.parse(blockedProof.stdout).reason, 'missing-finalized-intent');
        assert.equal(verify(intentDirectory, 'hedge_reader').status, 1);
        assert.deepEqual(await snapshot(restoredAdmin), sourceState);
        assert.deepEqual(await reader.positionStatus(scope, close.snapshot.chainTs), caughtUpStatus);

        const verified = verify(intentDirectory);
        assert.equal(verified.status, 0, verified.stderr);
        assert.deepEqual(JSON.parse(verified.stdout),
          { state: 'restore-proof-verified', throughSlot: sourceWatermark.throughSlot });
        const readyForReview = preflightRestore(intentDirectory);
        assert.equal(readyForReview.status, 0, readyForReview.stderr);
        assert.deepEqual(JSON.parse(readyForReview.stdout),
          { state: 'restored-position-preflight-passed', throughSlot: sourceWatermark.throughSlot });
        assert.deepEqual(await snapshot(restoredAdmin), sourceState);
        // Rollback control: neither refused writes nor an uncommitted offset
        // changes the comparison. A committed offset alone does block rewind,
        // even while position status and finalized chain history are unchanged.
        const abort = await restoredAdmin.connect();
        try {
          await abort.query('BEGIN');
          const update = await abort.query(`UPDATE ${cursors} SET seq=seq+1 WHERE source=$1`, [binding.source]);
          assert.equal(update.rowCount, 1);
          await abort.query('ROLLBACK');
        } finally { abort.release(); }
        const restoredBaseline = await snapshot(restoredAdmin);
        assert.deepEqual(rollbackDiff(sourceState, restoredBaseline), []);
        const { assessCutoverRollback, recordCutoverPhase, reviewRestoredCutover } = require('../src/cutover-record.cjs');
        const recordDir = mkdtempSync(join(dir, 'operator-record-'));
        const cutoverBinding = {
          attemptId: require('node:crypto').randomBytes(16).toString('hex'),
          baselineSha256: createHash('sha256').update(JSON.stringify(sourceState)).digest('hex'),
        };
        const assess = async () => assessCutoverRollback(recordDir, cutoverBinding,
          rollbackDiff(sourceState, await snapshot(restoredAdmin)).length === 0);
        assert.deepEqual(await assess(), { phase: 'missing', disposition: 'reconciliation-required' });
        recordCutoverPhase(recordDir, cutoverBinding, 'staged');
        assert.equal((await assess()).disposition, 'review-offline-preconditions');
        const readBaselineDigest = async () => createHash('sha256')
          .update(JSON.stringify(await snapshot(restoredAdmin))).digest('hex');
        const inspectRestored = verifyRestoredProofs =>
          reviewRestoredCutover(recordDir, cutoverBinding, { readBaselineDigest, verifyRestoredProofs });
        const verifyOriginal = () => restored.verifyRestoredProofs(scope);
        assert.deepEqual(await inspectRestored(verifyOriginal),
          { phase: 'staged', disposition: 'review-offline-preconditions' });
        const incompleteStore = openPostgresPositionStore(restoredWorkerPool, { intentDirectory: incomplete });
        try {
          assert.deepEqual(await inspectRestored(() => incompleteStore.verifyRestoredProofs(scope)), {
            phase: 'staged', disposition: 'reconciliation-required', reason: 'restored-proof-not-verified',
          });
        } finally { incompleteStore.close(); }
        assert.deepEqual(await snapshot(restoredAdmin), sourceState);
        // Model activation recorded by another operator while proofs are checked.
        const interruptedReview = await inspectRestored(async () => {
          const proof = await verifyOriginal();
          assert.equal(proof.state, 'restore-proof-verified');
          recordCutoverPhase(recordDir, cutoverBinding, 'postgres-starting');
          return proof;
        });
        assert.deepEqual(interruptedReview, {
          phase: 'postgres-starting', disposition: 'reconciliation-required', reason: 'cutover-record-not-staged',
        });
        assert.deepEqual(await assess(), { phase: 'postgres-starting', disposition: 'reconciliation-required' });
        // A restarted inspector must refuse a rewind even if the worker has
        // been activated but has not yet changed any of the restored stores.
        recordCutoverPhase(recordDir, cutoverBinding, 'postgres-active');
        assert.deepEqual(await assess(), { phase: 'postgres-active', disposition: 'reconciliation-required' });
        assert.deepEqual(rollbackDiff(sourceState, await snapshot(restoredAdmin)), []);
        assert.deepEqual(await restored.ingestIndexerPage(binding, page(binding, 3, close)),
          { state: 'indexed', after: 4, queued: 0, duplicates: 1 });
        const freshInspector = new Pool({ database: target, connectionTimeoutMillis: 3000 });
        const offsetOnly = await snapshot(freshInspector).finally(() => freshInspector.end());
        assert.deepEqual(rollbackDiff(sourceState, offsetOnly), ['exporter-offsets']);
        assert.deepEqual(rollbackDiff(stagedBarrier, offsetOnly), storeNames);
        assert.equal(fileDigest(), original);
        assert.deepEqual(await reader.positionStatus(scope, close.snapshot.chainTs), caughtUpStatus);
        assert.deepEqual(await inspectPostgresPairedWatermark(restoredWorkerPool, scope), sourceWatermark);

        await assert.rejects(restoredReaderPool.query(`SELECT seq FROM ${inbox}`), { code: '42501' });
        await assert.rejects(restoredReaderPool.query(`SELECT anchor FROM ${watermarks}`), { code: '42501' });
        await assert.rejects(restoredReaderPool.query(`UPDATE ${positions} SET slot=slot`), { code: '42501' });
        assert.deepEqual(await restored.ingestIndexerPage(binding, page(binding, 3, close)),
          { state: 'stale-indexer-page', after: 4 });

        // Stop the first scoped drain after it reaches the receipt's DELETE,
        // and leave the gate held until PostgreSQL unwinds the transaction.
        const gate = await restoredAdmin.connect();
        let child;
        let done;
        async function waitFor(query, args, expected) {
          for (let i = 0; i < 160; i++) {
            const { rows } = await restoredAdmin.query(query, args);
            if (rows.length === expected) return rows[0];
            await delay(25);
          }
          assert.fail('restored drain backend did not reach expected state');
        }
        try {
          await gate.query('SELECT pg_advisory_lock(781309550, 902)');
          await gate.query(`
            CREATE FUNCTION hedge_bet.test_block_restored_ack() RETURNS trigger LANGUAGE plpgsql
            AS $$ BEGIN PERFORM pg_advisory_xact_lock(781309550, 902); RETURN OLD; END; $$;
            CREATE TRIGGER test_block_restored_ack BEFORE DELETE ON ${inbox}
            FOR EACH ROW EXECUTE FUNCTION hedge_bet.test_block_restored_ack();
          `);
          done = new Promise(resolve => {
            child = execFile(process.execPath, [cli, 'drain-one', intentDirectory],
              { env: workerEnv(), timeout: 10_000 },
              (error, stdout) => resolve({ signal: error?.signal, stdout }));
          });
          const { pid } = await waitFor(`SELECT pid FROM pg_stat_activity
            WHERE datname=current_database() AND usename=$1
            AND application_name='hedge-bet-position-worker' AND wait_event='advisory'
            AND $2::integer=ANY(pg_blocking_pids(pid))`, [workerLogin, gate.processID], 1);
          assert.deepEqual(await snapshot(restoredAdmin), offsetOnly);
          // The restricted restore login has a one-session cap. Another
          // process must not acknowledge anything while that slot is in use.
          const competitor = launch(['drain-one', intentDirectory]);
          assert.equal(competitor.status, 1, competitor.stderr);
          assert.equal(competitor.stdout, '');
          assert.deepEqual(JSON.parse(competitor.stderr), { state: 'worker-error', code: '53300' });
          await waitFor("SELECT pid FROM pg_stat_activity WHERE pid=$1 AND wait_event='advisory'", [pid], 1);
          assert.deepEqual(await snapshot(restoredAdmin), offsetOnly);
          assert.ok(child.kill('SIGKILL'));
          assert.deepEqual(await done, { signal: 'SIGKILL', stdout: '' });
          await waitFor('SELECT pid FROM pg_stat_activity WHERE pid=$1', [pid], 0);
          assert.deepEqual(await snapshot(restoredAdmin), offsetOnly);
          assert.deepEqual(await reader.positionStatus(scope, close.snapshot.chainTs), caughtUpStatus);
        } finally {
          if (child) {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            await done;
          }
          try {
            await gate.query('SELECT pg_advisory_unlock(781309550, 902)');
            await gate.query(`DROP TRIGGER IF EXISTS test_block_restored_ack ON ${inbox};
              DROP FUNCTION IF EXISTS hedge_bet.test_block_restored_ack()`);
          } finally { gate.release(); }
        }

        const inspectItem = (sha, role) => launch(['inbox-item', sha], role);
        const ready = inspectItem(queuedClose.sha);
        assert.equal(ready.status, 0, ready.stderr);
        assert.deepEqual(JSON.parse(ready.stdout),
          { state: 'ready', sha: queuedClose.sha, attempts: 0, retryAtMs: 0 });
        const invalid = inspectItem('not-a-digest');
        assert.equal(invalid.status, 1, invalid.stderr);
        assert.equal(JSON.parse(invalid.stdout).reason, 'invalid-inbox-digest');
        const forbidden = inspectItem(queuedClose.sha, 'hedge_reader');
        assert.equal(forbidden.status, 1);
        assert.equal(forbidden.stdout, '');
        assert.deepEqual(JSON.parse(forbidden.stderr), { state: 'worker-error', code: '42501' });

        // Complement the pre-commit crash: block the real CLI at its stdout
        // boundary, which drainOne reaches only after COMMIT has succeeded.
        // Fault injection lives exclusively in a temporary test-only preload.
        const { fork } = require('node:child_process');
        const { once } = require('node:events');
        const preload = join(dir, 'block-drain-output.cjs');
        writeFileSync(preload, `
          const assert = require('node:assert/strict');
          console.log = line => {
            const result = JSON.parse(line);
            assert.ok(['unchanged', 'ignored-regression'].includes(result.state));
            assert.equal(result.sha, process.env.TEST_EXPECTED_DRAIN_SHA);
            process.send('before-stdout', error => {
              if (error) process.exit(1);
              setTimeout(() => process.exit(2), 8_000);
            });
          };
        `, { mode: 0o600, flag: 'wx' });
        const lost = fork(cli, ['drain-one', intentDirectory], {
          execArgv: ['--require', preload], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          env: { ...workerEnv(), TEST_EXPECTED_DRAIN_SHA: queuedClose.sha },
        });
        let stdout = '';
        let stderr = '';
        lost.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
        lost.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
        const exited = new Promise((resolve, reject) => {
          lost.once('error', reject);
          lost.once('close', (code, signal) => resolve({ code, signal }));
        });
        const expected = offsetOnly.map((rows, i) => i === 2 ? rows.filter(row => row.sha !== queuedClose.sha) : rows);
        assert.equal(expected[2].length, offsetOnly[2].length - 1);
        try {
          const [event] = await once(lost, 'message', { signal: AbortSignal.timeout(6_000) });
          assert.equal(event, 'before-stdout');
          assert.equal(stdout, '');
          // A separate database session can see the exact deletion before
          // the caller sees any acknowledgment.
          assert.deepEqual(await snapshot(restoredAdmin), expected);
          assert.ok(lost.kill('SIGKILL'));
          assert.deepEqual(await exited, { code: null, signal: 'SIGKILL' });
          assert.equal(stdout, '');
          assert.equal(stderr, '');
        } finally {
          if (lost.exitCode === null && lost.signalCode === null) lost.kill('SIGKILL');
          await exited;
        }
        const acknowledged = await snapshot(restoredAdmin);
        assert.deepEqual(acknowledged, expected);
        const absent = inspectItem(queuedClose.sha);
        assert.equal(absent.status, 0, absent.stderr);
        assert.deepEqual(JSON.parse(absent.stdout), { state: 'not-in-inbox', sha: queuedClose.sha });
        const waiting = inspectItem(deferred.sha);
        assert.equal(waiting.status, 0, waiting.stderr);
        assert.deepEqual(JSON.parse(waiting.stdout),
          { state: 'deferred', sha: deferred.sha, attempts: 2, retryAtMs: restoreRetryAt });
        const restarted = launch(['drain-one', intentDirectory]);
        assert.equal(restarted.status, 0, restarted.stderr);
        assert.deepEqual(JSON.parse(restarted.stdout), { state: 'idle' });
        assert.deepEqual(await snapshot(restoredAdmin), acknowledged);
        assert.deepEqual(await restored.drainOne(restoreRetryAt - 1), { state: 'idle' });
        assert.deepEqual(await reader.positionStatus(scope, close.snapshot.chainTs), caughtUpStatus);
        const resumed = await restored.drainOne(restoreRetryAt);
        assert.deepEqual([resumed.state, resumed.sha, resumed.attempts],
          ['deferred', deferred.sha, 3]);
        assert.deepEqual(rollbackDiff(offsetOnly, await snapshot(restoredAdmin)), ['receipt-inbox']);

        // Resume from the latest exporter offset and allocate a new queue ID.
        assert.deepEqual(await restored.ingestIndexerPage(binding, page(binding, 4, next)),
          { state: 'indexed', after: 5, queued: 1, duplicates: 0 });
        const restoredState = await snapshot(restoredAdmin);
        assert.ok(BigInt(restoredState[4][0].last_value) > BigInt(sourceState[4][0].last_value));
        assert.equal((await restored.drainOne(1)).state, 'unchanged');
        assert.equal((await restored.indexerCursor(another)).after, 1);
        assert.deepEqual(await inspectPostgresPairedWatermark(restoredWorkerPool, scope), sourceWatermark);
        const recovered = await reader.positionStatus(scope, close.snapshot.chainTs);
        assert.deepEqual(recovered, caughtUpStatus);
        assert.deepEqual([recovered.remainingLots, recovered.heldOutcomeRaw], ['0', '0']);
        assert.deepEqual(await snapshot(admin), sourceState);
      } finally {
        restored.close();
        await Promise.all([restoredReaderPool.end(), restoredWorkerPool.end(), restoredAdmin.end()]);
      }
    });
    assert.equal(fileDigest(), original);
  } finally {
    pg?.close();
    await Promise.all([workerPool.end(), admin.end()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

if (fixture) test('loopback PostgreSQL API and worker refuse unsafe cold starts and recover from contention and session loss',
  { timeout: 40_000 }, async () => {
    const { spawn, execFile, execFileSync } = require('node:child_process');
    const { randomBytes } = require('node:crypto');
    const { once } = require('node:events');
    const { setTimeout: delay } = require('node:timers/promises');
    const { ed25519 } = require('@noble/curves/ed25519');
    const evidence = join(fixture, 'position-evidence.json');
    const data = JSON.parse(readFileSync(evidence, 'utf8'));
    const scope = data.position.scope;
    const directory = join(fixture, 'intents');
    const admin = new Pool({ max: 2, connectionTimeoutMillis: 1000 });
    const readerCredentials = { user: 'hedge_api_login', password: randomBytes(24).toString('hex') };
    const workerCredentials = { user: 'hedge_worker_login', password: randomBytes(24).toString('hex') };
    const env = credentials => ({ ...process.env, PGOPTIONS: '', PGUSER: credentials.user,
      PGPASSWORD: credentials.password });
    const workerCli = join(__dirname, '../scripts/postgres-position-worker.cjs');
    let child, exited, held, requests;
    try {
      // Generated hex passwords are scoped to this disposable cluster.
      await admin.query(`
        CREATE ROLE hedge_api_login LOGIN IN ROLE hedge_reader CONNECTION LIMIT 2 PASSWORD '${readerCredentials.password}';
        CREATE ROLE hedge_worker_login LOGIN IN ROLE hedge_worker CONNECTION LIMIT 1 PASSWORD '${workerCredentials.password}';
        TRUNCATE hedge_bet.linked_positions, hedge_bet.paired_chain_cursors, hedge_bet.position_inbox;
      `);
      const runWorker = (...args) => execFileSync(process.execPath, [workerCli, ...args],
        { env: env(workerCredentials), encoding: 'utf8', timeout: 5_000 });
      const original = JSON.parse(runWorker('enqueue', directory, evidence));
      assert.equal(original.state, 'queued');

      const reservation = createServer();
      reservation.listen(0, '127.0.0.1');
      await once(reservation, 'listening');
      const port = reservation.address().port;
      await new Promise(resolve => reservation.close(resolve));
      const origin = `http://127.0.0.1:${port}`;
      const apiCli = join(__dirname, '../scripts/serve-postgres-position-status.cjs');
      if (process.env.HEDGE_POSTGRES_TEST_CONTAINER) {
        const emptyDb = 'hedge_cold_start';
        const readPending = async () => (await admin.query(
          'SELECT seq,sha,attempts,retry_at FROM hedge_bet.position_inbox ORDER BY seq')).rows;
        const pending = await readPending();
        assert.equal(pending.length, 1);
        const run = (file, args, settings) => new Promise(resolve =>
          execFile(process.execPath, [file, ...args], { env: settings, timeout: 5_000 },
            (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
        const refusedApi = async overrides => {
          const result = await run(apiCli, [scope.genesis],
            { ...env(readerCredentials), PORT: String(port), ...overrides });
          assert.deepEqual(result, { code: 1, stdout: '', stderr: 'Unable to start PostgreSQL position status\n' });
          await assert.rejects(fetch(origin + '/v1/positions', { signal: AbortSignal.timeout(1000) }),
            error => error.cause?.code === 'ECONNREFUSED');
        };
        const refusedWorker = async (overrides, code) => {
          const result = await run(workerCli, ['drain', directory], { ...env(workerCredentials), ...overrides });
          assert.deepEqual(result, { code: 1, stdout: '',
            stderr: JSON.stringify({ state: 'worker-error', code }) + '\n' });
        };
        const preflight = settings => run(workerCli, ['preflight'], settings);
        const assertPreflight = async (settings, failures) => {
          const result = await preflight(settings);
          assert.equal(result.stderr, '');
          assert.equal(result.code, failures ? 1 : 0);
          assert.deepEqual(JSON.parse(result.stdout), failures
            ? { state: 'worker-database-not-ready', failures }
            : { state: 'worker-database-ready' });
        };
        const beforeIdentity = (await admin.query(
          'SELECT last_value,is_called FROM hedge_bet.position_inbox_seq_seq')).rows;
        await assertPreflight(env(workerCredentials));
        await assertPreflight(env(readerCredentials),
          ['inbox-identity-usage', 'linked_positions', 'paired_chain_cursors', 'position_inbox', 'position_indexer_cursors']);
        await assertPreflight({ ...env(workerCredentials), PGOPTIONS: '-c default_transaction_read_only=on' },
          ['read-only-target']);
        await admin.query('REVOKE UPDATE ON hedge_bet.paired_chain_cursors FROM hedge_worker;'
          + 'REVOKE USAGE ON SEQUENCE hedge_bet.position_inbox_seq_seq FROM hedge_worker');
        await assertPreflight(env(workerCredentials), ['inbox-identity-usage', 'paired_chain_cursors']);
        await admin.query('GRANT UPDATE ON hedge_bet.paired_chain_cursors TO hedge_worker;'
          + 'GRANT USAGE ON SEQUENCE hedge_bet.position_inbox_seq_seq TO hedge_worker');
        await assertPreflight(env(workerCredentials));
        const wrong = { PGPASSWORD: randomBytes(24).toString('hex') };
        await refusedApi(wrong);
        await refusedWorker(wrong, '28P01');
        assert.deepEqual(await preflight({ ...env(workerCredentials), ...wrong }),
          { code: 1, stdout: '', stderr: '{"state":"worker-error","code":"28P01"}\n' });
        await admin.query('CREATE DATABASE hedge_cold_start TEMPLATE template0');
        await refusedApi({ PGDATABASE: emptyDb });
        await refusedWorker({ PGDATABASE: emptyDb }, '42P01');

        const partial = new Pool({ database: emptyDb, max: 1, connectionTimeoutMillis: 1000 });
        try {
          // The old id-only readiness query passed against this partial migration.
          await partial.query(`CREATE SCHEMA hedge_bet;
            CREATE TABLE hedge_bet.linked_positions (id text PRIMARY KEY);
            GRANT USAGE ON SCHEMA hedge_bet TO hedge_reader, hedge_worker;
            GRANT SELECT ON hedge_bet.linked_positions TO hedge_reader;
            GRANT SELECT, INSERT, UPDATE ON hedge_bet.linked_positions TO hedge_worker;`);
          await refusedApi({ PGDATABASE: emptyDb });
          await assertPreflight({ ...env(workerCredentials), PGDATABASE: emptyDb },
            ['inbox-identity-usage', 'linked_positions', 'paired_chain_cursors', 'position_inbox', 'position_indexer_cursors']);
        } finally { await partial.end(); }
        assert.deepEqual(await readPending(), pending);
        assert.deepEqual((await admin.query(
          'SELECT last_value,is_called FROM hedge_bet.position_inbox_seq_seq')).rows, beforeIdentity);
        assert.equal((await admin.query('SELECT id FROM hedge_bet.linked_positions')).rowCount, 0);
      }
      const firstDrain = JSON.parse(runWorker('drain', directory));
      assert.equal(firstDrain.state, 'recorded');
      assert.equal(firstDrain.sha, original.sha);
      assert.equal(runWorker('drain', directory), '');
      const readerPool = new Pool({ ...readerCredentials, max: 1, connectionTimeoutMillis: 1000 });
      const reader = openPostgresPositionStore(readerPool, { readOnly: true });
      try {
        assert.equal((await readerPool.query('SELECT session_user, current_user')).rows[0].current_user, readerCredentials.user);
        await assert.rejects(readerPool.query('SELECT seq FROM hedge_bet.position_inbox'), { code: '42501' });
        await assert.rejects(readerPool.query('UPDATE hedge_bet.linked_positions SET slot=slot'), { code: '42501' });
        const status = await reader.positionStatus(scope);
        assert.equal(status.state, 'paired-closed');
        assert.deepEqual([status.remainingLots, status.heldOutcomeRaw], ['0', '0']);
        assert.deepEqual([status.pairedReceipts.open.signature, status.pairedReceipts.close.signature],
          data.history.map(receipt => receipt.signature));
      } finally { reader.close(); await readerPool.end(); }

      child = spawn(process.execPath, [apiCli, scope.genesis],
        { env: { ...env(readerCredentials), PORT: String(port) }, stdio: ['ignore', 'pipe', 'ignore'] });
      exited = once(child, 'exit');
      await Promise.race([
        once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) }),
        exited.then(() => { throw new Error('status launcher exited before readiness'); }),
      ]);

      const json = (route, data) => fetch(origin + route, {
        method: 'POST', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
      });
      const get = token => fetch(origin + '/v1/positions', {
        headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(5000),
      });
      assert.equal((await get()).status, 401);
      const outsider = Keypair.generate();
      const challengeResponse = await json('/v1/auth/challenge', { owner: outsider.publicKey.toBase58() });
      assert.equal(challengeResponse.status, 200);
      const { challenge, message } = await challengeResponse.json();
      const signature = Buffer.from(ed25519.sign(Buffer.from(message), outsider.secretKey.slice(0, 32))).toString('base64');
      const session = await json('/v1/auth/session', { challenge, signature });
      assert.equal(session.status, 200);
      const { token } = await session.json();
      assert.deepEqual((await (await get(token)).json()).positions, []);

      held = await admin.connect();
      await held.query('BEGIN');
      await held.query('LOCK TABLE hedge_bet.linked_positions IN ACCESS EXCLUSIVE MODE');
      requests = Promise.allSettled([get(token), get(token)]);
      let active = [];
      for (let i = 0; i < 40; i++) {
        active = (await admin.query(`SELECT usename, wait_event_type FROM pg_stat_activity
          WHERE application_name='hedge-bet-position-api'`)).rows;
        if (active.length === 2 && active.every(row => row.wait_event_type === 'Lock')) break;
        await delay(20);
      }
      assert.deepEqual(active, Array.from({ length: 2 }, () =>
        ({ usename: readerCredentials.user, wait_event_type: 'Lock' })));
      const saturated = await get(token);
      assert.equal(saturated.status, 503);
      assert.deepEqual(await saturated.json(), { state: 'status-unavailable' });
      await held.query('ROLLBACK');
      held.release();
      held = null;
      assert.deepEqual((await requests).map(result => result.value?.status), [200, 200]);
      assert.deepEqual((await (await get(token)).json()).positions, []);
      // Only interrupt sessions in the disposable integration cluster.
      if (!process.env.HEDGE_POSTGRES_TEST_CONTAINER) return;
      await admin.query('TRUNCATE hedge_bet.linked_positions, hedge_bet.paired_chain_cursors, hedge_bet.position_inbox');
      const queued = JSON.parse(runWorker('enqueue', directory, evidence));
      assert.equal(queued.state, 'queued');
      const inboxRows = async () => (await admin.query(
        'SELECT seq,sha,attempts,retry_at,reason FROM hedge_bet.position_inbox ORDER BY seq')).rows;
      const beforeLoss = await inboxRows();
      assert.equal(beforeLoss.length, 1);
      const gate = await admin.connect();
      let interrupted;
      try {
        await gate.query('SELECT pg_advisory_lock(781309550, 902)');
        await gate.query(`
          CREATE FUNCTION hedge_bet.test_block_disconnect_ack() RETURNS trigger LANGUAGE plpgsql
          AS $$ BEGIN PERFORM pg_advisory_xact_lock(781309550, 902); RETURN OLD; END; $$;
          CREATE TRIGGER test_block_disconnect_ack BEFORE DELETE ON hedge_bet.position_inbox
          FOR EACH ROW EXECUTE FUNCTION hedge_bet.test_block_disconnect_ack();
        `);
        interrupted = new Promise(resolve => execFile(process.execPath, [workerCli, 'drain', directory],
          { env: env(workerCredentials), timeout: 8000 },
          (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
        let blocked;
        for (let i = 0; i < 80; i++) {
          blocked = (await admin.query(`SELECT pid FROM pg_stat_activity WHERE usename=$1
            AND application_name='hedge-bet-position-worker' AND wait_event='advisory'
            AND query LIKE 'DELETE FROM%'`, [workerCredentials.user])).rows[0];
          if (blocked) break;
          await delay(20);
        }
        assert.ok(blocked, 'worker reached acknowledgment after writing the projection');

        await admin.query('ALTER ROLE hedge_api_login NOLOGIN; ALTER ROLE hedge_worker_login NOLOGIN');
        const terminated = await admin.query(`SELECT usename, pg_terminate_backend(pid, 2000) AS stopped
          FROM pg_stat_activity WHERE (usename=$1 AND application_name='hedge-bet-position-api')
          OR (usename=$2 AND pid=$3)`, [readerCredentials.user, workerCredentials.user, blocked.pid]);
        assert.ok(terminated.rows.some(row => row.usename === readerCredentials.user));
        assert.ok(terminated.rows.some(row => row.usename === workerCredentials.user));
        assert.ok(terminated.rows.every(row => row.stopped));
        const failed = await interrupted;
        assert.equal(failed.code, 1);
        assert.equal(failed.stdout, '');
        assert.equal(JSON.parse(failed.stderr.trim().split('\n').at(-1)).state, 'worker-error');
        assert.equal((await admin.query('SELECT id FROM hedge_bet.linked_positions')).rowCount, 0);
        assert.deepEqual(await inboxRows(), beforeLoss);

        const unavailable = await get(token);
        assert.equal(unavailable.status, 503);
        assert.deepEqual(await unavailable.json(), { state: 'status-unavailable' });
        assert.equal((await get()).status, 401);
      } finally {
        try {
          await gate.query(`ALTER ROLE hedge_api_login LOGIN; ALTER ROLE hedge_worker_login LOGIN;
            SELECT pg_advisory_unlock(781309550, 902);
            DROP TRIGGER IF EXISTS test_block_disconnect_ack ON hedge_bet.position_inbox;
            DROP FUNCTION IF EXISTS hedge_bet.test_block_disconnect_ack();`);
        } finally { gate.release(); }
        await interrupted;
      }

      const drained = JSON.parse(runWorker('drain', directory));
      assert.equal(drained.state, 'recorded');
      assert.equal(drained.sha, queued.sha);
      assert.equal(runWorker('drain', directory), '');
      assert.deepEqual(await inboxRows(), []);
      const afterReconnect = await get(token);
      assert.equal(afterReconnect.status, 200);
      assert.deepEqual((await afterReconnect.json()).positions, []);
      const recoveredReader = new Pool({ ...readerCredentials, max: 1, connectionTimeoutMillis: 1000 });
      try {
        const recoveredStore = openPostgresPositionStore(recoveredReader, { readOnly: true });
        const status = await recoveredStore.positionStatus(scope);
        assert.equal(status.state, 'paired-closed');
        assert.deepEqual([status.remainingLots, status.heldOutcomeRaw], ['0', '0']);
        assert.deepEqual([status.pairedReceipts.open.signature, status.pairedReceipts.close.signature],
          data.history.map(receipt => receipt.signature));
      } finally { await recoveredReader.end(); }
    } finally {
      if (held) { try { await held.query('ROLLBACK'); } finally { held.release(); } }
      if (child) {
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
        try { await exited; } finally { clearTimeout(timer); }
      }
      await requests;
      await admin.end();
    }
  });

if (fixture) test('PostgreSQL aggregate queue signal distinguishes overdue, deferred, unknown and full', async () => {
  const { spawnSync } = require('node:child_process');
  const { inspectPostgresQueueSignal } = require('../src/postgres-position-store.cjs');
  const admin = new Pool({ connectionTimeoutMillis: 3000 });
  const reader = new Pool({ options: '-c role=hedge_reader', connectionTimeoutMillis: 3000 });
  const worker = new Pool({ options: '-c role=hedge_worker', connectionTimeoutMillis: 3000 });
  const inbox = 'hedge_bet.position_inbox';
  const inspect = now => inspectPostgresQueueSignal(worker, now);
  const cli = role => spawnSync(process.execPath, ['scripts/postgres-position-worker.cjs', 'health-signal'],
    { env: { ...process.env, PGOPTIONS: `-c role=${role}` }, encoding: 'utf8', timeout: 10_000 });
  const id = n => n.toString(16).padStart(64, '0');
  const old = id(101);
  try {
    await admin.query(`TRUNCATE ${inbox}`);
    const healthy = { state: 'queue-within-threshold', signals: [], capacity: 64, ready: 0,
      deferred: 0, readyAgeUnknown: 0, oldestReadyAgeMs: null, stalledAfterMs: 300_000 };
    assert.deepEqual(await inspect(400_000), healthy);
    assert.equal(cli('hedge_worker').status, 0);
    await assert.rejects(inspectPostgresQueueSignal(reader), { code: '42501' });
    const denied = cli('hedge_reader');
    assert.equal(denied.status, 1);
    assert.equal(denied.stdout, '');
    assert.equal(denied.stderr.trim(), '{"state":"queue-status-unavailable"}');

    const { rows: [fresh] } = await admin.query(`INSERT INTO ${inbox}(sha,evidence)
      VALUES($1,'opaque fixture body') RETURNING admitted_at_ms`, [old]);
    assert.ok(Number(fresh.admitted_at_ms) > 0);
    await admin.query(`UPDATE ${inbox} SET admitted_at_ms=100000 WHERE sha=$1`, [old]);
    assert.deepEqual(await inspect(399_999), { ...healthy, ready: 1, oldestReadyAgeMs: 299_999 });
    assert.deepEqual((await inspect(400_000)).signals, ['ready-receipt-overdue']);
    await admin.query(`UPDATE ${inbox} SET attempts=1,retry_at=500000 WHERE sha=$1`, [old]);
    assert.deepEqual(await inspect(400_000), { ...healthy, deferred: 1 });
    assert.deepEqual(await inspect(500_000), { ...healthy, ready: 1, oldestReadyAgeMs: 0 });
    assert.deepEqual((await inspect(800_000)).signals, ['ready-receipt-overdue']);

    // Older and imported rows lack admission time. Future eligibility is not
    // assigned a negative age if the clock appears to move backward.
    await admin.query(`INSERT INTO ${inbox}(sha,evidence,admitted_at_ms)
      VALUES($1,'legacy fixture',NULL),($2,'future fixture',900000)`, [id(102), id(103)]);
    const unknown = await inspect(799_999);
    assert.deepEqual(unknown.signals, ['ready-age-unknown']);
    assert.equal(unknown.readyAgeUnknown, 2);
    // Capacity includes not-yet-due retries; terminal rows never consume it.
    await admin.query(`INSERT INTO ${inbox}(sha,evidence,admitted_at_ms,retry_at)
      SELECT lpad(i::text,64,'0'), 'opaque fixture body', 100000, 9007199254000000
      FROM generate_series(1,61) i`);
    await admin.query(`INSERT INTO ${inbox}(sha,reason) VALUES($1,'private fixture reason')`, [id(104)]);
    assert.deepEqual((await inspect(800_000)).signals,
      ['queue-full', 'ready-receipt-overdue', 'ready-age-unknown']);
    const snapshot = () => admin.query(`SELECT * FROM ${inbox} ORDER BY seq`).then(r => r.rows);
    const before = await snapshot();
    const result = cli('hedge_worker');
    assert.equal(result.status, 3, result.stderr);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), { ...healthy, state: 'queue-needs-attention',
      signals: ['queue-full', 'ready-receipt-overdue', 'ready-age-unknown'],
      ready: 3, deferred: 61, readyAgeUnknown: 1,
      oldestReadyAgeMs: JSON.parse(result.stdout).oldestReadyAgeMs });
    assert.ok(JSON.parse(result.stdout).oldestReadyAgeMs >= 300_000);
    assert.deepEqual(await snapshot(), before);
  } finally {
    try { await admin.query(`TRUNCATE ${inbox}`); }
    finally { await Promise.all([admin.end(), reader.end(), worker.end()]); }
  }
});

if (fixture) test('PostgreSQL receipt drain clears only the resolved queue health signal', async () => {
  const { spawnSync } = require('node:child_process');
  const { inspectPostgresQueueSignal } = require('../src/postgres-position-store.cjs');
  const data = JSON.parse(readFileSync(join(fixture, 'position-evidence.json'), 'utf8'));
  const scope = data.position.scope;
  const intentDir = join(fixture, 'intents');
  const admin = new Pool({ connectionTimeoutMillis: 3000 });
  const readerPool = new Pool({ options: '-c role=hedge_reader', connectionTimeoutMillis: 3000 });
  const workerPool = new Pool({ options: '-c role=hedge_worker', connectionTimeoutMillis: 3000 });
  const store = openPostgresPositionStore(workerPool, { intentDirectory: intentDir });
  const reader = openPostgresPositionStore(readerPool, { readOnly: true });
  const inbox = 'hedge_bet.position_inbox';
  const cli = (...args) => {
    const proc = spawnSync(process.execPath, ['scripts/postgres-position-worker.cjs', ...args],
      { env: { ...process.env, PGOPTIONS: '-c role=hedge_worker' }, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(proc.error);
    assert.equal(proc.stderr, '');
    return { exit: proc.status, body: JSON.parse(proc.stdout) };
  };
  const rows = () => admin.query(`SELECT sha,seq,retry_at,attempts,admitted_at_ms FROM ${inbox} ORDER BY seq`)
    .then(result => result.rows);
  function otherReceipt(byte) {
    const copy = structuredClone(data);
    copy.history[1].signature = require('bs58').encode(Buffer.alloc(64, byte));
    return copy;
  }

  try {
    await admin.query(`TRUNCATE hedge_bet.linked_positions, hedge_bet.paired_chain_cursors, ${inbox}`);
    const exact = await store.enqueue(data);
    const legacy = await store.enqueue(otherReceipt(41));
    const retry = await store.enqueue(otherReceipt(42));
    assert.deepEqual([exact, legacy, retry].map(item => item.state), ['queued', 'queued', 'queued']);
    const now = Date.now();
    const retryAt = now + 3_600_000;
    await admin.query(`UPDATE ${inbox} SET admitted_at_ms=$2 WHERE sha=$1`, [exact.sha, now - 360_000]);
    await admin.query(`UPDATE ${inbox} SET admitted_at_ms=NULL WHERE sha=$1`, [legacy.sha]);
    await admin.query(`UPDATE ${inbox} SET retry_at=$2, attempts=1 WHERE sha=$1`, [retry.sha, retryAt]);
    const before = await rows();

    const alert = cli('health-signal');
    assert.equal(alert.exit, 3);
    assert.deepEqual(alert.body.signals, ['ready-receipt-overdue', 'ready-age-unknown']);
    assert.deepEqual([alert.body.ready, alert.body.deferred, alert.body.readyAgeUnknown], [2, 1, 1]);
    assert.deepEqual(await rows(), before);

    const drain = cli('drain-one', intentDir);
    assert.equal(drain.exit, 0);
    assert.deepEqual([drain.body.state, drain.body.sha], ['recorded', exact.sha]);
    // A separate process sees only the unresolved unknown age; the other
    // receipt's backoff and the legacy row are exactly as they were.
    const remaining = cli('health-signal');
    assert.deepEqual(remaining, { exit: 3, body: {
      state: 'queue-needs-attention', signals: ['ready-age-unknown'], capacity: 64,
      ready: 1, deferred: 1, readyAgeUnknown: 1, oldestReadyAgeMs: null, stalledAfterMs: 300_000,
    } });
    assert.deepEqual(await rows(), before.filter(row => row.sha !== exact.sha));

    const resolution = cli('drain-one', intentDir);
    assert.equal(resolution.exit, 0);
    assert.deepEqual([resolution.body.state, resolution.body.sha, resolution.body.attempts],
      ['deferred', legacy.sha, 1]);
    const healthy = cli('health-signal');
    assert.deepEqual(healthy, { exit: 0, body: {
      state: 'queue-within-threshold', signals: [], capacity: 64,
      ready: 0, deferred: 2, readyAgeUnknown: 0, oldestReadyAgeMs: null, stalledAfterMs: 300_000,
    } });
    assert.deepEqual(cli('drain-one', intentDir), { exit: 0, body: { state: 'idle' } });
    assert.deepEqual((await rows()).find(row => row.sha === retry.sha), before.find(row => row.sha === retry.sha));
    const due = await inspectPostgresQueueSignal(workerPool, resolution.body.retryAtMs);
    assert.deepEqual([due.ready, due.deferred, due.readyAgeUnknown, due.oldestReadyAgeMs], [1, 1, 0, 0]);

    const status = await reader.positionStatus(scope);
    assert.equal(status.state, 'paired-closed');
    assert.deepEqual([status.remainingLots, status.heldOutcomeRaw], ['0', '0']);
    assert.deepEqual([status.pairedReceipts.open.signature, status.pairedReceipts.close.signature],
      data.history.map(receipt => receipt.signature));
  } finally {
    try { await admin.query(`TRUNCATE hedge_bet.linked_positions, hedge_bet.paired_chain_cursors, ${inbox}`); }
    finally {
      store.close();
      reader.close();
      await Promise.all([admin.end(), readerPool.end(), workerPool.end()]);
    }
  }
});

if (fixture) test('PostgreSQL queue signal reports unavailable during loss of database access and recovers the backlog', async t => {
  const { spawnSync } = require('node:child_process');
  const { randomBytes } = require('node:crypto');
  const password = randomBytes(24).toString('hex');
  const login = 'hedge_queue_signal_rehearsal';
  const admin = new Pool({ connectionTimeoutMillis: 3000 });
  const inbox = 'hedge_bet.position_inbox';
  const snapshots = () => admin.query(`SELECT * FROM ${inbox} ORDER BY seq`).then(r => r.rows);
  const check = () => {
    const proc = spawnSync(process.execPath, ['scripts/postgres-position-worker.cjs', 'health-signal'],
      { encoding: 'utf8', timeout: 10_000, env: { ...process.env, PGOPTIONS: '', PGUSER: login, PGPASSWORD: password } });
    assert.ifError(proc.error);
    assert.equal(proc.signal, null);
    return proc;
  };

  const { createQueueHealthMonitor } = require('../src/queue-health-monitor.cjs');
  const { mkdtempSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join: pathJoin } = require('node:path');
  const stateDirectory = mkdtempSync(pathJoin(tmpdir(), 'hedge-postgres-queue-monitor-'));
  t.after(() => rmSync(stateDirectory, { recursive: true, force: true }));
  const oneShotDirectory = mkdtempSync(pathJoin(tmpdir(), 'hedge-postgres-queue-one-shot-'));
  t.after(() => rmSync(oneShotDirectory, { recursive: true, force: true }));
  const expectOneShot = (status, state, openSignals) => {
    const proc = spawnSync(process.execPath, ['scripts/postgres-queue-monitor.cjs', oneShotDirectory],
      { encoding: 'utf8', timeout: 15_000, env: { ...process.env, PGOPTIONS: '', PGUSER: login, PGPASSWORD: password } });
    assert.ifError(proc.error);
    assert.equal(proc.signal, null);
    assert.equal(proc.status, status);
    assert.equal(proc.stderr, '');
    assert.deepEqual(JSON.parse(proc.stdout), { state, openSignals });
  };
  const startMonitor = () => createQueueHealthMonitor({ stateDirectory });
  let monitor = startMonitor();
  const openSignals = ['ready-receipt-overdue'];

  let created = false;
  try {
    await admin.query(`TRUNCATE ${inbox}`);
    await admin.query(`CREATE ROLE ${login} LOGIN IN ROLE hedge_worker PASSWORD '${password}'`);
    created = true;
    const id = 'a'.repeat(64);
    await admin.query(`INSERT INTO ${inbox}(sha,evidence,admitted_at_ms) VALUES ($1,'opaque fixture body',1)`, [id]);
    const before = await snapshots();
    const expectAlert = result => {
      assert.equal(result.status, 3);
      assert.equal(result.stderr, '');
      const body = JSON.parse(result.stdout);
      assert.deepEqual([body.state, body.ready, body.deferred, body.signals],
        ['queue-needs-attention', 1, 0, ['ready-receipt-overdue']]);
      assert.doesNotMatch(result.stdout, /opaque fixture body|aaaaaaaaaaaaaaaa/);
    };
    const initial = check();
    expectAlert(initial);
    assert.deepEqual(monitor.observe(1, initial), { state: 'queue-needs-attention', openSignals });

    expectOneShot(3, 'queue-needs-attention', openSignals);
    await admin.query(`ALTER ROLE ${login} NOLOGIN`);
    monitor = startMonitor();
    assert.deepEqual(monitor.current(), { state: 'queue-status-unavailable', openSignals });
    const unavailable = check();
    assert.equal(unavailable.status, 1);
    assert.equal(unavailable.stdout, '');
    assert.equal(unavailable.stderr.trim(), '{"state":"queue-status-unavailable"}');
    assert.deepEqual(monitor.observe(1, unavailable), { state: 'queue-status-unavailable', openSignals });
    assert.deepEqual(await snapshots(), before);

    expectOneShot(1, 'queue-status-unavailable', openSignals);
    await admin.query(`ALTER ROLE ${login} LOGIN`);
    const recovered = check();
    expectAlert(recovered);
    assert.deepEqual(monitor.observe(2, recovered), { state: 'queue-needs-attention', openSignals });
    assert.deepEqual(await snapshots(), before);

    expectOneShot(3, 'queue-needs-attention', openSignals);
    // Empty only this disposable fixture row to model successful remediation.
    await admin.query(`DELETE FROM ${inbox} WHERE sha=$1`, [id]);
    const healthy = check();
    assert.equal(healthy.status, 0);
    assert.deepEqual(monitor.observe(3, healthy), { state: 'queue-within-threshold', openSignals: [] });
    assert.deepEqual(monitor.observe(2, recovered), { state: 'queue-within-threshold', openSignals: [] });
    expectOneShot(0, 'queue-within-threshold', []);
    await admin.query(`ALTER ROLE ${login} NOLOGIN`);
    expectOneShot(1, 'queue-status-unavailable', []);
    assert.deepEqual(startMonitor().current(), { state: 'queue-status-unavailable', openSignals: [] });
  } finally {
    try {
      if (created) await admin.query(`DROP ROLE ${login}`);
      await admin.query(`TRUNCATE ${inbox}`);
    } finally { await admin.end(); }
  }
});

if (fixture) test('PostgreSQL restore coverage checks every position instead of one known-good scope', async (t) => {
  const { spawnSync } = require('node:child_process');
  const { chmodSync, copyFileSync, mkdtempSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { DatabaseSync } = require('node:sqlite');
  const { SystemProgram, TransactionMessage, VersionedTransaction } = require('@solana/web3.js');
  const { openIntentReceipts } = require('../src/intent-receipts.cjs');
  const dir = mkdtempSync(join(tmpdir(), 'hedge-restore-coverage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const proofPath = join(dir, 'intents.sqlite');
  copyFileSync(join(fixture, 'intents', 'intents.sqlite'), proofPath);
  chmodSync(proofPath, 0o600);
  const admin = new Pool({ connectionTimeoutMillis: 3000 });
  const worker = new Pool({ options: '-c role=hedge_worker', connectionTimeoutMillis: 3000 });
  const inbox = 'hedge_bet.position_inbox';
  const positions = 'hedge_bet.linked_positions';
  const watermarks = 'hedge_bet.paired_chain_cursors';
  const offsets = 'hedge_bet.position_indexer_cursors';
  const archived = JSON.parse(readFileSync(join(fixture, 'position-evidence.json'), 'utf8'));
  const [entry, exit] = archived.history;
  const store = openPostgresPositionStore(worker, { intentDirectory: dir });
  const check = (status, expected, role = 'hedge_worker', proofDir = dir, command = 'preflight-restored-coverage') => {
    const child = spawnSync(process.execPath, [join(__dirname, '../scripts/postgres-position-worker.cjs'),
      command, proofDir], { encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, PGOPTIONS: `-c role=${role}` } });
    assert.ifError(child.error);
    assert.equal(child.status, status, child.stderr);
    const result = JSON.parse(child.stdout);
    if (typeof expected === 'string') assert.equal(result.state, expected);
    else assert.deepEqual(result, expected);
  };
  const saveAnchor = (scope, receipt, throughSlot) => admin.query(`INSERT INTO ${watermarks}
      (genesis,owner,id,anchor,anchor_slot,through_slot) VALUES ($1,$2,$3,$4,$5,$6)`,
    [scope.genesis, scope.owner, scope.id, receipt.signature, receipt.slot, throughSlot]);
  const snapshot = async () => Promise.all([positions, watermarks].map(async table =>
    (await admin.query(`SELECT * FROM ${table} ORDER BY genesis, owner, id`)).rows));
  try {
    await admin.query(`TRUNCATE ${positions}, ${watermarks}, ${inbox}`);
    check(1, 'worker-database-not-ready', 'hedge_reader', join(dir, 'absent'));
    check(1, 'restore-proof-store-unavailable', 'hedge_worker', join(dir, 'absent'));
    check(1, 'restore-position-inventory-empty');

    assert.equal((await store.record(archived)).state, 'recorded');
    await saveAnchor(archived.position.scope, exit, archived.snapshot.slot);

    // Independent synthetic wallet and position. Only the signature and
    // approved-message linkage are real; finalized status is an offline stub.
    const payer = Keypair.generate();
    const scope = { ...archived.position.scope, owner: payer.publicKey.toBase58(), id: 'coverage-fixture' };
    const position = { ...archived.position, scope };
    const event = { ...entry, scope };
    const to = Keypair.generate().publicKey;
    const message = new TransactionMessage({
      payerKey: payer.publicKey, recentBlockhash: to.toBase58(),
      instructions: [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: to, lamports: 1 })],
    }).compileToLegacyMessage();
    const packet = new VersionedTransaction(message);
    packet.sign([payer]);
    const intent = openIntentReceipts(dir);
    try {
      event.messageHash = intent.registerReviewed({ id: scope.id, owner: scope.owner, genesis: scope.genesis,
        position, message, lastValidBlockHeight: 10, constraints: {
          action: event.kind, market: scope.hedgeMarket, trader: scope.trader, lots: event.after.lots.replace(/^-/, ''),
          priceLimitTicks: '100', hedgeInput: event.cashDelta.slice(1), minHedgeOutput: event.after[position.side],
          submitBeforeMs: 2000,
        } });
      event.signature = intent.attachSigned(scope.owner, scope.id, packet.serialize());
      assert.equal((await intent.advance(scope.owner, scope.id, {
        getGenesisHash: async () => scope.genesis,
        getSignatureStatuses: async () => ({
          value: [{ slot: event.slot, err: null, confirmationStatus: 'finalized' }],
        }),
        sendRawTransaction: async () => assert.fail('unexpected submission'),
      })).state, 'finalized');
    } finally { intent.close(); }

    const second = { position, history: [event], snapshot: { ...archived.snapshot, ...event.after,
      slot: event.slot, chainTs: event.chainTs, scope } };
    assert.equal((await store.record(second)).state, 'recorded');
    check(1, { state: 'restore-position-coverage-incomplete', positions: 2, verified: 1,
      reasons: { 'chain-checkpoint-not-current': 1 } });
    await saveAnchor(scope, event, second.snapshot.slot);

    const before = await snapshot();
    check(0, { state: 'restore-position-coverage-verified', positions: 2, verified: 2, reasons: {} });
    const queued = await store.enqueue(archived);
    assert.equal(queued.state, 'queued');
    const verifiedCoverage = {
      state: 'restore-proof-coverage-verified',
      positions: { state: 'restore-position-coverage-verified', positions: 2, verified: 2, reasons: {} },
      inbox: { state: 'restore-inbox-proof-coverage-verified',
        ready: { pending: 1, verified: 1 }, deferred: { pending: 0, verified: 0 }, reasons: {} },
    };
    check(0, verifiedCoverage, 'hedge_worker', dir, 'preflight-restored-all');

    await t.test('valid surviving proofs do not establish parity with the frozen SQLite source', async parity => {
      const { mkdirSync } = require('node:fs');
      const { openLinkedPositionStore } = require('../src/position-store.cjs');
      const sourceDir = join(dir, 'frozen-sqlite');
      mkdirSync(sourceDir, { mode: 0o700 });
      const source = openLinkedPositionStore(sourceDir, { intentDirectory: dir });
      const binding = { source: 'restore-coverage-exporter', genesis: archived.position.scope.genesis };
      const page = after => ({ version: 1, ...binding, after, rows: [{ seq: after + 1, evidence: archived }] });
      const indexedDuplicate = after => ({ state: 'indexed', after, queued: 0, duplicates: 1 });
      try {
        assert.equal(source.record(archived).state, 'recorded');
        assert.equal(source.record(second).state, 'recorded');
        assert.deepEqual(source.enqueue(archived), queued);
        assert.deepEqual(source.ingestIndexerPage(binding, page(0)), indexedDuplicate(1));
      } finally { source.close(); }

      // A receipt's identity and its operational state are distinct. Read
      // both, plus the independent delivery checkpoint, in one snapshot.
      const scopes = 'SELECT genesis, owner, id FROM';
      const pendingKeys = 'SELECT sha FROM';
      const fields = 'SELECT sha, attempts, CAST(retry_at AS TEXT) AS retry_at, reason FROM';
      const delivery = 'SELECT source, genesis, CAST(seq AS TEXT) AS seq FROM';
      const chain = `SELECT genesis, owner, id, anchor, CAST(anchor_slot AS TEXT) AS anchor_slot,
        CAST(through_slot AS TEXT) AS through_slot FROM`;
      assert.deepEqual(await store.ingestIndexerPage(binding, page(0)), indexedDuplicate(1));
      parity.after(async () => { await admin.query(`DELETE FROM ${offsets} WHERE source=$1`, [binding.source]); });
      const sqlitePath = join(sourceDir, 'intent-linked-positions.sqlite');
      // Seed the two offline fixture checkpoints before freezing the source.
      // No live history verification is implied by these migration fixtures.
      const seeded = new DatabaseSync(sqlitePath);
      try {
        const insert = seeded.prepare(`INSERT INTO paired_chain_cursors
          (genesis, owner, id, anchor, anchor_slot, through_slot) VALUES (?,?,?,?,?,?)`);
        for (const [input, receipt] of [[archived, exit], [second, event]]) {
          const { genesis, owner, id } = input.position.scope;
          assert.equal(insert.run(genesis, owner, id, receipt.signature, receipt.slot, input.snapshot.slot).changes, 1);
        }
      } finally { seeded.close(); }
      const frozenBytes = readFileSync(sqlitePath);
      const frozen = new DatabaseSync(sqlitePath, { readOnly: true });
      let baseline;
      try {
        frozen.exec('BEGIN');
        baseline = [
          frozen.prepare(`${scopes} positions ORDER BY genesis, owner, id`).all(),
          frozen.prepare(`${pendingKeys} position_inbox WHERE evidence IS NOT NULL ORDER BY sha`).all(),
          frozen.prepare(`${fields} position_inbox WHERE evidence IS NOT NULL ORDER BY sha`).all(),
          frozen.prepare(`${delivery} position_indexer_cursors WHERE source=?`).all(binding.source),
          frozen.prepare(`${chain} paired_chain_cursors ORDER BY genesis, owner, id`).all(),
        ].map(rows => rows.map(row => ({ ...row })));
        frozen.exec('COMMIT');
      } finally { frozen.close(); }
      assert.deepEqual(baseline.map(rows => rows.length), [2, 1, 1, 1, 2]);

      const mismatches = async () => {
        const db = await worker.connect();
        try {
          await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
          const projected = await db.query(`${scopes} ${positions}
            ORDER BY genesis COLLATE "C", owner COLLATE "C", id COLLATE "C"`);
          const pending = await db.query(`${pendingKeys} ${inbox} WHERE evidence IS NOT NULL ORDER BY sha`);
          const retries = await db.query(`${fields} ${inbox} WHERE evidence IS NOT NULL ORDER BY sha`);
          const exported = await db.query(`${delivery} ${offsets} WHERE source=$1`, [binding.source]);
          const finalized = await db.query(`${chain} ${watermarks}
            ORDER BY genesis COLLATE "C", owner COLLATE "C", id COLLATE "C"`);
          await db.query('COMMIT');
          const { isDeepStrictEqual } = require('node:util');
          const actual = [projected.rows, pending.rows, retries.rows, exported.rows, finalized.rows];
          return ['position-inventory', 'active-inbox-inventory', 'receipt-retry-state', 'exporter-offset',
            'finalized-chain-watermark']
            .filter((_, i) => !isDeepStrictEqual(baseline[i], actual[i]));
        } catch (error) {
          await db.query('ROLLBACK');
          throw error;
        } finally { db.release(); }
      };
      assert.deepEqual(await mismatches(), []);
      const scopeKey = [scope.genesis, scope.owner, scope.id];
      const scopeWhere = 'WHERE genesis=$1 AND owner=$2 AND id=$3';
      assert.equal((await admin.query(`DELETE FROM ${watermarks} ${scopeWhere}`, scopeKey)).rowCount, 1);
      assert.equal((await admin.query(`DELETE FROM ${positions} ${scopeWhere}`, scopeKey)).rowCount, 1);
      check(0, { ...verifiedCoverage, positions: { ...verifiedCoverage.positions, positions: 1, verified: 1 } },
        'hedge_worker', dir, 'preflight-restored-all');
      assert.deepEqual(await mismatches(), ['position-inventory', 'finalized-chain-watermark']);
      assert.equal((await store.record(second)).state, 'recorded');
      await saveAnchor(scope, event, second.snapshot.slot);

      const omitted = await admin.query(`DELETE FROM ${inbox} WHERE sha=$1 RETURNING *`, [queued.sha]);
      assert.equal(omitted.rowCount, 1);
      check(0, { ...verifiedCoverage,
        inbox: { ...verifiedCoverage.inbox, ready: { pending: 0, verified: 0 } } },
        'hedge_worker', dir, 'preflight-restored-all');
      assert.deepEqual(await mismatches(), ['active-inbox-inventory', 'receipt-retry-state']);
      const { seq, sha, evidence, attempts, retry_at, admitted_at_ms } = omitted.rows[0];
      await admin.query(`INSERT INTO ${inbox} (seq, sha, evidence, attempts, retry_at, admitted_at_ms)
        OVERRIDING SYSTEM VALUE VALUES ($1,$2,$3,$4,$5,$6)`, [seq, sha, evidence, attempts, retry_at, admitted_at_ms]);
      assert.deepEqual(await mismatches(), []);
      check(0, verifiedCoverage, 'hedge_worker', dir, 'preflight-restored-all');

      await parity.test('matching identities do not hide retry deadline and exporter drift', async () => {
        const deadline = Date.now() + 600_000;
        await admin.query(`UPDATE ${inbox} SET retry_at=$1 WHERE sha=$2`, [deadline, sha]);
        check(0, { ...verifiedCoverage, inbox: { ...verifiedCoverage.inbox,
          ready: { pending: 0, verified: 0 }, deferred: { pending: 1, verified: 1 } } },
        'hedge_worker', dir, 'preflight-restored-all');
        assert.deepEqual(await mismatches(), ['receipt-retry-state']);
        // Duplicate export advances delivery only. The original receipt
        // is not replaced and its retry deadline stays unchanged.
        assert.deepEqual(await store.ingestIndexerPage(binding, page(1)), indexedDuplicate(2));
        assert.deepEqual(await mismatches(), ['receipt-retry-state', 'exporter-offset']);
        assert.deepEqual((await admin.query(`SELECT retry_at FROM ${inbox} WHERE sha=$1`, [sha])).rows,
          [{ retry_at: String(deadline) }]);
        await admin.query(`UPDATE ${inbox} SET retry_at=$1 WHERE sha=$2`, [retry_at, sha]);
        check(0, verifiedCoverage, 'hedge_worker', dir, 'preflight-restored-all');
        assert.deepEqual(await mismatches(), ['exporter-offset']);
        await admin.query(`UPDATE ${offsets} SET seq=1 WHERE source=$1`, [binding.source]);
        assert.deepEqual(await mismatches(), []);
      });
      await parity.test('finalized checkpoint drift is distinct from unchanged exporter progress', async () => {
        const originalScope = archived.position.scope;
        const key = [originalScope.genesis, originalScope.owner, originalScope.id];
        const expectOnlyChainDrift = async reason => {
          assert.deepEqual(await mismatches(), ['finalized-chain-watermark']);
          check(1, { ...verifiedCoverage, state: 'restore-proof-coverage-incomplete',
            positions: { state: 'restore-position-coverage-incomplete', positions: 2, verified: 1,
              reasons: { [reason]: 1 } } }, 'hedge_worker', dir, 'preflight-restored-all');
        };
        assert.equal((await admin.query(`UPDATE ${watermarks} SET through_slot=through_slot+1 ${scopeWhere}`,
          key)).rowCount, 1);
        await expectOnlyChainDrift('chain-checkpoint-not-current');
        // A real signature from the same position is not the finalized anchor.
        assert.equal((await admin.query(`UPDATE ${watermarks} SET through_slot=$4, anchor=$5 ${scopeWhere}`,
          [...key, archived.snapshot.slot, entry.signature])).rowCount, 1);
        await expectOnlyChainDrift('chain-anchor-mismatch');
        assert.equal((await admin.query(`UPDATE ${watermarks} SET anchor=$4 ${scopeWhere}`,
          [...key, exit.signature])).rowCount, 1);
        assert.deepEqual(await mismatches(), []);
        check(0, verifiedCoverage, 'hedge_worker', dir, 'preflight-restored-all');
      });
      assert.deepEqual(readFileSync(sqlitePath), frozenBytes);
      assert.deepEqual(await snapshot(), before);
    });

    // Commit a corrupt pending item from another connection after the
    // positions snapshot is pinned, but before reading the inbox.
    const extraSha = 'f'.repeat(64);
    let injected = false;
    const wrappedPool = { connect: async () => {
      const client = await worker.connect();
      return {
        on: client.on.bind(client), off: client.off.bind(client), release: client.release.bind(client),
        query: async (sql, args) => {
          const result = await client.query(sql, args);
          if (!injected && sql.startsWith('SELECT genesis, owner, id')) {
            injected = true;
            await admin.query(`INSERT INTO ${inbox} (sha,evidence) VALUES ($1,'broken')`, [extraSha]);
          }
          return result;
        },
      };
    } };
    const shared = openPostgresPositionStore(wrappedPool, { intentDirectory: dir });
    try { assert.deepEqual(await shared.verifyRestoredCoverage(), verifiedCoverage); }
    finally { shared.close(); }
    assert.ok(injected);
    const inboxState = () => admin.query(`SELECT * FROM ${inbox} ORDER BY seq`).then(r => r.rows);
    const pending = await inboxState();
    check(1, {
      state: 'restore-proof-coverage-incomplete',
      positions: verifiedCoverage.positions,
      inbox: { state: 'restore-inbox-proof-coverage-incomplete',
        ready: { pending: 2, verified: 1 }, deferred: { pending: 0, verified: 0 },
        reasons: { 'inbox-evidence-checksum-mismatch': 1 } },
    }, 'hedge_worker', dir, 'preflight-restored-all');
    assert.deepEqual(await inboxState(), pending);
    const copy = mkdtempSync(join(dir, 'partial-'));
    const partialPath = join(copy, 'intents.sqlite');
    copyFileSync(proofPath, partialPath);
    chmodSync(partialPath, 0o600);
    const partial = new DatabaseSync(partialPath);
    try {
      assert.equal(partial.prepare('DELETE FROM intents WHERE signature=?').run(event.signature).changes, 1);
    } finally { partial.close(); }
    assert.equal((await store.verifyRestoredProofs(archived.position.scope)).state, 'restore-proof-verified');
    check(1, { state: 'restore-position-coverage-incomplete', positions: 2, verified: 1,
      reasons: { 'missing-finalized-intent': 1 } }, 'hedge_worker', copy);
    const incompleteStore = openPostgresPositionStore(worker, { intentDirectory: copy });
    try {
      const result = await incompleteStore.verifyRestoredCoverage();
      assert.equal(result.positions.verified, 1);
      assert.equal(result.inbox.ready.verified, 1);
      assert.equal(result.state, 'restore-proof-coverage-incomplete');
    } finally { incompleteStore.close(); }
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await inboxState(), pending);

    await admin.query(`INSERT INTO ${positions} (genesis, owner, id, entry, slot, evidence, evidence_sha256)
      SELECT genesis, owner, 'limit-' || n, 'limit-entry-' || n, slot, evidence, evidence_sha256
      FROM ${positions} CROSS JOIN generate_series(1,31) n WHERE entry=$1`, [entry.signature]);
    check(1, { state: 'restore-position-inventory-limit', limit: 32 });
  } finally {
    store.close();
    try { await admin.query(`TRUNCATE ${positions}, ${watermarks}, ${inbox}`); }
    finally { await Promise.all([admin.end(), worker.end()]); }
  }
});

if (fixture) test('PostgreSQL restore inbox audit classifies ready and deferred proof coverage without draining', async () => {
  const { spawnSync } = require('node:child_process');
  const { digest } = require('../src/position-projection.cjs');
  const archived = JSON.parse(readFileSync(join(fixture, 'position-evidence.json'), 'utf8'));
  const dir = join(fixture, 'intents');
  const admin = new Pool({ connectionTimeoutMillis: 3000 });
  const worker = new Pool({ options: '-c role=hedge_worker', connectionTimeoutMillis: 3000 });
  const store = openPostgresPositionStore(worker, { intentDirectory: dir });
  const inbox = 'hedge_bet.position_inbox';
  const position = 'hedge_bet.linked_positions';
  const cursors = 'hedge_bet.paired_chain_cursors';
  const offsets = 'hedge_bet.position_indexer_cursors';
  const sequence = 'hedge_bet.position_inbox_seq_seq';
  const deferredAt = Date.now() + 3_600_000;
  const snapshot = () => Promise.all([inbox, position, cursors, offsets, sequence].map(async table =>
    (await admin.query(`SELECT * FROM ${table}`)).rows));
  const check = (status, expected, role = 'hedge_worker', proofDir = dir) => {
    const run = spawnSync(process.execPath, [join(__dirname, '../scripts/postgres-position-worker.cjs'),
      'preflight-restored-inbox', proofDir], { encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, PGOPTIONS: `-c role=${role}` } });
    assert.ifError(run.error);
    assert.equal(run.status, status, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), expected);
  };
  const bucket = (pending, verified) => ({ pending, verified });
  const verified = 'restore-inbox-proof-coverage-verified';
  const incomplete = 'restore-inbox-proof-coverage-incomplete';
  try {
    await admin.query(`TRUNCATE ${inbox}`);
    check(1, { state: 'worker-database-not-ready', failures: [
      'inbox-identity-usage', 'linked_positions', 'paired_chain_cursors', 'position_inbox', 'position_indexer_cursors',
    ] }, 'hedge_reader');
    check(1, { state: 'restore-proof-store-unavailable' }, 'hedge_worker', join(dir, 'absent'));
    await admin.query(`INSERT INTO ${inbox} (sha,reason) VALUES ($1,'finalized-proof-retry-exhausted')`, ['0'.repeat(64)]);
    check(0, { state: verified, ready: bucket(0, 0), deferred: bucket(0, 0), reasons: {} });

    const good = await store.enqueue(archived);
    assert.equal(good.state, 'queued');
    check(0, { state: verified, ready: bucket(1, 1), deferred: bucket(0, 0), reasons: {} });
    const missing = structuredClone(archived);
    missing.history.at(-1).signature = require('bs58').encode(Buffer.alloc(64, 42));
    const retry = await store.enqueue(missing);
    assert.equal(retry.state, 'queued');
    await admin.query(`UPDATE ${inbox} SET retry_at=$1,attempts=2 WHERE sha=$2`, [deferredAt, retry.sha]);
    const mismatch = structuredClone(archived);
    mismatch.history.at(-1).messageHash = '1'.repeat(64);
    assert.equal((await store.enqueue(mismatch)).state, 'queued');
    await admin.query(`INSERT INTO ${inbox} (sha,evidence) VALUES ($1,'broken'),($2,'not json')`,
      ['2'.repeat(64), digest('not json')]);
    const before = await snapshot();
    check(1, { state: incomplete, ready: bucket(4, 1), deferred: bucket(1, 0),
      reasons: { 'missing-finalized-intent': 1, 'paired-intent-mismatch': 1,
        'inbox-evidence-checksum-mismatch': 1, 'invalid-inbox-evidence': 1 } });
    assert.deepEqual(await snapshot(), before);
    // Future retry time does not imply missing proof: classify these separately.
    await admin.query(`UPDATE ${inbox} SET retry_at=$1 WHERE sha=$2`, [deferredAt, good.sha]);
    check(1, { state: incomplete, ready: bucket(3, 0), deferred: bucket(2, 1),
      reasons: { 'missing-finalized-intent': 1, 'paired-intent-mismatch': 1,
        'inbox-evidence-checksum-mismatch': 1, 'invalid-inbox-evidence': 1 } });

    await admin.query(`TRUNCATE ${inbox}`);
    await admin.query(`INSERT INTO ${inbox} (sha,evidence)
      SELECT lpad(to_hex(n),64,'0'), '{}' FROM generate_series(1,65) n`);
    check(1, { state: 'restore-inbox-inventory-limit', limit: 64 });
    await admin.query(`TRUNCATE ${inbox}`);
    await admin.query(`INSERT INTO ${inbox} (sha,evidence)
      SELECT lpad(to_hex(n),64,'0'), repeat('x',4194304) FROM generate_series(1,5) n`);
    check(1, { state: 'restore-inbox-evidence-limit', byteLimit: 16 * 1024 * 1024 });
  } finally {
    store.close();
    try { await admin.query(`TRUNCATE ${inbox}`); }
    finally { await Promise.all([admin.end(), worker.end()]); }
  }
});
