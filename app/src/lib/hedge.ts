// Pure hedge maths: no network, no SDKs. Shared by the app, ops scripts and tests.
//
// A Hedge Bet position is a Phoenix SOL perp plus pm-AMM outcome tokens that pay 1 USDC each
// if SOL finishes on the losing side of the strike at the market's expiry:
//   long  perp -> buy YES on "SOL below $K"  (K under entry)
//   short perp -> buy NO  on "SOL below $K"  (K over entry; NO = "at or above")

export type Side = 'long' | 'short';
export type Outcome = 'yes' | 'no';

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

/** Which outcome token hedges a perp side, given the market strike. Null if the strike is not adverse. */
export function hedgeOutcome(side: Side, entry: number, strike: number): Outcome | null {
  if (side === 'long') return strike < entry ? 'yes' : null;
  return strike > entry ? 'no' : null;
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
  hedge: { outcome: Outcome; strike: number; endTs: number; premium: number; tokens: number; minTokens: number; target: number };
}

/** Result at expiry for a SOL price x, with and without the hedge (hedge at its minimum payout). */
export function payoff(plan: Plan) {
  const { perp, hedge } = plan;
  const dir = perp.side === 'long' ? 1 : -1;
  const feeRate = perp.notional > 0 ? perp.fee / perp.notional : 0;
  const liquidated = (x: number) => (perp.side === 'long' ? x <= perp.liquidation : x >= perp.liquidation);
  const perpOnly = (x: number) => (liquidated(x) ? -perp.margin : (x - perp.avgPrice) * perp.size * dir - x * perp.size * feeRate) - perp.fee;
  const pays = (x: number) => (x < hedge.strike) === (hedge.outcome === 'yes');
  const hedgeNet = (x: number) => (pays(x) ? hedge.minTokens : 0) - hedge.premium;
  return { perpOnly, hedgeNet, hedged: (x: number) => perpOnly(x) + hedgeNet(x), pays };
}

/** USDC the user commits up front: perp margin (moved to an isolated account) + hedge premium + entry fee. */
export const upfront = (plan: Plan) => plan.perp.margin + plan.hedge.premium + plan.perp.fee;
