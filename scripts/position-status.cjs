'use strict';

const { closeSync, constants, fstatSync, openSync, readFileSync, readSync } = require('node:fs');
const { openPositionStore, MAX_EVIDENCE_BYTES } = require('../src/position-store.cjs');
const { reconcilePosition } = require('../src/position-lifecycle.cjs');

const help = {
  'finalized-evidence-conflict': 'Stored status is paused. Compare the original finalized receipts and the conflicting observations; do not retry the trade.',
  'entry-already-linked': 'Look up the existing position using the original paired entry. Do not book the entry again.',
  'ignored-regression': 'An older finalized snapshot was ignored. The last accepted evidence is unchanged.',
  'not-found': 'No verified position was found for this cluster, wallet and position ID.',
  'invalid-position': 'Check the linked account identifiers, side and cutoff.',
  'shared-position-accounts': 'Use isolated position accounts; do not claim a slice of a shared balance.',
  'incomplete-history': 'Backfill finalized history from the paired entry through the snapshot. Do not resubmit a trade to repair the record.',
  'missing-paired-open': 'Find the original entry signature and restore its finalized receipt. Do not submit a replacement.',
  'conflicting-receipt': 'Compare the competing records to the original finalized transaction; do not retry the trade.',
  'ambiguous-chain-order': 'Restore canonical block transaction order before relying on these balances.',
  'history-discontinuity': 'Find the missing or conflicting finalized receipt, then run status again. Do not place a replacement trade.',
  'unattributed-hedge-change': 'Verify the outcome-token movement before treating it as sale proceeds or a payout.',
  'snapshot-ledger-mismatch': 'Verify account identity and backfill finalized history before relying on this position.',
  'awaiting-resolution': 'Trading has stopped. The supplied snapshot has no finalized outcome; refresh it before concluding the market is unresolved. No payout is booked.',
  'claimable': 'A winning balance is present. Review and simulate redemption separately; this is not cash received.',
  'unhedged-perp': 'The perp is still open without a live hedge. Review the remaining exposure independently.',
  'hedge-only': 'The perp is flat. The hedge is still held; no sale was sent.',
  'paired-closed': 'Both legs closed. Use the paired receipt signatures to verify entry and exit. Hedge sale proceeds are not total trade P&L; they exclude perp P&L and network fees.',
  'settled': 'The perp is flat and the hedge outcome is known. Only a verified redemption is shown as cash received.',
  'open': 'The perp and outcome tokens are still held. Coverage does not prevent liquidation.',
};
function importTrustedFile(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid() ||
        stat.size > MAX_EVIDENCE_BYTES) throw Error('expected private bounded evidence file');
    const buffer = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const n = readSync(fd, buffer, used, buffer.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used !== stat.size) throw Error('evidence changed while reading');
    return JSON.parse(buffer.subarray(0, used).toString('utf8'));
  } finally { closeSync(fd); }
}

const args = process.argv.slice(2);
const [mode, dir, fileOrGenesis, owner, id] = args;
const importMode = mode === '--import' && args.length === 3;
const storedMode = mode === '--stored' && args.length === 5;
const offlineMode = args.length === 1 && !mode.startsWith('--');
if (!importMode && !storedMode && !offlineMode) {
  console.error('Usage: node scripts/position-status.cjs <private-normalized-evidence.json>\n' +
    '       node scripts/position-status.cjs --import <private-db-directory> <private-normalized-evidence.json>\n' +
    '       node scripts/position-status.cjs --stored <private-db-directory> <genesis> <owner> <position-id>');
  process.exitCode = mode === '--help' && args.length === 1 ? 0 : 2;
} else {
  try {
    let status;
    if (offlineMode) {
      const evidence = JSON.parse(readFileSync(mode, 'utf8'));
      status = reconcilePosition({ ...evidence, nowTs: Math.floor(Date.now() / 1000) });
    } else {
      const evidence = importMode ? importTrustedFile(fileOrGenesis) : null;
      const store = openPositionStore(dir, { readOnly: storedMode });
      try {
        status = importMode ? store.record(evidence) : store.positionStatus({ genesis: fileOrGenesis, owner, id });
      } finally { store.close(); }
    }
    if (importMode && ['recorded', 'unchanged'].includes(status.state)) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      const next = help[status.reason ?? status.state] ??
        'Review the finalized receipts and the account snapshot. No transaction was prepared.';
      console.log(JSON.stringify({ ...status, next }, null, 2));
    }
    if (['reconciliation-required', 'not-found', 'ignored-regression'].includes(status.state)) process.exitCode = 1;
  } catch {
    // Don't echo user file paths or contents into shared logs.
    console.error('Could not access position evidence or its private store. Check ownership, permissions and JSON format.');
    process.exitCode = 2;
  }
}
