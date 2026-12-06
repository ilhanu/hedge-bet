// List the SOL hedge markets the app would discover right now.
//   CLUSTER=devnet RPC_URLS=<primary>,<fallback> node ops/markets.mjs [--all]
import { discoverMarkets } from '../app/src/lib/discover.ts';
import { MIN_POOL_USD, MIN_TIME_LEFT } from '../app/src/lib/plan.ts';
import { rpc, pm, phx, CLUSTER, COLLATERAL_MINT } from './lib.mjs';

const all = process.argv.includes('--all');
const [markets, book] = await Promise.all([discoverMarkets(rpc, pm, COLLATERAL_MINT), phx.book()]);
const mid = (book.bids[0].price + book.asks[0].price) / 2;
const now = Date.now() / 1000;
const usable = markets.filter((m) => m.terms && m.endTs - now > MIN_TIME_LEFT && m.poolUsd >= MIN_POOL_USD).sort((a, b) => a.endTs - b.endTs);
console.log(CLUSTER + ': ' + markets.length + ' unresolved SOL-named markets, ' + markets.filter((m) => m.terms).length + ' with clear terms, ' + usable.length + ' usable (open > 10 min, pool >= $' + MIN_POOL_USD + '). SOL mid ' + mid.toFixed(2));
for (const m of usable) {
  const t = m.terms;
  const longHedge = t.strike < mid ? (t.kind === 'below' ? 'YES' : 'NO') : '-';
  const shortHedge = t.strike > mid ? (t.kind === 'below' ? 'NO' : 'YES') : '-';
  console.log([new Date(m.endTs * 1000).toISOString().slice(0, 16), t.kind.padEnd(5), ('$' + t.strike).padEnd(8), ('pool $' + m.poolUsd.toFixed(0)).padEnd(11), 'long:' + longHedge, 'short:' + shortHedge, m.name].join('  '));
}
if (all) for (const m of markets.filter((x) => !x.terms)) console.log('skipped (unclear terms):', m.name);
process.exit(0);
