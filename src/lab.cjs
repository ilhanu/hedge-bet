'use strict';

const { paperFill, scenario } = require('./hedge.cjs');
const MICRO = 1_000_000;
const finitePositive = n => Number.isFinite(n) && n > 0;
const uint = n => Number.isSafeInteger(n) && n >= 0;

function maxFill(tape, side, marginUsd, leverage, worstPriceBps) {
  const scale = 10 ** tape.market.baseLotsDecimals;
  const levels = side === 'long' ? tape.book.asks : tape.book.bids;
  const best = levels[0]?.[0];
  if (!finitePositive(best)) return null;
  const priceLimit = side === 'long' ? best * (1 + worstPriceBps / 10_000) : best * (1 - worstPriceBps / 10_000);
  const allowed = levels.filter(([p]) => side === 'long' ? p <= priceLimit : p >= priceLimit);
  const depth = allowed.reduce((sum, [,q]) => sum + Math.round(q * scale), 0);
  if (!uint(depth)) return null;
  const bounded = { ...tape.book, [side === 'long' ? 'asks' : 'bids']: allowed };
  let lo = 1, hi = depth, bestFill = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const fill = paperFill({ market: tape.market, book: bounded, side, quantityBase: mid / scale });
    if (fill.notionalUsd / leverage + fill.entryFeeUsd <= marginUsd) {
      bestFill = fill;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return bestFill && { ...bestFill, limitPriceUsd: priceLimit,
    entryImpactBps: Math.abs(bestFill.entryPriceUsd / best - 1) * 10_000,
    unallocatedPaperUsd: Math.max(0, marginUsd - bestFill.notionalUsd / leverage - bestFill.entryFeeUsd) };
}

function quoteTiming(tape, pm, clockMs) {
  const timing = { bookAgeMs: clockMs - tape.book.venueTimeMs,
    pmAgeMs: pm ? clockMs - pm.meta.observedAtMs : null,
    pmSecondsLeft: pm ? pm.endTs - Math.floor(clockMs / 1000) : null };
  if (pm?.meta.requestMs !== undefined) timing.pmRequestMs = pm.meta.requestMs;
  return timing;
}

function timingIsFresh(timing, settings) {
  const { bookAgeMs, pmAgeMs, pmRequestMs } = timing;
  return Number.isFinite(bookAgeMs) && bookAgeMs >= -2_000 && bookAgeMs <= settings.maxBookAgeMs &&
    (pmAgeMs === null || (Number.isFinite(pmAgeMs) && pmAgeMs >= 0 &&
      (pmRequestMs === undefined || uint(pmRequestMs)) &&
      pmAgeMs + (pmRequestMs ?? 0) <= settings.maxPmAgeMs));
}

function beforeEntryCutoff(pm, settings, clockMs) {
  const msLeft = pm.endTs * 1000 - clockMs;
  return msLeft > 0 && msLeft >= settings.minTimeLeftSec * 1000;
}

function evaluate({ tape, settings: s, pm, clockMs, previewOnly = false }) {
  if (!finitePositive(s.capitalUsd) || !finitePositive(s.leverage) || s.leverage > 100 ||
      !uint(s.maxPremiumMicro) || s.maxPremiumMicro > 1_000_000_000 ||
      !uint(s.slippageBps) || s.slippageBps > 500 || !uint(s.worstPriceBps) || s.worstPriceBps > 500 ||
      !uint(s.minTimeLeftSec) || !uint(s.maxBookAgeMs) || !uint(s.maxPmAgeMs) ||
      !Number.isFinite(s.coverage) || s.coverage < 0 || s.coverage > 1 ||
      !['long', 'short'].includes(s.side) || !Array.isArray(s.premiumsMicro) || s.premiumsMicro.length > 200 ||
      !finitePositive(s.stressExitUsd) || !finitePositive(s.stressSettlementUsd)) throw new Error('Invalid experiment settings');
  const timing = quoteTiming(tape, pm, clockMs);
  if (!timingIsFresh(timing, s)) return { status: 'stale-data', timing, rows: [] };
  const authorized = pm && s.approvedMarket && pm.meta.address === s.approvedMarket.address &&
    pm.meta.authority === s.approvedMarket.authority && pm.meta.name === s.approvedMarket.name &&
    pm.endTs === s.approvedMarket.tradeEndTs && beforeEntryCutoff(pm,s,clockMs) &&
    s.event?.symbol === tape.market.symbol && s.event.rule === 'below' && finitePositive(s.event.strikeUsd) &&
    typeof s.event.priceSource === 'string' && s.event.priceSource.trim() &&
    uint(s.event.observationTs) && pm.endTs <= s.event.observationTs;
  const buy = s.side === 'long' ? 'usdcToYes' : 'usdcToNo';
  const outcome = s.side === 'long' ? 'yes' : 'no';
  const rows = [];
  for (const premiumMicro of [...new Set([0, ...s.premiumsMicro])].sort((a,b) => a-b)) {
    if (!uint(premiumMicro) || premiumMicro > s.maxPremiumMicro) continue;
    const marginBudgetUsd = s.capitalUsd - premiumMicro / MICRO;
    if (marginBudgetUsd <= 0) continue;
    const perp = maxFill(tape, s.side, marginBudgetUsd, s.leverage, s.worstPriceBps);
    if (!perp) continue;
    const row = { premiumMicro, marginBudgetUsd, perp, mode: 'paper', selectable: false };
    if (premiumMicro && pm?.open) {
      const now = Math.floor(clockMs / 1000);
      const q = pm.quote(buy, premiumMicro, now);
      if (q && uint(q.out) && uint(q.fee)) {
        const min = Number(BigInt(q.out) * BigInt(10_000 - s.slippageBps) / 10_000n);
        row.pmBuy = { amountInMicro: premiumMicro, amountOutMicro: q.out, minOutputMicro: min,
          feeMicro: q.fee, avgEntryPriceMusdc: q.out ? premiumMicro / q.out : null };
        if (min > 0 && !previewOnly) {
          const exit = pm.quote(outcome === 'yes' ? 'yesToUsdc' : 'noToUsdc', min, now);
          if (exit && uint(exit.out)) row.sameSnapshotSellQuoteMicro = exit.out;
        }
        // A random live pool is useful for liquidity probing only; never use its title as a settlement rule.
        const adverseStrike = s.side === 'long' ? s.event?.strikeUsd < perp.entryPriceUsd : s.event?.strikeUsd > perp.entryPriceUsd;
        if (authorized && adverseStrike && min > premiumMicro) {
          const stress = scenario({ status: 'ready', perp, event: s.event, outcome,
            hedge: { expectedOutputMicro: q.out, minOutputMicro: min, amountInMicro: premiumMicro } },
          { perpExitPriceUsd: s.stressExitUsd, settlementPriceUsd: s.stressSettlementUsd, fundingCostUsd: s.fundingCostUsd ?? 0 });
          const loss = Math.max(0, -stress.paperPerpPnlUsd);
          row.stress = stress;
          row.coverageAtMin = loss > 0 ? Math.max(0, stress.hedgeAtMinOutputMusdc) / loss : null;
          row.selectable = stress.wins && loss > 0 && row.coverageAtMin >= s.coverage;
        }
      }
    }
    rows.push(row);
    if (previewOnly && row.selectable) break;
  }
  return { status: authorized ? 'approved-market-sweep' : 'paper-and-diagnostic-quotes', timing, rows,
    lowestTestedMeetingTarget: rows.find(row => row.selectable)?.premiumMicro ?? null };
}

function closePaper(open, tape, settings, nowMs) {
  const age = nowMs - tape.book.venueTimeMs;
  if (age < -2_000 || age > settings.maxBookAgeMs || tape.book.slot <= open.slot ||
      tape.market.marketPubkey !== open.marketAddress) return { status: 'stale-or-mismatched' };
  const side = open.side === 'long' ? 'short' : 'long';
  const key = side === 'long' ? 'asks' : 'bids';
  const levels = tape.book[key];
  const best = levels[0]?.[0];
  if (!finitePositive(best)) return { status: 'insufficient-depth' };
  const limit = best * (1 + (side === 'long' ? 1 : -1) * settings.worstPriceBps / 10_000);
  const book = { ...tape.book, [key]: levels.filter(([p]) => side === 'long' ? p <= limit : p >= limit) };
  let exit;
  try { exit = paperFill({ market: tape.market, book, side, quantityBase: open.quantityBase }); }
  catch (e) { if (e.message.startsWith('Insufficient')) return { status: 'insufficient-depth' }; throw e; }
  const grossPnlUsd = (exit.entryPriceUsd - open.entryPriceUsd) * open.quantityBase * (open.side === 'long' ? 1 : -1);
  const modeledFundingCostUsd = settings.fundingCostUsd ?? 0;
  return { status: 'paper-closed', exit, grossPnlUsd, modeledFundingCostUsd,
    netPaperPnlUsd: grossPnlUsd - open.entryFeeUsd - exit.entryFeeUsd - modeledFundingCostUsd };
}

function replayPm(meta) {
  if (!meta) return null;
  const { quoteSwap } = require('./vendor/pm-amm-helpers.mts');
  const numeric = (n) => ({ toNumber: () => n });
  const account = { endTs: numeric(meta.endTs), lastAccrualTs: numeric(meta.lastAccrualTs),
    lZero: BigInt(meta.lZeroBits), reserveYes: BigInt(meta.reserveYesBits), reserveNo: BigInt(meta.reserveNoBits),
    resolved: meta.resolved, winningSide: meta.winningSide };
  return { meta, endTs: meta.endTs, open: !meta.resolved && meta.winningSide === 0 && account.lZero !== 0n,
    quote: (direction, amount, now) => meta.startTs > now || meta.lastAccrualTs > now || meta.endTs <= now ||
      account.lZero === 0n || meta.resolved ? null : quoteSwap(account, direction, amount, now) };
}

module.exports = { maxFill, evaluate, quoteTiming, timingIsFresh, beforeEntryCutoff, closePaper, replayPm };
