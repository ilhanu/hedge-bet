// Pure hedge maths: no network, no SDKs. Shared by the app, ops scripts and tests.
//
// A Hedge Bet position is a Phoenix SOL perp, optionally paired with pm-AMM outcome tokens that pay
// 1 USDC each if SOL finishes on the losing side of a strike at the market's expiry. Markets come in
// two shapes (parsed from their names, see discover.ts):
//   kind 'below' ("SOL below $K"): YES pays if SOL < K   -> long buys YES (K < entry), short buys NO (K > entry)
//   kind 'above' ("SOL above $K"): YES pays if SOL > K   -> long buys NO  (K < entry), short buys YES (K > entry)

export type Side = 'long' | 'short';
export type Outcome = 'yes' | 'no';
export type Kind = 'below' | 'above';

export interface BookLevel { price: number; size: number } // size in SOL
export interface Book { bids: BookLevel[]; asks: BookLevel[] }

export interface PerpFill {
  side: Side;
  size: number;          // SOL requested (and required: IOC with min fill = size)
  avgPrice: number;      // volume-weighted fill estimate
  worstPrice: number;    // last level touched
  priceLimit: number;    // worst price allowed on chain (worst +/- slippage)
  notional: number;      // USD
  fee: number;           // taker fee, USD
}

/** Walk the book for a full taker fill. Returns null when the visible book is too thin. */
export function walkBook(book: Book, side: Side, size: number, takerFee: number, slippageBps: number): PerpFill | null {
  if (!(size > 0)) return null;
  const levels = side === 'long' ? book.asks : book.bids;
  let left = size, cost = 0, worst = 0;
  for (const l of levels) {
    if (left <= 1e-12) break;
    const take = Math.min(left, l.size);
    cost += take * l.price; left -= take; worst = l.price;
  }
  if (left > 1e-9) return null;
  const avgPrice = cost / size;
  const slip = slippageBps / 10_000;
  const priceLimit = side === 'long' ? worst * (1 + slip) : worst * (1 - slip);
  return { side, size, avgPrice, worstPrice: worst, priceLimit, notional: cost, fee: cost * takerFee };
}

/** USD notional -> asset size, floored to Phoenix base lots (defaults to 0.01 SOL). */
export function sizeFromUsd(usd: number, price: number, lot = 0.01): number {
  if (![usd, price, lot].every(n => Number.isFinite(n) && n > 0)) return 0;
  const lots = Math.floor(usd / price / lot + 1e-9);
  return Number.isSafeInteger(lots) ? Number((lots * lot).toPrecision(15)) : 0;
}

/** Which outcome token hedges a perp side, given the market strike. Null if the strike is not adverse. */
export function hedgeOutcome(side: Side, entry: number, strike: number, kind: Kind = 'below'): Outcome | null {
  if (side === 'long' ? !(strike < entry) : !(strike > entry)) return null;
  // long fears SOL < K: that is YES on a 'below' market, NO on an 'above' market (and mirrored for short)
  return (side === 'long') === (kind === 'below') ? 'yes' : 'no';
}

/** Does this outcome pay at expiry price x? */
export function outcomePays(kind: Kind, outcome: Outcome, strike: number, x: number): boolean {
  const yes = kind === 'below' ? x < strike : x > strike;
  return outcome === 'yes' ? yes : !yes;
}

/** USDC the hedge should pay to offset pct% of the perp loss at the strike. */
export function coverageTarget(size: number, entry: number, strike: number, pct: number): number {
  const lossAtStrike = size * Math.abs(entry - strike);
  return Math.max(0, lossAtStrike * Math.min(1, Math.max(0, pct / 100)));
}

/**
 * Smallest USDC input (raw 6dp) whose quoted output is at least targetOut (raw).
 * quote(amountIn) must be monotonic non-decreasing (pm-AMM buys are).
 */
export function solveAmountIn(quote: (amountIn: number) => number, targetOut: number, maxIn: number): number | null {
  if (targetOut <= 0) return 0;
  if (quote(maxIn) < targetOut) return null;
  let lo = 0, hi = maxIn;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (quote(mid) >= targetOut) hi = mid; else lo = mid;
  }
  return hi;
}

/** Simple isolated-margin liquidation estimate: liquidated when the loss eats (1 - maintenanceShare) of margin. */
export function liquidationEstimate(side: Side, entry: number, leverage: number, maintenanceShare = 0.5): number {
  const move = (1 - maintenanceShare) / leverage;
  return side === 'long' ? entry * (1 - move) : entry * (1 + move);
}

export interface Plan {
  perp: PerpFill & { leverage: number; margin: number; liquidation: number };
  hedge: { outcome: Outcome; kind: Kind; strike: number; endTs: number; premium: number; tokens: number; minTokens: number; target: number } | null;
}

/** Result at expiry for a SOL price x, with and without the hedge (hedge at its minimum payout). */
export function payoff(plan: Plan) {
  const { perp, hedge } = plan;
  const dir = perp.side === 'long' ? 1 : -1;
  const feeRate = perp.notional > 0 ? perp.fee / perp.notional : 0;
  const liquidated = (x: number) => (perp.side === 'long' ? x <= perp.liquidation : x >= perp.liquidation);
  const perpOnly = (x: number) => (liquidated(x) ? -perp.margin : (x - perp.avgPrice) * perp.size * dir - x * perp.size * feeRate) - perp.fee;
  const pays = (x: number) => !!hedge && outcomePays(hedge.kind, hedge.outcome, hedge.strike, x);
  const hedgeNet = (x: number) => (hedge ? (pays(x) ? hedge.minTokens : 0) - hedge.premium : 0);
  return { perpOnly, hedgeNet, hedged: (x: number) => perpOnly(x) + hedgeNet(x), pays };
}

/** USDC the user commits up front: perp margin (moved to an isolated account) + hedge premium + entry fee. */
export const upfront = (plan: Plan) => plan.perp.margin + (plan.hedge?.premium ?? 0) + plan.perp.fee;
