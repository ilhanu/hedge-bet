'use strict';

// Shared normalized evidence and monotonic projection rules. No database or RPC.
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { reconcilePosition } = require('./position-lifecycle.cjs');

const MAX_EVENTS = 4096;
const MAX_EVIDENCE_BYTES = 4 * 1024 * 1024;
const SCOPE = ['genesis', 'owner', 'id', 'trader', 'perpMarket', 'hedgeMarket',
  'yesAccount', 'noAccount', 'cashAccount', 'collateralMint'];
const POSITION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_POSITION_PAGE = 50;
const AMOUNTS = ['lots', 'yes', 'no'];
const pick = (obj, keys) => Object.fromEntries(keys.map((key) => [key, obj[key]]));
const json = JSON.stringify;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const validKey = (s) => typeof s === 'string' && /^\S{1,128}$/.test(s);
const refused = (reason, extra) => ({ state: 'reconciliation-required', reason, actions: [], ...extra });

// Called only after reconcilePosition has validated all fields. Keep only the
// projection inputs, not arbitrary fields, logs, or nested adapter metadata.
function canonical({ position, snapshot, history }, bound) {
  const scope = pick(position.scope, SCOPE);
  const eventKeys = ['kind', 'signature', 'slot', 'txIndex', 'ix', 'chainTs', 'commitment', 'ok', 'cashDelta'];
  const events = new Map();
  for (const e of history) {
    events.set(json([e.signature, e.ix]), {
      scope, ...pick(e, eventKeys), before: pick(e.before, AMOUNTS), after: pick(e.after, AMOUNTS),
      ...(bound && isPaired(e) ? { messageHash: e.messageHash } : {}),
      ...(e.kind === 'resolution' ? { winner: e.winner } : {}),
    });
  }
  return {
    position: { scope, ...pick(position, ['side', 'tradeEndTs', 'isolated']) },
    snapshot: {
      scope, ...pick(snapshot, ['slot', 'chainTs', 'commitment', 'historyComplete', 'winner', ...AMOUNTS]),
      ordering: snapshot.ordering ?? 'block-index',
    },
    history: [...events.values()].sort((a, b) => a.slot - b.slot || a.txIndex - b.txIndex || a.ix - b.ix),
  };
}

const isPaired = (e) => e.kind === 'paired-open' || e.kind === 'paired-close';
const abs = (n) => n < 0n ? -n : n;
function linkedRefusal(input, next, proofs) {
  const { position } = next;
  for (const e of input.history) {
    if (!isPaired(e)) continue;
    if (typeof e.messageHash !== 'string' || !/^[0-9a-f]{64}$/.test(e.messageHash)) return 'missing-paired-message-hash';
    const proof = proofs.get(position.scope.genesis, e.signature);
    if (!proof) return 'missing-finalized-intent';
    if (proof.owner !== position.scope.owner || proof.action !== e.kind || proof.slot !== e.slot ||
        proof.messageHash !== e.messageHash || !isDeepStrictEqual(proof.position, position)) return 'paired-intent-mismatch';
    const lots = abs(BigInt(e.after.lots) - BigInt(e.before.lots));
    const outcome = BigInt(e.after[position.side]) - BigInt(e.before[position.side]);
    const cash = BigInt(e.cashDelta);
    const [inputRaw, outputRaw] = e.kind === 'paired-open' ? [-cash, outcome] : [-outcome, cash];
    if (lots !== BigInt(proof.lots) || inputRaw !== BigInt(proof.hedgeInput) ||
        outputRaw < BigInt(proof.minHedgeOutput)) return 'paired-fill-outside-intent';
  }
  return null;
}

function prepareEvidence(input, bound = true, checkHashes = bound) {
  if (!Array.isArray(input?.history) || input.history.length > MAX_EVENTS) return refused('invalid-history-size');
  const view = reconcilePosition({ ...input, nowTs: input.snapshot?.chainTs });
  if (view.state === 'reconciliation-required') return view;
  // The queued input has no proof at admission; check hash consistency before
  // collapsing duplicates. The direct SQLite writer checks every original
  // event against its intent instead, retaining its original refusal reason.
  const next = canonical(input, bound);
  if (checkHashes) {
    const hashes = new Map(next.history.filter(isPaired).map(e => [json([e.signature, e.ix]), e.messageHash]));
    for (const e of input.history) {
      if (!isPaired(e)) continue;
      if (typeof e.messageHash !== 'string' || !/^[0-9a-f]{64}$/.test(e.messageHash))
        return refused('missing-paired-message-hash');
      if (hashes.get(json([e.signature, e.ix])) !== e.messageHash) return refused('conflicting-paired-message-hash');
    }
  }
  const encoded = json(next);
  if (Buffer.byteLength(encoded) > MAX_EVIDENCE_BYTES) return refused('invalid-history-size');
  const sha = digest(encoded);
  return { next, encoded, sha, entry: view.pairedReceipts.open.signature };
}

function parse(row) {
  if (digest(row.evidence) !== row.evidence_sha256) throw new Error('position evidence checksum mismatch');
  return JSON.parse(row.evidence);
}
const conflict = (row) => refused('finalized-evidence-conflict', {
  lastAcceptedSlot: row.slot, conflictSlot: row.conflict_slot, conflictSha256: row.conflict_sha256,
});
function statusFromRow(row, nowTs) {
  if (!row) return { state: 'not-found', actions: [] };
  if (row.conflict_slot !== null) return conflict(row);
  return { ...reconcilePosition({ ...parse(row), nowTs }), source: 'stored-finalized-evidence', evidenceSha256: row.evidence_sha256 };
}

function decideUpdate(old, { next, encoded, sha }) {
  const { slot } = next.snapshot;
  if (old.conflict_slot !== null) return { result: conflict(old) };
  if (slot < old.slot) return { result: { state: 'ignored-regression', slot: old.slot } };
  const before = parse(old);
  if (slot === old.slot && encoded === old.evidence)
    return { result: { state: 'unchanged', slot, evidenceSha256: sha } };
  if (
    slot === old.slot ||
    json(next.position) !== json(before.position) ||
    next.snapshot.ordering !== before.snapshot.ordering ||
    next.snapshot.chainTs < before.snapshot.chainTs ||
    json(next.history.filter((event) => event.slot <= old.slot)) !== json(before.history) ||
    next.history.some((event) => event.slot > old.slot && event.chainTs < before.snapshot.chainTs)
  ) return { write: 'conflict', result: conflict({ ...old, conflict_slot: slot, conflict_sha256: sha }) };
  return { write: 'advance', result: { state: 'recorded', slot, evidenceSha256: sha } };
}

module.exports = {
  MAX_EVENTS, MAX_EVIDENCE_BYTES, POSITION_ID, MAX_POSITION_PAGE, validKey, refused,
  digest, parse, isPaired, prepareEvidence, linkedRefusal, statusFromRow, decideUpdate,
};
