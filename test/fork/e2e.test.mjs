// End-to-end on a Surfpool mainnet fork: real Phoenix + pm-AMM programs and state, fake money.
// Run: npm run test:fork   (spawns test/fork/surfpool.sh; needs surfpool on PATH)
//      FORK_URL=http://127.0.0.1:18899 npm run test:fork   (reuse a fork you started yourself)
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSigner } from '@solana/kit';
import { decodeTrader } from '@ellipsis-labs/rise';
import { walkBook, coverageTarget, solveAmountIn, liquidationEstimate } from '../../app/src/lib/hedge.ts';
import { fund, createMarket, onboard, send, pm, phx, rpc, cheat, usdcBalance, refreshPhoenix, startFork, J } from './harness.mjs';

let stopFork = () => {};
before(async () => { if (!process.env.FORK_URL) stopFork = await startFork(); });
after(() => stopFork());

const SIZE = 5;          // SOL
const LEVERAGE = 5;
const HEDGE_PCT = 50;
const SLIPPAGE_BPS = 100;

async function child(owner, index) {
  const addr = await phx.client.pda.getTraderAddress({ authority: owner, traderPdaIndex: 0, subaccountIndex: index });
  const info = await rpc.getAccountInfo(addr, { encoding: 'base64' }).send();
  if (!info.value) return null;
  const t = decodeTrader(Buffer.from(info.value.data[0], 'base64'));
  const entries = Array.isArray(t.positions) ? t.positions : (t.positions?.entries ?? []);
  const lots = entries.reduce((s, e) => s + Number((e.position ?? e.value ?? e)?.baseLotPosition ?? 0), 0);
  return { size: lots / 100, raw: t };
}
const tokens = async (owner, m) => (await pm.balances(owner, [m]))[m.address];

let op, trader, market, plan;

test('setup: fork market + Phoenix onboarding + deposit', async () => {
  op = await generateKeyPairSigner(); trader = await generateKeyPairSigner();
  await fund(op, 5000); await fund(trader, 1000);
  const book = await phx.book();
  const mid = (book.bids[0].price + book.asks[0].price) / 2;
  ({ market } = await createMarket(op, Math.round(mid * 0.97 * 100) / 100, 6, 2000, 2500));
  assert.ok(market.priceYes > 0.2 && market.priceYes < 0.3);
  const r1 = await onboard(trader); assert.ok(r1.ok, J(r1));
  const r2 = await send(await phx.buildDeposit(trader.address, 300), trader); assert.ok(r2.ok, J(r2));
  assert.equal(await usdcBalance(trader.address), 700);
});

async function planOpen(side = 'long') {
  await refreshPhoenix();
  const mk = await phx.market();
  const book = await phx.book();
  const fill = walkBook(book, side, SIZE, mk.takerFee, SLIPPAGE_BPS);
  const strike = Number(market.name.split('$')[1]);
  const target = coverageTarget(SIZE, fill.avgPrice, strike, HEDGE_PCT);
  const amountIn = solveAmountIn((x) => pm.quoteBuy(market, 'yes', x), Math.ceil(target * 1e6), 500e6);
  const out = pm.quoteBuy(market, 'yes', amountIn);
  return { fill, margin: Math.ceil((fill.notional / LEVERAGE) * 100) / 100, amountIn, out, minOut: pm.minOut(out, SLIPPAGE_BPS), target, liq: liquidationEstimate(side, fill.avgPrice, LEVERAGE) };
}

test('open: perp IOC + hedge swap land atomically in one transaction', async () => {
  plan = await planOpen();
  const ixs = [
    ...(await phx.buildOpen({ owner: trader.address, child: 1, isNew: true, side: 'long', size: SIZE, priceLimit: plan.fill.priceLimit, margin: plan.margin })),
    ...(await pm.buildSwap(trader.address, market, 'usdcToYes', plan.amountIn, plan.minOut)),
  ];
  const r = await send(ixs, trader);
  console.log('open', J({ ...r, logs: r.logs?.slice(-12), plan: { avg: plan.fill.avgPrice, margin: plan.margin, premium: plan.amountIn / 1e6, tokens: plan.out / 1e6 } }));
  assert.ok(r.ok, J(r));
  assert.ok(r.bytes <= 1232);
  assert.equal((await child(trader.address, 1)).size, SIZE);
  const t = await phx.trader(trader.address);
  const c1 = t.children.find((c) => c.index === 1);
  assert.equal(c1.size, SIZE);
  assert.ok(Math.abs(c1.entry - plan.fill.avgPrice) / plan.fill.avgPrice < 0.01, 'entry ' + c1.entry);
  assert.ok((await tokens(trader.address, market)).yes >= plan.minOut);
});

test('rollback: impossible hedge minOutput reverts the perp too', async () => {
  const before = await tokens(trader.address, market);
  const p = await planOpen();
  const ixs = [
    ...(await phx.buildOpen({ owner: trader.address, child: 2, isNew: true, side: 'long', size: SIZE, priceLimit: p.fill.priceLimit, margin: p.margin })),
    ...(await pm.buildSwap(trader.address, market, 'usdcToYes', p.amountIn, p.out * 2)),
  ];
  const r = await send(ixs, trader);
  assert.equal(r.ok, false);
  assert.equal(await child(trader.address, 2), null, 'child 2 must not exist');
  assert.deepEqual(await tokens(trader.address, market), before);
});

test('rollback: perp that cannot fill completely reverts the hedge too', async () => {
  const before = await tokens(trader.address, market);
  const usdc = await usdcBalance(trader.address);
  const p = await planOpen();
  const book = await phx.book();
  const ixs = [
    ...(await phx.buildOpen({ owner: trader.address, child: 2, isNew: true, side: 'long', size: SIZE, priceLimit: book.asks[0].price * 0.9, margin: p.margin })),
    ...(await pm.buildSwap(trader.address, market, 'usdcToYes', p.amountIn, p.minOut)),
  ];
  const r = await send(ixs, trader);
  assert.equal(r.ok, false);
  assert.equal(await child(trader.address, 2), null);
  assert.deepEqual(await tokens(trader.address, market), before);
  assert.equal(await usdcBalance(trader.address), usdc);
});

test('close: reduce-only IOC + sell hedge back in one transaction', async () => {
  await refreshPhoenix();
  const t = await tokens(trader.address, market);
  const book = await phx.book();
  const exit = walkBook(book, 'short', SIZE, 0, SLIPPAGE_BPS);
  const out = pm.quoteSell(market, 'yes', t.yes);
  const ixs = [
    ...(await phx.buildClose({ owner: trader.address, child: 1, positionSide: 'long', size: SIZE, priceLimit: exit.priceLimit })),
    ...(await pm.buildSwap(trader.address, market, 'yesToUsdc', t.yes, pm.minOut(out, SLIPPAGE_BPS))),
  ];
  const r = await send(ixs, trader);
  console.log('close', J(r));
  assert.ok(r.ok, J(r));
  assert.equal((await child(trader.address, 1)).size, 0);
  assert.equal((await tokens(trader.address, market)).yes, 0);
});

test('reopen the same child, close perp only, and claim the retained hedge at expiry', async () => {
  const p = await planOpen();
  const ixs = [
    ...(await phx.buildOpen({ owner: trader.address, child: 1, isNew: false, side: 'long', size: SIZE, priceLimit: p.fill.priceLimit, margin: p.margin })),
    ...(await pm.buildSwap(trader.address, market, 'usdcToYes', p.amountIn, p.minOut)),
  ];
  const r = await send(ixs, trader);
  assert.ok(r.ok, J(r));
  const yes = (await tokens(trader.address, market)).yes;
  const exit = walkBook(await phx.book(), 'short', SIZE, 0, SLIPPAGE_BPS);
  const closed = await send(await phx.buildClose({ owner: trader.address, child: 1, positionSide: 'long', size: SIZE, priceLimit: exit.priceLimit }), trader);
  assert.ok(closed.ok, J(closed));
  assert.equal((await child(trader.address, 1)).size, 0);
  assert.equal((await tokens(trader.address, market)).yes, yes);
  await cheat('surfnet_timeTravel', [{ absoluteTimestamp: (market.endTs + 60) * 1000 }]);
  const res = await send([(await import('../../app/src/lib/pmamm.ts')).toKit(await pm.client.ix.resolveMarket({ signer: new (await import('@solana/web3.js')).default.PublicKey(op.address), market: new (await import('@solana/web3.js')).default.PublicKey(market.address), side: 'yes' }))], op);
  assert.ok(res.ok, J(res));
  const [m2] = await pm.fetchMarkets([market.address]);
  const usdc = await usdcBalance(trader.address);
  const c = await send(await pm.buildClaim(trader.address, m2, yes), trader);
  assert.ok(c.ok, J(c));
  assert.ok(Math.abs(await usdcBalance(trader.address) - usdc - yes / 1e6) < 0.01);
});
