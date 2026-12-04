'use strict';
// Decision only. A paper close and a public devnet sell cannot be atomic.
// Callers persist the original sell intent and apply the paper effect idempotently.
const uint=x=>Number.isSafeInteger(x)&&x>=0;
const positive=x=>typeof x==='bigint'&&x>0n;
function linkedClose({now,cutoff,trigger,market,owner,hedgeRaw,paperLots,sell,expectedIntentId,exitLead=90,minSellSeconds=30}) {
  if(![now,cutoff,exitLead,minSellSeconds].every(uint)||!minSellSeconds||exitLead<=minSellSeconds||
      !['user','scheduled','observe'].includes(trigger)||!market||!owner||
      !positive(hedgeRaw)||!uint(paperLots)) throw new RangeError('invalid linked close');
  // Finalized success can arrive after cutoff. Chain execution time, not
  // receipt arrival time, decides whether the hedge was sold before expiry.
  if(sell) {
    if(sell.market!==market||sell.owner!==owner||sell.hedgeRaw!==hedgeRaw||
        typeof expectedIntentId!=='string'||!expectedIntentId||sell.intentId!==expectedIntentId) return {state:'evidence-conflict'};
    if(sell.state==='finalized') {
      if(!uint(sell.executedAt)||sell.executedAt>=cutoff||
          !positive(sell.minCashRaw)||!positive(sell.cashRaw)||sell.cashRaw<sell.minCashRaw||
          typeof sell.signature!=='string'||!sell.signature) return {state:'evidence-conflict'};
      return paperLots===0?{state:'both-closed'}:{
        state:'hedge-sold-paper-close-pending',action:'close-paper-reduce-only',
        closeLots:paperLots,idempotencyKey:sell.intentId,signature:sell.signature};
    }
    if(['submitted','unknown'].includes(sell.state)) return {
      state:'sell-unresolved',action:'reconcile-original',intentId:sell.intentId};
    if(sell.state!=='failed') return {state:'evidence-conflict'};
  }
  if(now>=cutoff) return {state:paperLots?'expired-paper-open':'expired-paper-flat',
    hedge:'awaiting-resolution',action:paperLots?'offer-paper-only-close':'follow-resolution'};
  if(trigger==='observe'||(trigger==='scheduled'&&cutoff-now>exitLead)) return {state:'open'};
  if(cutoff-now<=minSellSeconds) return {state:'too-late-to-start-sell',action:'offer-paper-only-close'};
  if(paperLots===0) return {state:'hedge-only',action:'offer-standalone-sell-review'};
  return {state:'awaiting-sell-review',action:'prepare-full-hedge-sell',market,hedgeRaw};
}
module.exports={linkedClose};
