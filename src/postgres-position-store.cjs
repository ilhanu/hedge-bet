'use strict';

const { isDeepStrictEqual } = require('node:util');
const { verifyPairedBackfill } = require('./paired-backfill.cjs');
const { openIntentProofReader } = require('./intent-receipts.cjs');
const {
  POSITION_ID, MAX_POSITION_PAGE, MAX_EVIDENCE_BYTES, validKey, refused,
  digest, isPaired, prepareEvidence, linkedRefusal, statusFromRow, decideUpdate,
} = require('./position-projection.cjs');

const inbox = 'hedge_bet.position_inbox';
const cursors = 'hedge_bet.position_indexer_cursors';
const chainCursors = 'hedge_bet.paired_chain_cursors';
const MAX_INDEXER_PAGE = 16;
const MAX_RESTORE_POSITIONS = 32;
const GENESIS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const lockAdmissions = db => db.query('SELECT pg_advisory_xact_lock(781309550, 2)');
const validIndexerBinding = (source, genesis) => typeof source === 'string' && POSITION_ID.test(source) &&
  typeof genesis === 'string' && GENESIS.test(genesis);
const INBOX_CAPACITY = 64;
const TERMINAL_CAPACITY = 64;
const EXHAUSTED = 'finalized-proof-retry-exhausted';
const RETRY_LIMIT = 8;
const RETRY_MAX_MS = 900_000;
const table = 'hedge_bet.linked_positions';
const where = 'genesis=$1 AND owner=$2 AND id=$3';
const projection = 'slot, evidence, evidence_sha256, conflict_slot, conflict_sha256';
// Check both status and discovery columns without fetching stored evidence.
async function checkPostgresPositionReadiness(pool) {
  await pool.query(`SELECT genesis, owner, id, ${projection} FROM ${table} LIMIT 0`);
}
const argsFor = (key) => [key?.genesis, key?.owner, key?.id];
const validScope = ([genesis, owner, id]) => validKey(genesis) && validKey(owner) &&
  typeof id === 'string' && POSITION_ID.test(id);
function slotNumber(value) {
  const n = typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('invalid PostgreSQL slot');
  return n;
}
const normalize = (row) => row && ({
  ...row, slot: slotNumber(row.slot), conflict_slot: row.conflict_slot === null ? null : slotNumber(row.conflict_slot),
});

// Operator-only inspection; no intent database or evidence bodies needed.
async function inspectPostgresPairedWatermark(pool, scope) {
  const key = argsFor(scope);
  if (!validScope(key)) return refused('invalid-paired-binding');
  const { rows: [row] } = await pool.query(`SELECT p.slot,p.conflict_slot,c.anchor,c.anchor_slot,c.through_slot
    FROM ${table} p LEFT JOIN ${chainCursors} c USING (genesis,owner,id)
    WHERE p.genesis=$1 AND p.owner=$2 AND p.id=$3`, key);
  if (!row) return { state: 'not-found' };
  const lastAcceptedSlot = slotNumber(row.slot);
  if (row.conflict_slot !== null) return { state: 'reconciliation-required', lastAcceptedSlot,
    conflictSlot: slotNumber(row.conflict_slot) };
  if (row.anchor === null) return { state: 'no-watermark', lastAcceptedSlot };
  const throughSlot = slotNumber(row.through_slot);
  if (throughSlot > lastAcceptedSlot) throw new Error('paired watermark ahead of projection');
  return { state: 'watermark', lastAcceptedSlot, anchor: { signature: row.anchor, slot: slotNumber(row.anchor_slot) },
    throughSlot, projectionAhead: lastAcceptedSlot > throughSlot };
}

function checkWorkerTime(now) {
  if (!Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - RETRY_MAX_MS)
    throw new Error('invalid worker time');
}

// Aggregate-only operator signal. "Stalled" describes a receipt remaining
// eligible too long, not proof that the worker process is down.
async function inspectPostgresQueueSignal(pool, now) {
  if (now !== undefined) checkWorkerTime(now);
  const stalledAfterMs = 300_000;
  const { rows: [row] } = await pool.query(`
    WITH clock AS (
      SELECT coalesce($1::bigint, floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint) AS now_ms
    ), active AS (
      SELECT retry_at, greatest(admitted_at_ms, nullif(retry_at, 0)) AS ready_since
      FROM ${inbox} WHERE reason IS NULL
    )
    SELECT count(*) FILTER (WHERE retry_at <= now_ms)::int AS ready,
           count(*) FILTER (WHERE retry_at > now_ms)::int AS deferred,
           count(*) FILTER (WHERE retry_at <= now_ms AND
             (ready_since IS NULL OR ready_since > now_ms))::int AS ready_age_unknown,
           max(now_ms - ready_since) FILTER (WHERE retry_at <= now_ms AND
             ready_since <= now_ms) AS oldest_ready_age
    FROM active CROSS JOIN clock`, [now ?? null]);
  const oldestReadyAgeMs = row.oldest_ready_age === null ? null : slotNumber(row.oldest_ready_age);
  const signals = [];
  if (row.ready + row.deferred >= INBOX_CAPACITY) signals.push('queue-full');
  if (oldestReadyAgeMs !== null && oldestReadyAgeMs >= stalledAfterMs) signals.push('ready-receipt-overdue');
  if (row.ready_age_unknown) signals.push('ready-age-unknown');
  return { state: signals.length ? 'queue-needs-attention' : 'queue-within-threshold',
    signals, capacity: INBOX_CAPACITY, ready: row.ready, deferred: row.deferred,
    readyAgeUnknown: row.ready_age_unknown, oldestReadyAgeMs, stalledAfterMs };
}

// Absence is not a commit receipt: the item might never have been admitted
// or its terminal marker might have been pruned. Reconcile scoped evidence.
async function inspectPostgresInboxItem(pool, sha, now = Date.now()) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha)) return refused('invalid-inbox-digest');
  checkWorkerTime(now);
  const { rows: [row] } = await pool.query(
    `SELECT reason, attempts, retry_at FROM ${inbox} WHERE sha=$1`, [sha]);
  if (!row) return { state: 'not-in-inbox', sha };
  if (row.reason !== null) return { state: 'terminal', sha, reason: row.reason, attempts: row.attempts };
  const retryAtMs = slotNumber(row.retry_at);
  return { state: retryAtMs > now ? 'deferred' : 'ready', sha, attempts: row.attempts, retryAtMs };
}

// Private worker projection, not a public ingestion API. The caller owns the
// pg.Pool and must use separate least-privilege reader/writer credentials.
// Chain intent proofs still come from the original private SQLite journal.
function openPostgresPositionStore(pool, { readOnly = false, intentDirectory } = {}) {
  const proofs = readOnly ? null : openIntentProofReader(intentDirectory);

  async function positionStatus(key, nowTs = Math.floor(Date.now() / 1000)) {
    const args = argsFor(key);
    if (!validScope(args)) return refused('invalid-position-key');
    const { rows } = await pool.query(`SELECT ${projection} FROM ${table} WHERE ${where}`, args);
    return statusFromRow(normalize(rows[0]), nowTs);
  }

  async function listPositions({ genesis, owner, after = '', limit = 20 } = {}) {
    if (!validKey(genesis) || !validKey(owner) || typeof after !== 'string' ||
        (after !== '' && !POSITION_ID.test(after)) ||
        !Number.isInteger(limit) || limit < 1 || limit > MAX_POSITION_PAGE) {
      throw new Error('invalid position page');
    }
    const { rows } = await pool.query(`SELECT id,slot,conflict_slot FROM ${table}
      WHERE genesis=$1 AND owner=$2 AND id>$3 ORDER BY id LIMIT $4`, [genesis, owner, after, limit + 1]);
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    return {
      positions: rows.map(row => ({ id: row.id, lastAcceptedSlot: slotNumber(row.slot),
        state: row.conflict_slot === null ? 'recorded' : 'reconciliation-required' })),
      nextAfter: hasMore ? rows.at(-1).id : null,
    };
  }

  async function atomic(run, { snapshot = false } = {}) {
    if (readOnly) throw new Error('position database is read-only');
    const db = await pool.connect();
    let discard = false;
    // pg-pool removes its idle error listener while this client is checked out.
    // A disconnect can reject the query and emit a separate client error.
    const onConnectionError = () => { discard = true; };
    db.on('error', onConnectionError);
    try {
      await db.query(snapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL READ COMMITTED');
      await db.query("SET LOCAL lock_timeout = '2s'");
      await db.query("SET LOCAL statement_timeout = '5s'");
      const result = await run(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      if (!discard) {
        try { await db.query('ROLLBACK'); } catch { discard = true; }
      }
      throw error;
    } finally {
      db.release(discard);
      db.off('error', onConnectionError);
    }
  }

  async function applyEvidence(db, input, prepared) {
    if (prepared.state) return prepared;
    const { next, encoded, sha, entry } = prepared;
    const key = argsFor(next.position.scope);
    if (!validScope(key)) return refused('invalid-position-key');
    const reason = linkedRefusal(input, next, proofs);
    if (reason) return refused(reason);
    const { slot } = next.snapshot;
    const added = await db.query(`INSERT INTO ${table}
      (genesis,owner,id,entry,slot,evidence,evidence_sha256) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT DO NOTHING`, [...key, entry, slot, encoded, sha]);
    let result;
    if (added.rowCount) {
      result = { state: 'recorded', slot, evidenceSha256: sha };
    } else {
      const { rows } = await db.query(`SELECT ${projection} FROM ${table} WHERE ${where} FOR UPDATE`, key);
      if (!rows.length) {
        result = refused('entry-already-linked');
      } else {
        const decision = decideUpdate(normalize(rows[0]), prepared);
        if (decision.write === 'advance') {
          await db.query(`UPDATE ${table} SET slot=$4,evidence=$5,evidence_sha256=$6 WHERE ${where}`,
            [...key, slot, encoded, sha]);
        } else if (decision.write === 'conflict') {
          await db.query(`UPDATE ${table} SET conflict_slot=$4,conflict_sha256=$5 WHERE ${where}`, [...key, slot, sha]);
        }
        result = decision.result;
      }
    }
    return result;
  }

  async function record(input) {
    if (readOnly) throw new Error('position database is read-only');
    const prepared = prepareEvidence(input);
    return atomic(db => applyEvidence(db, input, prepared));
  }

  async function queueHealth(now = Date.now()) {
    if (readOnly) throw new Error('inbox health is private to the worker');
    checkWorkerTime(now);
    // One snapshot; neither evidence bodies nor wallet intent packets are read.
    const { rows: [row] } = await pool.query(`
      SELECT count(*) FILTER (WHERE evidence IS NOT NULL AND retry_at <= $1)::int AS ready,
             count(*) FILTER (WHERE evidence IS NOT NULL AND retry_at > $1)::int AS deferred,
             count(*) FILTER (WHERE reason IS NOT NULL)::int AS terminal,
             count(*) FILTER (WHERE reason = $2)::int AS exhausted,
             min(retry_at) FILTER (WHERE evidence IS NOT NULL AND retry_at > $1) AS next_retry,
             (SELECT coalesce(json_agg(json_build_object('sha',r.sha,'reason',r.reason,'attempts',r.attempts)
                ORDER BY r.seq DESC), '[]'::json)
              FROM (SELECT seq,sha,reason,attempts FROM ${inbox}
                    WHERE reason IS NOT NULL ORDER BY seq DESC LIMIT 10) r) AS recent
      FROM ${inbox}`, [now, EXHAUSTED]);
    return { capacity: INBOX_CAPACITY, ready: row.ready, deferred: row.deferred,
      terminal: row.terminal, exhausted: row.exhausted,
      nextRetryAtMs: row.next_retry === null ? null : slotNumber(row.next_retry),
      recentTerminal: row.recent, full: row.ready + row.deferred >= INBOX_CAPACITY };
  }

  async function enqueue(input) { return queueEvidence(input); }

  async function retryExhausted(sha, input) {
    if (readOnly) throw new Error('position database is read-only');
    if (typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha)) return refused('invalid-inbox-digest');
    return queueEvidence(input, sha);
  }

  async function queueEvidence(input, retrySha) {
    if (readOnly) throw new Error('position database is read-only');
    const prepared = prepareEvidence(input);
    if (prepared.state) return prepared;
    if (retrySha !== undefined && retrySha !== prepared.sha) return refused('inbox-digest-mismatch');
    return atomic(async db => {
      await lockAdmissions(db);
      return insertInbox(db, prepared, retrySha);
    });
  }

  // Every admission path holds the same transaction lock before checking
  // capacity. Drainers do not need it and may free capacity concurrently.
  async function insertInbox(db, { sha, encoded, next }, retrySha) {
    if (retrySha !== undefined) {
      const { rows: [previous] } = await db.query(
        `SELECT reason FROM ${inbox} WHERE sha=$1 FOR UPDATE`, [sha]);
      if (previous?.reason !== EXHAUSTED) return refused('inbox-retry-not-eligible');
      const reason = linkedRefusal(next, next, proofs);
      if (reason) return refused(reason);
    } else {
      const { rows: [previous] } = await db.query(`SELECT reason FROM ${inbox} WHERE sha=$1`, [sha]);
      if (previous) return previous.reason === null ? { state: 'already-queued', sha }
        : { state: 'terminal', sha, reason: previous.reason };
    }
    const count = await db.query(`SELECT count(*)::int AS n FROM ${inbox} WHERE evidence IS NOT NULL`);
    if (count.rows[0].n >= INBOX_CAPACITY) return { state: 'inbox-full' };
    // A retry resets its counters and rejoins at the tail.
    if (retrySha !== undefined) await db.query(`DELETE FROM ${inbox} WHERE sha=$1`, [sha]);
    await db.query(`INSERT INTO ${inbox} (sha,evidence) VALUES ($1,$2)`, [sha, encoded]);
    return { state: 'queued', sha };
  }

  async function readCursor(db, source, genesis) {
    const { rows: [row] } = await db.query(`SELECT genesis,seq FROM ${cursors} WHERE source=$1`, [source]);
    if (row && row.genesis !== genesis) return refused('indexer-cluster-mismatch');
    return { state: 'cursor', source, genesis, after: row ? slotNumber(row.seq) : 0 };
  }

  async function indexerCursor({ source, genesis } = {}) {
    if (readOnly) throw new Error('indexer cursor is private to the worker');
    if (!validIndexerBinding(source, genesis)) return refused('invalid-indexer-binding');
    return readCursor(pool, source, genesis);
  }

  // Exporter offsets describe durable delivery, not Solana slots or finality.
  // Validate and normalize before holding the short shared admission lock.
  async function ingestIndexerPage({ source, genesis } = {}, page) {
    if (readOnly) throw new Error('position database is read-only');
    if (!validIndexerBinding(source, genesis)) return refused('invalid-indexer-binding');
    const { after, rows } = page ?? {};
    if (page?.version !== 1 || page.source !== source || page.genesis !== genesis ||
        !Number.isSafeInteger(after) || after < 0 ||
        !Array.isArray(rows) || rows.length < 1 || rows.length > MAX_INDEXER_PAGE ||
        after > Number.MAX_SAFE_INTEGER - rows.length) return refused('invalid-indexer-page');
    const prepared = [];
    let bytes = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row?.seq !== after + i + 1) return refused('noncontiguous-indexer-page');
      if (row.evidence?.position?.scope?.genesis !== genesis) return refused('indexer-cluster-mismatch');
      const item = prepareEvidence(row.evidence);
      if (item.state) return { ...item, sequence: row.seq };
      bytes += Buffer.byteLength(item.encoded);
      if (bytes > MAX_EVIDENCE_BYTES) return refused('indexer-page-too-large');
      prepared.push(item);
    }
    const blocked = new Error('indexer page refused');
    let refusal;
    try {
      return await atomic(async db => {
        await lockAdmissions(db);
        const current = await readCursor(db, source, genesis);
        if (current.state !== 'cursor') return current;
        if (after !== current.after) return {
          state: after > current.after ? 'indexer-gap' : 'stale-indexer-page', after: current.after,
        };
        let queued = 0;
        for (let i = 0; i < prepared.length; i++) {
          const item = await insertInbox(db, prepared[i]);
          if (item.state === 'queued') queued++;
          else if (item.state !== 'already-queued') {
            refusal = { ...item, after, sequence: after + i + 1 };
            throw blocked;
          }
        }
        const last = after + prepared.length;
        const saved = await db.query(`INSERT INTO ${cursors} (source,genesis,seq) VALUES ($1,$2,$3)
          ON CONFLICT(source) DO UPDATE SET seq=excluded.seq
          WHERE ${cursors}.genesis=excluded.genesis AND ${cursors}.seq=$4`, [source, genesis, last, after]);
        if (saved.rowCount !== 1) throw new Error('indexer cursor advance not applied');
        return { state: 'indexed', after: last, queued, duplicates: prepared.length - queued };
      });
    } catch (error) {
      if (error === blocked) return refusal;
      throw error;
    }
  }

  // Read the projection and corresponding watermark in one MVCC snapshot.
  async function pairedCheckpoint(db, key) {
    const { rows: [row] } = await db.query(`SELECT p.*, c.anchor,c.anchor_slot,c.through_slot
      FROM ${table} p LEFT JOIN ${chainCursors} c USING (genesis,owner,id)
      WHERE p.genesis=$1 AND p.owner=$2 AND p.id=$3`, key);
    if (!row) return {};
    const { anchor, anchor_slot, through_slot, ...position } = row;
    return { previous: normalize(position), saved: anchor === null ? undefined : {
      anchor, anchor_slot: slotNumber(anchor_slot), through_slot: slotNumber(through_slot),
    } };
  }

  // Private, position-scoped restore checkpoint. No RPC, writer lease,
  // queue drain or implied global readiness.
  async function verifyRestoredProofs(scope) {
    if (readOnly) throw new Error('restore verification is private to the worker');
    const key = argsFor(scope);
    if (!validScope(key)) return refused('invalid-paired-binding');
    return verifyProofAt(pool, key);
  }

  async function verifyProofAt(db, key) {
    const { previous, saved } = await pairedCheckpoint(db, key);
    if (!previous || previous.conflict_slot !== null) return refused('no-healthy-paired-anchor');
    if (!saved || saved.through_slot !== previous.slot) return refused('chain-checkpoint-not-current');
    const input = JSON.parse(previous.evidence);
    const prepared = prepareEvidence(input);
    if (prepared.state || prepared.encoded !== previous.evidence || prepared.sha !== previous.evidence_sha256 ||
        prepared.next.snapshot.slot !== previous.slot || prepared.entry !== previous.entry ||
        !isDeepStrictEqual(argsFor(prepared.next.position.scope), key)) {
      return refused('stored-projection-mismatch');
    }
    const lastPaired = prepared.next.history.findLast(isPaired);
    if (lastPaired?.signature !== saved.anchor || lastPaired?.slot !== saved.anchor_slot) {
      return refused('chain-anchor-mismatch');
    }
    const reason = linkedRefusal(input, prepared.next, proofs);
    return reason ? refused(reason) : { state: 'restore-proof-verified', throughSlot: saved.through_slot };
  }

  // Enumerate the restored target itself so an operator cannot accidentally
  // omit a position by supplying only a known-good scope. Use one read-only
  // PostgreSQL snapshot; the separate proof archive must be frozen.
  function verifyRestoredPositionCoverage() {
    return atomic(auditRestoredPositionCoverage, { snapshot: true });
  }

  async function auditRestoredPositionCoverage(db) {
    const { rows } = await db.query(`SELECT genesis, owner, id FROM ${table}
      ORDER BY genesis, owner, id LIMIT $1`, [MAX_RESTORE_POSITIONS + 1]);
    if (rows.length === 0) return { state: 'restore-position-inventory-empty' };
    if (rows.length > MAX_RESTORE_POSITIONS) {
      return { state: 'restore-position-inventory-limit', limit: MAX_RESTORE_POSITIONS };
    }
    let verified = 0;
    const reasons = {};
    for (const row of rows) {
      const key = argsFor(row);
      const result = validScope(key) ? await verifyProofAt(db, key) : refused('invalid-paired-binding');
      if (result.state === 'restore-proof-verified') verified++;
      else reasons[result.reason] = (reasons[result.reason] ?? 0) + 1;
    }
    return { state: verified === rows.length ? 'restore-position-coverage-verified' : 'restore-position-coverage-incomplete',
      positions: rows.length, verified, reasons };
  }

  // Audit the active inbox without locking or acknowledging items. Use one
  // snapshot for eligibility and evidence; the independent proofs must be frozen.
  function verifyRestoredInboxCoverage() {
    return atomic(auditRestoredInboxCoverage, { snapshot: true });
  }

  async function auditRestoredInboxCoverage(db) {
    const { rows } = await db.query(`SELECT seq, sha, octet_length(evidence) AS bytes,
        retry_at > floor(extract(epoch FROM statement_timestamp()) * 1000) AS deferred
      FROM ${inbox} WHERE evidence IS NOT NULL ORDER BY seq LIMIT $1`, [INBOX_CAPACITY + 1]);
    if (rows.length > INBOX_CAPACITY) {
      return { state: 'restore-inbox-inventory-limit', limit: INBOX_CAPACITY };
    }
    const byteLimit = 4 * MAX_EVIDENCE_BYTES;
    if (rows.reduce((total, row) => total + row.bytes, 0) > byteLimit) {
      return { state: 'restore-inbox-evidence-limit', byteLimit };
    }
    const ready = { pending: 0, verified: 0 };
    const deferred = { pending: 0, verified: 0 };
    const reasons = {};
    for (const row of rows) {
      const bucket = row.deferred ? deferred : ready;
      bucket.pending++;
      const { rows: [{ evidence }] } = await db.query(
        `SELECT evidence FROM ${inbox} WHERE seq=$1`, [row.seq]);
      const reason = verifyInboxEvidence(evidence, row.sha);
      if (reason) reasons[reason] = (reasons[reason] ?? 0) + 1;
      else bucket.verified++;
    }
    return { state: ready.verified + deferred.verified === rows.length
      ? 'restore-inbox-proof-coverage-verified' : 'restore-inbox-proof-coverage-incomplete',
    ready, deferred, reasons };
  }

  // One PostgreSQL snapshot for both inventories; a frozen proof archive
  // is still required. This is coverage, not authorization to start a writer.
  function verifyRestoredCoverage() {
    return atomic(async db => {
      const positions = await auditRestoredPositionCoverage(db);
      const inbox = await auditRestoredInboxCoverage(db);
      const complete = positions.state === 'restore-position-coverage-verified' &&
        inbox.state === 'restore-inbox-proof-coverage-verified';
      return { state: complete ? 'restore-proof-coverage-verified' : 'restore-proof-coverage-incomplete',
        positions, inbox };
    }, { snapshot: true });
  }

  function verifyInboxEvidence(evidence, sha) {
    if (digest(evidence) !== sha) return 'inbox-evidence-checksum-mismatch';
    let input;
    try { input = JSON.parse(evidence); } catch { return 'invalid-inbox-evidence'; }
    const prepared = prepareEvidence(input);
    if (prepared.state || prepared.encoded !== evidence) return 'invalid-inbox-evidence';
    if (!validScope(argsFor(prepared.next.position.scope))) return 'invalid-position-key';
    return linkedRefusal(input, prepared.next, proofs);
  }

  async function backfillPaired({ genesis, owner, id, primary, secondary, throughSlot, evidence } = {}) {
    if (readOnly) throw new Error('position database is read-only');
    const key = [genesis, owner, id];
    if (!validScope(key)) return refused('invalid-paired-binding');
    const checkpoint = await pairedCheckpoint(pool, key);
    const { previous, saved } = checkpoint;
    if (!previous || previous.conflict_slot !== null) return refused('no-healthy-paired-anchor');
    const verified = await verifyPairedBackfill({ genesis, owner, id, primary, secondary, throughSlot, evidence }, previous, saved);
    if (verified.state !== 'verified-paired-backfill') return verified;
    return atomic(async db => {
      // Every watermark writer locks this existing position, including the
      // first writer when there is no cursor row to lock. Re-read in a new
      // statement so a concurrent commit is visible under READ COMMITTED.
      await db.query(`SELECT id FROM ${table} WHERE ${where} FOR UPDATE`, key);
      if (!isDeepStrictEqual(await pairedCheckpoint(db, key), checkpoint)) return { state: 'stale-paired-checkpoint' };
      const projection = await applyEvidence(db, verified.prepared.next, verified.prepared);
      if (!['recorded', 'unchanged'].includes(projection.state)) return projection;
      const next = verified.cursor;
      const result = await db.query(`INSERT INTO ${chainCursors} (genesis,owner,id,anchor,anchor_slot,through_slot)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(genesis,owner,id) DO UPDATE SET
          anchor=excluded.anchor,anchor_slot=excluded.anchor_slot,through_slot=excluded.through_slot
        WHERE ${chainCursors}.through_slot < excluded.through_slot`,
        [...key, next.anchor.signature, next.anchor.slot, next.throughSlot]);
      if (result.rowCount !== 1) throw new Error('paired chain watermark advance not applied');
      return { state: 'paired-history-committed', throughSlot: next.throughSlot, verifiedReceipts: verified.verifiedReceipts };
    });
  }

  async function drainOne(now = Date.now()) {
    checkWorkerTime(now);
    return atomic(async db => {
      const { rows: [row] } = await db.query(`SELECT seq,sha,evidence,attempts FROM ${inbox}
        WHERE evidence IS NOT NULL AND retry_at <= $1 ORDER BY seq LIMIT 1 FOR UPDATE SKIP LOCKED`, [now]);
      if (!row) return { state: 'idle' };
      if (digest(row.evidence) !== row.sha) throw new Error('inbox evidence checksum mismatch');
      const input = JSON.parse(row.evidence);
      const prepared = prepareEvidence(input);
      if (prepared.sha !== row.sha) throw new Error('noncanonical inbox evidence');
      const result = await applyEvidence(db, input, prepared);
      let { attempts } = row;
      let reason = result.reason;
      if (reason === 'missing-finalized-intent') {
        attempts++;
        if (attempts < RETRY_LIMIT) {
          const retryAtMs = now + Math.min(30_000 * 2 ** (attempts - 1), RETRY_MAX_MS);
          const ack = await db.query(`UPDATE ${inbox} SET retry_at=$2,attempts=$3 WHERE seq=$1`, [row.seq, retryAtMs, attempts]);
          if (ack.rowCount !== 1) throw new Error('inbox deferral not applied');
          return { state: 'deferred', sha: row.sha, reason, attempts, retryAtMs };
        }
        reason = EXHAUSTED;
      }
      let ack;
      if (result.state === 'reconciliation-required') {
        // Serialize terminal writers before the transition so the pruning
        // statement sees previously committed terminal rows, even in a race.
        await db.query('SELECT pg_advisory_xact_lock(781309550, 3)');
        ack = await db.query(`UPDATE ${inbox}
          SET evidence=NULL,reason=$2,attempts=$3,retry_at=0 WHERE seq=$1`, [row.seq, reason, attempts]);
        await db.query(`DELETE FROM ${inbox} WHERE seq IN
          (SELECT seq FROM ${inbox} WHERE reason IS NOT NULL ORDER BY seq DESC OFFSET $1)`,
        [TERMINAL_CAPACITY]);
      } else {
        ack = await db.query(`DELETE FROM ${inbox} WHERE seq=$1`, [row.seq]);
      }
      if (ack.rowCount !== 1) throw new Error('inbox acknowledgment not applied');
      if (reason !== result.reason) return { state: 'terminal', sha: row.sha, reason, attempts };
      return { ...result, sha: row.sha };
    });
  }

  return { record, positionStatus, listPositions, enqueue, drainOne, queueHealth, retryExhausted,
    indexerCursor, ingestIndexerPage, backfillPaired, verifyRestoredProofs, verifyRestoredPositionCoverage, verifyRestoredInboxCoverage,
    verifyRestoredCoverage, close: () => proofs?.close() };
}

module.exports = { openPostgresPositionStore, inspectPostgresPairedWatermark, checkPostgresPositionReadiness,
  inspectPostgresInboxItem, inspectPostgresQueueSignal };
