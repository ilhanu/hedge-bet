'use strict';
const {readFileSync}=require('node:fs');
const {Connection}=require('@solana/web3.js');
const {DEVNET_RPC}=require('../src/venues.cjs');
const {WALLET}=require('../src/devnet-review.cjs');
const {verifyDevnetBuyReceipt,reconcileDevnetBuyReceipt,verifyDevnetSellReceipt,reconcileDevnetSellReceipt,
  verifyDevnetClaimReceipt,reconcileDevnetClaimReceipt,readDevnetSignatureStatus,ReceiptRefused}=require('../src/devnet-receipt.cjs');

function endpoint(raw) {
  let url;
  try { url=new URL(raw); }
  catch { throw new ReceiptRefused('invalid-provider-config'); }
  if(url.protocol!=='https:' || url.username || url.password || url.hash)
    throw new ReceiptRefused('invalid-provider-config');
  return url;
}
const connect=url=>new Connection(url.href,{
  disableRetryOnRateLimit:true,fetch:(url,opts)=>fetch(url,{...opts,signal:AbortSignal.timeout(8000),redirect:'error'}),
});

async function main() {
  const [file,approvedHash,originalSignature,...extra]=process.argv.slice(2);
  if(file==='--status' && approvedHash && !originalSignature && !extra.length) {
    try {
      const primary=connect(endpoint(process.env.PM_DEVNET_RPC || DEVNET_RPC));
      console.log(JSON.stringify(await readDevnetSignatureStatus(primary,approvedHash),null,2));
    } catch(e) {
      console.error(JSON.stringify({status:'refused',reason:e instanceof ReceiptRefused?e.code:'receipt-unavailable'}));
      process.exitCode=1;
    }
    return;
  }
  if(!file || !approvedHash || !originalSignature || extra.length) {
    console.error('Usage: devnet-receipt.cjs <private-unsigned-review.json> <original-approved-digest> <original-recorded-signature> | devnet-receipt.cjs --status <signature>');
    process.exitCode=2;
    return;
  }
  let artifact;
  try {
    // Historical CLI outputs included human guidance outside the hashed payload.
    const {next,...review}=JSON.parse(readFileSync(file,'utf8'));
    artifact=review;
  } catch {
    console.error(JSON.stringify({status:'refused',reason:'invalid-review-file',next:'Restore the original private review file.'}));
    process.exitCode=2;
    return;
  }
  try {
    const action=Object.hasOwn(artifact,'action')?artifact.action:'buy';
    let verify=verifyDevnetBuyReceipt,reconcile=reconcileDevnetBuyReceipt;
    if(action==='sell') [verify,reconcile]=[verifyDevnetSellReceipt,reconcileDevnetSellReceipt];
    else if(action==='claim') [verify,reconcile]=[verifyDevnetClaimReceipt,reconcileDevnetClaimReceipt];
    else if(action!=='buy' || Object.hasOwn(artifact,'action')) throw new ReceiptRefused('review-unverified');
    const primary=endpoint(process.env.PM_DEVNET_RPC || DEVNET_RPC);
    const backup=process.env.PM_DEVNET_RPC_BACKUP===undefined?null:endpoint(process.env.PM_DEVNET_RPC_BACKUP);
    if(backup && primary.hostname.replace(/\.$/,'')===backup.hostname.replace(/\.$/,''))
      throw new ReceiptRefused('invalid-provider-config');
    const intent={artifact,approvedHash,originalSignature,expectedWallet:WALLET};
    const receipt=backup ?
      await reconcile({primary:connect(primary),backup:connect(backup)},intent) :
      await verify(connect(primary),intent);
    console.log(JSON.stringify({...receipt,next:`Only the hedge ${action} was verified. No perp fill or independent oracle settlement was verified.`},null,2));
  } catch(e) {
    const refused=e instanceof ReceiptRefused;
    console.error(JSON.stringify({status:'refused',reason:refused?e.code:'receipt-unavailable',
      next:refused?e.message:'Check the original signature on a healthy devnet history RPC. Do not resubmit.'}));
    process.exitCode=1;
  }
}
main();
