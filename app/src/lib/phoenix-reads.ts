// Devnet paper quotes only need public market rules and book levels, not the
// Phoenix transaction SDK. Read the same two endpoints as the Rise client.
import { PHOENIX_REST } from './feed.ts';
import type { Asset } from './discover.ts';

export function marketRules(snapshot: any, symbol: Asset) {
  const m = snapshot?.markets?.find((row: any) => row.symbol === symbol);
  const lev = m?.leverageTiers?.[0]?.maxLeverage, maintenance = m?.riskFactors?.maintenance;
  if (!m || !Number.isFinite(m.takerFee) || m.takerFee < 0 ||
      !Number.isFinite(lev) || lev < 1 || !Number.isFinite(maintenance) || maintenance < 0 || maintenance > 100 ||
      !Number.isInteger(m.baseLotsDecimals) || Math.abs(m.baseLotsDecimals) > 12)
    throw new Error('Invalid Phoenix market rules for ' + symbol);
  return { takerFee: m.takerFee, maxLeverage: lev, maintenanceShare: maintenance / 100,
    active: m.marketStatus === 'active', lotSize: 10 ** -m.baseLotsDecimals };
}

async function json(path: string) {
  const r = await fetch(PHOENIX_REST + path);
  if (!r.ok) throw new Error('Phoenix market data: HTTP ' + r.status);
  return r.json();
}
let snapshot: Promise<any> | undefined, expires = 0;
export async function paperMarket(symbol: Asset) {
  if (!snapshot || Date.now() >= expires) {
    expires = Date.now() + 60_000;
    snapshot = json('/v1/exchange/snapshot').catch(e => { snapshot = undefined; throw e; });
  }
  return marketRules(await snapshot, symbol);
}
export async function paperBook(symbol: Asset) {
  const b = await json('/v1/view/orderbook/' + symbol);
  if (b.symbol !== symbol) throw new Error('Unexpected Phoenix order book');
  const levels = (rows: [number, number][]) => rows.map(([price, size]) => {
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(size) || size <= 0) throw new Error('Invalid Phoenix book level');
    return { price, size };
  });
  return { asks: levels(b.asks), bids: levels(b.bids) };
}
