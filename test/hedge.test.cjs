'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { paperFill, planHedge, scenario } = require('../src/hedge.cjs');
const { readPhoenixPaper } = require('../src/venues.cjs');

const market = { symbol: 'SOL', marketStatus: 'active', baseLotsDecimals: 2, takerFee: 0.001,
  marketPubkey: '71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2' };
const book = { symbol: 'SOL', slot: 1, asks: [[100, 1], [110, 3]], bids: [[99, 1], [98, 3]] };
const event = { symbol: 'SOL', rule: 'below', strikeUsd: 90, observationTs: 2_000, priceSource: 'SOL/USD demo reference' };
const clock = () => 1_000;
const perp = paperFill({ market, book, side: 'long', quantityBase: 2 });
const record = { address: 'demo', event };
const pm = { read: async () => ({ endTs: 1_990, open: true, quote: () => ({ out: 20_000_000, fee: 100_000 }) }) };
const input = { perp, event, premiumMicro: 5_000_000, catalog: [record], pm, clock };

test('walks Phoenix asks for long and bids for short; records only a paper fill', () => {
  assert.equal(perp.entryPriceUsd, 105);
  assert.equal(perp.mode, 'paper');
  assert.equal(perp.entryFeeUsd, 0.21);
  assert.equal(paperFill({ market, book, side: 'short', quantityBase: 2 }).entryPriceUsd, 98.5);
  assert.throws(() => paperFill({ market, book, side: 'long', quantityBase: 0.001 }), /whole number/);
  assert.throws(() => paperFill({ market, book, side: 'long', quantityBase: 5 }), /Insufficient/);
  assert.throws(() => paperFill({ market: { ...market, marketStatus: 'paused' }, book, side: 'long', quantityBase: 1 }), /active/);
});

test('Phoenix adapter reads public market and book with no write path', async () => {
  const seen = [];
  const position = await readPhoenixPaper({ symbol: 'SOL', side: 'long', quantityBase: 2 }, async (url, opts) => {
    seen.push(new URL(url).pathname);
    assert.equal(opts.method, undefined);
    return { ok: true, json: async () => url.includes('/orderbook/') ? book : market };
  });
  assert.equal(position.entryPriceUsd, 105);
  assert.deepEqual(seen, ['/v1/view/exchange/market/SOL', '/v1/view/orderbook/SOL']);
});

test('plans a YES buy with raw input, fee included once, bounded min output and expiry', async () => {
  const plan = await planHedge(input);
  assert.equal(plan.status, 'ready');
  assert.equal(plan.hedge.direction, 'usdcToYes');
  assert.equal(plan.hedge.minOutputMicro, 19_800_000);
  assert.equal(plan.hedge.expectedWinNetMicro, 15_000_000);
  assert.equal(plan.hedge.validUntilTs, 1_010);
  assert.equal(plan.hedge.cluster, 'devnet');
  const result = scenario(plan, { perpExitPriceUsd: 80, settlementPriceUsd: 85, fundingCostUsd: 1 });
  assert.equal(result.hedgeNetMusdc, 15);
  assert.equal(result.hedgeAtMinOutputMusdc, 14.8);
  assert.ok(Math.abs(result.paperPerpPnlUsd + 51.37) < 1e-8);
  assert.equal(scenario(plan, { perpExitPriceUsd: 80, settlementPriceUsd: 90 }).hedgeNetMusdc, -5);
});

test('short buys NO on a below-strike market; equality is NO', async () => {
  const short = paperFill({ market, book, side: 'short', quantityBase: 2 });
  const high = { ...event, strikeUsd: 110 };
  const plan = await planHedge({ ...input, perp: short, event: high, catalog: [{ ...record, event: high }] });
  assert.equal(plan.hedge.direction, 'usdcToNo');
  assert.equal(scenario(plan, { perpExitPriceUsd: 111, settlementPriceUsd: 110 }).wins, true);
});

test('no exact match: do not read a random market or create one', async () => {
  const missing = await planHedge({ ...input, event: { ...event, priceSource: 'A different source' },
    pm: { read: async () => assert.fail('must not fetch') } });
  assert.equal(missing.status, 'needs-market');
});

test('rejects closed, late-closing, expiring, and uneconomic markets', async () => {
  const ok = { endTs: 1_990, open: true, quote: () => ({ out: 20_000_000, fee: 100_000 }) };
  for (const snapshot of [null, { ...ok, open: false }, { ...ok, endTs: 1_030 }, { ...ok, endTs: 2_001 },
    { ...ok, quote: () => ({ out: 5_010_000, fee: 100_000 }) }, { ...ok, quote: () => null }]) {
    const plan = await planHedge({ ...input, pm: { read: async () => snapshot } });
    assert.equal(plan.status, 'no-usable-quote');
  }
});

test('picks the strongest fresh minimum fill, not list order', async () => {
  const plan = await planHedge({ ...input, catalog: [{ ...record, address: 'first' }, { ...record, address: 'better' }],
    pm: { read: async ({ address }) => ({ endTs: 1_950, open: true,
      quote: () => ({ out: address === 'better' ? 22_000_000 : 18_000_000, fee: 100_000 }) }) } });
  assert.equal(plan.hedge.marketAddress, 'better');
});

test('rejects wrong-side strikes, inputs in wrong units, and stale quotes', async () => {
  await assert.rejects(planHedge({ ...input, event: { ...event, strikeUsd: 110 } }), /adverse side/);
  await assert.rejects(planHedge({ ...input, premiumMicro: 0.5 }), /raw mUSDC/);
  await assert.rejects(planHedge({ ...input, slippageBps: 501 }), /Slippage/);
  const times = [1_000, 1_000, 1_011];
  assert.equal((await planHedge({ ...input, clock: () => times.shift() })).status, 'no-usable-quote');
});
