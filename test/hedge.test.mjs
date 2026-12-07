import test from 'node:test';
import assert from 'node:assert/strict';
import { sizeFromUsd, walkBook, hedgeOutcome, coverageTarget, solveAmountIn, liquidationEstimate, payoff } from '../app/src/lib/hedge.ts';

const book = { bids: [{ price: 99, size: 1 }, { price: 98, size: 2 }], asks: [{ price: 101, size: 1 }, { price: 102, size: 2 }] };

test('walkBook fills across levels and applies slippage to the worst price', () => {
  const f = walkBook(book, 'long', 2, 0.001, 100);
  assert.equal(f.avgPrice, 101.5); assert.equal(f.worstPrice, 102);
  assert.ok(Math.abs(f.priceLimit - 103.02) < 1e-9);
  assert.ok(Math.abs(f.fee - 0.203) < 1e-9);
  const s = walkBook(book, 'short', 1, 0, 100);
  assert.equal(s.avgPrice, 99); assert.ok(Math.abs(s.priceLimit - 98.01) < 1e-9);
});

test('walkBook refuses partial fills', () => { assert.equal(walkBook(book, 'long', 3.5, 0, 0), null); });

test('hedge side follows the strike', () => {
  assert.equal(hedgeOutcome('long', 100, 95), 'yes');
  assert.equal(hedgeOutcome('long', 100, 105), null);
  assert.equal(hedgeOutcome('short', 100, 105), 'no');
  assert.equal(hedgeOutcome('short', 100, 95), null);
});

test('coverage target = pct of loss at strike', () => {
  assert.equal(coverageTarget(2, 100, 95, 50), 5);
  assert.equal(coverageTarget(2, 100, 95, 150), 10);
});

test('solveAmountIn finds the smallest sufficient input', () => {
  const q = (x) => Math.floor(x * 3.7);
  const a = solveAmountIn(q, 1000, 10_000);
  assert.ok(q(a) >= 1000 && q(a - 1) < 1000);
  assert.equal(solveAmountIn(q, 1e9, 10_000), null);
});

test('liquidation estimate', () => {
  assert.ok(Math.abs(liquidationEstimate('long', 100, 5) - 90) < 1e-9);
  assert.ok(Math.abs(liquidationEstimate('short', 100, 5) - 110) < 1e-9);
});

test('payoff: hedge pays below strike for a long', () => {
  const plan = { perp: { side: 'long', size: 1, avgPrice: 100, worstPrice: 100, priceLimit: 101, notional: 100, fee: 0, leverage: 5, margin: 20, liquidation: 90 },
    hedge: { outcome: 'yes', kind: 'below', strike: 95, endTs: 0, premium: 1, tokens: 5, minTokens: 5, target: 5 } };
  const p = payoff(plan);
  assert.equal(p.hedged(94), -6 + 5 - 1);
  assert.equal(p.hedged(110), 10 - 1);
  assert.equal(p.perpOnly(80), -20);
});

test('USD sizing supports BTC lots without rounding to SOL cents', () => {
  assert.equal(sizeFromUsd(100, 48_000, 0.0001), 0.002);
  assert.equal(sizeFromUsd(100, 48_000, 0.00001), 0.00208);
  assert.equal(sizeFromUsd(2, 48_000, 0.0001), 0);
  assert.equal(sizeFromUsd(Infinity, 48_000, 0.0001), 0);
});
