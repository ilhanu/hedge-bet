'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { Keypair, SystemProgram, TransactionMessage, VersionedTransaction } = require('@solana/web3.js');
const { makeWalletReviewProbe } = require('../src/wallet-review.cjs');
const { DEVNET_GENESIS } = require('../src/venues.cjs');

const digest = value => createHash('sha256').update(value).digest('hex');
const now = 1_800_000_000_000;
const owner = Keypair.generate(), other = Keypair.generate(), to = Keypair.generate().publicKey;
const blockhash = Keypair.generate().publicKey.toBase58();
const message = (lamports,hash=blockhash) => new TransactionMessage({
  payerKey:owner.publicKey,recentBlockhash:hash,
  // Encoding fixture only, NOT a valid pm-AMM review or an order for devnet.
  instructions:[SystemProgram.transfer({fromPubkey:owner.publicKey,toPubkey:to,lamports})],
}).compileToLegacyMessage();
function artifact(msg=message(7), fields={}) {
  const bytes = Buffer.from(msg.serialize());
  const summary = { status:'unsigned-review',approvalGranted:false,componentOnly:true,perpLeg:false,
    terms:{cluster:'devnet',genesis:DEVNET_GENESIS},feePayer:owner.publicKey.toBase58(),
    blockhash,reviewExpiresAtMs:now+20_000,simulationSlot:100,lastValidBlockHeight:200,messageHash:digest(bytes),
    ...fields,
  };
  return {...summary,reviewHash:digest(JSON.stringify(summary)),messageBase64:bytes.toString('base64')};
}
function signed(tx,key=owner) {
  // Ephemeral test key only; no external wallet or RPC.
  if (key===owner) tx.sign([key]);
  else {
    const wrong = new VersionedTransaction(new TransactionMessage({
      payerKey:key.publicKey,recentBlockhash:blockhash,instructions:[],
    }).compileToLegacyMessage());
    wrong.sign([key]);
    tx.signatures[0]=wrong.signatures[0];
  }
  return tx.serialize();
}
function fixture({ sign, lifetime, review = artifact() }={}) {
  const controller = new AbortController();
  const state = { time:now,session:{account:owner.publicKey.toBase58(),chain:'solana:devnet',signal:controller.signal} };
  const calls = [];
  const wallet = {
    session:() => state.session,
    async signTransaction(bytes,scope) {
      calls.push('prompt');
      assert.deepEqual(scope,{chain:'solana:devnet',account:owner.publicKey.toBase58(),signal:controller.signal});
      const tx = VersionedTransaction.deserialize(bytes);
      assert.equal(digest(tx.message.serialize()),review.messageHash);
      assert.ok(tx.signatures[0].every(b=>b===0));
      return sign ? sign(tx,state,controller) : signed(tx);
    },
  };
  const probe = makeWalletReviewProbe({ wallet,clock:()=>state.time,readLifetime:async request => {
    calls.push('lifetime');
    assert.deepEqual(request,{blockhash,minContextSlot:calls.includes('prompt')?101:100});
    return {genesis:DEVNET_GENESIS,slot:101,blockHeight:150,valid:true,...await lifetime?.(calls)};
  } });
  return { review, probe, calls, state, controller, run:()=>probe(review,review.reviewHash) };
}
test('exact signed legacy packet verifies offline, without exposing a signature or submitting',async()=>{
  const f=fixture();
  assert.deepEqual(await f.run(),{status:'wallet-signature-verified',submitted:false,componentOnly:true,
    messageHash:f.review.messageHash});
  assert.deepEqual(f.calls,['lifetime','prompt','lifetime']);
});
test('no prompt without exact separately supplied approval, canonical bytes, correct payer and fresh context',async()=>{
  const f=fixture(), {review:r,probe}=f;
  await assert.rejects(probe(r),{code:'approval-required'});
  await assert.rejects(probe(r,'d'.repeat(64)),{code:'approval-required'});
  await assert.rejects(probe({...r,lastValidBlockHeight:500},r.reviewHash),{code:'review-mismatch'});
  await assert.rejects(probe({...r,messageBase64:r.messageBase64+'\n'},r.reviewHash),{code:'review-mismatch'});
  const wrong=artifact(message(7),{feePayer:other.publicKey.toBase58()});
  await assert.rejects(probe(wrong,wrong.reviewHash),{code:'review-mismatch'});
  f.state.time=r.reviewExpiresAtMs;
  await assert.rejects(f.run(),{code:'review-expired'});
  assert.deepEqual(f.calls,[]);
});
test('user rejection and wallet failure are distinct and never retry or replace the packet',async()=>{
  for (const [providerCode,code] of [[4001,'wallet-rejected'],['USER_REJECTED','wallet-rejected'],[-32603,'wallet-unavailable']]) {
    const f=fixture({sign:()=>{throw Object.assign(Error('provider details to suppress'),{code:providerCode});}});
    await assert.rejects(f.run(),error=>error.code===code&&!error.message.includes('provider details'));
    assert.deepEqual(f.calls,['lifetime','prompt']);
  }
});
test('disconnected, wrong account or wrong chain are refused before contacting the wallet',async()=>{
  for (const update of [null,{account:other.publicKey.toBase58()},{chain:'solana:mainnet'}]) {
    const f=fixture();
    f.state.session=update===null?null:{...f.state.session,...update};
    await assert.rejects(f.run(),{code:update===null?'wallet-disconnected':'wallet-changed'});
    assert.deepEqual(f.calls,[]);
  }
});
test('disconnect with an open prompt rejects immediately and ignores late replies after reconnect',async()=>{
  let returnSignature, entered;
  const promptReached=new Promise(resolve=>{entered=resolve;});
  const f=fixture({sign:tx=>new Promise(resolve=>{returnSignature=()=>resolve(signed(tx));entered();})});
  const pending=f.run();
  const rejected=assert.rejects(pending,{code:'wallet-disconnected'});
  await promptReached;
  await assert.rejects(f.run(),{code:'wallet-busy'});
  f.controller.abort();
  f.state.session={...f.state.session,signal:new AbortController().signal};
  await rejected;
  await assert.rejects(f.run(),{code:'wallet-busy'});
  returnSignature();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.calls,['lifetime','prompt']);
});
test('a session swap even to the same account, or expiry while signing, discards the reply',async()=>{
  for (const [update,code] of [
    [s=>{s.session={...s.session,signal:new AbortController().signal};},'wallet-changed'],
    [s=>{s.time+=20_000;},'review-expired'],
  ]) {
    const f=fixture({sign:(tx,state)=>{update(state);return signed(tx);}});
    await assert.rejects(f.run(),{code});
    assert.deepEqual(f.calls,['lifetime','prompt']);
  }
});
test('even correctly signed changed instructions or refreshed blockhash are refused',async()=>{
  for (const msg of [message(8),message(7,Keypair.generate().publicKey.toBase58())]) {
    const f=fixture({sign:()=>signed(new VersionedTransaction(msg))});
    await assert.rejects(f.run(),{code:'message-substituted'});
    assert.deepEqual(f.calls,['lifetime','prompt']);
  }
});
test('unsigned, wrong-key and noncanonical wallet responses are refused',async()=>{
  for (const sign of [tx=>tx.serialize(),tx=>signed(tx,other),()=>new Uint8Array(1233),
    tx=>Buffer.concat([signed(tx),Buffer.from([0])])]) {
    const f=fixture({sign});
    await assert.rejects(f.run(),{code:'invalid-wallet-response'});
    assert.deepEqual(f.calls,['lifetime','prompt']);
  }
});
test('blockhash expiry, provider disagreement and slot/height regression fail before or after signing',async()=>{
  for (const [changes,at,code] of [
    [{genesis:'wrong'},1,'lifetime-unverified'],
    [{blockHeight:201},1,'review-expired'],
    [{valid:false},3,'review-expired'],
    [{slot:100},3,'lifetime-unverified'],
    [{blockHeight:149},3,'lifetime-unverified'],
  ]) {
    const f=fixture({lifetime:calls=>calls.length===at?changes:{}});
    await assert.rejects(f.run(),{code});
    assert.equal(f.calls.length,at);
  }
});
test('a real prompt timeout cannot be bypassed by a late lifetime read',async()=>{
  let resume;
  const f=fixture({review:artifact(message(7),{reviewExpiresAtMs:now+10}),
    lifetime:()=>new Promise(resolve=>{resume=resolve;})});
  await assert.rejects(f.run(),{code:'review-expired'});
  resume({});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.calls,['lifetime']);
});

test('trusted signing boundary returns only the packet copied and verified before the second lifetime check',async()=>{
  const { makeReviewedSigningBoundary, parseReview } = require('../src/wallet-review.cjs');
  const review = artifact();
  const controller = new AbortController();
  const session = {account:owner.publicKey.toBase58(),chain:'solana:devnet',signal:controller.signal};
  let reply, original;
  const boundary = makeReviewedSigningBoundary({
    wallet:{session:()=>session,signTransaction:async packet=>{
      reply=signed(VersionedTransaction.deserialize(packet));
      original=Buffer.from(reply);
      return reply;
    }},
    readLifetime:async()=>{
      if(reply) reply.fill(0);
      return {genesis:DEVNET_GENESIS,slot:101,blockHeight:150,valid:true};
    },
    clock:()=>now,
  },parseReview,20_000,(_review,packet)=>packet);
  assert.deepEqual(await boundary(review,review.reviewHash),original);
  assert.ok(reply.every(x=>x===0));
});
