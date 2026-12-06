// List catalog markets with live on-chain state.  node ops/markets.mjs
import { pm, readCatalog, chainNow } from './lib.mjs';
const catalog = readCatalog();
const live = await pm.fetchMarkets(catalog.map((e) => e.address));
const now = await chainNow();
for (const e of catalog) {
  const m = live.find((x) => x.address === e.address);
  if (!m) { console.log(e.address, 'MISSING ON CHAIN'); continue; }
  const state = m.resolved ? (m.winningSide === 1 ? 'resolved YES' : 'resolved NO') : m.endTs > now ? 'trading' : 'DUE FOR RESOLUTION';
  console.log([m.address, m.name, new Date(m.endTs * 1000).toISOString(), state, 'P(yes)=' + (m.priceYes * 100).toFixed(1) + '%', 'authority=' + m.authority].join('  '));
}
