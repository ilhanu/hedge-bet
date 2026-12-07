// Turns user inputs + live venue state into a concrete plan. A hedge needs an open market with
// clear terms that can actually quote the requested cover.
import { coverageTarget, hedgeOutcome, liquidationEstimate, solveAmountIn, walkBook, type Plan, type Side } from './hedge.ts';
import type { PmAmm } from './pmamm.ts';
import type { Phoenix } from './phoenix.ts';
import type { Market } from './discover.ts';

export type { Market };
export interface Inputs { side: Side; size: number; leverage: number; hedgePct: number; slippageBps: number }
export interface Executable extends Plan { market: Market | null; amountIn: number; minOut: number; note: string | null }

export const MIN_TIME_LEFT = 10 * 60;          // don't sell hedges that expire in under 10 minutes
export const MIN_POOL_USD = 50;                // ignore near-empty pools
export const GOOD_POOL_USD = 250;              // preferred: enough depth for a meaningful hedge
export const GOOD_TIME_LEFT = 60 * 60;         // preferred: at least an hour of protection
export const MAX_PREMIUM = 5_000 * 1e6;        // safety cap on one hedge buy (raw USDC)

export class PlanError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

/** A strike this close to entry protects almost nothing; rank it after meaningful ones. */
export const MIN_STRIKE_DISTANCE = 0.02;
/** Preferred protection horizon: long enough to matter, short enough to stay cheap. */
export const HORIZON_MIN = 12 * 3600, HORIZON_MAX = 21 * 86400;
export const MAX_SUGGESTIONS = 30;

/**
 * Rank eligible markets by pool depth and time left, strike between entry and liquidation, plausible
 * implied chance, preferred expiry horizon, proximity to liquidation, then nearer expiry within a bucket.
 * The first quotable market is a suggestion, not a cheapest-premium guarantee.
 */
export function eligible(markets: Market[], side: Side, entry: number, now = Date.now() / 1000, liquidation?: number): Market[] {
  const good = (m: Market) => (m.poolUsd >= GOOD_POOL_USD && m.endTs - now >= GOOD_TIME_LEFT ? 0 : 1);
  const band = (m: Market) => {
    const k = m.terms!.strike, d = Math.abs(k - entry) / entry;
    const pastLiq = liquidation !== undefined && (side === 'long' ? k < liquidation : k > liquidation);
    return d >= MIN_STRIKE_DISTANCE && !pastLiq ? 0 : 1;
  };
  const anchor = liquidation ?? entry;
  // Strikes in 3%-of-entry buckets by distance to the anchor: nearer liquidation protects more; within a
  // bucket the nearest expiry wins (cheapest), then the exact distance.
  const bucket = (m: Market) => Math.floor(Math.abs(anchor - m.terms!.strike) / (entry * 0.03));
  // Outcome prices near 0 or 1 are thin devnet pools or already-decided markets: rank them last.
  const sane = (m: Market) => {
    if (!(typeof m.priceYes === 'number' && m.priceYes >= 0)) return 0;
    const o = hedgeOutcome(side, entry, m.terms!.strike, m.terms!.kind);
    const c = o === 'yes' ? m.priceYes : 1 - m.priceYes;
    return c >= 0.01 && c <= 0.9 ? 0 : 1;
  };
  const horizon = (m: Market) => (m.endTs - now >= HORIZON_MIN && m.endTs - now <= HORIZON_MAX ? 0 : 1);
  return markets
    .filter((m) => m.terms && !m.resolved && m.endTs - now > MIN_TIME_LEFT && m.poolUsd >= MIN_POOL_USD
      && hedgeOutcome(side, entry, m.terms.strike, m.terms.kind))
    .sort((a, b) => good(a) - good(b) || band(a) - band(b) || sane(a) - sane(b) || horizon(a) - horizon(b) || bucket(a) - bucket(b) || a.endTs - b.endTs
      || Math.abs(anchor - a.terms!.strike) - Math.abs(anchor - b.terms!.strike));
}

export async function makePlan(phx: Phoenix, pm: PmAmm, markets: Market[], input: Inputs, chosen?: string): Promise<Executable> {
  const mk = await phx.market();
  if (!mk.active) throw new PlanError('perp-paused', 'This Phoenix market is not active right now.');
  if (input.leverage < 1 || input.leverage > mk.maxLeverage) throw new PlanError('leverage', 'Leverage must be 1 to ' + mk.maxLeverage + 'x.');
  const fill = walkBook(await phx.book(), input.side, input.size, mk.takerFee, input.slippageBps);
  if (!fill) throw new PlanError('thin-book', 'Not enough Phoenix liquidity for that size.');
  const margin = Math.ceil((fill.notional / input.leverage) * 100) / 100;
  const perp = { ...fill, leverage: input.leverage, margin, liquidation: liquidationEstimate(input.side, fill.avgPrice, input.leverage, mk.maintenanceShare) };
  const none = (note: string | null): Executable => ({ perp, hedge: null, market: null, amountIn: 0, minOut: 0, note });

  if (input.hedgePct <= 0) return none(null);
  const list = eligible(markets, input.side, fill.avgPrice, Date.now() / 1000, perp.liquidation);
  const candidates = chosen ? list.filter((m) => m.address === chosen) : list.slice(0, MAX_SUGGESTIONS);
  if (!candidates.length) return none(chosen
    ? 'The reviewed hedge is no longer available. Choose another market or turn cover off.'
    : 'No matching market. Turn cover off to trade the perp alone.');
  for (const market of candidates) {
    const { kind, strike } = market.terms!;
    const outcome = hedgeOutcome(input.side, fill.avgPrice, strike, kind)!;
    const target = coverageTarget(input.size, fill.avgPrice, strike, input.hedgePct);
    const targetOut = Math.ceil(target * 1e6);
    try {
      const amountIn = solveAmountIn((x) => pm.quoteBuy(market, outcome, x), targetOut, Math.min(MAX_PREMIUM, Math.floor(market.poolUsd * 1e6)));
      if (!amountIn) continue;
      const out = pm.quoteBuy(market, outcome, amountIn);
      if (!Number.isSafeInteger(out) || out < targetOut) continue;
      const minOut = pm.minOut(out, input.slippageBps);
      if (!Number.isSafeInteger(minOut) || minOut <= 0 || minOut > out) continue;
      return {
        perp, market, amountIn, minOut, note: null,
        hedge: { outcome, kind, strike, endTs: market.endTs, premium: amountIn / 1e6, tokens: out / 1e6, minTokens: minOut / 1e6, target },
      };
    } catch {
      // An unsupported or unquotable pool shouldn't block a different eligible suggestion.
    }
  }
  return none(chosen
    ? 'This market cannot quote that much cover. Try a different market or lower the cover or size.'
    : 'No suggested market can quote that much cover. Lower the cover or size.');
}

/** Mainnet: instructions for the atomic open, perp leg first, optional hedge leg second. */
export async function openInstructions(phx: Phoenix, pm: PmAmm, owner: string, plan: Executable) {
  const t = await phx.trader(owner);
  if (!t.registered) throw new PlanError('not-onboarded', 'Activate your Phoenix account first.');
  if (t.collateral + 1e-9 < plan.perp.margin) throw new PlanError('low-collateral', 'Deposit at least ' + (plan.perp.margin - t.collateral).toFixed(2) + ' USDC more to Phoenix.');
  const child = phx.pickChild(t);
  const ixs = await phx.buildOpen({ owner, child: child.index, isNew: child.isNew, side: plan.perp.side, size: plan.perp.size, priceLimit: plan.perp.priceLimit, margin: plan.perp.margin });
  if (plan.hedge && plan.market) ixs.push(...(await pm.buildSwap(owner, plan.market, plan.hedge.outcome === 'yes' ? 'usdcToYes' : 'usdcToNo', plan.amountIn, plan.minOut)));
  return { child: child.index, ixs };
}
