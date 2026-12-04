'use strict';

const bs58 = require('bs58');
const { PublicKey } = require('@solana/web3.js');

const slot = (value) => Number.isSafeInteger(value) && value >= 0;
function base58Bytes(value, bytes) {
  return typeof value === 'string' && value.length >= bytes && value.length <= Math.ceil(bytes * 1.366) &&
    bs58.decodeUnsafe(value)?.length === bytes;
}

function readRow(row) {
  if (!row || !base58Bytes(row.signature, 64) || !slot(row.slot) ||
      (row.confirmationStatus != null && row.confirmationStatus !== 'finalized') ||
      !(row.err === null || (typeof row.err === 'string' && row.err.length > 0) ||
        (row.err && typeof row.err === 'object' && !Array.isArray(row.err)))) return null;
  return { signature: row.signature, slot: row.slot, succeeded: row.err === null };
}

async function scan(rpc, { genesis, address, cursor, throughSlot, pageSize, maxPages }) {
  const fail = (state) => ({ state });
  try {
    if (await rpc.getGenesisHash() !== genesis) return fail('wrong-cluster');
    const seen = new Set(), rows = [];
    let before, overlap, prevSlot = Infinity;
    for (let page = 0; page < maxPages; page++) {
      const result = await rpc.getSignaturesForAddress(address, {
        limit: pageSize, minContextSlot: throughSlot, ...(before ? { before } : {}),
      }, 'finalized');
      if (!Array.isArray(result) || result.length > pageSize) return fail('invalid-history-page');
      const normalized = result.map(readRow);
      if (normalized.includes(null)) return fail('invalid-history-page');
      if (overlap) {
        const first = normalized.shift();
        if (!first || first.signature !== overlap.signature || first.slot !== overlap.slot ||
            first.succeeded !== overlap.succeeded) return fail('page-boundary-gap');
      }

      let found = false;
      for (const row of normalized) {
        if (row.slot > prevSlot || seen.has(row.signature)) return fail('invalid-history-order');
        seen.add(row.signature);
        prevSlot = row.slot;
        if (row.signature === cursor.anchor.signature) {
          if (row.slot !== cursor.anchor.slot) return fail('anchor-mismatch');
          found = true;
        }
        if (!found && row.slot < cursor.anchor.slot) return fail('anchor-not-found');
        if (row.slot > cursor.anchor.slot && row.slot <= cursor.throughSlot) return fail('late-history');
        if (row.slot > cursor.throughSlot && row.slot <= throughSlot) rows.push(row);
      }
      if (found) {
        // Within a slot, RPCs may use different transaction ordering. Return a
        // deterministic set, never implying this sort is execution order.
        rows.sort((a, b) => b.slot - a.slot || (a.signature < b.signature ? -1 : 1));
        return { state: 'anchored', rows };
      }
      if (result.length < pageSize) return fail('anchor-not-found');
      overlap = normalized.at(-1);
      before = result.at(-2).signature;
    }
    return fail('page-budget-exhausted');
  } catch {
    // Transport errors can include credential-bearing endpoints.
    return fail('rpc-unavailable');
  }
}

// Callers pin distinct read-only provider clients and a previously verified
// address/genesis checkpoint. No bootstrap from an empty history, no writes,
// no candidate cursor until BOTH providers reach the anchor and agree.
async function reconcileFinalizedHistory({ primary, secondary, genesis, address, cursor, throughSlot,
  pageSize = 100, maxPages = 16 } = {}) {
  if (!primary || !secondary || primary === secondary ||
      (primary.rpcEndpoint && primary.rpcEndpoint === secondary.rpcEndpoint) || [primary, secondary].some(
    (rpc) => typeof rpc.getGenesisHash !== 'function' || typeof rpc.getSignaturesForAddress !== 'function')) {
    return { state: 'independent-providers-required' };
  }
  // The genesis hash exposed by Solana RPC can be a short cluster identifier.
  if (typeof genesis !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{1,44}$/.test(genesis) ||
      !base58Bytes(address, 32) || cursor?.genesis !== genesis || cursor?.address !== address ||
      !slot(cursor?.anchor?.slot) || !base58Bytes(cursor.anchor.signature, 64) ||
      !slot(cursor.throughSlot) || cursor.anchor.slot > cursor.throughSlot ||
      !slot(throughSlot) || throughSlot <= cursor.throughSlot ||
      !Number.isInteger(pageSize) || pageSize < 2 || pageSize > 250 ||
      !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 32) {
    return { state: 'invalid-history-checkpoint' };
  }
  const opts = { genesis, address: new PublicKey(address), cursor, throughSlot, pageSize, maxPages };
  const observations = await Promise.all([scan(primary, opts), scan(secondary, opts)]);
  if (observations.some((o) => o.state !== 'anchored')) {
    return { state: 'history-unresolved', providers: observations.map((o) => o.state) };
  }
  const [{ rows }, backup] = observations;
  if (rows.length !== backup.rows.length || rows.some((row, i) => row.signature !== backup.rows[i].signature ||
      row.slot !== backup.rows[i].slot || row.succeeded !== backup.rows[i].succeeded)) {
    return { state: 'provider-disagreement' };
  }
  const newest = rows[0] ?? cursor.anchor;
  return { state: 'anchored-provider-agreement', rows,
    candidateCursor: { genesis, address, anchor: { signature: newest.signature, slot: newest.slot }, throughSlot } };
}

module.exports = { reconcileFinalizedHistory };
