'use strict';
// Local test-only signer, tied to the original durable provisioning evidence.
const { makeReviewedSigningBoundary, parseTestSwapReview } = require('./wallet-review.cjs');
const { readDevnetSigningLifetime } = require('./devnet-provision-sign.cjs');
const { rebuildDevnetTestSwapReview } = require('./devnet-review.cjs');

async function parseTestSwapIntent(artifact, approvedHash, provisionStore, action) {
  const parsed = parseTestSwapReview(artifact,approvedHash);
  const provision = provisionStore.finalizedSwapScope(parsed.review.terms.provisionSignature);
  const rebuilt = await rebuildDevnetTestSwapReview(parsed.review,provision,action);
  if (!parsed.bytes.equals(Buffer.from(rebuilt.message.serialize()))) throw Error('test swap message mismatch');
  return {parsed,rebuilt};
}
function makeDevnetTestSwapSigner({wallet,rpc,clock,provisionStore}) {
  return makeReviewedSigningBoundary({wallet,readLifetime:readDevnetSigningLifetime(rpc),clock},
    async (artifact,hash)=>{
      const copy=structuredClone(artifact);
      const {parsed}=await parseTestSwapIntent(copy,hash,provisionStore,Object.hasOwn(copy,'action')?'sell':'buy');
      return parsed;
    },20_000,(_review,packet)=>packet);
}
module.exports={parseTestSwapIntent,makeDevnetTestSwapSigner};
