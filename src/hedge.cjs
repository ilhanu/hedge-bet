'use strict';

const MICRO = 1_000_000;
const MIN_TIME_TO_EXPIRY = 60;
const QUOTE_SECONDS = 10;
const MAX_PREMIUM_MICRO = 1_000_000_000; // 1,000 mUSDC; demo cap, not a balance check

function check(condition, message) {
  if (!condition) throw new RangeError(message);
}
const positive = (n) => Number.isFinite(n) && n > 0;
const uint = (n) => Number.isSafeInteger(n) && n >= 0;

function paperFill({ market, book, side, quantityBase }) {
  check(side === 'long' || side === 'short', 'Invalid perp side');
  check(market.marketStatus === 'active' && market.symbol === book.symbol, 'Market is not active or book does not match');
  check(uint(market.baseLotsDecimals) && market.baseLotsDecimals <= 9 && uint(book.slot) &&
    Number.isFinite(market.takerFee) && market.takerFee >= 0 && market.takerFee < 1, 'Invalid Phoenix metadata');
  const scale = 10 ** market.baseLotsDecimals;
  const toLots = (q) => {
    const n = q * scale;
    const rounded = Math.round(n);
    check(positive(q) && uint(rounded) && rounded > 0 && Math.abs(rounded - n) < 1e-5, 'Size must be a positive whole number of base lots');
    return rounded;
  };
  let remaining = toLots(quantityBase);
  const levels = side === 'long' ? book.asks : book.bids;
  check(Array.isArray(levels), 'Missing order book levels');
  let totalUsd = 0;
  let previous = side === 'long' ? 0 : Infinity;
  for (const [price, size] of levels) {
    check(positive(price) && (side === 'long' ? price >= previous : price <= previous), 'Invalid or unsorted order book');
    previous = price;
    const lots = Math.min(remaining, toLots(size));
    totalUsd += (lots / scale) * price;
    remaining -= lots;
    if (remaining === 0) break;
  }
  check(remaining === 0 && positive(totalUsd), 'Insufficient Phoenix depth for a full paper fill');
  return {
    venue: 'phoenix', mode: 'paper', symbol: market.symbol, marketAddress: market.marketPubkey,
    slot: book.slot, side, quantityBase, entryPriceUsd: totalUsd / quantityBase,
    notionalUsd: totalUsd, entryFeeUsd: totalUsd * market.takerFee, takerFeeRate: market.takerFee,
  };
}

function eventMatches(a, b) {
  return a.symbol === b.symbol && a.strikeUsd === b.strikeUsd &&
    a.observationTs === b.observationTs && a.priceSource === b.priceSource && a.rule === b.rule;
}

// Catalog is operator-reviewed configuration, not search results or user-provided market text.
async function planHedge({ perp, event, premiumMicro, slippageBps = 100, catalog, pm, clock = () => Math.floor(Date.now() / 1000) }) {
  const started = clock();
  check(uint(started) && uint(event.observationTs) && event.observationTs > started + MIN_TIME_TO_EXPIRY &&
    event.rule === 'below' && positive(event.strikeUsd) && typeof event.priceSource === 'string' &&
    event.priceSource.trim().length > 0, 'Specify a future binary price event, exact observation time and price source');
  check(perp.mode === 'paper' && perp.venue === 'phoenix' && perp.symbol === event.symbol &&
    positive(perp.entryPriceUsd) && (perp.side === 'long' || perp.side === 'short'), 'Event must hedge the same Phoenix paper market');
  check(perp.side === 'long' ? event.strikeUsd < perp.entryPriceUsd : event.strikeUsd > perp.entryPriceUsd,
    'Strike must be on the adverse side of the paper entry');
  check(uint(premiumMicro) && premiumMicro > 0 && premiumMicro <= MAX_PREMIUM_MICRO, 'Invalid demo premium budget (raw mUSDC)');
  check(uint(slippageBps) && slippageBps <= 500, 'Slippage must be 0–500 bps');

  const outcome = perp.side === 'long' ? 'yes' : 'no'; // NO means >= strike, including equality
  const direction = outcome === 'yes' ? 'usdcToYes' : 'usdcToNo';
  const base = { perp, event, outcome };
  const matching = catalog.filter((candidate) => eventMatches(event, candidate.event));
  if (matching.length === 0) return { ...base, status: 'needs-market' };
  const decisions = [];
  let unavailable = false;
  for (const candidate of matching) {
    const snapshot = await pm.read(candidate);
    if (!snapshot) { unavailable = true; continue; }
    const now = clock();
    // Require trading to end by observation time, so users cannot buy after the outcome is known.
    if (!uint(snapshot.endTs) || snapshot.endTs > event.observationTs ||
        snapshot.endTs <= now + MIN_TIME_TO_EXPIRY || !snapshot.open) continue;
    const quote = snapshot.quote(direction, premiumMicro, now);
    if (!quote || !uint(quote.out) || !uint(quote.fee) || quote.fee > premiumMicro) continue;
    const minOutputMicro = Number(BigInt(quote.out) * BigInt(10_000 - slippageBps) / 10_000n);
    if (minOutputMicro <= premiumMicro) continue; // Even if it wins, the slippage-bound net payout must be positive.
    decisions.push({ status: 'ready', ...base, hedge: {
      cluster: 'devnet', collateral: 'mUSDC', marketAddress: candidate.address, direction,
      amountInMicro: premiumMicro, expectedOutputMicro: quote.out, minOutputMicro,
      feeMicro: quote.fee, expectedWinNetMicro: quote.out - premiumMicro,
      minimumWinNetMicro: minOutputMicro - premiumMicro,
      quotedAtTs: now, validUntilTs: Math.min(now + QUOTE_SECONDS, snapshot.endTs - MIN_TIME_TO_EXPIRY),
    } });
  }
  // Select against one decision timestamp; equal outputs retain catalog order.
  const decisionTs = clock();
  let best;
  for (const decision of decisions) {
    if (decision.hedge.validUntilTs > decisionTs &&
        (!best || decision.hedge.minOutputMicro > best.hedge.minOutputMicro)) best = decision;
  }
  return best ?? { ...base, status: 'no-usable-quote',
    reason: unavailable ? 'missing or mismatched market account, or no usable liquidity' : 'closed, too close to expiry, or no usable liquidity' };
}

function scenario(plan, { perpExitPriceUsd, settlementPriceUsd, fundingCostUsd = 0 }) {
  check(plan.status === 'ready', 'A hedge quote is required');
  check(positive(perpExitPriceUsd) && positive(settlementPriceUsd) && Number.isFinite(fundingCostUsd), 'Invalid scenario inputs');
  const { perp, event, hedge, outcome } = plan;
  const yes = settlementPriceUsd < event.strikeUsd;
  const wins = outcome === (yes ? 'yes' : 'no');
  const gross = (perpExitPriceUsd - perp.entryPriceUsd) * perp.quantityBase * (perp.side === 'long' ? 1 : -1);
  const paperPerpPnlUsd = gross - perp.entryFeeUsd - perpExitPriceUsd * perp.quantityBase * perp.takerFeeRate - fundingCostUsd;
  const hedgeNetMusdc = ((wins ? hedge.expectedOutputMicro : 0) - hedge.amountInMicro) / MICRO;
  const hedgeAtMinOutputMusdc = ((wins ? hedge.minOutputMicro : 0) - hedge.amountInMicro) / MICRO;
  // Paper comparison only, not conversion, cross-margin, or real account P&L.
  return { wins, paperPerpPnlUsd, hedgeNetMusdc, hedgeAtMinOutputMusdc,
    combinedDemoPnl: paperPerpPnlUsd + hedgeNetMusdc,
    combinedDemoPnlAtMinOutput: paperPerpPnlUsd + hedgeAtMinOutputMusdc };
}

module.exports = { paperFill, planHedge, scenario };
