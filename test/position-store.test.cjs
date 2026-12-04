'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync, statSync, chmodSync, readFileSync, writeFileSync } = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { openPositionStore } = require('../src/position-store.cjs');

const scope = {
  genesis: 'local-genesis', owner: 'wallet', id: 'SOL-15m-1', trader: 'dedicated-trader',
  perpMarket: 'SOL', hedgeMarket: 'reviewed-market', yesAccount: 'yes-tokens',
  noAccount: 'no-tokens', cashAccount: 'cash-account', collateralMint: 'test-usdc',
};
const flat = { lots: '0', yes: '0', no: '0' };
const held = { lots: '1', yes: '1953913', no: '0' };
const event = (kind, slot, before, after, cashDelta, key) => ({
  scope: key, kind, slot, before, after, cashDelta, signature: kind + '-original',
  ix: 1, txIndex: 0, chainTs: 1700 + slot, commitment: 'finalized', ok: true,
});
function evidence({ key = scope, slot = 80, closed = false, premium = '-1000000' } = {}) {
  const history = [event('paired-open', 80, flat, held, premium, key)];
  if (closed) history.push(event('paired-close', 85, held, flat, '960398', key));
  return structuredClone({
    position: { scope: key, side: 'yes', isolated: true, tradeEndTs: 1800 },
    history,
    snapshot: { scope: key, slot, chainTs: 1700 + slot, commitment: 'finalized',
      historyComplete: true, winner: null, ...(closed ? flat : held) },
  });
}
function using(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hedge-position-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    dir, path: join(dir, 'positions.sqlite'),
    open: (options) => {
      const store = openPositionStore(dir, options);
      let closed = false;
      const close = () => { if (!closed) { store.close(); closed = true; } };
      t.after(close);
      return { ...store, close };
    },
  };
}

test('restart recovers the paired close, canonicalizes repeat imports and stores only projection fields', (t) => {
  const { open, path } = using(t);
  const a = open();
  assert.equal(a.record(evidence()).state, 'recorded');
  assert.equal(a.positionStatus(scope, 1799).state, 'open');
  const end = evidence({ slot: 86, closed: true });
  assert.equal(a.record(end).state, 'recorded');
  const duplicate = { ...end, packet: 'do-not-persist-this-packet', history: [...end.history].reverse().concat(end.history[0]) };
  assert.equal(a.record(duplicate).state, 'unchanged');
  a.close();
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path).includes('do-not-persist-this-packet'), false);
  const b = open({ readOnly: true });
  const result = b.positionStatus(scope, 1805);
  assert.equal(result.state, 'paired-closed');
  assert.equal(result.source, 'stored-finalized-evidence');
  assert.equal(result.slot, 86);
  assert.equal(result.remainingLots, '0');
  assert.equal(result.heldOutcomeRaw, '0');
  assert.equal(result.saleProceedsRaw, '960398');
  assert.equal(result.claimedRaw, '0');
  assert.deepEqual(result.pairedReceipts.close, { slot: 85, signature: 'paired-close-original' });
  assert.deepEqual(result.actions, []);
  assert.throws(() => b.record(end), /read-only/);
});

test('readonly status separates an expired hedge from a flat perp and scopes lookup to genesis, owner and ID', (t) => {
  const { open } = using(t);
  const db = open();
  db.record(evidence());
  const status = db.positionStatus(scope, 1800);
  assert.equal(status.state, 'awaiting-resolution');
  assert.equal(status.perp, 'open');
  assert.equal(status.claimableRaw, '0');
  for (const key of ['genesis', 'owner', 'id']) {
    assert.equal(db.positionStatus({ ...scope, [key]: 'other' }, 1800).state, 'not-found');
  }
  assert.equal(db.record(evidence({ key: { ...scope, id: 'duplicate' } })).reason, 'entry-already-linked');
  assert.equal(db.record(evidence({ key: { ...scope, genesis: 'other' } })).state, 'recorded');
});

test('an incomplete import and an older complete snapshot do not replace accepted evidence', (t) => {
  const { open } = using(t);
  const db = open();
  db.record(evidence({ slot: 86, closed: true }));
  const partial = evidence({ slot: 87 });
  partial.snapshot.historyComplete = false;
  assert.equal(db.record(partial).reason, 'incomplete-history');
  assert.deepEqual(db.record(evidence()), { state: 'ignored-regression', slot: 86 });
  assert.equal(db.positionStatus(scope, 1800).state, 'paired-closed');
});

test('quarantines coherent same-slot disagreement and newer attempts to rewrite finalized history', (t) => {
  for (const slot of [86, 87]) {
    const { open } = using(t);
    const a = open();
    a.record(evidence({ slot: 86, closed: true }));
    const failed = a.record(evidence({ slot, closed: true, premium: '-999999' }));
    assert.equal(failed.reason, 'finalized-evidence-conflict');
    assert.equal(failed.lastAcceptedSlot, 86);
    assert.equal(failed.conflictSlot, slot);
    assert.match(failed.conflictSha256, /^[0-9a-f]{64}$/);
    a.close();
    const b = open();
    assert.deepEqual(b.positionStatus(scope, 1820), failed);
    assert.deepEqual(b.record(evidence({ slot: 90, closed: true })), failed);
  }
});

test('a later snapshot cannot backfill a receipt behind a previously complete watermark', (t) => {
  const { open } = using(t);
  const db = open();
  db.record(evidence({ slot: 85 }));
  // The added close at slot 85 would otherwise reconcile at slot 86.
  assert.equal(db.record(evidence({ slot: 86, closed: true })).reason, 'finalized-evidence-conflict');
});

const cli = join(__dirname, '../scripts/position-status.cjs');
const runCli = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
const privateFile = (dir, data, name = 'trusted.json') => {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  return file;
};

test('CLI imports a private export and reads it in another process; refuses a non-private export or DB', (t) => {
  const { dir, path } = using(t);
  const file = privateFile(dir, evidence({ slot: 86, closed: true }));
  chmodSync(file, 0o644);
  assert.equal(runCli('--import', dir, file).status, 2);
  chmodSync(file, 0o600);
  const imported = runCli('--import', dir, file);
  assert.equal(imported.status, 0, imported.stderr);
  const key = [scope.genesis, scope.owner, scope.id];
  const result = runCli('--stored', dir, ...key);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).state, 'paired-closed');
  assert.equal(runCli('--stored', dir, ...key.slice(0, 2), 'other').status, 1);
  chmodSync(path, 0o644);
  assert.equal(runCli('--stored', dir, ...key).status, 2);
});

test('separate import processes cannot downgrade a concurrently committed snapshot', async (t) => {
  const { dir, open } = using(t);
  const a = open();
  a.record(evidence());
  function importInChild(data, name) {
    return new Promise((resolve, reject) => {
      const file = privateFile(dir, data, name);
      const child = spawn(process.execPath, [cli, '--import', dir, file], { timeout: 5000 });
      let out = '', err = '';
      child.stdout.setEncoding('utf8').on('data', (v) => { out += v; });
      child.stderr.setEncoding('utf8').on('data', (v) => { err += v; });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0 && code !== 1) reject(new Error(err || 'import failed'));
        else resolve(JSON.parse(out));
      });
    });
  }
  const [older, newer] = await Promise.all([
    importInChild(evidence({ slot: 81 }), 'older.json'),
    importInChild(evidence({ slot: 86, closed: true }), 'newer.json'),
  ]);
  assert.ok(['recorded', 'ignored-regression'].includes(older.state));
  assert.equal(newer.state, 'recorded');
  assert.equal(a.positionStatus(scope, 1800).slot, 86);
  assert.equal(a.positionStatus(scope, 1800).state, 'paired-closed');
});
