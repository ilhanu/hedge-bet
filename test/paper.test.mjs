import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyAccount, openPaper, closePaper, liquidate, open, START_BALANCE } from '../app/src/lib/paper.ts';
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
