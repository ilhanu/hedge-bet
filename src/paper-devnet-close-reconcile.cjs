'use strict';
const {closePaper}=require('./lab.cjs');
const {linkedClose}=require('./paper-devnet-close.cjs');
const {verifyDevnetSellReceipt,reconcileDevnetSellReceipt,ReceiptRefused}=require('./devnet-receipt.cjs');

async function reconcileClose({rpc,providers,intent,position,tape,settings,nowMs,getPaperSnapshot}) {
  const {market,owner,cutoff,hedgeRaw,paperLots,open,approvedHash,originalSignature,termsHash}=position;
  const artifact=intent?.artifact;
  if(!artifact||intent.approvedHash!==approvedHash||intent.originalSignature!==originalSignature||
    intent.expectedWallet!==owner||artifact.termsHash!==termsHash||artifact.terms?.endTs!==cutoff||
    artifact.terms?.market!==market||String(artifact.sellYesRaw)!==String(hedgeRaw))
    return {state:'evidence-conflict'};
  const sell={market,owner,hedgeRaw,intentId:approvedHash};
  const decision=state=>linkedClose({now:Math.floor(nowMs/1000),cutoff,trigger:'observe',
    market,owner,hedgeRaw,paperLots,expectedIntentId:approvedHash,sell:state});
  let receipt;
  try {
    receipt=providers?await reconcileDevnetSellReceipt(providers,intent):await verifyDevnetSellReceipt(rpc,intent);
  } catch(e) {
    if(!(e instanceof ReceiptRefused)) throw e;
    if(e.code==='finalized-failed') return {state:'sell-failed',reason:e.code};
    if(['receipt-unavailable','awaiting-finality'].includes(e.code))
      return {...decision({...sell,state:'unknown'}),reason:e.code};
    return {state:'evidence-conflict',reason:e.code};
  }
  const action=decision({...sell,state:'finalized',executedAt:receipt.executedAt,signature:receipt.signature,
    minCashRaw:BigInt(receipt.minimumCashRaw),cashRaw:BigInt(receipt.cash.deltaRaw)});
  if(action.action!=='close-paper-reduce-only') return {...action,receipt};
  // Choose the paper snapshot after RPC returns, so receipt latency cannot
  // make a previously fresh quote look executable.
  let fillAtMs=nowMs;
  if(getPaperSnapshot) ({tape,nowMs:fillAtMs}=getPaperSnapshot()??{});
  if(!tape?.book||!Number.isSafeInteger(fillAtMs)||fillAtMs<nowMs)
    return {...action,receipt,paperRefusal:'paper-snapshot-unavailable'};
  const scale=10**tape?.market?.baseLotsDecimals;
  if(!Number.isSafeInteger(scale)||!open||open.quantityBase!==paperLots/scale)
    return {...action,receipt,paperRefusal:'paper-size-mismatch'};
  const paper=closePaper(open,tape,settings,fillAtMs);
  if(paper.status!=='paper-closed') return {...action,receipt,paperRefusal:paper.status};
  // This is a deterministic application proposal. Persist exactly once by
  // idempotencyKey before reporting both closed, then observe paperLots === 0.
  return {...action,receipt,paper,fillAtMs};
}
module.exports={reconcileClose};
