'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { normalizeLocalPair } = require('../src/local-position-evidence.cjs');
const { reconcilePosition } = require('../src/position-lifecycle.cjs');

const errors = (ix, Custom) => ({ InstructionError: [ix, { Custom }] });
function input() {
  const scope = {
    genesis: 'G', owner: 'W', id: 'fixture', trader: 'T', perpMarket: 'PERP', hedgeMarket: 'PM',
    yesAccount: 'YES', noAccount: 'NO', cashAccount: 'CASH', collateralMint: 'M',
  };
  const labels = [
    ['partial-depth-rollback', errors(1, 24578)], ['entry-hedge-slippage-rollback', errors(2, 6007)],
    ['paired-entry', null, '1', '2000000', '-1000000', 1000000, 1000000],
    ['exit-hedge-slippage-rollback', errors(2, 6007)], ['exit-perp-price-rollback', errors(1, 24578)],
    ['paired-exit', null, '0', '-2000000', '960398', 2000000, 900000],
  ];
  let lots = '0';
  const rows = labels.map(([label, result, after = lots, yesDelta = '0', cashDelta = '0', input, minOutput], i) => {
    const row = { label, result, input, minOutput, positionBefore: lots, positionAfter: after, yesDelta, noDelta: '0',
      cashDelta, feeLamports: 5000, slot: 82 + i, blockTime: 300, cluster: 'local', genesis: 'G', market: 'PM',
      signature: 'A'.repeat(86) + String(i + 1) };
    lots = after;
    return row;
  });
  return { rows, statuses: rows.map((row) => ({ slot: row.slot, err: row.result })),
    position: { scope, isolated: true, side: 'yes', tradeEndTs: 901 },
    snapshot: { scope, commitment: 'finalized', slot: 87, chainTs: 300, winner: null, lots: '0', yes: '0', no: '0' },
    initialCashRaw: '10000000', cashRaw: '9960398',
  };
}
test('only successful legs enter lifecycle, all attempt fees remain separate', () => {
  const evidence = normalizeLocalPair(input());
  assert.deepEqual(evidence.history.map((e) => [e.kind, e.txIndex]), [['paired-open', null], ['paired-close', null]]);
  assert.equal(evidence.fixture.fees.filter((fee) => !fee.succeeded).length, 4);
  assert.equal(evidence.fixture.fees.reduce((total, fee) => total + fee.feeLamports, 0), 30_000);
  const position = reconcilePosition({ ...evidence, nowTs: 1000 });
  assert.equal(position.state, 'paired-closed');
  assert.equal(position.saleProceedsRaw, '960398');
  assert.deepEqual(position.actions, []);
});

test('reject truncated, untracked, cross-cluster, contradictory and regressed evidence', () => {
  for (const [mutate, reason] of [
    [(x) => x.rows.pop(), /incomplete-fixture/],
    [(x) => x.rows[2].genesis = 'other', /invalid-fixture/],
    [(x) => x.rows[2].signature = x.rows[1].signature, /invalid-fixture/],
    [(x) => x.statuses[2] = null, /missing-or-conflicting/],
    [(x) => x.statuses[5].err = { unexpected: true }, /missing-or-conflicting/],
    [(x) => x.rows[3].cashDelta = '10', /failed-receipt-changed/],
    [(x) => x.rows[4].slot = x.rows[3].slot, /invalid-fixture/],
    [(x) => x.rows[5].minOutput = 999999, /fixture-exit-outside-bounds/],
    [(x) => x.snapshot.slot++, /snapshot-not-at-fixture-exit/],
    [(x) => x.snapshot.yes = '1', /fixture-reconciliation-failed/],
    [(x) => x.cashRaw = '9960399', /fixture-snapshot-mismatch/],
  ]) {
    const source = input();
    mutate(source);
    assert.throws(() => normalizeLocalPair(source), reason);
  }
});

test('CLI refuses missing or ambiguous evidence and recovers original receipts offline', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'hedge-bet-status-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'position.json');
  const cli = () => spawnSync(process.execPath, [join(__dirname, '../scripts/position-status.cjs'), file], { encoding: 'utf8' });
  assert.equal(cli().status, 2);
  const evidence = normalizeLocalPair(input());
  const run = (data) => {
    writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    const output = cli();
    return [output.status, JSON.parse(output.stdout)];
  };
  const [missingCode, missing] = run({ ...evidence, history: evidence.history.slice(1) });
  assert.equal(missingCode, 1);
  assert.equal(missing.reason, 'missing-paired-open');
  assert.match(missing.next, /original entry signature.*Do not submit a replacement/);
  assert.equal(missing.premiumRaw, undefined);
  const [conflictCode, conflict] = run({ ...evidence, history: [...evidence.history, { ...evidence.history[1], cashDelta: '999999' }] });
  assert.equal(conflictCode, 1);
  assert.equal(conflict.reason, 'conflicting-receipt');
  const [ambiguousCode, ambiguous] = run({ ...evidence, history: [evidence.history[0],
    { ...evidence.history[1], slot: evidence.history[0].slot }] });
  assert.equal(ambiguousCode, 1);
  assert.equal(ambiguous.reason, 'ambiguous-chain-order');
  const [goodCode, good] = run({ ...evidence, history: [...evidence.history, evidence.history[0]].reverse() });
  assert.equal(goodCode, 0);
  assert.equal(good.state, 'paired-closed');
  assert.equal(good.pairedReceipts.open.signature, evidence.history[0].signature);
  assert.equal(good.pairedReceipts.close.signature, evidence.history[1].signature);
});
