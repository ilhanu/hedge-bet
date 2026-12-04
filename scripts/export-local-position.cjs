'use strict';
// Read only, fixed loopback endpoint. No wallet access or transaction creation.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { Connection, PublicKey } = require('@solana/web3.js');
const { unpackAccount, getAssociatedTokenAddressSync, unpackMint } = require('@solana/spl-token');
const { BorshAccountsCoder, convertIdlToCamelCase } = require('@anchor-lang/core');
const { deriveMarketPda, decodeName } = require('@pm-amm/sdk');
const { normalizeLocalPair } = require('../src/local-position-evidence.cjs');
const { decodeLocalPosition } = require('./local-position-reader.cjs');
const fixture = require('@ellipsis-labs/rise/test-fixtures/default-localnet.json');
const pk = (value) => new PublicKey(value);
const pm = pk('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y');
const commitment = 'finalized';

async function main() {
  const [file, marketArg, genesisArg, durationArg = '900', ...extra] = process.argv.slice(2);
  assert.ok(file && marketArg && genesisArg && !extra.length,
    'usage: export-local-position.cjs <trusted-paired-evidence.jsonl> <market> <genesis> [archived-local-duration-seconds]');
  assert.match(durationArg, /^[0-9]{3}$/);
  const duration = Number(durationArg);
  assert.ok(duration >= 895 && duration <= 905, 'unexpected local fixture duration');
  const marketKey = pk(marketArg);
  // Genesis comes from an independently trusted capture, not the receipt rows.
  assert.equal(pk(genesisArg).toBase58(), genesisArg);
  const rows = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 6, 'incomplete fixture journal');
  const endSlot = rows.at(-1)?.slot;
  assert.ok(Number.isSafeInteger(endSlot) && endSlot >= 0);
  const c = new Connection('http://127.0.0.1:19799', {
    commitment, disableRetryOnRateLimit: true,
    fetch: (url, opts) => fetch(url, { ...opts, signal: AbortSignal.timeout(5_000) }),
  });
  assert.equal(await c.getGenesisHash(), genesisArg, 'unexpected local genesis');
  const actor = fixture.actors.find((x) => x.name === 'taker0');
  const owner = pk(actor.pubkey);
  const traderKey = pk(actor.traderAccount);
  const orderbookKey = pk(fixture.markets.find((x) => x.symbol === 'SOL').orderbook);
  const collateral = pk(fixture.signers.find((x) => x.name === 'fakeUsdcMint').pubkey);
  const indices = fixture.addresses.globalTraderIndex.map(pk);
  const buffers = fixture.addresses.activeTraderBuffer.map(pk);
  const coder = new BorshAccountsCoder(convertIdlToCamelCase(require('@pm-amm/sdk/idl/pm_amm.json')));
  const verifyMarket = (info) => {
    assert.ok(info && !info.executable && info.data.length === 443 && info.owner.equals(pm), 'invalid fixture market account');
    const m = coder.decode('market', info.data);
    assert.ok(deriveMarketPda(pm, BigInt(m.marketId.toString())).equals(marketKey));
    assert.ok(m.collateralMint.equals(collateral) && m.group.equals(PublicKey.default));
    assert.equal(decodeName(m.name), 'SOL downside | local integration fixture');
    assert.equal(m.endTs.toNumber() - m.startTs.toNumber(), duration);
    assert.ok(!m.resolved && m.winningSide === 0);
    return m;
  };
  const preliminary = await c.getAccountInfoAndContext(marketKey, { commitment, minContextSlot: endSlot });
  assert.equal(preliminary.context.slot, endSlot, 'snapshot not rooted at fixture exit');
  const market = verifyMarket(preliminary.value);
  const cash = getAssociatedTokenAddressSync(collateral, owner);
  const yes = getAssociatedTokenAddressSync(market.yesMint, owner);
  const no = getAssociatedTokenAddressSync(market.noMint, owner);
  assert.equal(cash.toBase58(), actor.fakeUsdcTokenAccount);
  const keys = [marketKey, collateral, yes, no, cash, orderbookKey, traderKey, ...indices, ...buffers];
  const [snapshotResult, statuses, chainTs, r] = await Promise.all([
    c.getMultipleAccountsInfoAndContext(keys, { minContextSlot: endSlot, commitment }),
    c.getSignatureStatuses(rows.map((row) => row.signature), { searchTransactionHistory: true }),
    c.getBlockTime(endSlot), import('@ellipsis-labs/rise'),
  ]);
  assert.equal(snapshotResult.context.slot, endSlot, 'snapshot not rooted at fixture exit');
  const accountMap = new Map(keys.map((key, i) => [key.toBase58(), snapshotResult.value[i]]));
  const read = (key) => accountMap.get(key.toBase58());
  assert.deepEqual(read(marketKey), preliminary.value, 'market changed during capture');
  const balance = (address, mint) => {
    const a = unpackAccount(address, read(address));
    assert.ok(a.owner.equals(owner) && a.mint.equals(mint) && a.isInitialized && !a.isFrozen);
    return String(a.amount);
  };
  assert.equal(unpackMint(collateral, read(collateral)).decimals, 6);
  const scope = {
    genesis: genesisArg, owner: owner.toBase58(), id: 'local-taker0-sol',
    trader: traderKey.toBase58(), perpMarket: orderbookKey.toBase58(), hedgeMarket: marketKey.toBase58(),
    yesAccount: yes.toBase58(), noAccount: no.toBase58(), cashAccount: cash.toBase58(), collateralMint: collateral.toBase58(),
  };
  const evidence = normalizeLocalPair({
    rows, statuses: statuses.value, position: { scope, side: 'yes', isolated: true, tradeEndTs: market.endTs.toNumber() },
    snapshot: { scope, commitment, chainTs, slot: endSlot, winner: null, lots: String(
      decodeLocalPosition(r, { orderbookKey, traderKey, indices, buffers, actor, read }),
    ), yes: balance(yes, market.yesMint), no: balance(no, market.noMint) },
    cashRaw: balance(cash, collateral),
    initialCashRaw: String(BigInt(actor.initialUsdcAtoms) - BigInt(actor.phoenixDepositAtoms)),
  });
  console.log(JSON.stringify(evidence, null, 2));
}
main().catch((e) => { console.error('Local position evidence refused:', e.message); process.exitCode = 1; });
