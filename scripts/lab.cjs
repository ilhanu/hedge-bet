'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { connectPmDevnet } = require('../src/venues.cjs');
const { phoenixTape } = require('../src/phoenix-tape.cjs');
const { evaluate, closePaper, replayPm } = require('../src/lab.cjs');
const { appendEvent, readJournal } = require('../src/journal.cjs');
const file = process.env.HEDGE_LAB_JOURNAL ?? path.resolve(__dirname, '../.lab/events.jsonl');

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'summary' || command === 'replay' || command === 'sweep') {
    const events = readJournal(file);
    if (command === 'sweep') {
      const overrides = JSON.parse(fs.readFileSync(args[0], 'utf8'));
      // Analysis settings only. Do not let an override certify an unreviewed market or change freshness gates.
      const allowed = new Set(['side', 'capitalUsd', 'leverage', 'coverage', 'maxPremiumMicro', 'premiumsMicro',
        'slippageBps', 'worstPriceBps', 'minTimeLeftSec', 'stressExitUsd', 'stressSettlementUsd', 'fundingCostUsd']);
      if (Object.keys(overrides).some(key => !allowed.has(key))) throw new Error('Unsupported scenario override');
      for (const e of events.filter(e => e.kind === 'paper-liquidity-sample')) {
        const { tape, settings, pm, clockMs, evaluation } = e.payload;
        if (['market-missing', 'stale-pm-slot'].includes(evaluation.status)) continue;
        const result = evaluate({ tape, settings: { ...settings, ...overrides }, pm: replayPm(pm), clockMs });
        console.log(JSON.stringify({ sampleId: e.id, ...result }));
      }
      return;
    }
    if (command === 'replay') {
      let verified = 0;
      for (const e of events.filter(e => e.kind === 'paper-liquidity-sample')) {
        const { tape, settings, pm, clockMs, evaluation } = e.payload;
        if (['market-missing', 'stale-pm-slot'].includes(evaluation.status)) continue;
        const actual = evaluate({ tape, settings, pm: replayPm(pm), clockMs });
        if (JSON.stringify(actual) !== JSON.stringify(evaluation)) throw new Error('Replay mismatch: ' + e.id);
        verified++;
      }
      console.log(JSON.stringify({ replayedSamples: verified }));
      return;
    }
    const counts = {};
    for (const e of events) counts[e.kind] = (counts[e.kind] || 0) + 1;
    console.log(JSON.stringify({ records: events.length, counts }, null, 2));
    return;
  }
  const pm = await connectPmDevnet(process.env.PM_DEVNET_RPC);
  if (command === 'discover') {
    const markets = await pm.discover();
    console.log(JSON.stringify(markets.filter(m => /\bSOL\b/i.test(m.name)).slice(0, 20), null, 2));
    return;
  }
  if (command === 'receipt') {
    const [signature, wallet] = args;
    if (!signature || !wallet) throw new Error('Usage: receipt <devnet signature> <wallet pubkey>');
    const id = 'devnet:' + signature + ':' + wallet;
    if (readJournal(file).some(e => e.id === id)) return console.log('Already recorded');
    const receipt = await pm.readReceipt(signature, wallet);
    appendEvent(file, 'devnet-wallet-token-deltas', receipt, id);
    console.log('Recorded finalized devnet wallet deltas');
    return;
  }
  if (command !== 'run') throw new Error('Use run <config.json> [sampleCount], discover, receipt, summary, replay, or sweep');
  const settings = JSON.parse(fs.readFileSync(args[0], 'utf8'));
  const count = Number(args[1] ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error('sampleCount must be 1–100');
  const signal = AbortSignal.timeout((count * 20 + 10) * 1000);
  let picked = settings.approvedMarket?.address ?? settings.diagnosticMarket ?? null;
  if (picked === 'auto-sol') {
    const found = (await pm.discover()).filter(m => /\bSOL\b/i.test(m.name)).sort((a,b) => a.endTs - b.endTs)[0];
    if (!found) throw new Error('No live seeded SOL-title pool found for diagnostics');
    picked = found.address;
  }
  let recorded = 0;
  let paper;
  let previousPmSlot = 0;
  for await (const tape of phoenixTape({ symbol: settings.symbol, signal })) {
    const snap = picked ? await pm.capture(picked) : null;
    const clockMs = Date.now();
    const evaluation = snap && snap.meta.slot < previousPmSlot
      ? { status: 'stale-pm-slot', rows: [] } : evaluate({ tape, settings, pm: snap, clockMs });
    if (snap) previousPmSlot = Math.max(previousPmSlot, snap.meta.slot);
    if (picked && !snap) evaluation.status = 'market-missing';
    const id = appendEvent(file, 'paper-liquidity-sample', { tape, settings, pm: snap?.meta ?? null, clockMs, evaluation });
    console.log(JSON.stringify({ id, status: evaluation.status, timing: evaluation.timing,
      paperScenarios: evaluation.rows.length, liveDevnetQuotes: evaluation.rows.filter(r => r.pmBuy).length }));
    if (count > 1 && recorded === 0) {
      const selected = evaluation.rows.find(row => row.premiumMicro === (settings.paperPremiumMicro ?? 0));
      if (selected) paper = { fill: selected.perp, id: appendEvent(file, 'paper-position-open',
        { sampleId: id, fill: selected.perp, hypotheticalHedgeBudgetMicro: selected.premiumMicro, hedgeExecuted: false }) };
    }
    if (paper && recorded === count - 1) {
      const exit = closePaper(paper.fill, tape, settings, clockMs);
      appendEvent(file, 'paper-position-exit-attempt', { sampleId: id, paperPositionId: paper.id, ...exit });
      console.log(JSON.stringify({ paperExit: exit.status, paperPnlUsd: exit.netPaperPnlUsd }));
    }
    if (++recorded >= count) break;
  }
  if (recorded !== count) throw new Error('WebSocket ended before requested sample count');
}
main().catch(e => {
  // Avoid exposing credentials possibly included in network error strings.
  console.error(String(e.message).replace(/https?:\/\/[^\s]+/g, '[endpoint]'));
  process.exitCode = 1;
});
