import test from 'node:test';
import assert from 'node:assert/strict';
import { orderLimit, planFromBook } from '../app/src/lib/plan.ts';
import { sizeFromUsd } from '../app/src/lib/hedge.ts';

const rules = { lotSize: 0.25, takerFee: 0.001, maxLeverage: 10, maintenanceShare: 0.5, active: true };
const book = { asks: [{ price: 101, size: 20 }], bids: [{ price: 99, size: 20 }] };
const input = { side: 'long', leverage: 5, hedgePct: 50, slippageBps: 100, size: 1 };
const budget = { reference: 100, ceilingUsd: 3000, margin: 1000, usdc: 1000 };
const thin = { address: 'thin', endTs: Date.now() / 1000 + 50000, poolUsd: 50, priceYes: 0.2, terms: { kind: 'below', strike: 95 } };
const deep = { ...thin, address: 'deep', poolUsd: 1000 };
const pm = { quoteBuy: (_m, _o, x) => Math.floor(x / 10), minOut: (x, bps) => Math.floor(x * (1 - bps / 10_000)) };

test('selected hedge liquidity limits Max and refuses the next lot without selecting a new pool', () => {
  const max = orderLimit(rules, book, pm, [thin, deep], input, budget, thin.address);
  assert.deepEqual(max, { usd: 150, size: 1.5, reason: 'market', market: thin });
  assert.equal(sizeFromUsd(max.usd, budget.reference, rules.lotSize), max.size);
  assert.equal(planFromBook(rules, book, pm, [thin, deep], { ...input, size: max.size }, thin.address).market.address, thin.address);
  assert.equal(planFromBook(rules, book, pm, [thin, deep], { ...input, size: max.size + rules.lotSize }, thin.address).hedge, null);
});

test('wallet balance caps the premium, not the notional, and Off ignores hedge funds', () => {
  const max = orderLimit(rules, book, pm, [thin], input, { ...budget, usdc: 30 }, thin.address);
  assert.equal(max.usd, 100);
  assert.equal(max.reason, 'usdc');
  const off = orderLimit(rules, book, pm, [thin], { ...input, hedgePct: 0 }, { ...budget, usdc: 0, margin: 101 });
  assert.deepEqual(off, { usd: 475, size: 4.75, reason: 'margin', market: null });
  const capped = orderLimit(rules, book, pm, [thin], { ...input, hedgePct: 0 }, budget);
  assert.equal(capped.usd, 2000);
  assert.equal(capped.reason, 'book');
});

test('BTC Max respects lot rounding and requires an eligible hedge when cover is enabled', () => {
  const btc = { ...rules, lotSize: 0.0001, takerFee: 0.00035 };
  const btcBook = { asks: [{ price: 47709, size: 1 }], bids: [{ price: 47708, size: 1 }] };
  const bounds = { reference: 47708.5, ceilingUsd: 500, margin: 64, usdc: null };
  const btcInput = { ...input, leverage: 8, hedgePct: 0 };
  const max = orderLimit(btc, btcBook, pm, [], btcInput, bounds);
  assert.equal(max.size, 0.0104);
  assert.equal(max.usd, 496.17);
  assert.equal(sizeFromUsd(max.usd, bounds.reference, btc.lotSize), max.size);
  assert.equal(orderLimit(btc, btcBook, pm, [], { ...btcInput, hedgePct: 75 }, bounds).usd, 0);
});
