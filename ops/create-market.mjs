// Create, seed and list a "SOL below $K" hedge market.
//
//   node ops/create-market.mjs --strike 58 --end 2026-12-08T20:00:00Z --liquidity 500 [--price-bps 2500] [--send]
//
// Without --send everything is simulated against RPC_URL and nothing is signed or sent.
// The market authority is the operator keypair (OPERATOR_KEYPAIR, default ~/.config/solana/id.json);
// it must hold SOL for rent/fees and USDC for the liquidity. The creator's share of the 2% swap fee
// goes to the authority's USDC account (which must exist).
import { args, operator, pm, run, toKit, web3, readCatalog, writeCatalog, RPC_URL } from './lib.mjs';

const a = args();
const strike = Number(a.strike), liquidity = Number(a.liquidity), priceBps = Number(a['price-bps'] ?? 2500);
const endTs = Math.floor(Date.parse(a.end) / 1000);
if (!(strike > 0) || !(liquidity >= 10) || !Number.isFinite(endTs) || !(priceBps > 0 && priceBps < 10000)) {
  console.error('usage: --strike <usd> --end <ISO time> --liquidity <usdc ≥ 10> [--price-bps 1..9999] [--send]');
  process.exit(1);
}
if (endTs - Date.now() / 1000 < 3600) { console.error('end must be at least 1h away'); process.exit(1); }

const op = await operator();
const auth = new web3.PublicKey(op.address);
const marketId = Number(a['market-id'] ?? Math.floor(Date.now() / 1000));
const market = pm.client.marketPda(marketId).toBase58();
const name = 'SOL below $' + strike;
console.log({ rpc: RPC_URL, authority: op.address, market, marketId, name, end: new Date(endTs * 1000).toISOString(), liquidity, priceBps, send: !!a.send });

const init = toKit(await pm.client.ix.initializeMarket({ authority: auth, marketId, endTs, name, initialPriceBps: priceBps }));
await run('initialize', [init], op, { send: !!a.send, units: 400_000 });
if (!a.send) {
  console.log('dry run: initialize simulated; liquidity deposit can only be simulated once the market exists. Re-run with --send.');
  process.exit(0);
}
const dep = toKit(await pm.client.ix.depositLiquidity({ signer: auth, market: new web3.PublicKey(market), amount: Math.round(liquidity * 1e6) }));
await run('deposit liquidity', [dep], op, { send: true });

const catalog = readCatalog().filter((e) => e.address !== market);
catalog.push({ address: market, strike, endTs });
catalog.sort((x, y) => x.endTs - y.endTs);
writeCatalog(catalog);
console.log('added to app/public/markets.json — redeploy the app (or upload the file) to list it.');
