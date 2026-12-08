// Turns user inputs + live venue state into a concrete plan. A hedge needs an open market with
// clear terms that can actually quote the requested cover.
import { coverageTarget, hedgeOutcome, liquidationEstimate, sizeFromUsd, solveAmountIn, walkBook, type Book, type Plan, type Side } from './hedge.ts';
import type { PmAmm } from './pmamm.ts';
import type { Phoenix } from './phoenix.ts';
import type { Market } from './discover.ts';

export type { Market };
export interface Inputs { side: Side; size: number; leverage: number; hedgePct: number; slippageBps: number; offset?: number }
export interface Executable extends Plan { market: Market | null; amountIn: number; minOut: number; note: string | null; reduction?: { size: number; price: number; fee: number } }
type MarketRules = Awaited<ReturnType<Phoenix['market']>>;
type HedgeQuotes = Pick<PmAmm, 'quoteBuy' | 'minOut'>;
type OrderBounds = { reference: number; ceilingUsd: number; margin: number | null; usdc: number | null };
export type OrderLimitReason = 'ticket' | 'book' | 'margin' | 'market' | 'usdc';
export type OrderLimit = { usd: number; size: number; reason: OrderLimitReason; market: Market | null };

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

const marginFor = (notional: number, leverage: number) => Math.ceil((notional / leverage) * 100) / 100;
const quoteBudget = (m: Market) => Math.min(MAX_PREMIUM, Math.floor(m.poolUsd * 1e6));

export async function makePlan(phx: Pick<Phoenix, 'market' | 'book'>, pm: PmAmm, markets: Market[], input: Inputs, chosen?: string): Promise<Executable> {
  const [mk, book] = await Promise.all([phx.market(), phx.book()]);
  return planFromBook(mk, book, pm, markets, input, chosen);
}

export function planFromBook(mk: MarketRules, book: Book, pm: HedgeQuotes, markets: Market[], input: Inputs, chosen?: string): Executable {
  if (!mk.active) throw new PlanError('perp-paused', 'This Phoenix market is not active right now.');
  if (input.leverage < 1 || input.leverage > mk.maxLeverage) throw new PlanError('leverage', 'Leverage must be 1 to ' + mk.maxLeverage + 'x.');
  const total = walkBook(book, input.side, input.size, mk.takerFee, input.slippageBps);
  if (!total) throw new PlanError('thin-book', 'Not enough Phoenix liquidity for that size.');
  const offset = Math.min(input.offset ?? 0, input.size);
  const prefix = offset > 1e-10 ? walkBook(book, input.side, offset, mk.takerFee, input.slippageBps) : null;
  const reduction = prefix ? { size: prefix.size, price: prefix.avgPrice, fee: prefix.fee } : undefined;
  const residual = total.size - (prefix?.size ?? 0);
  const notional = total.notional - (prefix?.notional ?? 0);
  const fill = !prefix ? total : { ...total, size: residual > 1e-10 ? residual : 0, notional,
    fee: total.fee - prefix.fee, avgPrice: residual > 1e-10 ? notional / residual : prefix.avgPrice };
  const margin = marginFor(fill.notional, input.leverage);
  const perp = { ...fill, leverage: input.leverage, margin, liquidation: liquidationEstimate(input.side, fill.avgPrice, input.leverage, mk.maintenanceShare) };
  const none = (note: string | null): Executable => ({ perp, hedge: null, market: null, amountIn: 0, minOut: 0, note, reduction });

  if (!fill.size || input.hedgePct <= 0) return none(null);
  const list = eligible(markets, input.side, fill.avgPrice, Date.now() / 1000, perp.liquidation);
  const candidates = chosen ? list.filter((m) => m.address === chosen) : list.slice(0, MAX_SUGGESTIONS);
  if (!candidates.length) return none(chosen
    ? 'The reviewed hedge is no longer available. Choose another market or turn cover off.'
    : 'No matching market. Turn cover off to trade the perp alone.');
  for (const market of candidates) {
    const { kind, strike } = market.terms!;
    const outcome = hedgeOutcome(input.side, fill.avgPrice, strike, kind)!;
    const target = coverageTarget(fill.size, fill.avgPrice, strike, input.hedgePct);
    const targetOut = Math.ceil(target * 1e6);
    try {
      const amountIn = solveAmountIn((x) => pm.quoteBuy(market, outcome, x), targetOut, quoteBudget(market));
      if (!amountIn) continue;
      const out = pm.quoteBuy(market, outcome, amountIn);
      if (!Number.isSafeInteger(out) || out < targetOut) continue;
      const minOut = pm.minOut(out, input.slippageBps);
      if (!Number.isSafeInteger(minOut) || minOut <= 0 || minOut > out) continue;
      return {
        perp, market, amountIn, minOut, note: null, reduction,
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

/** Estimated max using the same book, lot size, margin and AMM quote as the ticket.
 * The wallet USDC estimate caps only the hedge premium, never the perp notional.
 */
export function orderLimit(mk: MarketRules, book: Book, pm: HedgeQuotes, markets: Market[], input: Inputs, bounds: OrderBounds, preferred?: string): OrderLimit {
  const { reference, ceilingUsd, margin, usdc } = bounds;
  const zero = (reason: OrderLimitReason, market: Market | null = null): OrderLimit => ({ size: 0, usd: 0, reason, market });
  if (!mk.active || input.leverage < 1 || input.leverage > mk.maxLeverage) return zero('ticket');
  const capLots = Math.round(sizeFromUsd(ceilingUsd, reference, mk.lotSize) / mk.lotSize);
  const first = walkBook(book, input.side, mk.lotSize, mk.takerFee, input.slippageBps);
  if (!first || !capLots) return zero(first ? 'ticket' : 'book');
  const hedged = input.hedgePct > 0;
  const ranked = hedged ? eligible(markets, input.side, first.avgPrice, Date.now() / 1000, liquidationEstimate(input.side, first.avgPrice, input.leverage, mk.maintenanceShare)) : [];
  const hedgeMarkets = preferred ? ranked.filter(m => m.address === preferred) : ranked.slice(0, MAX_SUGGESTIONS);
  const candidates = hedged ? [...hedgeMarkets, ...((input.offset ?? 0) > 0 ? [null] : [])] : [null];
  let best: OrderLimit | null = null;
  for (const market of candidates) {
    let tokens = Infinity, restricted: OrderLimitReason = 'market';
    const outcome = market?.terms ? hedgeOutcome(input.side, first.avgPrice, market.terms.strike, market.terms.kind) : null;
    if (market) {
      if (!outcome) continue;
      const poolBudget = quoteBudget(market);
      const walletBudget = usdc === null ? poolBudget : Math.max(0, Math.floor(usdc * 1e6 + 1e-6));
      const budget = Math.min(poolBudget, walletBudget);
      restricted = walletBudget < poolBudget ? 'usdc' : 'market';
      try { tokens = budget > 0 ? pm.quoteBuy(market, outcome, budget) : 0; } catch { tokens = 0; }
      if (!Number.isSafeInteger(tokens) || !(pm.minOut(tokens, input.slippageBps) > 0)) {
        best ??= zero(restricted, market);
        continue;
      }
    }
    const size = (n: number) => Number((n * mk.lotSize).toPrecision(15));
    const blockedBy = (n: number): OrderLimitReason | null => {
      if (n > capLots) return 'ticket';
      const fill = walkBook(book, input.side, size(n), mk.takerFee, input.slippageBps);
      if (!fill) return 'book';
      const offset = Math.min(input.offset ?? 0, fill.size);
      if (fill.size - offset <= 1e-10) return null;
      if (hedged && !market) return 'market';
      const prefix = offset > 0 ? walkBook(book, input.side, offset, mk.takerFee, input.slippageBps) : null;
      const residual = fill.size - offset, notional = fill.notional - (prefix?.notional ?? 0);
      if (margin !== null && marginFor(notional, input.leverage) + fill.fee - (prefix?.fee ?? 0) > margin + 1e-9) return 'margin';
      if (market?.terms && Math.ceil(coverageTarget(residual, notional / residual, market.terms.strike, input.hedgePct) * 1e6) > tokens) return restricted;
      return null;
    };
    // On either side, sweeping more book increases both notional and the loss at an adverse strike.
    let lo = 0, hi = capLots + 1;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (blockedBy(mid)) hi = mid;
      else lo = mid;
    }
    const usd = Math.min(ceilingUsd, Math.ceil(size(lo) * reference * 100 - 1e-7) / 100);
    if (lo) return { usd, size: size(lo), reason: blockedBy(hi) ?? 'ticket', market };
    best ??= zero(blockedBy(hi) ?? 'ticket', market);
  }
  return best ?? zero('market');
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
