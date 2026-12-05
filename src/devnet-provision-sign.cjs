'use strict';
// Trusted operator path, separate from swap and SOL market admission.
const { makeReviewedSigningBoundary } = require('./wallet-review.cjs');
const { DEVNET_GENESIS } = require('./venues.cjs');
const { parseTestProvisionReview, REVIEW_MAX_MS } = require('./devnet-test-provision.cjs');

function readDevnetSigningLifetime(rpc) {
  // Solana returns a context on isBlockhashValid but not on getBlockHeight.
  // Read height at or beyond that context; do not pretend they share a bank.
  return async function readLifetime({ blockhash, minContextSlot }) {
    const genesis = await rpc.getGenesisHash();
    if (genesis !== DEVNET_GENESIS) throw Error('devnet required');
    const result = await rpc.isBlockhashValid(blockhash,{commitment:'confirmed',minContextSlot});
    const slot = result?.context?.slot;
    if (!Number.isSafeInteger(slot) || slot < minContextSlot || typeof result.value !== 'boolean')
      throw Error('invalid blockhash context');
    const blockHeight = await rpc.getBlockHeight({commitment:'confirmed',minContextSlot:slot});
    return {genesis,slot,blockHeight,valid:result.value};
  };
}
function makeDevnetProvisionSigner({ wallet, rpc, clock }) {
  return makeReviewedSigningBoundary({wallet,readLifetime:readDevnetSigningLifetime(rpc),clock},async (artifact, approvedHash, now)=>{
    const saved = structuredClone(artifact);
    const { message } = await parseTestProvisionReview(saved,approvedHash,now);
    return { review:{ feePayer:saved.payer, blockhash:saved.blockhash, reviewExpiresAtMs:saved.reviewExpiresAtMs,
      simulationSlot:saved.simulationSlot,lastValidBlockHeight:saved.lastValidBlockHeight },
      bytes:Buffer.from(message.serialize()),message };
  },REVIEW_MAX_MS,(_review,packet)=>packet);
}
module.exports = { makeDevnetProvisionSigner, readDevnetSigningLifetime };
