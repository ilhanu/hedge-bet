'use strict';
const assert = require('node:assert/strict');
const { PublicKey } = require('@solana/web3.js');
const PHOENIX = new PublicKey('EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih');

// Phoenix stores active positions in arena accounts, not necessarily in Trader.
function decodeLocalPosition(r, { orderbookKey, traderKey, indices, buffers, actor, read }) {
  const phoenixData = (key) => {
    const account = read(key);
    assert.ok(account?.owner.equals(PHOENIX), `unexpected Phoenix account: ${key}`);
    return account.data;
  };
  const header = r.decodeOrderbookHeader(phoenixData(orderbookKey));
  assert.equal(header.assetSymbol, 'SOL');
  const trader = r.decodeTrader(phoenixData(traderKey));
  assert.equal(trader.authority, actor.pubkey);
  assert.equal(trader.key, actor.traderAccount);
  const index = r.decodeGlobalTraderIndex(indices.map(phoenixData)).entries.find((entry) => entry.trader === actor.traderAccount);
  if (!index) {
    return trader.positions.entries.find(({ key }) => key === BigInt(header.assetId))?.value.baseLotPosition ?? 0n;
  }
  const entry = r.decodeActiveTraderBuffer(buffers.map(phoenixData)).entries.find(
    ({ id }) => id.traderId === index.nodeIndex && id.assetId === header.assetId,
  );
  if (!entry) return 0n;
  assert.equal(entry.value.kind, 'position');
  return entry.value.value.position.baseLotPosition;
}

module.exports = { decodeLocalPosition };
