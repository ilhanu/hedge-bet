'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { reconcilePosition } = require('../src/position-lifecycle.cjs');

const scope = {
  genesis: 'local-genesis', owner: 'wallet', id: 'SOL-15m-1', trader: 'dedicated-trader',
  perpMarket: 'SOL', hedgeMarket: 'reviewed-market', yesAccount: 'yes-tokens',
  noAccount: 'no-tokens', cashAccount: 'cash-account', collateralMint: 'test-usdc',
};
const pos = { scope, side: 'yes', tradeEndTs: 1800, isolated: true };
const b = (lots, yes, no = 0) => ({ lots: String(lots), yes: String(yes), no: String(no) });
const flat = b(0, 0), opened = b(10, 1_953_913), reduced = b(4, 1_953_913), hedgeOnly = b(0, 1_953_913);
const e = (kind, slot, chainTs, before, after, extras) => ({
  kind, scope, slot, chainTs, before, after, commitment: 'finalized', ok: true,
  signature: 'sig-' + kind + '-' + slot, txIndex: 0, ix: 1, cashDelta: '0', ...extras,
});
const start = e('paired-open', 100, 1770, flat, opened, { cashDelta: '-1000000' });
const liquidation = e('liquidation', 101, 1780, opened, reduced);
const settle = e('resolution', 118, 1840, reduced, reduced, { winner: 'yes' });
const redeemed = e('claim', 120, 1850, reduced, b(4, 0), { cashDelta: '1953913' });
const input = (history, balance, { time = 1799, winner = null, snapshot, position = pos } = {}) => ({
  position, history, nowTs: time, snapshot: {
    scope, slot: 130, chainTs: time, commitment: 'finalized', historyComplete: true, winner, ...balance, ...snapshot,
  },
});
const run = (...args) => reconcilePosition(input(...args));
const reject = (args, reason) => assert.deepEqual(run(...args), {
  state: 'reconciliation-required', reason, actions: [],
});

test('partial liquidation replays once and leaves the full hedge separate, including after reconnect', () => {
  const view = run([liquidation, start, structuredClone(liquidation)], reduced);
  assert.deepEqual(view, run([start, liquidation], reduced));
  assert.equal(view.state, 'open');
  assert.equal(view.liquidatedLots, '6');
  assert.equal(view.remainingLots, '4');
  assert.equal(view.heldOutcomeRaw, '1953913');
  assert.equal(view.saleProceedsRaw, '0');
  assert.equal(view.claimedRaw, '0');
  assert.deepEqual(view.actions, []);
  assert.ok(view.notices.includes('liquidation-did-not-sell-hedge'));
});

test('only proven liquidations contribute to liquidation totals; a short cannot reverse', () => {
  const position = { ...pos, side: 'no' };
  const entry = e('paired-open', 100, 1770, flat, b(-10, 0, 9), { cashDelta: '-3' });
  const direct = e('external-perp', 101, 1780, b(-10, 0, 9), b(-3, 0, 9));
  const view = run([entry, direct], direct.after, { position });
  assert.equal(view.remainingLots, '-3');
  assert.equal(view.liquidatedLots, '0');
  reject([[entry, { ...direct, after: b(3, 0, 9) }], b(3, 0, 9), { position }], 'unattributed-exposure-change');
});

test('expiry is exclusive even with a lagging snapshot; a perp remains open without a payout', () => {
  assert.equal(run([start], opened).hedge, 'tradeable');
  const view = run([start], opened, { time: 1800, snapshot: { chainTs: 1799 } });
  assert.equal(view.hedge, 'awaiting-resolution');
  assert.equal(view.perp, 'open');
  assert.equal(view.claimableRaw, '0');
  assert.equal(view.claimedRaw, '0');
  assert.ok(view.notices.includes('perp-does-not-expire'));
  const close = e('paired-close', 108, 1800, opened, flat, { cashDelta: '960397' });
  reject([[start, close], flat, { time: 1800 }], 'invalid-paired-close');
  assert.equal(run([start, { ...close, chainTs: 1799 }], flat, { time: 1800 }).state, 'paired-closed');
});

test('full liquidation can leave a tradeable hedge; explicit emergency exit after cutoff stays pending', () => {
  const full = e('liquidation', 101, 1780, opened, hedgeOnly);
  assert.equal(run([start, full], hedgeOnly).state, 'hedge-only');
  const exit = e('emergency-perp-exit', 110, 1810, reduced, hedgeOnly);
  const view = run([start, liquidation, exit], hedgeOnly, { time: 1820 });
  assert.equal(view.perp, 'flat');
  assert.equal(view.state, 'awaiting-resolution');
  assert.equal(view.saleProceedsRaw, '0');
});

test('late resolution separates pending, claimable and finalized payout; a losing hedge never pays', () => {
  assert.equal(run([start, liquidation], reduced, { time: 1839 }).state, 'awaiting-resolution');
  const pending = run([settle, start, liquidation], reduced, { time: 1840, winner: 'yes' });
  assert.equal(pending.state, 'claimable');
  assert.equal(pending.claimableRaw, '1953913');
  assert.equal(pending.claimedRaw, '0');
  const view = run([redeemed, settle, start, redeemed, liquidation], redeemed.after, { time: 1850, winner: 'yes' });
  assert.equal(view.state, 'unhedged-perp');
  assert.equal(view.claimableRaw, '0');
  assert.equal(view.claimedRaw, '1953913');
  assert.equal(view.saleProceedsRaw, '0');
  const lost = run([start, liquidation, { ...settle, winner: 'no' }], reduced, { time: 1850, winner: 'no' });
  assert.equal(lost.hedge, 'lost');
  assert.equal(lost.claimableRaw, '0');
  assert.equal(lost.claimedRaw, '0');
});

test('claim rejects partial burns, shared holdings, payout mismatches and token disappearance', () => {
  const opts = { time: 1850, winner: 'yes' };
  reject([[start, liquidation, settle, { ...redeemed, after: b(4, 1) }], b(4, 1), opts], 'invalid-claim-deltas');
  reject([[start, liquidation, settle, { ...redeemed, cashDelta: '1953912' }], redeemed.after, opts], 'invalid-claim-deltas');
  reject([[start, liquidation, settle, { ...redeemed, kind: 'external-hedge' }], redeemed.after, opts], 'unattributed-hedge-change');
  reject([[start, liquidation, settle, redeemed], redeemed.after, { ...opts, position: { ...pos, isolated: false } }], 'shared-position-accounts');
  reject([[start, { ...liquidation, after: b(4, 1_953_913, 1) }], reduced], 'unexpected-outcome-balance');
});

test('wrong scope, nonfinalized/failed receipts, gaps, ambiguous order and conflicts fence status', () => {
  reject([[start, { ...liquidation, slot: 102 }, liquidation], reduced], 'conflicting-receipt');
  reject([[start, liquidation, { ...liquidation, after: b(5, 1_953_913) }], reduced], 'conflicting-receipt');
  reject([[start, { ...liquidation, commitment: 'confirmed' }], reduced], 'invalid-finalized-event');
  reject([[start, { ...liquidation, ok: false }], reduced], 'invalid-finalized-event');
  reject([[start, { ...liquidation, scope: { ...scope, genesis: 'other' } }], reduced], 'invalid-finalized-event');
  reject([[start, { ...liquidation, slot: 99 }], reduced], 'missing-paired-open');
  reject([[start, liquidation], reduced, { snapshot: { historyComplete: false } }], 'incomplete-history');
  reject([[start], reduced], 'snapshot-ledger-mismatch');
  reject([[start, { ...liquidation, slot: 100, chainTs: start.chainTs, ix: 2 }], reduced], 'ambiguous-chain-order');
  reject([[start, { ...liquidation, slot: 100, chainTs: start.chainTs, ix: 2, signature: start.signature }], reduced], 'ambiguous-transaction-attribution');
  assert.equal(run([{ ...liquidation, slot: 100, chainTs: start.chainTs, txIndex: 1 }, start], reduced).remainingLots, '4');
});

test('rejects unsafe values and accounts for u64 token amounts exactly', () => {
  const huge = '18446744073709551615';
  assert.equal(run([{ ...start, after: b(10, huge) }], b(10, huge)).heldOutcomeRaw, huge);
  reject([[{ ...start, after: b(10, '18446744073709551616') }], opened], 'invalid-raw-amount');
  reject([[{ ...start, cashDelta: -1000000 }], opened], 'invalid-raw-amount');
  reject([[start, { ...liquidation, before: b(9, 1953913) }], reduced], 'history-discontinuity');
  reject([[start, liquidation, { ...settle, chainTs: 1799 }], reduced, { time: 1800, winner: 'yes' }], 'invalid-resolution');
});

test('offline CLI explains a delayed claim and refuses incomplete evidence', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'position-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'position.json');
  const data = input([start, liquidation], reduced, { time: 1800 });
  const status = () => {
    writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    const result = spawnSync(process.execPath, [join(__dirname, '../scripts/position-status.cjs'), file], { encoding: 'utf8' });
    return { exit: result.status, ...JSON.parse(result.stdout) };
  };
  const delayed = status();
  assert.equal(delayed.exit, 0);
  assert.equal(delayed.state, 'awaiting-resolution');
  assert.match(delayed.next, /no payout is booked/i);
  data.snapshot.historyComplete = false;
  const refused = status();
  assert.equal(refused.exit, 1);
  assert.equal(refused.reason, 'incomplete-history');
  assert.match(refused.next, /Backfill finalized history/);
});
