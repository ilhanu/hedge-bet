'use strict';
// Local operator only. Fixed devnet endpoint and one persistent private store.
const { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync }=require('node:fs');
const { join }=require('node:path');
const { Connection }=require('@solana/web3.js');
const { openDevnetTestSwapIntents }=require('../src/devnet-swap-intent.cjs');
const { DEVNET_RPC }=require('../src/venues.cjs');
const { WALLET, ReviewRefused }=require('../src/devnet-review.cjs');
const { openDevnetProvisionIntents }=require('../src/devnet-provision-intent.cjs');
const { recoverTestIntent, readProvisionPreflight, readTestSwapPreflight }=require('../src/devnet-test-recovery.cjs');
const { watchTestSwap, watchTestProvision }=require('../src/devnet-test-swap-watch.cjs');

const usage='Usage: node scripts/devnet-test-provision-intent.cjs provision-preflight | swap-preflight buy|sell ORIGINAL_SIGNATURE | submit REVIEW_JSON INDEPENDENTLY_APPROVED_SHA256 SIGNED_PACKET | status ORIGINAL_SIGNATURE | provision-watch ORIGINAL_SIGNATURE | buy-review PROVISION_SIGNATURE GROSS_MUSDC_RAW MIN_YES_RAW | sell-review ORIGINAL_BUY_SIGNATURE MIN_MUSDC_RAW | swap-submit REVIEW_JSON INDEPENDENTLY_APPROVED_SHA256 SIGNED_PACKET | swap-status ORIGINAL_SIGNATURE | swap-watch ORIGINAL_SIGNATURE | recover provision|swap REVIEW_SHA256';
function readPrivate(path,max) {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const f=fstatSync(fd);
    if (!f.isFile() || f.uid!==process.getuid() || (f.mode&0o077) || f.nlink!==1 || f.size<1 || f.size>max)
      throw Error('private bounded input required');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
async function main(args) {
  const [action,first,approvedHash,packetPath]=args;
  const lab=join(__dirname,'..','.lab');
  if (action==='provision-preflight' && args.length===1) {
    console.log(JSON.stringify(readProvisionPreflight(lab)));
    return;
  }
  if (action==='swap-preflight' && args.length===3) {
    console.log(JSON.stringify(readTestSwapPreflight(lab,first,approvedHash)));
    return;
  }
  if (action==='recover') {
    if (args.length!==3 || !['provision','swap'].includes(first) || !/^[a-f0-9]{64}$/.test(approvedHash)) {
      console.error(usage); process.exitCode=2; return;
    }
    const result=recoverTestIntent(lab,first,approvedHash);
    console.log(JSON.stringify(result));
    if (result.state==='not-recorded') process.exitCode=1;
    return;
  }
  const isSignature=x=>typeof x==='string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(x);
  const isRaw=x=>typeof x==='string' && /^[1-9][0-9]{0,14}$/.test(x);
  const sellReview=action==='sell-review';
  const isReview=action==='buy-review'||sellReview;
  const isSwap=action==='swap-submit'||action==='swap-status'||action==='swap-watch';
  const provisionWatch=action==='provision-watch';
  const submit=action==='submit'||action==='swap-submit';
  if (!(((action==='status'||provisionWatch||action==='swap-status'||action==='swap-watch') && args.length===2 && isSignature(first)) ||
    (action==='buy-review' && args.length===4 && isSignature(first) && isRaw(approvedHash) && isRaw(packetPath)) ||
    (sellReview && args.length===3 && isSignature(first) && isRaw(approvedHash)) ||
    (submit && args.length===4 && /^[a-f0-9]{64}$/.test(approvedHash)))) {
    console.error(usage); process.exitCode=2; return;
  }
  const dir=lstatSync(lab);
  if (!dir.isDirectory() || dir.uid!==process.getuid() || (dir.mode&0o022)) throw Error('safe lab directory required');
  const rpc=new Connection(DEVNET_RPC,{commitment:'confirmed',disableRetryOnRateLimit:true,
    fetch:(url,opts)=>fetch(url,{...opts,signal:AbortSignal.timeout(6000)})});
  const directory=join(lab,'devnet-provision-intents');
  if ((isReview || isSwap || provisionWatch || action==='status') && !lstatSync(join(directory,'devnet-provisions.sqlite'),{throwIfNoEntry:false}))
    throw Error('verified finalized provisioning required');
  const store=openDevnetProvisionIntents(directory);
  let signature;
  try {
    if(action==='buy-review') {
      const input={wallet:WALLET,side:'yes',action:'buy',premiumRaw:Number(approvedHash),minOutputRaw:Number(packetPath)};
      console.log(JSON.stringify(await store.reviewSwap({signature:first,rpc,input}),null,2));
      return;
    }
    if(isSwap || sellReview) {
      const swapDir=join(lab,'devnet-test-swap-intents');
      if(!submit && !lstatSync(join(swapDir,'devnet-test-swaps.sqlite'),{throwIfNoEntry:false}))
        throw Error('original test swap store required');
      const swaps=openDevnetTestSwapIntents(swapDir,{provisionStore:store});
      try {
        if(sellReview) {
          console.log(JSON.stringify(await swaps.reviewSellFromBuy({signature:first,rpc,minCashRaw:Number(approvedHash)}),null,2));
          return;
        }
        if(submit) {
          const artifact=JSON.parse(readPrivate(first,8192).toString('utf8'));
          signature=await swaps.recordSigned({artifact,approvedHash,expectedWallet:WALLET,
            action:Object.hasOwn(artifact,'action')?'sell':'buy',packet:readPrivate(packetPath,1232)});
          console.log(JSON.stringify({state:'recorded',signature,cluster:'devnet',testOnly:true}));
        } else signature=first;
        if(action==='swap-watch') {
          const result=await watchTestSwap({signature,emit:view=>console.log(JSON.stringify(view)),
            observe:original=>swaps.advance({owner:WALLET,signature:original,primary:rpc,submit:false})});
          if(result!=='finalized') process.exitCode=1;
        } else {
          const result=await swaps.advance({owner:WALLET,signature,primary:rpc,submit});
          console.log(JSON.stringify(result));
          if (result.state==='blocked-by-original-test-swap') {
            console.error(`Original test swap takes priority. Check it without sending: node scripts/devnet-test-provision-intent.cjs swap-watch ${result.blockingSignature}`);
            process.exitCode=3;
          }
        }
      } finally { swaps.close(); }
      return;
    }
    if (provisionWatch) {
      const result=await watchTestProvision({signature:first,emit:view=>console.log(JSON.stringify(view)),
        observe:original=>store.advance({signature:original,rpc,submit:false})});
      if(result!=='finalized') process.exitCode=1;
      return;
    }
    signature=action==='status' ? first : await store.recordSigned({
      artifact:JSON.parse(readPrivate(first,8192).toString('utf8')),approvedHash,packet:readPrivate(packetPath,1232),
    });
    if (action==='submit') console.log(JSON.stringify({state:'recorded',signature,cluster:'devnet',testOnly:true}));
    const result=await store.advance({signature,rpc,submit});
    console.log(JSON.stringify(result));
    if (result.state==='blocked-by-original-provision') {
      console.error(`Original provisioning takes priority. Check it without sending: node scripts/devnet-test-provision-intent.cjs provision-watch ${result.blockingSignature}`);
      process.exitCode=3;
    }
  } finally { store.close(); }
}
if (require.main===module) main(process.argv.slice(2)).catch(error=>{
  if(error instanceof ReviewRefused || error?.message==='verified finalized provisioning required') {
    console.error(JSON.stringify({state:'refused',reason:error.code??'unverified-test-provision'}));
    process.exitCode=1; return;
  }
  console.error('Provisioning refused; check the inputs and original signature. Do not prepare a replacement after an ambiguous send.');
  process.exitCode=1;
});
