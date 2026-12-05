'use strict';

const { MAX_EVENTS, parse, isPaired, prepareEvidence, refused } = require('./position-projection.cjs');
const { reconcileFinalizedHistory } = require('./finalized-history.cjs');
const { provePairedCandidate } = require('./finalized-pair-proof.cjs');

const MAX_PAIRED_RECEIPTS = 16;

// Both persistence adapters verify exactly the same evidence before taking
// their write lock. The caller must recheck its saved state under that lock.
async function verifyPairedBackfill({ genesis, owner, id, primary, secondary, throughSlot, evidence }, previous, saved) {
  const key = [genesis, owner, id];
  const prior = parse(previous);
  const anchor = saved ? { signature: saved.anchor, slot: saved.anchor_slot } :
    prior.history.findLast(isPaired);
  if (!anchor || !Number.isSafeInteger(throughSlot) || throughSlot < previous.slot ||
      evidence?.snapshot?.slot !== throughSlot || !Array.isArray(evidence.history) ||
      evidence.history.length > MAX_EVENTS ||
      key.some((v, i) => evidence.position?.scope?.[['genesis','owner','id'][i]] !== v))
    return refused('invalid-paired-backfill-scope');
  // Copy before awaiting RPC so the exact evidence examined is committed.
  const prepared = prepareEvidence(evidence);
  if (prepared.state) return prepared;
  const input = JSON.parse(prepared.encoded);
  const cursor = {genesis,address:owner,anchor:{signature:anchor.signature,slot:anchor.slot},
    throughSlot:saved?.through_slot ?? previous.slot};
  const listed = await reconcileFinalizedHistory({primary,secondary,genesis,address:owner,cursor,throughSlot,
    pageSize: 64, maxPages: 8});
  if (listed.state !== 'anchored-provider-agreement') return listed;
  const events = input.history.filter(e => e.slot > cursor.throughSlot);
  if (listed.rows.length > MAX_PAIRED_RECEIPTS) return refused('paired-receipt-budget');
  const bySignature = new Map(events.map(e => [e.signature,e]));
  if (events.length !== listed.rows.length || bySignature.size !== events.length)
    return refused('unattributed-history');
  for (const candidate of listed.rows) {
    const reason = await provePairedCandidate(primary,secondary,candidate,bySignature.get(candidate.signature),owner);
    if (reason) return refused(reason);
  }

  return { state: 'verified-paired-backfill', prepared, cursor: listed.candidateCursor, verifiedReceipts: events.length };
}

module.exports = { verifyPairedBackfill };
