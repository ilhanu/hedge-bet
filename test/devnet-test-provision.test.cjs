'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Keypair } = require('@solana/web3.js');
const { DEVNET_GENESIS, PM_PROGRAM, M_USDC } = require('../src/venues.cjs');
const { WALLET } = require('../src/devnet-review.cjs');
const p = require('../src/devnet-test-provision.cjs');

async function fixture(marketId='987654321') {
  const timing={ marketId,endTs:1800,blockhash:Keypair.generate().publicKey.toBase58() };
  const b=await p.buildTestProvision(timing);
  const bytes=Buffer.from(b.message.serialize());
  const reviewedAtMs=1_000_000;
  const review={ ...timing,kind:p.KIND,cluster:'devnet',genesis:DEVNET_GENESIS,testTerms:p.TERMS,payer:WALLET,
    authority:WALLET,program:PM_PROGRAM,collateralMint:M_USDC,market:b.market.toBase58(),vault:b.vault.toBase58(),
    sourceCash:b.traderCash.toBase58(),yesMint:b.yes.toBase58(),noMint:b.no.toBase58(),cashDebitRaw:'10000000',
    vaultAfterRaw:'10000000',simulatedStartTs:500,feeLamports:5000,simulatedRentLamports:27_794_525,
    simulatedTotalLamports:27_799_525,reviewedAtMs,reviewExpiresAtMs:reviewedAtMs+p.REVIEW_MAX_MS,simulationSlot:1,
    lastValidBlockHeight:60,unitsConsumed:200_000,messageSha256:p.digest(bytes),signed:false,persisted:false,listed:false };
  const materialize=(changes={},messageBytes=bytes)=>{
    const r={...review,...changes};
    return {...r,reviewHash:p.digest(JSON.stringify(r)),messageBase64:messageBytes.toString('base64')};
  };
  return { reviewedAtMs, materialize, bytes };
}

test('test-only review reconstructs the exact one-signer create+seed bytes',async()=>{
  const f=await fixture(), a=f.materialize();
  const b=await p.parseTestProvisionReview(a,a.reviewHash,f.reviewedAtMs);
  assert.deepEqual(Buffer.from(b.message.serialize()),f.bytes);
  assert.equal(b.message.header.numRequiredSignatures,1);
  assert.equal(b.message.compiledInstructions.length,3);
  assert.equal(b.message.staticAccountKeys[0].toBase58(),WALLET);
});

test('provision review refuses missing approval and stale or changed limits',async()=>{
  const f=await fixture(), a=f.materialize();
  await assert.rejects(p.parseTestProvisionReview(a,undefined,f.reviewedAtMs),/approval required/);
  await assert.rejects(p.parseTestProvisionReview(a,a.reviewHash,a.reviewExpiresAtMs),/out-of-bounds/);
  for (const changes of [{cluster:'mainnet'}, {cashDebitRaw:'10000001'}, {listed:true},
    {simulatedRentLamports:30_000_000,simulatedTotalLamports:30_005_000}]) {
    const r=f.materialize(changes);
    await assert.rejects(p.parseTestProvisionReview(r,r.reviewHash,f.reviewedAtMs),/scope|out-of-bounds/);
  }
});

test('new digests do not authorize a substitute vault or transaction',async()=>{
  const f=await fixture();
  const badVault=f.materialize({vault:Keypair.generate().publicKey.toBase58()});
  await assert.rejects(p.parseTestProvisionReview(badVault,badVault.reviewHash,f.reviewedAtMs),/noncanonical/);
  const bytes=Buffer.from(f.bytes);
  bytes[bytes.length-1]^=1;
  const substituted=f.materialize({messageSha256:p.digest(bytes)},bytes);
  await assert.rejects(p.parseTestProvisionReview(substituted,substituted.reviewHash,f.reviewedAtMs),/differs/);
});

const { VersionedTransaction } = require('@solana/web3.js');
const { makeDevnetProvisionSigner } = require('../src/devnet-provision-sign.cjs');

async function signingFixture() {
  const f = await fixture(), artifact = f.materialize(), calls = [];
  const session = {account:WALLET,chain:'solana:devnet',signal:new AbortController().signal};
  let slot = 2;
  const rpc = {
    getGenesisHash: async()=>DEVNET_GENESIS,
    async isBlockhashValid(hash,config) {
      calls.push(['valid',hash,config]);
      return {context:{slot:slot++},value:true};
    },
    async getBlockHeight(config) { calls.push(['height',config]); return 55; },
  };
  const wallet = {
    session:()=>session,
    async signTransaction(packet) {
      calls.push(['wallet']);
      const tx = VersionedTransaction.deserialize(packet);
      assert.deepEqual(Buffer.from(tx.message.serialize()),f.bytes);
      assert.ok(tx.signatures[0].every(x=>x===0));
      return packet; // Deliberately unsigned: never touch the saved wallet in tests.
    },
  };
  return { artifact, calls, rpc, wallet, run:(hash=artifact.reviewHash)=>
    makeDevnetProvisionSigner({wallet,rpc,clock:()=>f.reviewedAtMs})(artifact,hash) };
}
test('exact unsigned provisioning handoff refuses absent approval and wrong cluster before its sign-only request',async()=>{
  const f=await signingFixture();
  await assert.rejects(f.run(null),/approval required/);
  f.rpc.getGenesisHash=async()=> 'not-devnet';
  await assert.rejects(f.run(),{code:'lifetime-unverified'});
  assert.deepEqual(f.calls,[]);
});
test('provisioning checks context and height against the approved blockhash; an unsigned browser reply is refused',async()=>{
  const f=await signingFixture();
  await assert.rejects(f.run(),{code:'invalid-wallet-response'});
  assert.deepEqual(f.calls,[
    ['valid',f.artifact.blockhash,{commitment:'confirmed',minContextSlot:1}],
    ['height',{commitment:'confirmed',minContextSlot:2}],
    ['wallet'],
  ]);
});
test('stale RPC context, invalid blockhash and expired height never reach the provision signer',async()=>{
  for (const [result,height,code] of [
    [{context:{slot:0},value:true},55,'lifetime-unverified'],
    [{context:{slot:2},value:false},55,'review-expired'],
    [{context:{slot:2},value:true},61,'review-expired'],
  ]) {
    const f=await signingFixture();
    f.rpc.isBlockhashValid=async()=>result;
    f.rpc.getBlockHeight=async()=>height;
    await assert.rejects(f.run(),{code});
    assert.deepEqual(f.calls,[]);
  }
});

const bs58 = require('bs58');
const {mkdtempSync,rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {TOKEN_PROGRAM_ID} = require('@solana/spl-token');
const {openDevnetProvisionIntents} = require('../src/devnet-provision-intent.cjs');
const walletReview = require('../src/wallet-review.cjs');
const {recoverTestIntent,readProvisionPreflight}=require('../src/devnet-test-recovery.cjs');

async function intentFixture(t,{marketId,signatureByte=7,directory}={}) {
  const f=await fixture(marketId), artifact=f.materialize();
  const {message}=await p.parseTestProvisionReview(artifact,artifact.reviewHash,f.reviewedAtMs);
  const tx=new VersionedTransaction(message);
  const sig=Buffer.alloc(64,signatureByte);
  tx.signatures[0]=sig;
  const signature=bs58.encode(sig);
  const packet=tx.serialize();
  const dir=directory ?? mkdtempSync(join(tmpdir(),'hedge-provision-'));
  if (!directory) t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let now=f.reviewedAtMs, observed=null, receipt=null, sends=0;
  const rpc={
    getGenesisHash:async()=>DEVNET_GENESIS,
    async getSignatureStatuses(keys,config) {
      assert.deepEqual(keys,[signature]); assert.equal(config.searchTransactionHistory,true);
      return {context:{slot:9},value:[observed]};
    },
    async getTransaction(key,config) {
      assert.equal(key,signature); assert.equal(config.commitment,'finalized'); return receipt;
    },
    async isBlockhashValid(hash,config) {
      assert.equal(hash,artifact.blockhash); assert.equal(config.minContextSlot,artifact.simulationSlot);
      return {context:{slot:9},value:true};
    },
    async getBlockHeight(config) { assert.equal(config.minContextSlot,9); return 55; },
    async sendRawTransaction(bytes,config) {
      sends++; assert.deepEqual(Buffer.from(bytes),Buffer.from(packet));
      assert.deepEqual(config,{skipPreflight:false,preflightCommitment:'confirmed',minContextSlot:9,maxRetries:0});
      throw Error('ack lost');
    },
  };
  const makeReceipt=()=>{
    const keys=message.staticAccountKeys.map(k=>k.toBase58());
    const index=key=>keys.indexOf(key);
    const preBalances=keys.map(()=>100),postBalances=preBalances.slice();
    preBalances[0]=100_000_000;
    postBalances[0]=preBalances[0]-artifact.simulatedTotalLamports;
    const created=[[artifact.vault,2_000_000],[artifact.market,3_000_000],
      [artifact.yesMint,10_000_000],[artifact.noMint,12_794_525]];
    for (const [k,rent] of created) {preBalances[index(k)]=0;postBalances[index(k)]=rent;}
    const token=(k,owner,amount)=>({accountIndex:index(k),owner,mint:M_USDC,programId:TOKEN_PROGRAM_ID.toBase58(),
      uiTokenAmount:{amount,decimals:6}});
    return {slot:8,version:'legacy',blockTime:1010,transaction:{message,signatures:[signature]},meta:{err:null,
      fee:artifact.feeLamports,preBalances,postBalances,preTokenBalances:[token(artifact.sourceCash,WALLET,'1000000000')],
      postTokenBalances:[token(artifact.sourceCash,WALLET,'990000000'),token(artifact.vault,artifact.market,'10000000')]}};
  };
  return {artifact,signature,packet,rpc,makeReceipt,dir,now:n=>{now=n;},sends:()=>sends,
    land:(commitment,tx=null,err=null)=>{observed=commitment?{slot:8,confirmationStatus:commitment,confirmations:null,err}:null;receipt=tx;},
    open:()=>openDevnetProvisionIntents(join(dir,'devnet-provision-intents'),{clock:()=>now}),
    input:{artifact,approvedHash:artifact.reviewHash,packet}};
}

function stubSavedWalletSignature(t) {
  // No private key for the pinned saved payer is available to the tests.
  // Simulate only the cryptographic check in the worker fixtures.
  t.mock.method(walletReview,'verifyMessageSignature',()=>true);
}
test('provisioning refuses unsigned/forged packets, wrong approval and unrelated bytes',async t=>{
  const f=await intentFixture(t), s=f.open(); t.after(()=>s.close());
  await assert.rejects(s.recordSigned(f.input),/substituted signed provision/); // real crypto, no mock
  stubSavedWalletSignature(t);
  await assert.rejects(s.recordSigned({...f.input,approvedHash:'0'.repeat(64)}),/exact provision review approval/);
  const changed=VersionedTransaction.deserialize(f.packet);
  changed.message.recentBlockhash=Keypair.generate().publicKey.toBase58();
  await assert.rejects(s.recordSigned({...f.input,packet:changed.serialize()}),/substituted signed provision/);
});
test('provisioning persists the original packet, arms once across two workers and recovers after restart',async t=>{
  stubSavedWalletSignature(t);
  const f=await intentFixture(t), a=f.open(), b=f.open(), {signature,rpc}=f;
  try {
    assert.equal(await a.recordSigned(f.input),signature);
    assert.equal(await b.recordSigned(f.input),signature);
    assert.equal((await a.advance({signature,rpc})).state,'signed');
    const results=await Promise.all([a,b].map(s=>s.advance({signature,rpc,submit:true})));
    assert.ok(results.every(x=>x.state==='submission-unresolved'));
    assert.equal(f.sends(),1);
  } finally { a.close(); b.close(); }
  f.now(f.artifact.reviewExpiresAtMs+1);
  assert.deepEqual(recoverTestIntent(f.dir,'provision',f.artifact.reviewHash),{
    state:'recorded',cluster:'devnet',testOnly:true,kind:'provision',signature,nextAction:'status',
    attemptArmed:true,acknowledged:false,
  });
  assert.equal(recoverTestIntent(f.dir,'swap',f.artifact.reviewHash).state,'not-recorded');
  const s=f.open(); t.after(()=>s.close());
  const {watchTestProvision}=require('../src/devnet-test-swap-watch.cjs');
  let ms=0;
  const observed=[];
  const phases=[()=>f.land('confirmed'),()=>f.land('finalized'),()=>f.land('finalized',f.makeReceipt())];
  assert.equal(await watchTestProvision({signature, intervalMs:500, timeoutMs:3000,
    now:()=>ms,wait:async delay=>{ms+=delay;},emit:view=>observed.push(view),
    observe:original=>{
      assert.equal(original,signature);
      phases.shift()();
      return s.advance({signature:original,rpc,submit:false});
    },
  }),'finalized');
  assert.deepEqual(observed.map(view=>view.state),['awaiting-finality','awaiting-proof','finalized']);
  assert.deepEqual(observed.at(-1),{signature,market:f.artifact.market,cluster:'devnet',
    testOnly:true,listed:false,attempted:true,acknowledged:false,state:'finalized',provisioned:true,
    slot:8,seedRaw:'10000000',networkFeeLamports:5000,rentLamports:27_794_525,executedAt:1010});
  assert.equal(f.sends(),1);
});
test('forged balances and substituted finalized receipts never provision; finalized failure is distinct',async t=>{
  stubSavedWalletSignature(t);
  const f=await intentFixture(t), s=f.open(), {signature,rpc}=f; t.after(()=>s.close());
  await s.recordSigned(f.input);
  let tx=f.makeReceipt(); tx.meta.postTokenBalances[1].uiTokenAmount.amount='9999999';
  f.land('finalized',tx);
  assert.equal((await s.advance({signature,rpc})).state,'needs-review');
  tx=f.makeReceipt(); tx.transaction.signatures=[bs58.encode(Buffer.alloc(64,3))];
  f.land('finalized',tx);
  assert.equal((await s.advance({signature,rpc})).state,'needs-review');
  tx=f.makeReceipt(); tx.meta.err='AccountInUse';
  f.land('finalized',tx);
  assert.equal((await s.advance({signature,rpc})).state,'needs-review');
  f.land('finalized',tx,'AccountInUse');
  assert.equal((await s.advance({signature,rpc})).state,'finalized-failed');
  assert.equal(f.sends(),0);
});
test('provisioning never sends on wrong genesis, stale slot/height, or expired exact review',async t=>{
  stubSavedWalletSignature(t);
  const f=await intentFixture(t), s=f.open(), {signature,rpc}=f; t.after(()=>s.close());
  await s.recordSigned(f.input);
  const attempt=()=>s.advance({signature,rpc,submit:true});
  await assert.rejects(s.advance({signature,rpc:{...rpc,getGenesisHash:async()=> 'not-devnet'},submit:true}),{code:'wrong-cluster'});
  assert.equal((await s.advance({signature,rpc:{...rpc,isBlockhashValid:async()=>({context:{slot:0},value:true})},
    submit:true})).state,'lifetime-unverified');
  assert.equal((await s.advance({signature,rpc:{...rpc,getBlockHeight:async()=>61},submit:true})).state,'expired-unsent');
  f.now(f.artifact.reviewExpiresAtMs);
  assert.equal((await attempt()).state,'expired-unsent');
  assert.equal(f.sends(),0);
});
test('a mismatched acknowledgement or a vanished observed status never permits another send',async t=>{
  stubSavedWalletSignature(t);
  const f=await intentFixture(t), s=f.open(), {signature,rpc}=f; t.after(()=>s.close());
  await s.recordSigned(f.input);
  let calls=0;
  const writer={...rpc,sendRawTransaction:async()=>{calls++;return 'not-the-original-signature';}};
  const attempt=()=>s.advance({signature,rpc:writer,submit:true});
  assert.equal((await attempt()).state,'submission-unresolved');
  f.land('processed');
  assert.equal((await attempt()).state,'awaiting-finality');
  f.land(null);
  assert.equal((await attempt()).state,'submission-unresolved');
  assert.equal(calls,1);
});
test('a signature seen before any local dispatch is never sent when history later goes missing',async t=>{
  stubSavedWalletSignature(t);
  const f=await intentFixture(t), s=f.open(), {signature,rpc}=f; t.after(()=>s.close());
  await s.recordSigned(f.input);
  f.land('processed');
  assert.equal((await s.advance({signature,rpc})).state,'awaiting-finality');
  f.land(null);
  assert.equal((await s.advance({signature,rpc,submit:true})).state,'submission-unresolved');
  assert.equal(f.sends(),0);
});

test('test swap review requires a provision finalized in the original durable store',async t=>{
  stubSavedWalletSignature(t);
  const f=await intentFixture(t), s=f.open(); t.after(()=>s.close());
  let snapshots=0;
  const rpc={...f.rpc, async getMultipleAccountsInfoAndContext(_keys,cfg){
    snapshots++;
    assert.equal(cfg.minContextSlot,8);
    return {context:{slot:8},value:[]};
  }};
  const review=()=>s.reviewSwap({signature:f.signature,rpc,input:{
    wallet:WALLET,side:'yes',action:'buy',premiumRaw:1_000_000,minOutputRaw:1,
  }});
  assert.throws(review,/unknown test provision/);
  await s.recordSigned(f.input);
  f.land('confirmed');
  await s.advance({signature:f.signature,rpc});
  assert.throws(review,/verified finalized provisioning required/);
  f.land('finalized',f.makeReceipt());
  assert.equal((await s.advance({signature:f.signature,rpc})).provisioned,true);
  f.now(1_020_000);
  await assert.rejects(review(),{code:'invalid-rpc-snapshot'});
  assert.equal(snapshots,1);
});

test('different provisioning reviews race for one send and status points to the original after restart',async t=>{
  stubSavedWalletSignature(t);
  const a=await intentFixture(t);
  const b=await intentFixture(t,{directory:a.dir,marketId:'987654322',signatureByte:8});
  const peers=[a,b], stores=peers.map(f=>f.open());
  let loser, winner;
  try {
    await Promise.all(stores.map((s,i)=>s.recordSigned(peers[i].input)));
    let arrived=0, release;
    const ready=new Promise(resolve=>{release=resolve;});
    const results=await Promise.all(stores.map((s,i)=>{
      const {signature,rpc}=peers[i];
      return s.advance({signature,submit:true,rpc:{...rpc,async getBlockHeight(config){
        const height=await rpc.getBlockHeight(config);
        if (++arrived===2) release();
        await ready;
        return height;
      }}});
    }));
    assert.equal(arrived,2);
    assert.deepEqual(results.map(r=>r.state).sort(),['blocked-by-original-provision','submission-unresolved']);
    const index=results.findIndex(r=>r.attempted);
    winner=peers[index]; loser=peers[1-index];
    assert.equal(results[1-index].blockingSignature,winner.signature);
  } finally { stores.forEach(s=>s.close()); }
  assert.deepEqual(readProvisionPreflight(winner.dir),
    {state:'check-original',cluster:'devnet',testOnly:true,signature:winner.signature});
  const store=loser.open(); t.after(()=>store.close());
  const advance=(f,submit=false)=>store.advance({signature:f.signature,rpc:f.rpc,submit});
  winner.now(winner.artifact.reviewExpiresAtMs+1);
  assert.equal((await advance(winner)).state,'submission-unresolved');
  assert.equal((await advance(loser,true)).blockingSignature,winner.signature);
  winner.land('finalized',winner.makeReceipt());
  assert.equal((await advance(winner)).provisioned,true);
  assert.deepEqual(readProvisionPreflight(winner.dir),
    {state:'verified-original',cluster:'devnet',testOnly:true,signature:winner.signature});
  assert.equal((await advance(loser,true)).state,'blocked-by-original-provision');
  assert.equal(winner.sends(),1);
  assert.equal(loser.sends(),0);
});

test('another review remains blocked by observed evidence until the exact original proves finalized failure',async t=>{
  stubSavedWalletSignature(t);
  const a=await intentFixture(t);
  const b=await intentFixture(t,{directory:a.dir,marketId:'987654322',signatureByte:8});
  const store=a.open(); t.after(()=>store.close());
  for (const f of [a,b]) await store.recordSigned(f.input);
  assert.equal(readProvisionPreflight(a.dir).state,'no-local-blocker');
  const advance=(f,submit=false)=>store.advance({signature:f.signature,rpc:f.rpc,submit});
  a.land('confirmed');
  assert.equal((await advance(a)).state,'awaiting-finality');
  a.land(null);
  assert.equal((await advance(b,true)).blockingSignature,a.signature);
  assert.equal(readProvisionPreflight(a.dir).signature,a.signature);
  const tx=a.makeReceipt();
  tx.meta.err='AccountInUse';
  a.land('finalized',null,'AccountInUse');
  assert.equal((await advance(a)).state,'awaiting-proof');
  assert.equal((await advance(b,true)).state,'blocked-by-original-provision');
  a.land('finalized',tx,'AccountInUse');
  assert.equal((await advance(a)).state,'finalized-failed');
  assert.equal(readProvisionPreflight(a.dir).state,'no-local-blocker');
  assert.equal((await advance(b,true)).state,'submission-unresolved');
  assert.equal(a.sends(),0);
  assert.equal(b.sends(),1);
});
