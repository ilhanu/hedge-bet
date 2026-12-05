'use strict';
// Deterministic fixture venue for frontend and intent-flow development.
// It stands in for a paper Phoenix book, a quarter-hour pm-AMM ladder and a
// cluster that lands, loses or fails transactions on request. Nothing here
// touches a network, signs, or represents real market data or results.
const { createHash } = require('node:crypto');
const bs58 = require('bs58');
const { SOL_USD, RULE } = require('./settlement.cjs');
const { WINDOW_SECONDS } = require('./factory-window.cjs');

const FIXTURE_GENESIS = 'FixtureGenesis111111111111111111111111111111';
const PERP = Object.freeze({ symbol: 'SOL', marketStatus: 'active', baseLotsDecimals: 2, takerFee: 0.0005,
  marketPubkey: 'FixturePhoenixSo1Perp111111111111111111111' });
const SCENARIOS = ['normal', 'lost-response', 'on-chain-failure', 'never-lands', 'slow-finality'];
const MAGIC = Buffer.from('HBFIX1');
const SLOT_MS = 400, VALID_BLOCKS = 150, FEE_LAMPORTS = 5000, RENT_LAMPORTS = 2039280;

const sha = (...parts) => createHash('sha256').update(parts.join('|')).digest();
const unit = (...parts) => sha(...parts).readUInt32BE(0) / 2 ** 32;
const fixtureAddress = (...parts) => bs58.encode(sha('addr', ...parts));
// Standard normal CDF (Abramowitz–Stegun 26.2.17), fixture pricing only.
function phi(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp(-z * z / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}

function createFixtureVenue({ now = Date.now, markUsd = 211.5 } = {}) {
  const control = { scenario: 'normal', clockOffsetMs: 0, successorMissing: false, thinPools: false };
  const ledger = new Map(); // signature -> landed transaction
  const rentPaid = new Set();
  const clock = () => now() + control.clockOffsetMs;
  const height = (ms = clock()) => Math.floor(ms / SLOT_MS);

  // A slow deterministic drift so quotes move between refreshes.
  function mark(ms = clock()) {
    const minute = Math.floor(ms / 60000);
    return Math.round((markUsd + Math.sin(minute / 7) * 0.9 + (unit('m', minute) - 0.5) * 0.3) * 100) / 100;
  }
  function book(ms = clock()) {
    const m = mark(ms), half = 0.03, levels = [];
    for (let i = 0; i < 12; i++) levels.push([Math.round((half + i * 0.04) * 100) / 100, 0.5 + i * 0.5]);
    return { symbol: 'SOL', slot: height(ms), venueTimeMs: ms,
      bids: levels.map(([d, q]) => [Math.round((m - d) * 100) / 100, q]),
      asks: levels.map(([d, q]) => [Math.round((m + d) * 100) / 100, q]) };
  }

  // Ladder of the next three quarter-hour expiries. One strike per side per expiry.
  function catalog(ms = clock()) {
    const nowS = Math.floor(ms / 1000), first = Math.ceil((nowS + 1) / WINDOW_SECONDS) * WINDOW_SECONDS;
    const rows = [];
    for (let i = 0; i < 3; i++) {
      const endTs = first + i * WINDOW_SECONDS, ref = mark(endTs * 1000 - WINDOW_SECONDS * 1000);
      const state = i === 0 ? 'ready' : i === 1 ? (control.successorMissing ? 'planned' : 'ready') : 'seeded';
      // Two strikes per expiry, both "YES = strictly below strike": a downside strike that longs
      // hedge by buying YES, and an upside strike that shorts hedge by buying NO.
      for (const role of ['downside', 'upside']) {
        const strikeUsd = role === 'downside' ? Math.floor(ref * 0.9965 * 4) / 4 : Math.ceil(ref * 1.0035 * 4) / 4;
        rows.push({
          market: fixtureAddress('market', endTs, role), state, reviewed: true, fresh: true,
          // Markets are seeded one window ahead, so the successor is already trading.
          executable: state === 'ready', startTs: endTs - 2 * WINDOW_SECONDS, endTs, role,
          depthMicro: (control.thinPools ? 40 : 300) * 1e6,
          outcomeMints: { yes: fixtureAddress('yes-mint', endTs, role), no: fixtureAddress('no-mint', endTs, role) },
          terms: { version: 'sol-qh-v1', underlying: 'SOL/USD', feedId: SOL_USD, settlementRule: RULE,
            observationTs: endTs, tradingCutoffTs: endTs, strikeUsd, strikeMicro: String(Math.round(strikeUsd * 1e6)),
            comparator: 'below', yesMeans: `SOL/USD strictly below $${strikeUsd.toFixed(2)} at observation`,
            noMeans: `SOL/USD at or above $${strikeUsd.toFixed(2)}, including equality`,
            resolver: 'fixture-resolver (manual, separate key)' },
        });
      }
    }
    return rows;
  }
  // Probability the event of `outcome` occurs at T, fixture lognormal with 60% annual vol.
  function probability(row, outcome, ms = clock()) {
    const t = Math.max(1, row.endTs - ms / 1000), sd = 0.6 * Math.sqrt(t / 31536000);
    const below = phi(Math.log(row.terms.strikeUsd / mark(ms)) / sd);
    return Math.min(0.98, Math.max(0.02, outcome === 'yes' ? below : 1 - below));
  }
  const POOL_FEE = 0.01;
  function buyOut(row, outcome, premiumMicro, ms) {
    const p = probability(row, outcome, ms);
    return Math.floor(premiumMicro * (1 - POOL_FEE) / (p * (1 + premiumMicro / row.depthMicro)));
  }
  function sellProceeds(row, outcome, tokensMicro, ms) {
    const p = probability(row, outcome, ms), depthTokens = row.depthMicro / p;
    return Math.floor(tokensMicro * p * (1 - POOL_FEE) / (1 + tokensMicro / depthTokens));
  }
  // Fixture resolution: deterministic settlement price, resolved 30 s after T.
  function resolution(row, ms = clock()) {
    if (ms < (row.endTs + 30) * 1000) return null;
    const settle = Math.round(mark(row.endTs * 1000 - 1) * (1 + (unit('settle', row.endTs) - 0.5) * 0.012) * 100) / 100;
    return { settlementPriceUsd: settle, outcome: settle < row.terms.strikeUsd ? 'yes' : 'no',
      resolvedAtMs: (row.endTs + 30) * 1000, evidence: `fixture-pyth-${row.endTs}` };
  }
  function findMarket(market, ms = clock()) {
    // Markets stay addressable after they leave the forward ladder.
    for (let back = 0; back < 8; back++) {
      const rows = catalog(ms - back * WINDOW_SECONDS * 1000);
      const row = rows.find(r => r.market === market);
      if (row) return row;
    }
    return null;
  }

  function blockhash() {
    const h = height();
    return { blockhash: bs58.encode(sha('bh', h)), lastValidBlockHeight: h + VALID_BLOCKS };
  }
  function buildMessage(fields) {
    return Buffer.concat([MAGIC, Buffer.from(JSON.stringify(fields))]);
  }
  function parseMessage(bytes) {
    if (!bytes.subarray(0, MAGIC.length).equals(MAGIC)) return null;
    try { return JSON.parse(bytes.subarray(MAGIC.length).toString('utf8')); } catch { return null; }
  }
  // Wire format: shortvec(1) || signature(64) || message.
  function splitSigned(wire) {
    if (!Buffer.isBuffer(wire) || wire.length < 66 || wire[0] !== 1) return null;
    return { signature: wire.subarray(1, 65), message: wire.subarray(65) };
  }

  // Land (or not) a signed transaction according to the active scenario.
  function send(wire, { receipt }) {
    const parts = splitSigned(wire);
    if (!parts) throw Object.assign(new Error('malformed transaction'), { code: 'malformed' });
    const signature = bs58.encode(parts.signature), scenario = control.scenario, at = clock();
    const msg = parseMessage(parts.message);
    if (ledger.has(signature)) return { signature, duplicate: true };
    if (scenario === 'never-lands') throw Object.assign(new Error('response lost'), { code: 'transport-lost', signature });
    if (height(at) > msg.lastValidBlockHeight) throw Object.assign(new Error('blockhash expired'), { code: 'blockhash-expired' });
    const failed = scenario === 'on-chain-failure' || receipt.belowMinimum === true;
    let rent = 0;
    if (!failed && receipt.outcomeDelta > 0 && !rentPaid.has(msg.feePayer + receipt.mint)) { rentPaid.add(msg.feePayer + receipt.mint); rent = RENT_LAMPORTS; }
    ledger.set(signature, { signature, slot: height(at), landedAtMs: at, scenario,
      err: failed ? 'SlippageExceeded: output below minimum' : null,
      receipt: failed ? { musdcDelta: 0, outcomeDelta: 0, mint: receipt.mint, feeLamports: FEE_LAMPORTS, rentLamports: 0 }
        : { musdcDelta: receipt.musdcDelta, outcomeDelta: receipt.outcomeDelta, mint: receipt.mint,
          feeLamports: FEE_LAMPORTS, rentLamports: rent } });
    if (scenario === 'lost-response') throw Object.assign(new Error('response lost'), { code: 'transport-lost', signature });
    return { signature };
  }
  // getSignatureStatuses + getTransaction, fixture style.
  function lookup(signature, ms = clock()) {
    const tx = ledger.get(signature);
    if (!tx) return { found: false, blockHeight: height(ms) };
    const slow = tx.scenario === 'slow-finality';
    const age = ms - tx.landedAtMs;
    const commitment = age >= (slow ? 20000 : 3000) ? 'finalized' : age >= (slow ? 2000 : 1200) ? 'confirmed' : 'processed';
    return { found: true, commitment, slot: tx.slot, err: tx.err, landedAtMs: tx.landedAtMs,
      confirmedAtMs: tx.landedAtMs + (slow ? 2000 : 1200), finalizedAtMs: commitment === 'finalized' ? tx.landedAtMs + (slow ? 20000 : 3000) : null,
      receipt: commitment === 'finalized' ? tx.receipt : null, blockHeight: height(ms) };
  }
  function setControl(patch) {
    if (patch.scenario !== undefined) { if (!SCENARIOS.includes(patch.scenario)) throw new RangeError('unknown scenario'); control.scenario = patch.scenario; }
    if (patch.clockOffsetMs !== undefined) { if (!Number.isSafeInteger(patch.clockOffsetMs) || Math.abs(patch.clockOffsetMs) > 864e5) throw new RangeError('bad offset'); control.clockOffsetMs = patch.clockOffsetMs; }
    if (patch.successorMissing !== undefined) control.successorMissing = !!patch.successorMissing;
    if (patch.thinPools !== undefined) control.thinPools = !!patch.thinPools;
    return { ...control };
  }
  return { cluster: 'fixture', genesis: FIXTURE_GENESIS, perpMarket: PERP, clock, height, mark, book, catalog,
    findMarket, probability, buyOut, sellProceeds, resolution, blockhash, buildMessage, parseMessage, splitSigned,
    send, lookup, control: () => ({ ...control }), setControl, scenarios: SCENARIOS };
}

module.exports = { createFixtureVenue, FIXTURE_GENESIS, SCENARIOS, fixtureAddress };
