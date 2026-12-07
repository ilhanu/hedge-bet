import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyAccount, openPaper, closePaper, liquidate, open, settleFunding, effectiveLiquidation, equityPnl, HOUR_MS, START_BALANCE, runTriggers, checkTriggers, catchUp, triggered } from '../app/src/lib/paper.ts';
import { eligible } from '../app/src/lib/plan.ts';

const book = { bids: [{ price: 99, size: 10 }], asks: [{ price: 101, size: 10 }] };
const pos = { side: 'long', size: 1, entry: 101, margin: 20, liquidation: 91, fee: 0.05, hedge: null };

test('paper: open deducts margin + fee, close credits margin + pnl', () => {
  let a = openPaper(emptyAccount(), pos, 1);
  assert.ok(Math.abs(a.balance - (START_BALANCE - 20.05)) < 1e-9);
  assert.equal(open(a).length, 1);
  a = closePaper(a, a.positions[0].id, book, 0, 2);
  assert.equal(open(a).length, 0);
  assert.equal(a.positions[0].exit, 99);
  assert.ok(Math.abs(a.balance - (START_BALANCE - 20.05 + 20 - 2)) < 1e-9);
});

test('paper: refuses when balance is too low; liquidation loses margin', () => {
  assert.throws(() => openPaper({ balance: 10, positions: [] }, pos));
  let a = openPaper(emptyAccount(), pos, 1);
  const before = a.balance;
  a = liquidate(a, 90, 3);
  assert.equal(a.positions[0].liquidated, true);
  assert.equal(a.balance, before);
  assert.equal(open(a).length, 0);
});

test('eligible: needs terms, liquidity, time left and an adverse strike', () => {
  const now = 1_000_000;
  const mk = (address, kind, strike, endIn, poolUsd = 1000, resolved = false) => ({ address, terms: kind ? { kind, strike } : null, endTs: now + endIn, poolUsd, resolved });
  const ms = [
    mk('a', 'above', 95, 7200), mk('b', 'below', 96, 3600), mk('c', 'above', 105, 3600),
    mk('d', 'above', 95, 300), mk('e', 'below', 96, 3600, 10), mk('f', null, 0, 3600), mk('g', 'below', 97, 3600, 1000, true),
  ];
  assert.deepEqual(eligible(ms, 'long', 100, now).map((m) => m.address), ['b', 'a']);
  assert.deepEqual(eligible(ms, 'short', 100, now).map((m) => m.address), ['c']);
  // a small or soon-expiring pool ranks after a deep one with an hour left
  const ranked = eligible([mk('x', 'below', 96, 1200, 2000), mk('y', 'below', 96, 7200, 60), mk('z', 'below', 96, 5400, 900)], 'long', 100, now);
  assert.deepEqual(ranked.map((m) => m.address), ['z', 'x', 'y']);
});

test('paper: hourly funding like Phoenix: longs pay positive rates, shorts receive; moves liquidation and close PnL', () => {
  const t0 = 10 * HOUR_MS + 1000; // mid-hour
  let a = openPaper(emptyAccount(), pos, t0);
  a = openPaper(a, { ...pos, side: 'short', liquidation: 111 }, t0);
  assert.equal(settleFunding(a, 0.0001, 100, t0 + 60_000), a, 'no full hour yet');
  a = settleFunding(a, 0.0001, 100, 12 * HOUR_MS + 5); // two hour boundaries passed
  const [l, s] = a.positions;
  assert.ok(Math.abs(l.funding - 0.02) < 1e-12 && Math.abs(s.funding + 0.02) < 1e-12);
  assert.equal(l.fundingAt, 12 * HOUR_MS);
  assert.equal(settleFunding(a, 0.0001, 100, 12 * HOUR_MS + 999), a, 'same hour settles once');
  assert.ok(Math.abs(effectiveLiquidation(l) - 91.02) < 1e-9);
  assert.ok(Math.abs(equityPnl(l, 101) + 0.02) < 1e-12);
  const closed = closePaper(a, l.id, book, 0, 13 * HOUR_MS);
  assert.ok(Math.abs(closed.positions[0].pnl - (-2 - 0.05 - 0.02)) < 1e-9);
});

test('eligible: prefers a meaningful strike between entry and liquidation, closest to liquidation', () => {
  const now = 1_000_000;
  const mk = (address, kind, strike, endIn) => ({ address, terms: { kind, strike }, endTs: now + endIn, poolUsd: 1000, resolved: false });
  const ms = [mk('near', 'below', 99.5, 7200), mk('mid', 'below', 92, 7200), mk('liqish', 'below', 85, 7200), mk('past', 'below', 70, 7200)];
  assert.deepEqual(eligible(ms, 'long', 100, now, 80).map((m) => m.address), ['liqish', 'mid', 'past', 'near']);
  const ss = [mk('s1', 'above', 100.5, 7200), mk('s2', 'above', 110, 7200), mk('s3', 'above', 118, 7200)];
  assert.deepEqual(eligible(ss, 'short', 100, now, 120).map((m) => m.address), ['s3', 's2', 's1']);
});

test('paper: TP/SL validation and triggers close at the book', () => {
  assert.equal(checkTriggers('long', 100, 90, 110, 95), null);
  assert.match(checkTriggers('long', 100, 90, 99, undefined), /above/);
  assert.match(checkTriggers('long', 100, 90, undefined, 89), /liquidation/);
  assert.match(checkTriggers('short', 100, 110, 101, undefined), /below/);
  let a = openPaper(emptyAccount(), { ...pos, tp: 105, sl: 95 }, 1);
  assert.equal(triggered(a.positions[0], 100), null);
  assert.equal(triggered(a.positions[0], 106), 'tp');
  assert.equal(triggered(a.positions[0], 94), 'sl');
  const r = runTriggers(a, 94, book, 0, 5);
  assert.deepEqual(r.hits.map((h) => h.reason), ['sl']);
  assert.equal(r.account.positions[0].exitReason, 'sl');
  assert.equal(open(r.account).length, 0);
});

test('paper: catch-up replays candles missed while the app was closed', () => {
  const a = openPaper(emptyAccount(), { ...pos, tp: 120 }, 1_000_000); // long 1 @101, liq 91
  const c = (t, l, h) => ({ t, l, h, c: (l + h) / 2 });
  // dipped to 90 (below liquidation 91) while away, then recovered
  const r = catchUp(a, [c(900_000, 80, 85), c(1_200_000, 100, 102), c(1_260_000, 90, 99), c(1_320_000, 98, 103)], 1_100_000, 0);
  assert.equal(r.events[0].reason, 'liquidation');
  assert.equal(r.account.positions[0].liquidated, true);
  assert.equal(r.account.positions[0].closedAt, 1_260_000);
  // take profit hit
  const r2 = catchUp(a, [c(1_200_000, 100, 121)], 1_100_000, 0);
  assert.equal(r2.events[0].reason, 'tp');
  assert.ok(Math.abs(r2.account.balance - (a.balance + 20 + 19)) < 1e-9);
  // nothing happened
  assert.equal(catchUp(a, [c(1_200_000, 99, 103)], 1_100_000, 0).account, a);
});
