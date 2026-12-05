'use strict';
// Read-only attribution for one reviewed pm-AMM component. Never signs, sends,
// retries, claims, or upgrades a hedge-only result to a paired position.
const bs58=require('bs58');
const {isDeepStrictEqual}=require('node:util');
const { TOKEN_PROGRAM_ID }=require('@solana/spl-token');
const { PROTOCOL_DAO }=require('@pm-amm/sdk');
const { M_USDC, DEVNET_GENESIS }=require('./venues.cjs');
const walletReview=require('./wallet-review.cjs');
const { parseTestSwapIntent }=require('./devnet-test-swap-sign.cjs');
const { rebuildDevnetBuyReview, rebuildDevnetExitReview }=require('./devnet-review.cjs');

const uint=x=>Number.isSafeInteger(x)&&x>=0;
const key=x=>x.toBase58();
const hints={
  'review-unverified':'Restore the original independently approved review and recorded signature. Do not prepare or submit a replacement.',
  'wrong-cluster':'Reconnect to a verified devnet RPC. Do not count this as a fill.',
  'receipt-unavailable':'Check the original signature on a healthy devnet RPC with transaction history. Do not resubmit.',
  'awaiting-finality':'Check the same original signature again after finality. This is not a fill or a reason to submit again.',
  'finality-disagreement':'Check the original signature with an independent devnet history provider. Do not credit a fill or resubmit.',
  'provider-disagreement':'The devnet providers disagree on the original signature. Keep it unresolved and reconcile before crediting a fill. Do not resubmit.',
  'invalid-provider-config':'Use different independently operated devnet history RPCs as primary and backup.',
  'transaction-mismatch':'The receipt does not match the original reviewed transaction and signer. Do not credit a fill.',
  'finalized-failed':'The original transaction finalized with an error. No fill was credited; review its failure and network fee separately.',
  'ambiguous-balances':'Finalized metadata is incomplete or inconsistent with the review. Reconcile this signature before crediting a fill.',
};
class ReceiptRefused extends Error {
  constructor(code) { super(hints[code]); this.code=code; }
}
const requireThat=(ok,code)=>{ if(!ok) throw new ReceiptRefused(code); };
const balanceThat=ok=>requireThat(ok,'ambiguous-balances');

function decodeSignature(signature) {
  requireThat(typeof signature==='string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature),'review-unverified');
  const bytes=bs58.decode(signature);
  requireThat(bytes.length===64 && bs58.encode(bytes)===signature,'review-unverified');
  return bytes;
}
function tokenRows(list, byIndex) {
  balanceThat(Array.isArray(list) && list.length<=byIndex.size);
  const out=new Map();
  for(const entry of list) {
    const index=entry?.accountIndex, spec=byIndex.get(index), a=entry?.uiTokenAmount;
    balanceThat(spec && !out.has(index) && entry.mint===spec.mint && entry.owner===spec.owner &&
      entry.programId===key(TOKEN_PROGRAM_ID) && a?.decimals===6 &&
      typeof a.amount==='string' && /^(0|[1-9][0-9]{0,19})$/.test(a.amount));
    const value=BigInt(a.amount);
    balanceThat(value<=0xffffffffffffffffn);
    out.set(index,value);
  }
  return out;
}
function attributeBalances(meta, message, review, s, action, testOnly) {
  const keys=message.staticAccountKeys.map(key), created=new Set(review.createOutcomeAccounts);
  const byIndex=new Map([
    [s.cash,M_USDC,s.wallet],[s.yes,key(s.yesMint),s.wallet],[s.no,key(s.noMint),s.wallet],
    [s.vault,M_USDC,s.market],...(action==='claim'?[]:[[s.daoCash,M_USDC,PROTOCOL_DAO]]),
    ...(!testOnly && action!=='claim'?[[s.creatorCash,M_USDC,s.creator]]:[]),
  ].map(([address,mint,owner])=>[keys.indexOf(key(address)),{address:key(address),mint,owner:key(owner)}]));
  balanceThat(byIndex.size===(action==='claim'?4:testOnly?5:6) && !byIndex.has(-1));
  const {preBalances,postBalances}=meta;
  balanceThat(meta.fee===review.feeLamports &&
    [preBalances,postBalances].every(a=>Array.isArray(a) && a.length===keys.length &&
      Array.from(a).every(uint)));
  const pre=tokenRows(meta.preTokenBalances,byIndex), post=tokenRows(meta.postTokenBalances,byIndex);
  let rent=0;
  const tokens=new Map();
  for(const [index,spec] of byIndex) {
    balanceThat(post.has(index) && postBalances[index]>0);
    if(!pre.has(index)) {
      balanceThat(created.has(spec.address) && preBalances[index]===0);
      rent+=postBalances[index];
    } else {
      balanceThat(preBalances[index]>0 && postBalances[index]===preBalances[index]);
    }
    const before=pre.get(index)??0n, after=post.get(index);
    tokens.set(spec.address,{before,after,delta:after-before});
  }
  balanceThat(uint(rent) && rent<=review.maxAtaRentLamports && preBalances[0]-postBalances[0]===meta.fee+rent);
  for(let i=1;i<keys.length;i++) if(!byIndex.has(i)) balanceThat(preBalances[i]===postBalances[i]);
  const cash=tokens.get(key(s.cash)), yes=tokens.get(key(s.yes)), no=tokens.get(key(s.no));
  const amounts=a=>({beforeRaw:String(a.before),afterRaw:String(a.after),deltaRaw:String(a.delta)});
  const base={cash:amounts(cash),yes:amounts(yes),no:amounts(no),networkFeeLamports:meta.fee,ataRentLamports:rent};
  const vault=tokens.get(key(s.vault)).delta;
  if(action==='claim') {
    const winner=review.winningSide==='yes'?yes:no;
    balanceThat(yes.before===BigInt(review.expectedYesRaw) && no.before===BigInt(review.expectedNoRaw) &&
      yes.after===0n && no.after===0n && cash.delta===winner.before && cash.delta>0n && vault===-cash.delta);
    return {...base,marketVaultDebitRaw:String(-vault),payoutRaw:String(cash.delta)};
  }
  if(testOnly) {
    const dao=tokens.get(key(s.daoCash)).delta;
    balanceThat(no.before===0n && no.after===0n && dao>=0n && cash.delta+vault+dao===0n);
    const fees={protocolFeeRaw:String(dao)};
    if(action==='sell') {
      balanceThat(yes.before===BigInt(review.sellYesRaw) && yes.after===0n &&
        cash.delta>=BigInt(review.minCashRaw) && vault<0n && dao<=-vault*2n/100n);
      return {...base,...fees,marketVaultDebitRaw:String(-vault)};
    }
    const gross=BigInt(review.premiumRaw), retained=gross+cash.delta;
    balanceThat(yes.before===0n && yes.after>=BigInt(review.minYesRaw) &&
      cash.delta<0n && vault>0n && retained>=0n && retained+dao<=gross*2n/100n);
    return {...base,...fees,grossDebitRaw:String(gross),creatorFeeRetainedRaw:String(retained),
      marketVaultCreditRaw:String(vault)};
  }
  const [dao,creator]=[s.daoCash,s.creatorCash].map(a=>tokens.get(key(a)).delta);
  balanceThat(no.delta===0n && dao>=0n && creator>=0n && cash.delta+vault+dao+creator===0n);
  const fees={protocolFeeRaw:String(dao),creatorFeeRaw:String(creator)};
  if(action==='sell') {
    balanceThat(yes.delta===-BigInt(review.sellYesRaw) && cash.delta>=BigInt(review.minCashRaw) && vault<0n);
    return {...base,...fees,marketVaultDebitRaw:String(-vault)};
  }
  balanceThat(cash.delta===-BigInt(review.premiumRaw) && yes.delta>=BigInt(review.minYesRaw) && vault>=0n);
  return {...base,...fees,marketVaultCreditRaw:String(vault)};
}

// Caller supplies an independently retained approval digest, original signed
// intent signature, and expected wallet; never accept them from receipt RPC.
async function validateReceiptIntent({ artifact, approvedHash, originalSignature, expectedWallet }, action, provisionStore) {
  requireThat(['buy','sell','claim'].includes(action),'review-unverified');
  const signature=decodeSignature(originalSignature);
  let parsed, rebuilt;
  try {
    if(provisionStore) {
      if(action==='claim') throw Error();
      ({parsed,rebuilt}=await parseTestSwapIntent(structuredClone(artifact),approvedHash,provisionStore,action));
      if(parsed.review.feePayer!==expectedWallet) throw Error();
    } else {
      parsed=walletReview.parseReview(structuredClone(artifact),approvedHash);
      if(action==='buy') {
        if(Object.hasOwn(parsed.review,'action')) throw Error();
        rebuilt=await rebuildDevnetBuyReview(parsed.review,expectedWallet);
      } else rebuilt=await rebuildDevnetExitReview(parsed.review,expectedWallet,action);
    }
    if(!parsed.bytes.equals(Buffer.from(rebuilt.message.serialize())) ||
      !walletReview.verifyMessageSignature(parsed.bytes,parsed.message,signature)) throw Error();
  } catch { throw new ReceiptRefused('review-unverified'); }
  return {parsed,rebuilt,originalSignature,approvedHash,action,testOnly:Boolean(provisionStore)};
}

function validateSignatureStatus(statuses) {
  requireThat(statuses?.value?.length===1 && uint(statuses.context?.slot),'finality-disagreement');
  const status=statuses.value[0];
  requireThat(status===null || (uint(status?.slot) && status.slot<=statuses.context.slot &&
    ['processed','confirmed','finalized'].includes(status.confirmationStatus) &&
    Object.hasOwn(status,'err') && validErr(status.err) &&
    (status.confirmationStatus!=='finalized' || status.confirmations===null)), 'finality-disagreement');
  return status;
}
// A read-only progress observation, never enough to book a fill or trigger a paper close.
async function readDevnetSignatureStatus(rpc,signature) {
  decodeSignature(signature);
  let genesis,statuses;
  try { genesis=await rpc.getGenesisHash(); }
  catch { throw new ReceiptRefused('receipt-unavailable'); }
  requireThat(genesis===DEVNET_GENESIS,'wrong-cluster');
  try { statuses=await rpc.getSignatureStatuses([signature],{searchTransactionHistory:true}); }
  catch { throw new ReceiptRefused('receipt-unavailable'); }
  const status=validateSignatureStatus(statuses);
  return {cluster:'devnet',signature,contextSlot:statuses.context.slot,
    commitment:status?.confirmationStatus??null,transactionSlot:status?.slot??null,
    execution:status?(status.err===null?'success':'error'):'unknown',attributedFill:false};
}
async function observeProvider(rpc,{parsed,rebuilt,originalSignature,approvedHash,action,testOnly}) {
  const {review,bytes}=parsed;
  let genesis;
  try { genesis=await rpc.getGenesisHash(); }
  catch { throw new ReceiptRefused('receipt-unavailable'); }
  requireThat(genesis===DEVNET_GENESIS,'wrong-cluster');
  const [statusRead,txRead]=await Promise.allSettled([
    Promise.resolve().then(()=>rpc.getSignatureStatuses([originalSignature],{searchTransactionHistory:true})),
    Promise.resolve().then(()=>rpc.getTransaction(originalSignature,{commitment:'finalized',maxSupportedTransactionVersion:1})),
  ]);
  let status, tx, slot, err;
  if(statusRead.status==='fulfilled') {
    const statuses=statusRead.value;
    status=validateSignatureStatus(statuses);
    if(status?.confirmationStatus==='finalized') {
      requireThat(status.slot>=review.simulationSlot,'finality-disagreement');
      ({slot,err}=status);
    }
  }
  let receipt;
  if(txRead.status==='fulfilled') {
    tx=txRead.value;
    if(tx!==null) {
      requireThat(tx && uint(tx.slot) && tx.slot>=review.simulationSlot &&
        (statusRead.status==='rejected' || slot===tx.slot),'finality-disagreement');
      const landed=tx.transaction;
      let exact=false;
      try {
        exact=tx.version==='legacy' && landed.message.version==='legacy' &&
          landed.signatures.length===1 && landed.signatures[0]===originalSignature &&
          bytes.equals(Buffer.from(landed.message.serialize()));
      } catch { /* malformed transaction */ }
      requireThat(exact,'transaction-mismatch');
      requireThat(tx.meta && Object.hasOwn(tx.meta,'err') && validErr(tx.meta.err) &&
        (slot===undefined || isDeepStrictEqual(tx.meta.err,err)),'finality-disagreement');
      slot=tx.slot;
      err=tx.meta.err;
      if(err===null && testOnly)
        requireThat(uint(tx.blockTime) && tx.blockTime>=review.terms.startTs && tx.blockTime<review.terms.endTs,
          'finality-disagreement');
      if(err===null) receipt={status:testOnly?`finalized-test-only-${action}`:`finalized-component-${action}`,
        ...(testOnly?{testOnly:true,provisionSignature:review.terms.provisionSignature}:{}),cluster:'devnet',genesis,componentOnly:true,perpLeg:false,
        slot,signature:originalSignature,reviewHash:approvedHash,messageHash:review.messageHash,
        termsHash:review.termsHash,market:review.terms.market,feePayer:review.feePayer,
        collateralMint:M_USDC,
        ...(action==='buy'?{outcomeMint:review.outcomeMint,sourceCash:review.sourceCash,
          destinationYes:review.destinationYes,noAccount:review.noAccount,minimumYesRaw:String(review.minYesRaw)}:
          {cashAccount:review.cashAccount,yesAccount:review.yesAccount,noAccount:review.noAccount,
            ...(action==='sell'?{minimumCashRaw:String(review.minCashRaw),soldYesRaw:String(review.sellYesRaw),
                executedAt: uint(tx.blockTime) ? tx.blockTime : null}:
              {winningSide:review.winningSide,resolutionSlot:review.resolutionSlot,
                resolutionEvidenceSha256:review.resolutionEvidenceSha256})}),
        ...attributeBalances(tx.meta,parsed.message,review,rebuilt.scope,action,testOnly)};
    }
  }
  const complete=status?.confirmationStatus==='finalized' && Boolean(tx);
  const reason=complete ? (receipt ? undefined : 'finalized-failed') :
    statusRead.status==='rejected' || txRead.status==='rejected' ? 'receipt-unavailable' :
      // The standalone timing watcher may see finalized status before this
      // provider has indexed the body. Only JSON-RPC null is that visibility
      // case; a returned but contradictory body is rejected above.
      testOnly && tx===null && slot!==undefined ? 'receipt-unavailable' :
      slot===undefined ? 'awaiting-finality' : 'finality-disagreement';
  return {complete,receipt,slot,err,reason};
}

function validErr(err) {
  return err===null || (typeof err==='string' && err.length>0) ||
    (typeof err==='object' && !Array.isArray(err) && Object.keys(err).length===1);
}

async function verify(rpc,input,action,provisionStore) {
  const observation=await observeProvider(rpc,await validateReceiptIntent(input,action,provisionStore));
  if(observation.reason) throw new ReceiptRefused(observation.reason);
  return observation.receipt;
}

// Read both independently, never merge partials into finality. A lagging or
// unavailable provider is not contrary evidence. Wrong genesis, contradictory
// finalized data, or malformed history are fail-closed in two-provider mode.
// "Finalized" is a report by each RPC, not local consensus or a quorum proof.
async function reconcile({primary,backup},input,action,provisionStore) {
  requireThat(primary && backup && primary!==backup,'invalid-provider-config');
  const intent=await validateReceiptIntent(input,action,provisionStore);
  const read=async rpc=>{
    try { return await observeProvider(rpc,intent); }
    catch(e) {
      if(e instanceof ReceiptRefused && ['receipt-unavailable','wrong-cluster'].includes(e.code))
        return {reason:e.code};
      if(e instanceof ReceiptRefused) return {conflict:true};
      throw e;
    }
  };
  const observations=await Promise.all([read(primary),read(backup)]);
  requireThat(!observations.some(o=>o.reason==='wrong-cluster'),'wrong-cluster');
  requireThat(!observations.some(o=>o.conflict),'provider-disagreement');
  const [a,b]=observations;
  if(a.slot!==undefined && b.slot!==undefined) {
    requireThat(a.slot===b.slot && isDeepStrictEqual(a.err,b.err) &&
      (!a.receipt || !b.receipt || isDeepStrictEqual(a.receipt,b.receipt)), 'provider-disagreement');
  }
  const accepted=observations.filter(o=>o.complete);
  if(!accepted.length) {
    const reason=observations.some(o=>o.slot!==undefined) ? 'finality-disagreement' :
      observations.some(o=>o.reason==='awaiting-finality') ? 'awaiting-finality' : 'receipt-unavailable';
    throw new ReceiptRefused(reason);
  }
  const receipt=accepted[0].receipt;
  requireThat(receipt,'finalized-failed');
  return {...receipt,verification:accepted.length===2?'two-provider-agreement':'single-provider-finalized',
    finalizedBy:observations.flatMap((o,i)=>o.complete?[i===0?'primary':'backup']:[])};
}
function testOnlyReceipts(provisionStore) {
  if(typeof provisionStore?.finalizedSwapScope!=='function') throw Error('verified provision store required');
  return {
    validate:(input,action)=>validateReceiptIntent(input,action,provisionStore),
    verify:(rpc,input,action)=>verify(rpc,input,action,provisionStore),
    reconcile:(rpcs,input,action)=>reconcile(rpcs,input,action,provisionStore),
  };
}
module.exports={ReceiptRefused,readDevnetSignatureStatus,testOnlyReceipts,
  validateReceiptIntent:(input,action)=>validateReceiptIntent(input,action),
  verifyDevnetBuyReceipt:(rpc,input)=>verify(rpc,input,'buy'),
  verifyDevnetSellReceipt:(rpc,input)=>verify(rpc,input,'sell'),
  verifyDevnetClaimReceipt:(rpc,input)=>verify(rpc,input,'claim'),
  reconcileDevnetBuyReceipt:(rpcs,input)=>reconcile(rpcs,input,'buy'),
  reconcileDevnetSellReceipt:(rpcs,input)=>reconcile(rpcs,input,'sell'),
  reconcileDevnetClaimReceipt:(rpcs,input)=>reconcile(rpcs,input,'claim'),
};
