// Local UI fixture on a running fork: one hedge market, one onboarded + funded trader.
// Writes app/public/markets.fork.json and keeps Phoenix's SOL market fresh. Ctrl-C to stop.
//   test/fork/surfpool.sh &  node test/fork/ui-fixture.mjs
//   VITE_RPC_URL=http://127.0.0.1:18899 VITE_CATALOG_URL=/markets.fork.json npm --prefix app run dev
import { writeFileSync } from 'node:fs';
import { generateKeyPairSigner } from '@solana/kit';
import { fund, createMarket, onboard, phx, refreshPhoenix } from './harness.mjs';

const op = await generateKeyPairSigner();
await fund(op, 5000);
const book = await phx.book();
const mid = (book.bids[0].price + book.asks[0].price) / 2;
const lo = Math.round(mid * 0.97 * 100) / 100, hi = Math.round(mid * 1.03 * 100) / 100;
const a = await createMarket(op, lo, 6, 2000, 2500);
const b = await createMarket(op, hi, 6, 2000, 7500);
writeFileSync(new URL('../../app/public/markets.fork.json', import.meta.url), JSON.stringify([
  { address: a.market.address, strike: lo, endTs: a.endTs },
  { address: b.market.address, strike: hi, endTs: b.endTs },
], null, 2));
const trader = process.env.TRADER ? { address: process.env.TRADER } : await generateKeyPairSigner();
await fund(trader, 1000);
if (trader.keyPair) console.log('onboard', (await onboard(trader)).ok);
console.log(JSON.stringify({ trader: trader.address, operator: op.address, markets: [a.market.address, b.market.address], mid }));
setInterval(() => refreshPhoenix().catch(() => {}), 4000);
