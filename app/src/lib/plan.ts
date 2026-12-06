// Turns user inputs + live venue state into a concrete, executable plan. Shared by the app and fork tests.
import { coverageTarget, hedgeOutcome, liquidationEstimate, solveAmountIn, walkBook, type Plan, type Side } from './hedge.ts';
import type { HedgeMarket, PmAmm } from './pmamm.ts';
import type { Phoenix } from './phoenix.ts';

export interface CatalogEntry { address: string; strike: number; endTs: number }
export interface Market extends HedgeMarket { strike: number }
export interface Inputs { side: Side; size: number; leverage: number; hedgePct: number; slippageBps: number }
export interface Executable extends Plan { market: Market; amountIn: number; minOut: number }

export const MIN_TIME_LEFT = 10 * 60;          // don't sell hedges that expire in under 10 minutes
export const MAX_PREMIUM = 5_000 * 1e6;        // safety cap on one hedge buy (raw USDC)

export class PlanError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

/** Open, unresolved markets whose strike protects this side at this entry, nearest expiry first. */
export function eligible(markets: Market[], side: Side, entry: number, now = Date.now() / 1000): Market[] {
  return markets
    .filter((m) => !m.resolved && m.endTs - now > MIN_TIME_LEFT && hedgeOutcome(side, entry, m.strike))
    .sort((a, b) => a.endTs - b.endTs || Math.abs(entry - a.strike) - Math.abs(entry - b.strike));
}

export async function makePlan(phx: Phoenix, pm: PmAmm, markets: Market[], input: Inputs, chosen?: string): Promise<Executable> {
  const mk = await phx.market();
  if (!mk.active) throw new PlanError('perp-paused', 'Phoenix SOL market is not active right now.');
  if (input.leverage < 1 || input.leverage > mk.maxLeverage) throw new PlanError('leverage', 'Leverage must be 1 to ' + mk.maxLeverage + 'x.');
  const fill = walkBook(await phx.book(), input.side, input.size, mk.takerFee, input.slippageBps);
  if (!fill) throw new PlanError('thin-book', 'Not enough Phoenix liquidity for that size.');
  const list = eligible(markets, input.side, fill.avgPrice);
  const market = chosen ? list.find((m) => m.address === chosen) : list[0];
  if (!market) throw new PlanError('no-market', 'No open hedge market fits this trade right now.');
  const outcome = hedgeOutcome(input.side, fill.avgPrice, market.strike)!;
  const target = coverageTarget(input.size, fill.avgPrice, market.strike, input.hedgePct);
  const amountIn = solveAmountIn((x) => pm.quoteBuy(market, outcome, x), Math.ceil(target * 1e6), MAX_PREMIUM);
  if (amountIn === null) throw new PlanError('hedge-too-big', 'That much cover is not available in this market. Lower the hedge or the size.');
  const out = pm.quoteBuy(market, outcome, amountIn);
  const margin = Math.ceil((fill.notional / input.leverage) * 100) / 100;
  return {
    market, amountIn, minOut: pm.minOut(out, input.slippageBps),
    perp: { ...fill, leverage: input.leverage, margin, liquidation: liquidationEstimate(input.side, fill.avgPrice, input.leverage, mk.maintenanceShare) },
    hedge: { outcome, strike: market.strike, endTs: market.endTs, premium: amountIn / 1e6, tokens: out / 1e6, minTokens: pm.minOut(out, input.slippageBps) / 1e6, target },
  };
}

/** Instructions for the atomic open: perp leg first, hedge leg second. */
export async function openInstructions(phx: Phoenix, pm: PmAmm, owner: string, plan: Executable) {
  const t = await phx.trader(owner);
  if (!t.registered) throw new PlanError('not-onboarded', 'Activate your Phoenix account first.');
  if (t.collateral + 1e-9 < plan.perp.margin) throw new PlanError('low-collateral', 'Deposit at least ' + (plan.perp.margin - t.collateral).toFixed(2) + ' USDC more to Phoenix.');
  const child = phx.pickChild(t);
  return {
    child: child.index,
    ixs: [
      ...(await phx.buildOpen({ owner, child: child.index, isNew: child.isNew, side: plan.perp.side, size: plan.perp.size, priceLimit: plan.perp.priceLimit, margin: plan.perp.margin })),
      ...(await pm.buildSwap(owner, plan.market, plan.hedge.outcome === 'yes' ? 'usdcToYes' : 'usdcToNo', plan.amountIn, plan.minOut)),
    ],
  };
}
