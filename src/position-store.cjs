'use strict';

// Private, single-host store for trusted indexer exports. No RPC, wallet,
// packet bytes or signing authority. It is not a public ingestion boundary.
const { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { isDeepStrictEqual } = require('node:util');
const { openIntentProofReader } = require('./intent-receipts.cjs');
const {
  MAX_EVIDENCE_BYTES, POSITION_ID, MAX_POSITION_PAGE, validKey, refused,
  digest, prepareEvidence, linkedRefusal, statusFromRow, decideUpdate,
} = require('./position-projection.cjs');
const { verifyPairedBackfill } = require('./paired-backfill.cjs');

const INBOX_CAPACITY = 64;
const MAX_INDEXER_PAGE = 16;
const GENESIS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const INBOX_RETRY_LIMIT = 8;
const INBOX_INITIAL_DELAY_MS = 30_000;
const INBOX_MAX_DELAY_MS = 15 * 60_000;
const EXHAUSTED = 'finalized-proof-retry-exhausted';
function checkWorkerTime(now) {
  if (!Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - INBOX_MAX_DELAY_MS)
    throw new Error('invalid worker timestamp');
}
// Bound and legacy evidence never share a projection file. The API reader
// needs neither the intent DB (which contains signed packets) nor write access.
function openLinkedPositionStore(directory, { readOnly = false, intentDirectory } = {}) {
  const proofs = readOnly ? null : openIntentProofReader(intentDirectory);
  try {
    const store = openStore(directory, { readOnly, bound: true, proofs });
    return { ...store, close() { try { store.close(); } finally { proofs?.close(); } } };
  } catch (error) {
    proofs?.close();
    throw error;
  }
}

function openPositionStore(directory, { readOnly = false } = {}) {
  return openStore(directory, { readOnly, bound: false });
}

function openStore(directory, { readOnly, bound, proofs }) {
  if (!readOnly) mkdirSync(directory, { mode: 0o700, recursive: true });
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || dir.uid !== process.getuid()) {
    throw new Error('position directory must be private');
  }
  const path = join(directory, bound ? 'intent-linked-positions.sqlite' : 'positions.sqlite');
  const fd = openSync(path, constants.O_NOFOLLOW | constants.O_NONBLOCK |
    (readOnly ? constants.O_RDONLY : constants.O_CREAT | constants.O_RDWR), 0o600);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077) !== 0 || file.nlink !== 1) {
      throw new Error('position database must be a private regular file');
    }
  } finally { closeSync(fd); }
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout=2000;');
    if (!readOnly) db.exec(`
      PRAGMA journal_mode=DELETE;
      PRAGMA synchronous=EXTRA;
      CREATE TABLE IF NOT EXISTS positions (
        genesis TEXT NOT NULL, owner TEXT NOT NULL, id TEXT NOT NULL, entry TEXT NOT NULL,
        slot INTEGER NOT NULL, evidence TEXT NOT NULL, evidence_sha256 TEXT NOT NULL,
        conflict_slot INTEGER, conflict_sha256 TEXT,
        PRIMARY KEY(genesis,owner,id), UNIQUE(genesis,entry)
      ) STRICT;
    `);
    if (bound && !readOnly) db.exec(`
      CREATE TABLE IF NOT EXISTS position_inbox (
        seq INTEGER PRIMARY KEY, sha TEXT UNIQUE NOT NULL, evidence TEXT,
        retry_at INTEGER NOT NULL DEFAULT 0, reason TEXT, attempts INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS paired_chain_cursors (
        genesis TEXT NOT NULL, owner TEXT NOT NULL, id TEXT NOT NULL,
        anchor TEXT NOT NULL, anchor_slot INTEGER NOT NULL, through_slot INTEGER NOT NULL,
        PRIMARY KEY(genesis,owner,id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS position_indexer_cursors (
        source TEXT PRIMARY KEY, genesis TEXT NOT NULL, seq INTEGER NOT NULL
      ) STRICT;
    `);
    function atomic(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    if (bound && !readOnly) atomic(() => {
      // Check inside the writer lock so two worker processes can upgrade safely.
      if (!db.prepare('PRAGMA table_info(position_inbox)').all().some(column => column.name === 'attempts'))
        db.exec('ALTER TABLE position_inbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
    });
    const get = db.prepare('SELECT * FROM positions WHERE genesis=? AND owner=? AND id=?');
    const positionStatus = (key, nowTs = Math.floor(Date.now() / 1000)) => {
      const args = ['genesis', 'owner', 'id'].map((k) => key?.[k]);
      if (!args.every(validKey)) return refused('invalid-position-key');
      return statusFromRow(get.get(...args), nowTs);
    };

    // Keyset over the immutable primary key. Do not fetch or deserialize the
    // potentially multi-MiB history in a list request. Only the linked store
    // can back authenticated discovery.
    const page = bound ? db.prepare(`SELECT id, slot, conflict_slot FROM positions
      WHERE genesis=? AND owner=? AND id>? ORDER BY id LIMIT ?`) : null;
    function listPositions({ genesis, owner, after = '', limit = 20 } = {}) {
      if (!validKey(genesis) || !validKey(owner) || typeof after !== 'string' ||
          (after !== '' && !POSITION_ID.test(after)) ||
          !Number.isInteger(limit) || limit < 1 || limit > MAX_POSITION_PAGE) {
        throw new Error('invalid position page');
      }
      const rows = page.all(genesis, owner, after, limit + 1);
      const hasMore = rows.length > limit;
      if (hasMore) rows.pop();
      return {
        positions: rows.map(row => ({ id: row.id, lastAcceptedSlot: row.slot,
          state: row.conflict_slot === null ? 'recorded' : 'reconciliation-required' })),
        nextAfter: hasMore ? rows.at(-1).id : null,
      };
    }

    function record(input) {
      if (readOnly) throw new Error('position database is read-only');
      return atomic(() => applyEvidence(input));
    }

    function applyEvidence(input) {
      if (readOnly) throw new Error('position database is read-only');
      const prepared = prepareEvidence(input, bound, false);
      if (prepared.state) return prepared;
      const { next, encoded, sha: fingerprint, entry } = prepared;
      if (bound) {
        const reason = linkedRefusal(input, next, proofs);
        if (reason) return refused(reason);
      }
      const { genesis, owner, id } = next.position.scope;
      const { slot } = next.snapshot;
      const key = [genesis, owner, id];

      // The surrounding transaction serializes read + comparison + write.
      const old = get.get(...key);
      if (!old) {
        const insert = db.prepare(`INSERT INTO positions
          (genesis,owner,id,entry,slot,evidence,evidence_sha256) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(genesis,entry) DO NOTHING`);
        return insert.run(...key, entry, slot, encoded, fingerprint).changes
          ? { state: 'recorded', slot, evidenceSha256: fingerprint }
          : refused('entry-already-linked');
      }
      const { write, result } = decideUpdate(old, prepared);
      if (write === 'conflict') {
        db.prepare('UPDATE positions SET conflict_slot=?,conflict_sha256=? WHERE genesis=? AND owner=? AND id=?')
          .run(slot, fingerprint, ...key);
      } else if (write === 'advance') {
        db.prepare('UPDATE positions SET slot=?,evidence=?,evidence_sha256=? WHERE genesis=? AND owner=? AND id=?')
          .run(slot, encoded, fingerprint, ...key);
      }
      return result;
    }

    // Private normalized evidence only. Queue and projection share the same
    // transaction: an interrupted worker cannot consume an uncommitted fill.
    function enqueue(input) { return queueEvidence(input); }

    function retryExhausted(sha, input) {
      if (typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha)) return refused('invalid-inbox-digest');
      return queueEvidence(input, sha);
    }

    function queueEvidence(input, retrySha) {
      const prepared = prepareEvidence(input);
      if (prepared.state) return prepared;
      if (retrySha !== undefined && retrySha !== prepared.sha) return refused('inbox-digest-mismatch');
      return atomic(() => insertInbox(prepared, retrySha));
    }

    function insertInbox({ next, encoded, sha }, retrySha) {
      const previous = db.prepare('SELECT seq,reason FROM position_inbox WHERE sha=?').get(sha);
      if (retrySha !== undefined) {
        if (previous?.reason !== EXHAUSTED) return refused('inbox-retry-not-eligible');
        const reason = linkedRefusal(next, next, proofs);
        if (reason) return refused(reason);
      } else if (previous) {
        return previous.reason === null ? { state: 'already-queued', sha }
          : { state: 'terminal', sha, reason: previous.reason };
      }
      if (db.prepare('SELECT count(*) AS n FROM position_inbox WHERE evidence IS NOT NULL').get().n >= INBOX_CAPACITY)
        return { state: 'inbox-full' };
      if (previous) {
        // Reinsert at the tail: an operator recovery must not jump the queue.
        db.prepare('DELETE FROM position_inbox WHERE seq=?').run(previous.seq);
      }
      db.prepare('INSERT INTO position_inbox(sha,evidence) VALUES(?,?)').run(sha, encoded);
      return { state: 'queued', sha };
    }

    function indexerCursor({ source, genesis } = {}) {
      if (typeof source !== 'string' || !POSITION_ID.test(source) ||
          typeof genesis !== 'string' || !GENESIS.test(genesis)) return refused('invalid-indexer-binding');
      // Read-only upgrades can inspect legacy databases without modifying them.
      const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='position_indexer_cursors' AND type='table'").get();
      const row = table && db.prepare('SELECT genesis,seq FROM position_indexer_cursors WHERE source=?').get(source);
      if (row && row.genesis !== genesis) return refused('indexer-cluster-mismatch');
      return { state: 'cursor', source, genesis, after: row?.seq ?? 0 };
    }

    // Consume a trusted exporter's contiguous delivery sequence, NOT Solana
    // slot numbers. No network reads, and no cursor advancement on partial
    // pages or when backpressured. The cursor proves transport, not finality.
    function ingestIndexerPage(binding, page) {
      const cursor = indexerCursor(binding);
      if (cursor.state !== 'cursor') return cursor;
      const { source, genesis } = cursor;
      const { after, rows } = page ?? {};
      if (page?.version !== 1 || page.source !== source || page.genesis !== genesis ||
          !Number.isSafeInteger(after) || after < 0 ||
          !Array.isArray(rows) || rows.length < 1 || rows.length > MAX_INDEXER_PAGE ||
          after > Number.MAX_SAFE_INTEGER - rows.length) return refused('invalid-indexer-page');
      const mismatch = ({ after: current }) => (after > current
        ? { state: 'indexer-gap', after: current } : { state: 'stale-indexer-page', after: current });
      if (after !== cursor.after) return mismatch(cursor);
      const prepared = [];
      let bytes = 0;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (row?.seq !== after + i + 1) return refused('noncontiguous-indexer-page');
        if (row.evidence?.position?.scope?.genesis !== genesis) return refused('indexer-cluster-mismatch');
        const result = prepareEvidence(row.evidence);
        if (result.state) return { ...result, sequence: row.seq };
        bytes += Buffer.byteLength(result.encoded);
        if (bytes > MAX_EVIDENCE_BYTES) return refused('indexer-page-too-large');
        prepared.push(result);
      }
      const last = after + prepared.length;
      const blocked = new Error('indexer page refused');
      let refusal;
      try {
        return atomic(() => {
          const locked = indexerCursor(binding);
          if (locked.state !== 'cursor') return locked;
          if (after !== locked.after) return mismatch(locked);
          let queued = 0;
          for (let i = 0; i < prepared.length; i++) {
            const item = insertInbox(prepared[i]);
            if (item.state === 'queued') queued++;
            else if (item.state !== 'already-queued') {
              refusal = { ...item, after, sequence: after + i + 1 };
              throw blocked;
            }
          }
          db.prepare(`INSERT INTO position_indexer_cursors (source,genesis,seq) VALUES (?,?,?)
            ON CONFLICT(source) DO UPDATE SET seq=excluded.seq`).run(source, genesis, last);
          return { state: 'indexed', after: last, queued, duplicates: prepared.length - queued };
        });
      } catch (error) {
        if (error === blocked) return refusal;
        throw error;
      }
    }

    // Private dedicated-wallet importer. Bootstrap only from an already
    // recorded linked position; any unrelated transaction stops this cursor.
    // The transport-delivery cursor is a different, independent checkpoint.
    async function backfillPaired({ genesis, owner, id, primary, secondary, throughSlot, evidence } = {}) {
      if (!validKey(genesis) || !validKey(owner) || typeof id !== 'string' || !POSITION_ID.test(id))
        return refused('invalid-paired-binding');
      const key = [genesis, owner, id];
      const select = db.prepare('SELECT * FROM paired_chain_cursors WHERE genesis=? AND owner=? AND id=?');
      const previous = get.get(...key);
      if (!previous || previous.conflict_slot !== null) return refused('no-healthy-paired-anchor');
      const saved = select.get(...key);
      const verified = await verifyPairedBackfill({ genesis, owner, id, primary, secondary, throughSlot, evidence }, previous, saved);
      if (verified.state !== 'verified-paired-backfill') return verified;

      return atomic(() => {
        if (!isDeepStrictEqual(select.get(...key),saved) || !isDeepStrictEqual(get.get(...key),previous))
          return {state:'stale-paired-checkpoint'};
        const projection = applyEvidence(verified.prepared.next);
        if (!['recorded','unchanged'].includes(projection.state)) return projection;
        const next = verified.cursor;
        db.prepare(`INSERT INTO paired_chain_cursors (genesis,owner,id,anchor,anchor_slot,through_slot)
          VALUES (?,?,?,?,?,?) ON CONFLICT(genesis,owner,id) DO UPDATE SET
          anchor=excluded.anchor,anchor_slot=excluded.anchor_slot,through_slot=excluded.through_slot`)
          .run(...key,next.anchor.signature,next.anchor.slot,next.throughSlot);
        return {state:'paired-history-committed',throughSlot:next.throughSlot,verifiedReceipts:verified.verifiedReceipts};
      });
    }

    function queueHealth(now = Date.now()) {
      checkWorkerTime(now);
      // One bounded snapshot, without reading evidence bodies or intent packets.
      const rows = db.prepare(`SELECT sha,retry_at,reason,attempts FROM position_inbox
        ORDER BY seq DESC`).all();
      const summary = { capacity: INBOX_CAPACITY, ready: 0, deferred: 0,
        terminal: 0, exhausted: 0, nextRetryAtMs: null, recentTerminal: [] };
      for (const row of rows) {
        if (row.reason !== null) {
          summary.terminal++;
          if (row.reason === EXHAUSTED) summary.exhausted++;
          if (summary.recentTerminal.length < 10) summary.recentTerminal.push(
            { sha: row.sha, reason: row.reason, attempts: row.attempts });
        } else if (row.retry_at <= now) {
          summary.ready++;
        } else {
          summary.deferred++;
          summary.nextRetryAtMs = Math.min(summary.nextRetryAtMs ?? Infinity, row.retry_at);
        }
      }
      return { ...summary, full: summary.ready + summary.deferred >= INBOX_CAPACITY };
    }

    function keepRefusal(row, reason, attempts) {
      db.prepare('UPDATE position_inbox SET evidence=NULL,reason=?,attempts=?,retry_at=0 WHERE seq=?')
        .run(reason, attempts, row.seq);
      // Keep only the latest 64 refusal summaries in enqueue order.
      db.exec(`DELETE FROM position_inbox WHERE reason IS NOT NULL AND seq NOT IN
        (SELECT seq FROM position_inbox WHERE reason IS NOT NULL ORDER BY seq DESC LIMIT 64)`);
    }

    function drainOne(now = Date.now()) {
      checkWorkerTime(now);
      return atomic(() => {
        const row = db.prepare(`SELECT seq,sha,evidence,attempts FROM position_inbox
          WHERE evidence IS NOT NULL AND retry_at<=? ORDER BY seq LIMIT 1`).get(now);
        if (!row) return { state: 'idle' };
        if (digest(row.evidence) !== row.sha) throw new Error('inbox evidence checksum mismatch');
        const result = applyEvidence(JSON.parse(row.evidence));
        if (result.reason === 'missing-finalized-intent') {
          const attempts = row.attempts + 1;
          if (attempts >= INBOX_RETRY_LIMIT) {
            keepRefusal(row, EXHAUSTED, attempts);
            return { state: 'terminal', sha: row.sha, reason: EXHAUSTED, attempts };
          }
          const retryAtMs = now + Math.min(INBOX_INITIAL_DELAY_MS * 2 ** (attempts - 1), INBOX_MAX_DELAY_MS);
          db.prepare('UPDATE position_inbox SET retry_at=?,attempts=? WHERE seq=?')
            .run(retryAtMs, attempts, row.seq);
          return { state: 'deferred', sha: row.sha, reason: result.reason, attempts, retryAtMs };
        }
        if (result.state === 'reconciliation-required') {
          keepRefusal(row, result.reason, row.attempts);
        } else {
          db.prepare('DELETE FROM position_inbox WHERE seq=?').run(row.seq);
        }
        return { ...result, sha: row.sha };
      });
    }

    return {
      record, positionStatus, ...(bound ? { listPositions, queueHealth, indexerCursor } : {}),
      ...(bound && !readOnly ? { enqueue, drainOne, retryExhausted, ingestIndexerPage, backfillPaired } : {}), close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

module.exports = { openPositionStore, openLinkedPositionStore, MAX_EVIDENCE_BYTES, POSITION_ID, MAX_POSITION_PAGE };
