'use strict';

const {createHash, createPublicKey, verify} = require('node:crypto');
const bs58 = require('bs58');

// This read-side adapter corroborates inclusion of the exact signed message.
// Venue deltas and ordering still come from the trusted normalized exporter.
async function provePairedCandidate(primary, secondary, candidate, event, owner) {
  if (!candidate.succeeded || event?.ok !== true || event.commitment !== 'finalized' ||
      !['paired-open', 'paired-close'].includes(event.kind) ||
      candidate.signature !== event.signature || candidate.slot !== event.slot ||
      !/^[0-9a-f]{64}$/.test(event.messageHash)) return 'uncategorized-candidate';
  const results = await Promise.all([primary, secondary].map(async rpc => {
    let tx;
    try {
      tx = await rpc.getTransaction(candidate.signature, {
        commitment: 'finalized', maxSupportedTransactionVersion: 1,
      });
    } catch { return 'receipt-unavailable'; }
    if (tx == null) return 'receipt-unavailable';
    try {
      const {message, signatures} = tx.transaction;
      // The pinned paired planner only produces single-signer legacy/v0
      // messages. New formats require their own decoder and tests.
      const bytes = Buffer.from(message.serialize());
      const key = message.staticAccountKeys[0];
      if (tx.slot !== candidate.slot || tx.meta?.err !== null || tx.blockTime !== event.chainTs ||
          !['legacy', 0].includes(message.version) || tx.version !== message.version ||
          key.toBase58() !== owner || signatures.length !== 1 || signatures[0] !== candidate.signature ||
          message.header.numRequiredSignatures !== 1 || bytes.length > 1167 ||
          createHash('sha256').update(bytes).digest('hex') !== event.messageHash) return 'receipt-mismatch';
      const pub = createPublicKey({key: Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),key.toBuffer()]),
        format: 'der', type:'spki'});
      return verify(null, bytes, pub, bs58.decode(candidate.signature)) ? null : 'receipt-mismatch';
    } catch { return 'receipt-mismatch'; }
  }));
  return results.includes('receipt-mismatch') ? 'receipt-mismatch' :
    results.includes('receipt-unavailable') ? 'receipt-unavailable' : null;
}

module.exports = { provePairedCandidate };
