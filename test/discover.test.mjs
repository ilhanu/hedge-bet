import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTerms } from '../app/src/lib/discover.ts';
import { hedgeOutcome, outcomePays } from '../app/src/lib/hedge.ts';
import { makePlan } from '../app/src/lib/plan.ts';

test('parseTerms: real devnet/mainnet SOL market names', () => {
  const ok = {
    'SOL > $67 on Dec 7 20:00 UTC': ['above', 67],
    'SOL > $58.5 on Dec 7 08:00 UTC · 24h': ['above', 58.5],
    'Will SOL close above $70 on Dec 8?': ['above', 70],
    'SOL ≥ $52 at 2026-12-17': ['above', 52],
    'SOL below $58': ['below', 58],
    'SOL/USD < 61.5 at Dec 9 12:00 UTC': ['below', 61.5],
    'TW:SOL<=59:2026-12-07T16:00Z': ['below', 59],
    'TW:SOL>=65.21:2026-12-07T16:00Z': ['above', 65.21],
  };
  for (const [name, [kind, strike]] of Object.entries(ok)) assert.deepEqual(parseTerms(name), { kind, strike }, name);
  for (const name of ['SOL -5% by Dec 11 16:00 UTC', 'SOL closes above $300 by Jan 31', 'BTC > $56,000 on Dec 14 20:00 UTC',
    'ABG:SOL:DN:59.5400:1796599171:D', 'Will this market reach 25 traders by close (Dec 8, 18:00 UTC)?', 'SOL above $60 and below $70', 'Wagenn private canary market'])
    assert.equal(parseTerms(name), null, name);
});

test('hedge side and payout for "above" markets', () => {
  assert.equal(hedgeOutcome('long', 62, 58, 'above'), 'no');   // long fears SOL < 58 = NO on "SOL > 58"
  assert.equal(hedgeOutcome('short', 62, 67, 'above'), 'yes'); // short fears SOL > 67 = YES on "SOL > 67"
  assert.equal(hedgeOutcome('long', 62, 67, 'above'), null);
  assert.equal(outcomePays('above', 'no', 58, 57), true);
  assert.equal(outcomePays('above', 'no', 58, 59), false);
  assert.equal(outcomePays('below', 'yes', 58, 57), true);
});

const phx = {
  market: async () => ({ active: true, maxLeverage: 10, takerFee: 0.00035, maintenanceShare: 0.5 }),
  book: async () => ({ bids: [{ price: 61, size: 10 }], asks: [{ price: 61.01, size: 10 }] }),
};
const input = { side: 'short', size: 1, leverage: 3, hedgePct: 50, slippageBps: 100 };
const shortMarket = (address, strike) => ({
  address, terms: { kind: 'above', strike }, poolUsd: 1000, endTs: Date.now() / 1000 + 86400, priceYes: 0.2,
});

test('re-quote must not silently substitute another market for a reviewed short hedge', async () => {
  const p = await makePlan(phx, {}, [shortMarket('replacement', 67)], input, 'reviewed');
  assert.equal(p.market, null);
  assert.match(p.note, /reviewed hedge/);
});

test('suggestion skips pools that cannot fill the requested cover, without replacing an explicit choice', async () => {
  const markets = [shortMarket('broken', 71), shortMarket('thin', 69), shortMarket('viable', 67)];
  const tried = new Set();
  const pm = {
    quoteBuy: (m, outcome, amount) => {
      tried.add(m.address);
      assert.equal(outcome, 'yes');
      if (m.address === 'broken') throw new Error('Unsupported pool');
      return m.address === 'thin' ? Math.min(amount, 1_000_000) : amount * 4;
    },
    minOut: (out, slippage) => Math.floor(out * (1 - slippage / 10_000)),
  };
  const p = await makePlan(phx, pm, markets, input);
  assert.deepEqual([...tried], ['broken', 'thin', 'viable']);
  assert.equal(p.market.address, 'viable');
  assert.equal(p.hedge.outcome, 'yes');
  assert.equal(p.hedge.target, 3);
  assert.equal(p.hedge.premium, 0.75);
  tried.clear();
  const reviewed = await makePlan(phx, pm, markets, input, 'thin');
  assert.deepEqual([...tried], ['thin']);
  assert.equal(reviewed.hedge, null);
  assert.match(reviewed.note, /cannot quote/);
});

test('BTC market terms are isolated from the SOL hedge planner', () => {
  assert.deepEqual(parseTerms('BTC > $105,000 on Dec 9 20:00 UTC', 'BTC'), { kind: 'above', strike: 105000 });
  assert.deepEqual(parseTerms('TW:BTC<=48000:2026-12-09T20:00Z', 'BTC'), { kind: 'below', strike: 48000 });
  assert.equal(parseTerms('BTC > $48,000 at 2026-12-09'), null);
  assert.equal(parseTerms('TW:SOL>=67:2026-12-09T20:00Z', 'BTC'), null);
  assert.equal(parseTerms('BTC above $48,000 by Friday', 'BTC'), null);
});
