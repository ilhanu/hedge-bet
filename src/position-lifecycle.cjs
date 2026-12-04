'use strict';

// Pure projection of trusted, normalized evidence. Not an RPC decoder, an
// approval check, or a transaction planner. One dedicated trader + token pair.
const scopeKeys = ['genesis', 'owner', 'id', 'trader', 'perpMarket', 'hedgeMarket',
  'yesAccount', 'noAccount', 'cashAccount', 'collateralMint'];
const scopeKey = (scope) => JSON.stringify(scopeKeys.map((key) => scope?.[key]));
const text = (value) => typeof value === 'string' && /^\S{1,128}$/.test(value);
const nat = (value) => Number.isSafeInteger(value) && value >= 0;
const uintMax = (1n << 64n) - 1n;
const signedMin = -(1n << 63n);
const signedMax = (1n << 63n) - 1n;
const exact = (value, min, max) => {
  if (typeof value !== 'string' || value.length > 21 || !/^(?:0|-?[1-9]\d*)$/.test(value)) throw new Error('amount');
  const n = BigInt(value);
  if (n < min || n > max) throw new Error('amount');
  return n;
};
const amounts = (data) => ({
  lots: exact(data?.lots, signedMin, signedMax),
  yes: exact(data?.yes, 0n, uintMax),
  no: exact(data?.no, 0n, uintMax),
});
const same = (a, b) => a.lots === b.lots && a.yes === b.yes && a.no === b.no;
const winner = (value) => value === 'yes' || value === 'no';
const abs = (value) => value < 0n ? -value : value;
const shrank = (before, after) => before !== 0n &&
  (after === 0n || (before < 0n) === (after < 0n)) && abs(after) < abs(before);
const kinds = new Set(['paired-open', 'paired-close', 'liquidation', 'external-perp',
  'emergency-perp-exit', 'resolution', 'claim', 'external-hedge']);
const cursorCmp = (a, b) => a.slot - b.slot || a.txIndex - b.txIndex || a.ix - b.ix;
const bad = (reason) => ({ state: 'reconciliation-required', reason, actions: [] });

function reconcilePosition({ position, history, snapshot, nowTs } = {}) {
  const { scope, side, tradeEndTs } = position ?? {};
  if (!scopeKeys.every((key) => text(scope?.[key])) ||
      new Set([scope.yesAccount, scope.noAccount, scope.cashAccount]).size !== 3 ||
      !winner(side) || !nat(tradeEndTs) || tradeEndTs === 0 || !nat(nowTs)) return bad('invalid-position');
  if (position.isolated !== true) return bad('shared-position-accounts');
  const scopeId = scopeKey(scope);
  if (!Array.isArray(history) || !snapshot || snapshot.commitment !== 'finalized' ||
      scopeKey(snapshot.scope) !== scopeId || !nat(snapshot.slot) || !nat(snapshot.chainTs) ||
      !(snapshot.winner === null || winner(snapshot.winner))) return bad('invalid-finalized-snapshot');
  // Caller must cover the entire linked lifetime through the snapshot slot,
  // even when a missing round trip could leave balances unchanged.
  if (snapshot.historyComplete !== true) return bad('incomplete-history');
  // One receipt per slot can be ordered without inventing block indices.
  // This is for bounded exports; a same-slot second receipt fails closed.
  const slotOnly = snapshot.ordering === 'distinct-slots';
  if (!slotOnly && snapshot.ordering !== undefined && snapshot.ordering !== 'block-index') {
    return bad('invalid-finalized-snapshot');
  }
  const ledger = new Map();
  const transactions = new Map();
  try {
    for (const e of history) {
      if (!e || scopeKey(e.scope) !== scopeId || e.commitment !== 'finalized' || e.ok !== true ||
          !text(e.signature) || !nat(e.ix) || !(slotOnly ? e.txIndex === null : nat(e.txIndex)) || !nat(e.slot) || e.slot > snapshot.slot ||
          !nat(e.chainTs) || !kinds.has(e.kind)) return bad('invalid-finalized-event');
      amounts(e.before);
      amounts(e.after);
      exact(e.cashDelta, -uintMax, uintMax);
      if (e.kind === 'resolution' ? !winner(e.winner) : e.winner != null) return bad('invalid-event-winner');
      const tx = JSON.stringify([e.slot, e.txIndex, e.chainTs]);
      if (transactions.has(e.signature) && transactions.get(e.signature) !== tx) return bad('conflicting-receipt');
      transactions.set(e.signature, tx);
      const id = JSON.stringify([e.signature, e.ix]);
      const payload = JSON.stringify([e.slot, e.txIndex, e.chainTs, e.kind, e.cashDelta, e.winner ?? null,
        ...[e.before, e.after].flatMap((a) => [a.lots, a.yes, a.no])]);
      if (ledger.has(id)) {
        if (ledger.get(id).payload !== payload) return bad('conflicting-receipt');
        continue;
      }
      ledger.set(id, { e, payload });
    }
    const ordered = [...ledger.values()].map(({ e }) => e).sort(cursorCmp);
    let balances = { lots: 0n, yes: 0n, no: 0n };
    let premium = 0n, proceeds = 0n, claimed = 0n, liquidated = 0n;
    let resolved = null, lastPerpChange = null;
    const pairedReceipts = {};
    const opposite = side === 'yes' ? 'no' : 'yes';
    if (ordered[0]?.kind !== 'paired-open') return bad('missing-paired-open');
    for (let i = 0; i < ordered.length; i++) {
      const e = ordered[i];
      const prev = ordered[i - 1];
      if (prev && prev.slot === e.slot) {
        if (slotOnly || (prev.txIndex === e.txIndex) !== (prev.signature === e.signature) || cursorCmp(prev, e) >= 0 ||
            prev.chainTs !== e.chainTs) return bad('ambiguous-chain-order');
      }
      // A paired receipt consumes both legs. Do not book the same transaction
      // again as a separate close, liquidation or cash receipt.
      if (prev?.signature === e.signature && (['paired-open', 'paired-close', 'claim'].includes(prev.kind) ||
          ['paired-open', 'paired-close', 'claim'].includes(e.kind))) return bad('ambiguous-transaction-attribution');
      if (e.chainTs > snapshot.chainTs || !same(balances, amounts(e.before))) return bad('history-discontinuity');
      const after = amounts(e.after);
      const cash = exact(e.cashDelta, -uintMax, uintMax);
      const unchangedHedge = after.yes === balances.yes && after.no === balances.no;
      if (after[opposite] !== 0n) return bad('unexpected-outcome-balance');
      switch (e.kind) {
        case 'paired-open':
          if (i !== 0 || e.chainTs >= tradeEndTs || (side === 'yes' ? after.lots <= 0n : after.lots >= 0n) ||
              after[side] <= 0n || cash >= 0n) return bad('invalid-paired-open');
          premium = -cash;
          pairedReceipts.open = { signature: e.signature, slot: e.slot };
          lastPerpChange = e.kind;
          break;
        case 'paired-close':
          if (e.chainTs >= tradeEndTs || resolved || !balances.lots || !balances[side] ||
              after.lots !== 0n || after[side] !== 0n || cash <= 0n) return bad('invalid-paired-close');
          proceeds = cash;
          pairedReceipts.close = { signature: e.signature, slot: e.slot };
          lastPerpChange = e.kind;
          break;
        case 'emergency-perp-exit':
        case 'liquidation':
        case 'external-perp':
          if (!unchangedHedge || cash !== 0n || !shrank(balances.lots, after.lots) ||
              (e.kind === 'emergency-perp-exit' && after.lots !== 0n)) return bad('unattributed-exposure-change');
          if (e.kind === 'liquidation') liquidated += abs(balances.lots - after.lots);
          lastPerpChange = e.kind;
          break;
        case 'resolution':
          if (resolved || e.chainTs < tradeEndTs || !same(balances, after) || cash !== 0n) return bad('invalid-resolution');
          resolved = e.winner;
          break;
        case 'claim':
          // Stock claim settles supplied balances, not a position slice. Here
          // only one isolated winning balance can be attributed. Never infer
          // a claim from a token disappearance.
          if (resolved !== side || e.chainTs < tradeEndTs || !balances[side] ||
              after[side] !== 0n || after.lots !== balances.lots || cash !== balances[side]) return bad('invalid-claim-deltas');
          claimed = cash;
          break;
        case 'external-hedge':
          return bad('unattributed-hedge-change');
      }
      balances = after;
    }
    if (!same(balances, amounts(snapshot)) || resolved !== snapshot.winner) return bad('snapshot-ledger-mismatch');
    const expired = Math.max(nowTs, snapshot.chainTs) >= tradeEndTs;
    const held = balances[side];
    const hedge = held === 0n ? (claimed ? 'claimed' : 'sold')
      : resolved ? (resolved === side ? 'claimable' : 'lost')
      : expired ? 'awaiting-resolution' : 'tradeable';
    const perp = balances.lots ? 'open' : 'flat';
    const state = hedge === 'tradeable' ? (perp === 'flat' ? 'hedge-only' : 'open')
      : hedge === 'sold' && perp === 'flat' && lastPerpChange === 'paired-close' ? 'paired-closed'
      : hedge === 'claimed' || hedge === 'lost' ? (perp === 'open' ? 'unhedged-perp' : 'settled')
      : hedge;
    const notices = [];
    if (liquidated) notices.push('liquidation-did-not-sell-hedge');
    if (perp === 'open' && expired) notices.push('perp-does-not-expire');
    if (hedge === 'awaiting-resolution') notices.push('payout-not-yet-known');
    return {
      state, perp, hedge, lastPerpChange, notices,
      slot: snapshot.slot, snapshotChainTs: snapshot.chainTs, evaluatedAtTs: nowTs,
      tradeEndTs, collateralMint: scope.collateralMint,
      pairedReceipts, remainingLots: balances.lots.toString(), liquidatedLots: liquidated.toString(),
      heldOutcomeRaw: held.toString(), premiumRaw: premium.toString(),
      saleProceedsRaw: proceeds.toString(), claimedRaw: claimed.toString(),
      claimableRaw: (hedge === 'claimable' ? held : 0n).toString(),
      // A view, never an authorization. All trade/claim paths require fresh
      // verified state, exact user review and same-cluster simulation.
      actions: [],
    };
  } catch (error) {
    if (error.message !== 'amount') throw error;
    return bad('invalid-raw-amount');
  }
}
module.exports = { reconcilePosition };
