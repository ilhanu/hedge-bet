'use strict';
// Browser intent coordinator: quote -> reviewed intent -> wallet signature -> submit -> recover.
// Runs against an injected venue (the fixture venue in this phase). Rules it enforces:
//  - a quote is bound to one market, strike, size and set of limits, expires after 15 s, and is single use;
//  - the wallet must sign exactly the reviewed message bytes, with the session wallet as fee payer;
//  - the signature is persisted before the transaction is sent, and nothing is ever re-sent:
//    after a lost response the client recovers the original intent and signature, never a new trade;
//  - "unknown" becomes "expired" only once the blockhash can no longer land;
//  - pausing entries refuses new open quotes but never exits or claims;
//  - a position is "closed" only when neither leg has exposure.
// The perp leg is a Phoenix paper fill and is reported separately from the hedge receipt.
const { createHash, createPublicKey, randomBytes, verify } = require('node:crypto');
const fs = require('node:fs');
const bs58 = require('bs58');
const { routeMarket } = require('./market-routing.cjs');
const { paperFill } = require('./hedge.cjs');
const { fixtureAddress } = require('./fixture-venue.cjs');

const LIMITS = Object.freeze({ maxLots: 5000, maxPremiumMicro: 250_000_000, quoteTtlMs: 15_000, bufferSeconds: 90,
  exitBufferSeconds: 20, minSlippageBps: 10, maxSlippageBps: 300, minCoverageBps: 1000, maxCoverageBps: 20000,
  maxLeverage: 20, maintenanceMargin: 0.005, maxPoolShare: 0.5 });
const PM_PROGRAM = 'FixturePmAmmProgram1111111111111111111111111';
const MUSDC_MINT = fixtureAddress('musdc-mint');
const PENDING = new Set(['submitting', 'submitted', 'unknown', 'confirming']);
const TERMINAL = new Set(['finalized', 'failed', 'expired', 'rejected', 'needs-review']);
const id = () => randomBytes(16).toString('base64url');
const sha = b => createHash('sha256').update(b).digest('hex');
const uint = n => Number.isSafeInteger(n) && n >= 0;
const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');

const amt = (micro, unit) => `${(micro / 1e6).toFixed(6)} ${unit} (${micro} raw)`;
class ApiError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details; }
}
const fail = (status, code, message, details) => { throw new ApiError(status, code, message, details); };
function int(v, lo, hi, name, fallback) {
  if (v === undefined && fallback !== undefined) return fallback;
  if (!Number.isSafeInteger(v) || v < lo || v > hi) fail(400, 'invalid-input', `${name} must be an integer from ${lo} to ${hi}`);
  return v;
}

function createIntentCoordinator({ venue, journalPath, limits = {} } = {}) {
  const L = { ...LIMITS, ...limits };
  // Where each live field comes from. In fixture mode these are simulated; docs/realtime-rpc.md maps them to devnet calls.
  const LIVE_SOURCES = venue.cluster === 'fixture'
    ? { mark: 'fixture Phoenix L2 book', hedge: 'fixture pm-AMM pool', chain: 'fixture slot clock' }
    : { mark: 'Phoenix L2 (Rise websocket)', hedge: 'pm-AMM pool accounts', chain: 'slot subscription' };
  const quotes = new Map(), intents = new Map(), byClient = new Map(), positions = new Map();
  const ops = { entriesPaused: false };
  if (journalPath && fs.existsSync(journalPath)) {
    const saved = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    for (const it of saved.intents) { intents.set(it.intentId, it); byClient.set(`${it.owner}:${it.clientIntentId}`, it.intentId); }
    for (const p of saved.positions) positions.set(p.positionId, p);
    Object.assign(ops, saved.ops ?? {});
  }
  // Synchronous write-then-rename, so a recorded signature survives a crash before the send.
  function persist() {
    if (!journalPath) return;
    const tmp = `${journalPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, ops, intents: [...intents.values()], positions: [...positions.values()] }));
    fs.renameSync(tmp, journalPath);
  }
  const nowMs = () => venue.clock();
  const setState = (it, state, extra = {}) => { Object.assign(it, extra); it.state = state; it.history.push({ state, atMs: nowMs() }); };

  // ---------- quotes ----------
  function unavailable(reason, details = {}) {
    const why = {
      'entries-paused': 'New hedged entries are paused. Exits and claims still work.',
      'successor-not-ready': 'The current quarter-hour is inside its last-entry buffer and the next market is not ready yet.',
      'no-eligible-market': 'No reviewed quarter-hour market is open within your horizon.',
      'insufficient-perp-depth': 'The Phoenix book cannot fill the full size.',
      'coverage-unreachable': 'The hedge pool cannot reach your coverage target within your premium limit.',
      'strike-not-adverse': 'The available strike is not on the losing side of your entry.',
    }[reason];
    return { state: 'unavailable', reason, message: why, ...details, atMs: nowMs() };
  }
  function whyNoRoute(rows, now, minSeconds, maxSeconds) {
    const live = rows.filter(r => r.state === 'ready' && r.endTs > now);
    if (live.some(r => r.endTs - now <= L.bufferSeconds) && !live.some(r => r.endTs - now > L.bufferSeconds)) return 'successor-not-ready';
    if (live.length && live.every(r => r.endTs - now > L.bufferSeconds) && rows.some(r => r.state !== 'ready')) {
      const inRange = live.some(r => r.endTs - now >= minSeconds && r.endTs - now <= maxSeconds);
      if (!inRange) return 'successor-not-ready';
    }
    return 'no-eligible-market';
  }
  // Coverage reference: the paper perp loss if SOL settles 1% of entry past the strike (a real adverse move,
// where the hedge pays). Measuring at the strike itself would make a near-the-money hedge look free.
const stressPrice = (perp, strike) => strike - (perp.side === 'long' ? 1 : -1) * perp.entryPriceUsd * 0.01;
const lossAtStrikeMicro = (perp, strike) => Math.round(Math.abs(perp.entryPriceUsd - stressPrice(perp, strike)) * perp.quantityBase * 1e6);
  function solveHedge(row, outcome, lossMicro, coverageBps, maxPremiumMicro, slippageBps, ms) {
    const target = Math.ceil(lossMicro * coverageBps / 10_000);
    const cap = Math.min(maxPremiumMicro, Math.floor(row.depthMicro * L.maxPoolShare));
    const net = p => Math.floor(venue.buyOut(row, outcome, p, ms) * (10_000 - slippageBps) / 10_000) - p;
    const steps = 200, grid = [];
    for (let i = 1; i <= steps; i++) grid.push(Math.max(1, Math.floor(cap * i / steps)));
    let best = 0, hit = -1;
    for (let i = 0; i < grid.length; i++) { const n = net(grid[i]); best = Math.max(best, n); if (hit < 0 && n >= target) hit = i; }
    const bestCoverageBps = lossMicro ? Math.floor(best * 10_000 / lossMicro) : 0;
    if (hit < 0) return { ok: false, bestCoverageBps, limitedBy: cap < maxPremiumMicro ? 'hedge-depth' : 'premium-limit' };
    let lo = hit ? grid[hit - 1] : 1, hi = grid[hit];
    while (lo < hi) { const mid = Math.floor((lo + hi) / 2); if (net(mid) >= target) hi = mid; else lo = mid + 1; }
    const premiumMicro = hi, expectedOutputMicro = venue.buyOut(row, outcome, premiumMicro, ms);
    const minOutputMicro = Math.floor(expectedOutputMicro * (10_000 - slippageBps) / 10_000);
    return { ok: true, premiumMicro, expectedOutputMicro, minOutputMicro, slippageBps,
      coverageBps: lossMicro ? Math.floor((minOutputMicro - premiumMicro) * 10_000 / lossMicro) : 0,
      bestCoverageBps, poolFeeMicro: Math.round(premiumMicro * 0.01) };
  }
  function liquidation(perp, leverage) {
    const k = 1 / leverage - L.maintenanceMargin;
    return Math.round(perp.entryPriceUsd * (perp.side === 'long' ? 1 - k : 1 + k) * 100) / 100;
  }
  function scenarios(perp, hedge, strike, outcome, liqUsd) {
    const dir = perp.side === 'long' ? 1 : -1, q = perp.quantityBase, e = perp.entryPriceUsd;
    const pts = [
      ['Well past the strike', strike - dir * e * 0.01], ['Just past the strike', strike - dir * 0.01],
      ['Exactly at the strike (equality is NO)', strike], ['Unchanged', e], ['Favourable 1%', e * (1 + dir * 0.01)],
    ];
    const margin = perp.notionalUsd / perp.leverage;
    return pts.map(([label, raw]) => {
      const price = Math.round(raw * 100) / 100;
      const liquidated = perp.side === 'long' ? price <= liqUsd : price >= liqUsd;
      let perpPnlUsd = (price - e) * q * dir - perp.entryFeeUsd - price * q * perp.takerFeeRate;
      if (liquidated) perpPnlUsd = -margin;
      const wins = (price < strike) === (outcome === 'yes');
      const hedgeNetMinUsd = ((wins ? hedge.minOutputMicro : 0) - hedge.premiumMicro) / 1e6;
      const r = v => Math.round(v * 100) / 100;
      return { label, settlementPriceUsd: price, hedgePays: wins, perpLiquidated: liquidated, paperPerpPnlUsd: r(perpPnlUsd),
        hedgeNetAtMinimumMusdc: r(hedgeNetMinUsd), combinedUsdEquivalent: r(perpPnlUsd + hedgeNetMinUsd) };
    });
  }
  function maxFeasibleLots(row, outcome, side, book, upTo, input, ms) {
    let lo = 0, hi = upTo;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const perp = paperFill({ market: venue.perpMarket, book, side, quantityBase: mid / 100 });
      const ok = solveHedge(row, outcome, lossAtStrikeMicro(perp, row.terms.strikeUsd), input.coverageBps, input.maxPremiumMicro, input.slippageBps, ms).ok;
      if (ok) lo = mid; else hi = mid - 1;
    }
    return lo;
  }
  function quote(owner, body = {}) {
    if (body.side !== 'long' && body.side !== 'short') fail(400, 'invalid-input', 'side must be long or short');
    const input = { side: body.side,
      sizeLots: int(body.sizeLots, 1, L.maxLots, 'sizeLots'),
      maxPremiumMicro: int(body.maxPremiumMicro, 1, L.maxPremiumMicro, 'maxPremiumMicro'),
      coverageBps: int(body.coverageBps, L.minCoverageBps, L.maxCoverageBps, 'coverageBps', 5000),
      slippageBps: int(body.slippageBps, L.minSlippageBps, L.maxSlippageBps, 'slippageBps', 100),
      leverage: int(body.leverage, 1, L.maxLeverage, 'leverage', 5),
      minSeconds: int(body.minSeconds, 0, 3600, 'minSeconds', 0), maxSeconds: int(body.maxSeconds, 0, 3600, 'maxSeconds', 1800) };
    if (input.minSeconds > input.maxSeconds) fail(400, 'invalid-input', 'minSeconds must not exceed maxSeconds');
    if (ops.entriesPaused) return unavailable('entries-paused');
    const ms = nowMs(), now = Math.floor(ms / 1000);
    const role = input.side === 'long' ? 'downside' : 'upside', outcome = input.side === 'long' ? 'yes' : 'no';
    const rows = venue.catalog(ms).filter(r => r.role === role);
    const routed = routeMarket(rows, now, { minSeconds: input.minSeconds, maxSeconds: input.maxSeconds, bufferSeconds: L.bufferSeconds });
    if (!routed) return unavailable(whyNoRoute(rows, now, input.minSeconds, input.maxSeconds));
    const row = rows.find(r => r.market === routed.market), book = venue.book(ms);
    const levels = input.side === 'long' ? book.asks : book.bids;
    const perpMaxLots = Math.min(L.maxLots, levels.reduce((s, [, qty]) => s + Math.round(qty * 100), 0));
    if (input.sizeLots > perpMaxLots) return unavailable('insufficient-perp-depth', { maxLots: perpMaxLots });
    const perp = { ...paperFill({ market: venue.perpMarket, book, side: input.side, quantityBase: input.sizeLots / 100 }), leverage: input.leverage };
    const strike = row.terms.strikeUsd;
    if (input.side === 'long' ? strike >= perp.entryPriceUsd : strike <= perp.entryPriceUsd) return unavailable('strike-not-adverse');
    const lossMicro = lossAtStrikeMicro(perp, strike);
    const hedge = solveHedge(row, outcome, lossMicro, input.coverageBps, input.maxPremiumMicro, input.slippageBps, ms);
    if (!hedge.ok) return unavailable('coverage-unreachable', { achievableCoverageBps: hedge.bestCoverageBps, limitedBy: hedge.limitedBy,
      maxLots: maxFeasibleLots(row, outcome, input.side, book, Math.min(input.sizeLots, perpMaxLots), input, ms) });
    const liqUsd = liquidation(perp, input.leverage);
    const liquidationBeforeHedgePays = input.side === 'long' ? liqUsd >= strike : liqUsd <= strike;
    const q = { quoteId: id(), kind: 'open', owner, input, createdAtMs: ms,
      expiresAtMs: Math.min(ms + L.quoteTtlMs, routed.quoteCutoffTs * 1000),
      market: { market: row.market, endTs: row.endTs, secondsRemaining: routed.secondsRemaining, lastEntryTs: routed.quoteCutoffTs,
        role, outcome, outcomeMint: row.outcomeMints[outcome], terms: row.terms },
      perp: { venue: 'phoenix', mode: 'paper', side: input.side, quantityBase: perp.quantityBase, sizeLots: input.sizeLots,
        entryPriceUsd: Math.round(perp.entryPriceUsd * 1e4) / 1e4, notionalUsd: Math.round(perp.notionalUsd * 100) / 100,
        entryFeeUsd: Math.round(perp.entryFeeUsd * 1e4) / 1e4, takerFeeRate: perp.takerFeeRate, slot: perp.slot, maxLots: perpMaxLots,
        leverage: input.leverage, liquidationEstimateUsd: liqUsd, stressPriceUsd: Math.round(stressPrice(perp, strike) * 100) / 100, lossAtStressUsd: lossMicro / 1e6 },
      hedge: { venue: 'pm-amm', cluster: venue.cluster, direction: outcome === 'yes' ? 'usdcToYes' : 'usdcToNo', ...hedge,
        maxPremiumMicro: input.maxPremiumMicro, requestedCoverageBps: input.coverageBps },
      scenarios: scenarios(perp, hedge, strike, outcome, liqUsd),
      warnings: [
        ...(liquidationBeforeHedgePays ? [{ code: 'liquidation-before-hedge-pays',
          message: `At ${input.leverage}x the paper perp is estimated to liquidate at $${liqUsd.toFixed(2)}, before the hedge strike $${strike.toFixed(2)}.` }] : []),
        { code: 'expiry-payout', message: 'The hedge pays only at the quarter-hour settlement. It cannot stop an earlier liquidation.' },
        { code: 'paper-perp', message: 'The perp leg is a simulated Phoenix paper fill. It is reported separately from the hedge receipt.' },
      ] };
    quotes.set(q.quoteId, { ...q, used: false, row });
    if (quotes.size > 2000) for (const [k, v] of quotes) if (v.expiresAtMs < ms) quotes.delete(k);
    return { state: 'quoted', ...q, owner: undefined };
  }

  // ---------- exits and claims ----------
  function ownedPosition(owner, positionId) {
    const p = positions.get(positionId);
    if (!p || p.owner !== owner) fail(404, 'position-not-found', 'No such position for this wallet');
    return p;
  }
  function exitQuote(owner, positionId, body = {}) {
    const p = ownedPosition(owner, positionId);
    if (p.hedge.state !== 'held') fail(409, 'no-hedge-exposure', 'This position has no hedge tokens to sell or claim');
    if (p.pendingIntentId) fail(409, 'intent-pending', 'An exit or claim is already in progress', { intentId: p.pendingIntentId });
    const slippageBps = int(body.slippageBps, L.minSlippageBps, L.maxSlippageBps, 'slippageBps', 100);
    const ms = nowMs(), now = Math.floor(ms / 1000), row = venue.findMarket(p.market, ms);
    const base = { quoteId: id(), owner, positionId, createdAtMs: ms, market: { market: p.market, endTs: p.endTs, outcome: p.outcome, outcomeMint: p.outcomeMint } };
    let q;
    if (p.endTs - now > L.exitBufferSeconds) {
      const proceeds = venue.sellProceeds(row, p.outcome, p.hedge.tokensMicro, ms);
      const book = venue.book(ms);
      const close = p.perp.state === 'open'
        ? paperFill({ market: venue.perpMarket, book, side: p.perp.side === 'long' ? 'short' : 'long', quantityBase: p.perp.quantityBase }) : null;
      q = { ...base, kind: 'exit', expiresAtMs: Math.min(ms + L.quoteTtlMs, (p.endTs - L.exitBufferSeconds) * 1000),
        hedge: { tokensMicro: p.hedge.tokensMicro, expectedProceedsMicro: proceeds, slippageBps,
          minProceedsMicro: Math.floor(proceeds * (10_000 - slippageBps) / 10_000) },
        perp: close ? { mode: 'paper', closePriceEstimateUsd: Math.round(close.entryPriceUsd * 1e4) / 1e4 } : null };
    } else if (now < p.endTs) {
      return { state: 'unavailable', reason: 'exit-window-closed', message: 'Selling closes 20 s before the cutoff. Claim after resolution.', atMs: ms };
    } else {
      const res = venue.resolution(row, ms);
      if (!res) return { state: 'unavailable', reason: 'awaiting-resolution', message: 'Waiting for the manual resolver.', secondsSinceObservation: now - p.endTs, atMs: ms };
      const payout = res.outcome === p.outcome ? p.hedge.tokensMicro : 0;
      q = { ...base, kind: 'claim', expiresAtMs: ms + L.quoteTtlMs, resolution: res,
        hedge: { tokensMicro: p.hedge.tokensMicro, expectedProceedsMicro: payout, minProceedsMicro: payout, slippageBps: 0 } };
    }
    quotes.set(q.quoteId, { ...q, used: false, row });
    return { state: 'quoted', ...q, owner: undefined };
  }
  function closePaperPerp(owner, positionId) {
    const p = ownedPosition(owner, positionId), ms = nowMs();
    if (p.perp.state !== 'open') fail(409, 'perp-not-open', 'The paper perp is already closed');
    if (p.hedge.state === 'held' && Math.floor(ms / 1000) < p.endTs - L.exitBufferSeconds)
      fail(409, 'use-paired-exit', 'While the hedge can still be sold, exit both legs together');
    closePerp(p, ms, 'perp-only');
    persist();
    return positionView(p);
  }
  function closePerp(p, ms, how) {
    const fill = paperFill({ market: venue.perpMarket, book: venue.book(ms), side: p.perp.side === 'long' ? 'short' : 'long', quantityBase: p.perp.quantityBase });
    const dir = p.perp.side === 'long' ? 1 : -1;
    const pnl = (fill.entryPriceUsd - p.perp.entryPriceUsd) * p.perp.quantityBase * dir - p.perp.entryFeeUsd - fill.entryFeeUsd;
    Object.assign(p.perp, { state: 'closed', closedHow: how, exitPriceUsd: Math.round(fill.entryPriceUsd * 1e4) / 1e4,
      exitFeeUsd: Math.round(fill.entryFeeUsd * 1e4) / 1e4, paperPnlUsd: Math.round(pnl * 100) / 100, closedAtMs: ms, exitSlot: fill.slot });
  }

  // ---------- intents ----------
  function ownedIntent(owner, intentId) {
    const it = intents.get(intentId);
    if (!it || it.owner !== owner) fail(404, 'intent-not-found', 'No such intent for this wallet');
    return it;
  }
  function createIntent(owner, body = {}) {
    const { clientIntentId, quoteId } = body;
    if (typeof clientIntentId !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(clientIntentId)) fail(400, 'invalid-input', 'clientIntentId must be 16-64 URL-safe characters');
    if (typeof quoteId !== 'string') fail(400, 'invalid-input', 'quoteId is required');
    const key = `${owner}:${clientIntentId}`;
    if (byClient.has(key)) {
      const it = intents.get(byClient.get(key));
      if (it.quoteId !== quoteId) fail(409, 'client-intent-conflict', 'This clientIntentId already belongs to a different quote', { intentId: it.intentId });
      return view(refresh(it));
    }
    const q = quotes.get(quoteId), ms = nowMs();
    if (!q || (q.owner !== null && q.owner !== owner)) fail(404, 'quote-not-found', 'Quote not found. Request a new quote.');
    if (ms >= q.expiresAtMs) fail(410, 'quote-expired', 'This quote has expired. Request a new quote.');
    if (q.used) fail(409, 'quote-used', 'This quote is already attached to an intent');
    if (q.kind === 'open' && ops.entriesPaused) fail(409, 'entries-paused', 'New hedged entries are paused');
    let fields, simulation, review;
    const bh = venue.blockhash(), common = { v: 1, cluster: venue.cluster, genesis: venue.genesis, feePayer: owner, program: PM_PROGRAM,
      market: q.market.market, collateralMint: MUSDC_MINT, outcomeMint: q.market.outcomeMint,
      recentBlockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight };
    const musdcAta = fixtureAddress('ata', owner, MUSDC_MINT), outAta = fixtureAddress('ata', owner, q.market.outcomeMint);
    if (q.kind === 'open') {
      const out = venue.buyOut(q.row, q.market.outcome, q.hedge.premiumMicro, ms);
      if (out < q.hedge.minOutputMicro) fail(409, 'simulation-failed', 'The pool moved past your slippage limit. Request a new quote.', { simulatedOutputMicro: out, minOutputMicro: q.hedge.minOutputMicro });
      fields = { ...common, kind: 'open', instruction: 'buy', direction: q.hedge.direction, amountInMicro: q.hedge.premiumMicro,
        minOutputMicro: q.hedge.minOutputMicro, source: musdcAta, destination: outAta };
      simulation = { ok: true, simulatedOutputMicro: out, unitsConsumed: 61_250, atMs: ms };
    } else {
      const out = q.kind === 'exit' ? venue.sellProceeds(q.row, q.market.outcome, q.hedge.tokensMicro, ms) : q.hedge.expectedProceedsMicro;
      if (out < q.hedge.minProceedsMicro) fail(409, 'simulation-failed', 'The pool moved past your slippage limit. Request a new exit quote.', { simulatedOutputMicro: out });
      fields = { ...common, kind: q.kind, instruction: q.kind === 'exit' ? 'sell' : 'claim', amountInMicro: q.hedge.tokensMicro,
        minOutputMicro: q.hedge.minProceedsMicro, source: outAta, destination: musdcAta, positionId: q.positionId };
      simulation = { ok: true, simulatedOutputMicro: out, unitsConsumed: q.kind === 'exit' ? 58_900 : 31_400, atMs: ms };
    }
    const intentId = id();
    fields.intentId = intentId;
    const message = venue.buildMessage(fields);
    review = {
      summary: [
        ['Cluster', `${venue.cluster} (${venue.genesis})`], ['Fee payer and signer', owner], ['Program', PM_PROGRAM],
        ['Instruction', fields.instruction], ['Market', fields.market], ['Pays', fields.kind === 'open' ? amt(fields.amountInMicro, 'mUSDC') : amt(fields.amountInMicro, q.market.outcome.toUpperCase())],
        ['Receives at least', fields.kind === 'open' ? amt(fields.minOutputMicro, q.market.outcome.toUpperCase()) : amt(fields.minOutputMicro, 'mUSDC')],
        ['From account', fields.source], ['To account', fields.destination], ['Network fee', '5000 lamports (+ token account rent on first buy)'],
        ['Valid until block height', String(fields.lastValidBlockHeight)],
      ].map(([label, value]) => ({ label, value })),
      checks: [
        ['genesis', fields.genesis === venue.genesis], ['fee-payer-is-session-wallet', fields.feePayer === owner],
        ['program-allowlisted', fields.program === PM_PROGRAM], ['collateral-mint', fields.collateralMint === MUSDC_MINT],
        ['accounts-owned-by-wallet', fields.source.length > 0 && fields.destination.length > 0],
        ['within-premium-limit', fields.kind !== 'open' || fields.amountInMicro <= q.hedge.maxPremiumMicro],
        ['minimum-output-from-slippage', fields.minOutputMicro > 0 || fields.kind === 'claim'], ['simulated-unsigned', simulation.ok],
      ].map(([check, ok]) => ({ check, ok })),
    };
    if (!review.checks.every(c => c.ok)) fail(409, 'review-failed', 'Transaction review failed', { checks: review.checks });
    const it = { intentId, owner, clientIntentId, quoteId, kind: q.kind, positionId: q.positionId ?? null, state: 'awaiting-signature',
      createdAtMs: ms, messageB64: message.toString('base64'), reviewHash: sha(message), fields, review, simulation,
      quote: { market: q.market, perp: q.perp ?? null, hedge: q.hedge, input: q.input ?? null },
      signature: null, receipt: null, failure: null, history: [{ state: 'awaiting-signature', atMs: ms }] };
    q.used = true;
    intents.set(intentId, it); byClient.set(key, intentId);
    if (it.positionId) positions.get(it.positionId).pendingIntentId = intentId;
    persist();
    return view(it);
  }

  function submit(owner, intentId, body = {}) {
    const it = ownedIntent(owner, intentId);
    const b64 = body.signedTransaction;
    if (typeof b64 !== 'string' || b64.length > 4096 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) fail(400, 'malformed-transaction', 'signedTransaction must be base64');
    const parts = venue.splitSigned(Buffer.from(b64, 'base64'));
    if (!parts) fail(400, 'malformed-transaction', 'Expected one signature followed by the message');
    const signature = bs58.encode(parts.signature);
    if (it.signature) {
      if (it.signature !== signature) fail(409, 'already-signed', 'A different signature is already recorded for this intent', { signature: it.signature });
      return view(refresh(it)); // replay: report what happened to the original, never send again
    }
    if (it.state !== 'awaiting-signature') fail(409, 'not-awaiting-signature', `Intent is ${it.state}`);
    if (!parts.message.equals(Buffer.from(it.messageB64, 'base64'))) fail(400, 'message-mismatch', 'The wallet signed something other than the reviewed transaction');
    const key = createPublicKey({ format: 'der', type: 'spki', key: Buffer.concat([spkiPrefix, Buffer.from(bs58.decode(owner))]) });
    if (!verify(null, parts.message, key, parts.signature)) fail(400, 'bad-signature', 'Signature does not verify for this wallet');
    if (venue.height() > it.fields.lastValidBlockHeight) { setState(it, 'expired', { failure: { reason: 'blockhash-expired-before-send' } }); persist(); return view(it); }
    setState(it, 'submitting', { signature, submittedAtMs: nowMs() });
    persist(); // durable before the send
    const ms = nowMs(), row = venue.findMarket(it.fields.market, ms), outcome = it.quote.market.outcome;
    let receipt;
    if (it.kind === 'open') {
      const out = venue.buyOut(row, outcome, it.fields.amountInMicro, ms);
      receipt = { musdcDelta: -it.fields.amountInMicro, outcomeDelta: out, mint: it.fields.outcomeMint, belowMinimum: out < it.fields.minOutputMicro };
    } else {
      const out = it.kind === 'exit' ? venue.sellProceeds(row, outcome, it.fields.amountInMicro, ms) : it.quote.hedge.expectedProceedsMicro;
      receipt = { musdcDelta: out, outcomeDelta: -it.fields.amountInMicro, mint: it.fields.outcomeMint, belowMinimum: out < it.fields.minOutputMicro };
    }
    try {
      venue.send(Buffer.from(b64, 'base64'), { receipt });
      setState(it, 'submitted');
    } catch (e) {
      if (e.code === 'transport-lost') setState(it, 'unknown', { failure: { reason: 'rpc-response-lost', note: 'The send may have landed. Recover by signature; do not sign again.' } });
      else if (e.code === 'blockhash-expired') setState(it, 'expired', { failure: { reason: 'blockhash-expired' } });
      else setState(it, 'failed', { failure: { reason: e.code ?? 'send-error', message: e.message } });
    }
    persist();
    return view(it); // report the send outcome as observed; status and recover refresh it
  }

  function refresh(it) {
    if (it.state === 'awaiting-signature' && venue.height() > it.fields.lastValidBlockHeight) {
      setState(it, 'expired', { failure: { reason: 'not-signed-before-blockhash-expiry' } }); release(it); persist(); return it;
    }
    if (!PENDING.has(it.state)) return it;
    const r = venue.lookup(it.signature);
    if (!r.found) {
      if (r.blockHeight > it.fields.lastValidBlockHeight) {
        setState(it, 'expired', { failure: { reason: 'never-landed', note: 'The blockhash expired without this signature landing. Nothing was traded; you can request a new quote.' } });
        release(it); persist();
      }
      return it;
    }
    if (r.commitment !== 'finalized') {
      if (it.state !== 'confirming' || it.commitment !== r.commitment) { setState(it, 'confirming', { commitment: r.commitment, slot: r.slot }); persist(); }
      return it;
    }
    if (r.err) {
      setState(it, 'failed', { commitment: 'finalized', slot: r.slot, failure: { reason: 'on-chain-error', err: r.err, feeLamports: r.receipt.feeLamports } });
      release(it); persist(); return it;
    }
    const rc = r.receipt, f = it.fields;
    const ok = rc.mint === f.outcomeMint && (it.kind === 'open'
      ? rc.musdcDelta === -f.amountInMicro && rc.outcomeDelta >= f.minOutputMicro
      : rc.outcomeDelta === -f.amountInMicro && rc.musdcDelta >= f.minOutputMicro);
    if (!ok) { setState(it, 'needs-review', { commitment: 'finalized', slot: r.slot, receipt: rc, failure: { reason: 'receipt-mismatch' } }); persist(); return it; }
    setState(it, 'finalized', { commitment: 'finalized', slot: r.slot, finalizedAtMs: r.finalizedAtMs, receipt: rc,
      vsQuote: { expectedOutputMicro: it.kind === 'open' ? it.quote.hedge.expectedOutputMicro : it.quote.hedge.expectedProceedsMicro,
        minOutputMicro: f.minOutputMicro, actualOutputMicro: it.kind === 'open' ? rc.outcomeDelta : rc.musdcDelta,
        secondsToFinality: Math.round((r.finalizedAtMs - it.submittedAtMs) / 100) / 10 } });
    applyFinalized(it, r);
    persist();
    return it;
  }
  function release(it) { if (it.positionId) { const p = positions.get(it.positionId); if (p?.pendingIntentId === it.intentId) p.pendingIntentId = null; } }
  function applyFinalized(it, r) {
    if (it.kind === 'open') {
      const positionId = `pos_${it.intentId}`, q = it.quote;
      let fill = null, unfilled = null;
      try { fill = paperFill({ market: venue.perpMarket, book: venue.book(r.landedAtMs), side: q.perp.side, quantityBase: q.perp.quantityBase }); }
      catch (e) { unfilled = e.message; } // the hedge is final; report the paper leg honestly instead of inventing a fill
      positions.set(positionId, { positionId, owner: it.owner, openIntentId: it.intentId, openSignature: it.signature, openedAtMs: r.finalizedAtMs,
        market: q.market.market, endTs: q.market.endTs, outcome: q.market.outcome, outcomeMint: q.market.outcomeMint, terms: q.market.terms,
        pendingIntentId: null,
        hedge: { state: 'held', tokensMicro: it.receipt.outcomeDelta, premiumMicro: it.fields.amountInMicro, minOutputMicro: it.fields.minOutputMicro,
          expectedOutputMicro: q.hedge.expectedOutputMicro, feeLamports: it.receipt.feeLamports, rentLamports: it.receipt.rentLamports },
        perp: fill ? { state: 'open', mode: 'paper', side: q.perp.side, quantityBase: q.perp.quantityBase, leverage: q.perp.leverage,
          quotedEntryPriceUsd: q.perp.entryPriceUsd, entryPriceUsd: Math.round(fill.entryPriceUsd * 1e4) / 1e4,
          entryFeeUsd: Math.round(fill.entryFeeUsd * 1e4) / 1e4, liquidationEstimateUsd: q.perp.liquidationEstimateUsd, fillSlot: fill.slot }
          : { state: 'not-filled', mode: 'paper', side: q.perp.side, quantityBase: q.perp.quantityBase, reason: unfilled,
            quotedEntryPriceUsd: q.perp.entryPriceUsd, entryPriceUsd: q.perp.entryPriceUsd, entryFeeUsd: 0, liquidationEstimateUsd: q.perp.liquidationEstimateUsd } });
      it.positionId = positionId;
      return;
    }
    const p = positions.get(it.positionId);
    p.pendingIntentId = null;
    if (it.kind === 'exit') {
      Object.assign(p.hedge, { state: 'sold', proceedsMicro: it.receipt.musdcDelta, exitSignature: it.signature, exitFeeLamports: it.receipt.feeLamports });
      if (p.perp.state === 'open') closePerp(p, r.landedAtMs, 'paired-exit');
    } else {
      Object.assign(p.hedge, { state: 'claimed', proceedsMicro: it.receipt.musdcDelta, claimSignature: it.signature, claimFeeLamports: it.receipt.feeLamports });
    }
  }
  function reject(owner, intentId) {
    const it = ownedIntent(owner, intentId);
    if (it.state === 'awaiting-signature' && !it.signature) { setState(it, 'rejected'); release(it); persist(); }
    return view(it);
  }
  const status = (owner, intentId) => view(refresh(ownedIntent(owner, intentId)));
  function recover(owner, clientIntentId) {
    const iid = byClient.get(`${owner}:${clientIntentId}`);
    if (!iid) fail(404, 'intent-not-found', 'No intent with this clientIntentId for this wallet. Nothing was submitted under it.');
    return view(refresh(intents.get(iid)));
  }
  const list = (owner, limit = 50) => [...intents.values()].filter(it => it.owner === owner)
    .sort((a, b) => b.createdAtMs - a.createdAtMs).slice(0, limit).map(it => view(refresh(it)));
  const pending = owner => [...intents.values()].filter(it => it.owner === owner && !TERMINAL.has(it.state)).map(it => view(refresh(it)));

  function view(it) {
    const { owner, ...rest } = it;
    return { ...rest, terminal: TERMINAL.has(it.state), safeToRequote: ['expired', 'rejected', 'failed'].includes(it.state),
      messageB64: it.state === 'awaiting-signature' ? it.messageB64 : undefined };
  }
  // Where the money went and what each leg is worth now. Paper USD and mUSDC stay in their own units.
  // perp: in = margin + entry fee; now = margin + price P&L at the mark (open) or in + realized paper P&L (closed).
  // hedge: in = premium; now = sell value before expiry, payout after resolution, proceeds once sold/claimed,
  // null while awaiting the resolver (unknown is not zero).
  function money(p, live, resolution) {
    const c = x => Math.round(x * 100) / 100, perp = p.perp, filled = perp.state !== 'not-filled';
    const marginUsd = filled ? c(perp.entryPriceUsd * perp.quantityBase / (perp.leverage || 1)) : 0;
    const perpIn = c(marginUsd + (perp.entryFeeUsd || 0));
    const perpNow = !filled ? 0 : perp.state === 'open' ? c(perpIn + live.paperPerpPnlUsd) : c(perpIn + perp.paperPnlUsd);
    const h = p.hedge;
    let hedgeNowMicro, hedgeBasis;
    if (h.state !== 'held') { hedgeNowMicro = h.proceedsMicro; hedgeBasis = h.state; }
    else if (live.hedgeMarkMicro !== null) { hedgeNowMicro = live.hedgeMarkMicro; hedgeBasis = 'sell-value'; }
    else if (resolution) { hedgeNowMicro = resolution.outcome === p.outcome ? h.tokensMicro : 0; hedgeBasis = 'payout'; }
    else { hedgeNowMicro = null; hedgeBasis = 'awaiting-resolution'; }
    return { perp: { marginUsd, feeUsd: c(perp.entryFeeUsd || 0), inUsd: perpIn, nowUsd: perpNow, basis: perp.state === 'open' ? 'mark' : perp.state },
      hedge: { inMicro: h.premiumMicro, nowMicro: hedgeNowMicro, basis: hedgeBasis } };
  }
  function positionView(p) {
    const ms = nowMs(), now = Math.floor(ms / 1000);
    const hedgeExposure = p.hedge.state === 'held', perpExposure = p.perp.state === 'open';
    let state;
    if (!hedgeExposure && !perpExposure) state = 'closed';
    else if (p.pendingIntentId) state = intents.get(p.pendingIntentId)?.kind === 'claim' ? 'claiming' : 'exiting';
    else if (hedgeExposure && now >= p.endTs) state = venue.resolution(venue.findMarket(p.market, ms), ms) ? 'claimable' : 'awaiting-resolution';
    else if (!hedgeExposure) state = 'perp-only';
    else if (!perpExposure) state = 'hedge-only';
    else state = 'open';
    const row = venue.findMarket(p.market, ms), dir = p.perp.side === 'long' ? 1 : -1, mark = venue.mark(ms);
    const live = {
      markUsd: mark, secondsToExpiry: p.endTs - now,
      paperPerpPnlUsd: perpExposure ? Math.round(((mark - p.perp.entryPriceUsd) * p.perp.quantityBase * dir - p.perp.entryFeeUsd) * 100) / 100 : p.perp.paperPnlUsd,
      hedgeMarkMicro: hedgeExposure && now < p.endTs ? venue.sellProceeds(row, p.outcome, p.hedge.tokensMicro, ms) : null,
    };
    const resolution = now >= p.endTs ? venue.resolution(row, ms) : null;
    const { owner, ...rest } = p;
    return { ...rest, state, exposure: { hedge: hedgeExposure, perp: perpExposure }, live, money: money(p, live, resolution),
      asOf: { atMs: ms, slot: venue.height(ms), sources: LIVE_SOURCES }, resolution };
  }
  const listPositions = owner => [...positions.values()].filter(p => p.owner === owner).sort((a, b) => b.openedAtMs - a.openedAtMs).map(positionView);
  const position = (owner, positionId) => positionView(ownedPosition(owner, positionId));

  function markets() {
    const ms = nowMs(), now = Math.floor(ms / 1000);
    return { atMs: ms, cluster: venue.cluster, entriesPaused: ops.entriesPaused, bufferSeconds: L.bufferSeconds, markUsd: venue.mark(ms),
      markets: venue.catalog(ms).map(r => ({ market: r.market, role: r.role, state: r.state, endTs: r.endTs,
        secondsRemaining: r.endTs - now, lastEntryTs: r.endTs - L.bufferSeconds,
        enterable: r.state === 'ready' && r.endTs - now > L.bufferSeconds && !ops.entriesPaused,
        depthMicro: r.depthMicro, terms: r.terms })) };
  }
  function setOps(patch) {
    if (patch.entriesPaused !== undefined) ops.entriesPaused = !!patch.entriesPaused;
    persist();
    return { ...ops };
  }

  // One read for the live stream, stamped with the clock and slot it was taken at.
  function snapshot(owner) {
    const ms = nowMs();
    const out = { atMs: ms, slot: venue.height(ms), markets: markets() };
    if (owner) { out.positions = listPositions(owner); out.intents = list(owner); }
    return out;
  }

  return { snapshot, quote, exitQuote, closePaperPerp, createIntent, submit, status, recover, pending, list, reject,
    positions: listPositions, position, markets, setOps, ops: () => ({ ...ops }), limits: L };
}

module.exports = { createIntentCoordinator, ApiError, LIMITS, PM_PROGRAM, MUSDC_MINT };
