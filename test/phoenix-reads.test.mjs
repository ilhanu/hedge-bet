import test from 'node:test';
import assert from 'node:assert/strict';
import { marketRules, paperBook, paperMarket } from '../app/src/lib/phoenix-reads.ts';

const sol = { symbol: 'SOL', takerFee: 0.00035, leverageTiers: [{maxLeverage: 25}], baseLotsDecimals: 2, riskFactors: {maintenance: 50}, marketStatus: 'active' };
test('paper venue uses per-symbol snapshot units and fails closed on bad rules', () => {
  const snapshot = {markets: [sol, {...sol, symbol: 'BTC', baseLotsDecimals: 5, marketStatus: 'paused'}]};
  assert.deepEqual(marketRules(snapshot, 'SOL'), {takerFee: 0.00035, maxLeverage: 25, lotSize: 0.01, maintenanceShare: 0.5, active: true});
  assert.equal(marketRules(snapshot, 'BTC').active, false);
  assert.throws(() => marketRules({markets: [sol]}, 'BTC'));
  assert.throws(() => marketRules({markets: [{...sol, takerFee: null}]}, 'SOL'));
});
test('failed snapshots retry, concurrent reads share data, wrong-symbol books are rejected', async t => {
  const get = t.mock.method(globalThis, 'fetch', async () => Response.json({markets:[sol,{...sol,symbol:'BTC'}]}));
  get.mock.mockImplementationOnce(async () => new Response(null, {status:503}));
  await assert.rejects(paperMarket('SOL'), /503/);
  await Promise.all([paperMarket('SOL'), paperMarket('BTC')]);
  assert.equal(get.mock.callCount(), 2);
  get.mock.mockImplementation(async () => Response.json({symbol:'SOL', bids:[[60,2]], asks:[[61,3]]}));
  assert.deepEqual(await paperBook('SOL'), {bids:[{price:60,size:2}], asks:[{price:61,size:3}]});
  await assert.rejects(paperBook('BTC'), /Unexpected/);
});
