'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {spawnSync}=require('node:child_process');
const bs58=require('bs58');
const {Keypair,PublicKey,VersionedTransaction,TransactionMessage,ComputeBudgetProgram}=require('@solana/web3.js');
const {TOKEN_PROGRAM_ID,getAssociatedTokenAddressSync,createAssociatedTokenAccountIdempotentInstruction}=require('@solana/spl-token');
const {PmAmmClient,PROTOCOL_DAO,deriveMarketPda,deriveMarketVault,deriveYesMint,deriveNoMint}=require('@pm-amm/sdk');
const {verifyDevnetBuyReceipt,reconcileDevnetBuyReceipt,verifyDevnetSellReceipt,verifyDevnetClaimReceipt,reconcileDevnetClaimReceipt}=require('../src/devnet-receipt.cjs');
const {DEVNET_GENESIS,M_USDC,PM_PROGRAM}=require('../src/venues.cjs');
const {RULE,SOL_USD}=require('../src/settlement.cjs');
const hash=x=>createHash('sha256').update(x).digest('hex');
const key=x=>x.toBase58();
const pk=x=>new PublicKey(x);
const ata=(m,a)=>getAssociatedTokenAddressSync(m,a,true);
const program=pk(PM_PROGRAM), cashMint=pk(M_USDC), creator=pk(Buffer.alloc(32,23));
const market=deriveMarketPda(program,47n), yesMint=deriveYesMint(program,market), noMint=deriveNoMint(program,market);
const start=1_800_000_000;
async function fixture({setup=true, recentBlockhash=key(pk(Buffer.alloc(32,25))), alterInstruction=false}={}) {
  const payer=Keypair.generate(), w=payer.publicKey;
  const terms={schema:1,cluster:'devnet',genesis:DEVNET_GENESIS,collateralMint:M_USDC,market:key(market),
    authority:key(creator),name:'SOL fixture',rule:RULE,feed:SOL_USD,strikeMicro:'150000000',
    startTs:start,endTs:start+900,termsEvidenceSha256:'2'.repeat(64)};
  const [cash,yes,no,vault,dao,creatorCash]=[ata(cashMint,w),ata(yesMint,w),ata(noMint,w),
    deriveMarketVault(program,market),ata(cashMint,PROTOCOL_DAO),ata(cashMint,creator)];
  const swap=await PmAmmClient.readOnly({},program,cashMint).ix.swap({signer:w,market,direction:'usdcToYes',
    amountIn:alterInstruction?1_000_001:1_000_000,minOutput:1_800_000,creatorAuthority:creator,collateralMint:cashMint});
  const message=new TransactionMessage({payerKey:w,recentBlockhash,instructions:[
    ComputeBudgetProgram.setComputeUnitLimit({units:1_000_000}),
    ...(setup ? [[yes,yesMint],[no,noMint]].map(([a,m])=>createAssociatedTokenAccountIdempotentInstruction(w,a,w,m)) : []),
    swap]}).compileToLegacyMessage();
  const bytes=Buffer.from(message.serialize());
  const tx=new VersionedTransaction(message);
  tx.sign([payer]); // offline disposable key; fixture never sent anywhere
  const signature=bs58.encode(tx.signatures[0]);
  const review={status:'unsigned-review',approvalGranted:false,componentOnly:true,perpLeg:false,terms,termsHash:hash(JSON.stringify(terms)),
    feePayer:key(w),sourceCash:key(cash),destinationYes:key(yes),noAccount:key(no),marketVault:key(vault),protocolFeeAccount:key(dao),
    creatorFeeAccount:key(creatorCash),outcomeMint:key(yesMint),premiumRaw:1_000_000,minYesRaw:1_800_000,feeLamports:5000,
    maxAtaRentLamports:setup?4_078_560:0,createOutcomeAccounts:setup?[key(yes),key(no)]:[],sourceSlot:12345,simulationSlot:12347,
    lastValidBlockHeight:200,blockhash:recentBlockhash,reviewExpiresAtMs:(start+50)*1000,messageHash:hash(bytes)};
  const artifact={...review,reviewHash:hash(JSON.stringify(review)),messageBase64:bytes.toString('base64')};
  const verified={artifact,approvedHash:artifact.reviewHash,originalSignature:signature,expectedWallet:key(w)};
  const keys=message.staticAccountKeys.map(key), index=k=>keys.indexOf(key(k));
  const row=(k,m,o,amount)=>({accountIndex:index(k),mint:key(m),owner:key(o),programId:key(TOKEN_PROGRAM_ID),
    uiTokenAmount:{amount:String(amount),decimals:6,uiAmount:null,uiAmountString:'not-used'}});
  const pre=[row(cash,cashMint,w,3_000_000),row(vault,cashMint,market,5_000_000),row(dao,cashMint,PROTOCOL_DAO,22),
    row(creatorCash,cashMint,creator,12)];
  if(!setup) pre.push(row(yes,yesMint,w,7),row(no,noMint,w,8));
  const post=[row(creatorCash,cashMint,creator,312),row(no,noMint,w,setup?0:8),row(yes,yesMint,w,setup?1_953_913:1_953_920),
    row(vault,cashMint,market,5_999_600),row(dao,cashMint,PROTOCOL_DAO,122),row(cash,cashMint,w,2_000_000)];
  const before=keys.map(()=>2_039_280);
  before[0]=10_000_000;
  if(setup) before[index(yes)]=before[index(no)]=0;
  const after=keys.map(()=>2_039_280);
  after[0]=before[0]-5000-review.maxAtaRentLamports;
  const state={genesis:DEVNET_GENESIS,statuses:{context:{slot:12360},value:[{
    slot:12350,confirmationStatus:'finalized',confirmations:null,err:null}]},
    tx:{version:'legacy',slot:12350,transaction:{message,signatures:[signature]},
      meta:{err:null,fee:5000,preBalances:before,postBalances:after,preTokenBalances:pre,postTokenBalances:post}}};
  const {rpc,calls}=history(state,signature);
  return {state,verified,rpc,calls,verify:()=>verifyDevnetBuyReceipt(rpc,verified),yesIndex:index(yes)};
}

const outage=()=>{throw new Error('RPC failed; test-secret must not escape');};
function history(state,signature) {
  const calls=[];
  const rpc={
    async getGenesisHash(){calls.push('genesis');return state.genesis;},
    async getSignatureStatuses(s,c){
      calls.push('status');
      assert.deepEqual(s,[signature]);
      assert.deepEqual(c,{searchTransactionHistory:true});
      if(state.noStatuses) outage();
      return state.statuses;
    },
    async getTransaction(s,c){
      calls.push('tx');
      assert.equal(s,signature);
      assert.deepEqual(c,{commitment:'finalized',maxSupportedTransactionVersion:1});
      if(state.noTransaction) outage();
      return state.tx;
    },
  };
  return {rpc,calls};
}

async function dual() {
  const f=await fixture();
  const state={...structuredClone({...f.state,tx:null}),
    tx:{...f.state.tx,transaction:{...f.state.tx.transaction},meta:structuredClone(f.state.tx.meta)}};
  const backup=history(state,f.verified.originalSignature);
  const pair={primary:f.rpc,backup:backup.rpc};
  return {f,state,backup,pair,reconcile:()=>reconcileDevnetBuyReceipt(pair,f.verified)};
}

test('finalized hedge component attributes exact signed review with separate fees and actual rent',async()=>{
  for(const setup of [true,false]) {
    const f=await fixture({setup});
    const r=await f.verify();
    assert.deepEqual(f.calls,['genesis','status','tx']);
    assert.equal(r.signature,f.verified.originalSignature);
    assert.equal(r.market,key(market));
    assert.equal(r.perpLeg,false);
    assert.equal(r.cash.deltaRaw,'-1000000');
    assert.equal(r.yes.deltaRaw,'1953913');
    assert.equal(r.no.deltaRaw,'0');
    assert.equal(r.marketVaultCreditRaw,'999600');
    assert.equal(r.protocolFeeRaw,'100');
    assert.equal(r.creatorFeeRaw,'300');
    assert.equal(r.networkFeeLamports,5000);
    assert.equal(r.ataRentLamports,setup?4_078_560:0);
  }
});

test('idempotent setup charges only actual rent if an outcome account already exists at execution',async()=>{
  const f=await fixture(), meta=f.state.tx.meta;
  const existing=structuredClone(meta.postTokenBalances.find(a=>a.accountIndex===f.yesIndex));
  existing.uiTokenAmount.amount='10';
  meta.preTokenBalances.push(existing);
  meta.preBalances[f.yesIndex]=2_039_280;
  meta.postBalances[0]+=2_039_280;
  const r=await f.verify();
  assert.equal(r.ataRentLamports,2_039_280);
  assert.equal(r.yes.beforeRaw,'10');
  assert.equal(r.yes.deltaRaw,'1953903');
});

test('refuses unknown approval, wrong/disconnected signer evidence and altered instruction before RPC',async()=>{
  for(const change of [
    f=>f.verified.approvedHash='0'.repeat(64),
    f=>f.verified.expectedWallet=key(creator),
    f=>f.verified.originalSignature=bs58.encode(Buffer.alloc(64,17)),
    f=>f.verified.artifact.terms.market=key(creator),
  ]) {
    const f=await fixture();change(f);
    await assert.rejects(f.verify(),{code:'review-unverified'});
    assert.deepEqual(f.calls,[]);
  }
  const f=await fixture({alterInstruction:true});
  await assert.rejects(f.verify(),{code:'review-unverified'});
  assert.deepEqual(f.calls,[]);
});

test('wrong genesis stops before fetching transaction history',async()=>{
  const f=await fixture(); f.state.genesis='not devnet';
  await assert.rejects(f.verify(),{code:'wrong-cluster'});
  assert.deepEqual(f.calls,['genesis']);
});

test('missing history, unfinalized and conflicting slot or outcome remain distinct',async()=>{
  for(const [change,code] of [
    [s=>{s.tx=null;s.statuses.value[0]=null;},'awaiting-finality'],
    [s=>{s.tx=null;s.statuses.value[0].confirmationStatus='confirmed';},'awaiting-finality'],
    [s=>{s.tx=null;},'finality-disagreement'],
    [s=>{s.statuses.value[0].confirmationStatus='confirmed';},'finality-disagreement'],
    [s=>{s.tx.slot++;},'finality-disagreement'],
    [s=>{s.statuses.context.slot=12349;},'finality-disagreement'],
    [s=>{s.tx.slot=s.statuses.value[0].slot=12346;},'finality-disagreement'],
    [s=>{s.tx.meta.err={InstructionError:[3,{Custom:6007}]};},'finality-disagreement'],
    [s=>{s.tx.meta.err=s.statuses.value[0].err={InstructionError:[3,{Custom:6007}]};},'finalized-failed'],
  ]) {
    const f=await fixture();change(f.state);
    await assert.rejects(f.verify(),{code});
  }
});

test('unrelated signatures and transactions with matching balances cannot be counted',async()=>{
  const other=await fixture({recentBlockhash:key(pk(Buffer.alloc(32,26)))});
  const f=await fixture();
  f.state.tx.transaction.signatures=[other.verified.originalSignature];
  await assert.rejects(f.verify(),{code:'transaction-mismatch'});
  f.state.tx.transaction.signatures=[f.verified.originalSignature];
  f.state.tx.transaction.message=other.state.tx.transaction.message;
  await assert.rejects(f.verify(),{code:'transaction-mismatch'});
});

test('refuses wrong token owner, mint, program, duplicate or unscoped rows, missing metadata and invalid raw amounts',async()=>{
  for (const change of [
    m=>m.postTokenBalances[0].owner=key(market),
    m=>m.postTokenBalances[0].mint=key(yesMint),
    m=>delete m.postTokenBalances[0].programId,
    m=>m.postTokenBalances[0].uiTokenAmount.decimals=9,
    m=>m.postTokenBalances[0].uiTokenAmount.amount='18446744073709551616',
    m=>m.postTokenBalances[0].uiTokenAmount.amount='0312',
    m=>m.postTokenBalances[1]=m.postTokenBalances[0],
    m=>m.postTokenBalances[1].accountIndex=0,
    m=>m.postTokenBalances.pop(),
    m=>m.preTokenBalances=null,
  ]) {
    const f=await fixture();change(f.state.tx.meta);
    await assert.rejects(f.verify(),{code:'ambiguous-balances'});
  }
});

test('refuses premium, minimum, NO, vault conservation and unexplained native balance drift',async()=>{
  for (const change of [
    m=>m.postTokenBalances[5].uiTokenAmount.amount='1999999',
    m=>m.postTokenBalances[2].uiTokenAmount.amount='1799999',
    m=>m.postTokenBalances[1].uiTokenAmount.amount='1',
    m=>m.postTokenBalances[3].uiTokenAmount.amount='5999601',
    m=>m.postTokenBalances[4].uiTokenAmount.amount='21',
    m=>m.fee++,
    m=>m.postBalances[0]--,
    m=>m.postBalances[m.postBalances.length-1]++,
    m=>m.preBalances[0]=Number.MAX_SAFE_INTEGER+1,
  ]) {
    const f=await fixture();change(f.state.tx.meta);
    await assert.rejects(f.verify(),{code:'ambiguous-balances'});
  }
});

test('receipt CLI refusal cannot emit a fill or a submit suggestion',()=>{
  const {PM_DEVNET_RPC,PM_DEVNET_RPC_BACKUP,...env}=process.env;
  const r=spawnSync(process.execPath,['scripts/devnet-receipt.cjs','configs/sol-paper.example.json','0'.repeat(64),
    bs58.encode(Buffer.alloc(64,18))],{env});
  assert.equal(r.status,1);
  assert.equal(String(r.stdout),'');
  assert.match(String(r.stderr),/"reason":"review-unverified".+Do not prepare or submit a replacement/);
});

test('two providers independently verify the same original signature and normalize incidental differences',async()=>{
  const d=await dual();
  d.state.statuses.context.slot+=200;
  d.state.tx.meta.postTokenBalances.reverse();
  d.state.tx.meta.postTokenBalances[0].uiTokenAmount.uiAmountString='different display';
  const r=await d.reconcile();
  assert.equal(r.signature,d.f.verified.originalSignature);
  assert.equal(r.verification,'two-provider-agreement');
  assert.deepEqual(r.finalizedBy,['primary','backup']);
  assert.deepEqual(d.f.calls,['genesis','status','tx']);
  assert.deepEqual(d.backup.calls,['genesis','status','tx']);
});

test('backup recovers the original read after outage, lag, or missing retained body without send',async()=>{
  for(const lose of [
    d=>d.f.rpc.getGenesisHash=outage,
    d=>d.f.state.noTransaction=true,
    d=>d.f.state.tx=null,
    d=>{d.f.state.tx=null;d.f.state.statuses.value[0].confirmationStatus='confirmed';},
    d=>{d.f.state.tx=null;d.f.state.statuses.value[0]=null;},
  ]) {
    const d=await dual(); lose(d);
    const r=await d.reconcile();
    assert.equal(r.verification,'single-provider-finalized');
    assert.deepEqual(r.finalizedBy,['backup']);
    assert.equal(r.signature,d.f.verified.originalSignature);
    assert.deepEqual(d.backup.calls,['genesis','status','tx']);
  }
  const d=await dual();d.state.noTransaction=d.state.noStatuses=true;
  assert.deepEqual((await d.reconcile()).finalizedBy,['primary']);
});

test('finalized status and transaction supplied by separate providers never splice into a fill',async()=>{
  const d=await dual();
  d.f.state.tx=null;
  d.state.noStatuses=true;
  await assert.rejects(d.reconcile(),{code:'finality-disagreement'});
});

test('same message with different valid finalized slots, balances or outcome is unresolved',async()=>{
  for(const conflict of [
    s=>s.tx.slot=++s.statuses.value[0].slot,
    s=>s.tx.meta.postTokenBalances[2].uiTokenAmount.amount='1954000',
    s=>s.tx.meta.err=s.statuses.value[0].err='AccountNotFound',
    s=>{s.tx=null;s.statuses.value[0].slot++;},
    s=>{s.noStatuses=true;s.tx.meta.postTokenBalances[2].uiTokenAmount.amount='1954000';},
  ]) {
    const d=await dual();conflict(d.state);
    await assert.rejects(d.reconcile(),{code:'provider-disagreement'});
  }
});

test('wrong genesis and malformed evidence cannot be silently ignored to pick the other fill',async()=>{
  const d=await dual();
  d.state.genesis='not devnet';
  await assert.rejects(d.reconcile(),{code:'wrong-cluster'});
  assert.deepEqual(d.backup.calls,['genesis']);
  for(const corrupt of [
    s=>s.tx.transaction.signatures=[bs58.encode(Buffer.alloc(64,18))],
    s=>s.tx.meta.postTokenBalances.pop(),
    s=>s.statuses.value[0].err=[],
    s=>{s.noTransaction=true;s.statuses.context.slot=0;},
  ]) {
    const d=await dual();corrupt(d.state);
    await assert.rejects(d.reconcile(),{code:'provider-disagreement'});
  }
});

test('matching finalized failure, uncertain status, and total outage never emit a fill',async()=>{
  const d=await dual();
  for(const s of [d.state,d.f.state]) s.tx.meta.err=s.statuses.value[0].err={InstructionError:[3,{Custom:6007}]};
  await assert.rejects(d.reconcile(),{code:'finalized-failed'});
  d.state.tx=null;d.state.statuses.value[0]=null;
  d.f.state.noTransaction=d.f.state.noStatuses=true;
  await assert.rejects(d.reconcile(),{code:'awaiting-finality'});
  d.state.noTransaction=d.state.noStatuses=true;
  await assert.rejects(d.reconcile(),error=>error.code==='receipt-unavailable'&&!error.message.includes('test-secret'));
});

test('duplicate RPC object and corrupted approval never query either provider',async()=>{
  const d=await dual();
  await assert.rejects(reconcileDevnetBuyReceipt({primary:d.f.rpc,backup:d.f.rpc},d.f.verified),
    {code:'invalid-provider-config'});
  d.f.verified.approvedHash='0'.repeat(64);
  await assert.rejects(d.reconcile(),{code:'review-unverified'});
  assert.deepEqual(d.f.calls,[]);
  assert.deepEqual(d.backup.calls,[]);
});

test('CLI detects aliases on the same host without exposing endpoint credentials',()=>{
  const r=spawnSync(process.execPath,['scripts/devnet-receipt.cjs','configs/sol-paper.example.json','0'.repeat(64),
    bs58.encode(Buffer.alloc(64,18))],{env:{...process.env,PM_DEVNET_RPC:'https://rpc.example.test/?a=secret1',
      PM_DEVNET_RPC_BACKUP:'https://RPC.EXAMPLE.TEST.:8443/secret2'}});
  assert.equal(r.status,1);
  assert.equal(String(r.stdout),'');
  assert.match(String(r.stderr),/"reason":"invalid-provider-config"/);
  assert.doesNotMatch(String(r.stderr),/secret|example\.test/);
});


async function exitFixture(action,{winner='yes', wrongAmount=false, reviewOverrides={}}={}) {
  const payer=Keypair.generate(), w=payer.publicKey;
  // Reuse the same pinned standalone market schema as the buy fixtures.
  const {terms,termsHash}= (await fixture()).verified.artifact;
  const [cash,yes,no,vault,dao,creatorCash]=[ata(cashMint,w),ata(yesMint,w),ata(noMint,w),
    deriveMarketVault(program,market),ata(cashMint,PROTOCOL_DAO),ata(cashMint,creator)];
  const claim=action==='claim', client=PmAmmClient.readOnly({},program,cashMint);
  const recentBlockhash=key(pk(Buffer.alloc(32,25)));
  const expectedYesRaw=1_953_913,expectedNoRaw=17;
  const amount=winner==='yes'?expectedYesRaw:expectedNoRaw;
  const args={signer:w,market,collateralMint:cashMint};
  const ix=claim ? await client.ix.claimWinnings({...args,amount:amount-Number(wrongAmount)}) :
    await client.ix.swap({...args,direction:'yesToUsdc',amountIn:expectedYesRaw-Number(wrongAmount),minOutput:900_000,creatorAuthority:creator});
  const message=new TransactionMessage({payerKey:w,recentBlockhash,instructions:[
    ComputeBudgetProgram.setComputeUnitLimit({units:1_000_000}),ix]}).compileToLegacyMessage();
  const bytes=Buffer.from(message.serialize()),tx=new VersionedTransaction(message);
  tx.sign([payer]);
  const signature=bs58.encode(tx.signatures[0]);
  const review={status:'unsigned-review',approvalGranted:false,componentOnly:true,perpLeg:false,action,terms,termsHash,
    feePayer:key(w),cashAccount:key(cash),yesAccount:key(yes),noAccount:key(no),marketVault:key(vault),
    ...(claim?{winningSide:winner,expectedYesRaw,expectedNoRaw,resolutionEvidenceSha256:'3'.repeat(64),resolutionSlot:12346}:
      {sellYesRaw:expectedYesRaw,minCashRaw:900_000,protocolFeeAccount:key(dao),creatorFeeAccount:key(creatorCash)}),
    feeLamports:5000,maxAtaRentLamports:0,createOutcomeAccounts:[],sourceSlot:12346,simulationSlot:12347,
    lastValidBlockHeight:200,blockhash:recentBlockhash,reviewExpiresAtMs:(start+(claim?950:50))*1000,messageHash:hash(bytes),
    ...reviewOverrides};
  const artifact={...review,reviewHash:hash(JSON.stringify(review)),messageBase64:bytes.toString('base64')};
  const verified={artifact,approvedHash:artifact.reviewHash,originalSignature:signature,expectedWallet:key(w)};
  const keys=message.staticAccountKeys.map(key), index=k=>keys.indexOf(key(k));
  const output=claim?amount:960_397;
  const rows=[
    [cash,cashMint,w,3_000_000,3_000_000+output],
    [vault,cashMint,market,5_000_000,5_000_000-(claim?output:979_996)],
    [yes,yesMint,w,expectedYesRaw,0],[no,noMint,w,expectedNoRaw,claim?0:expectedNoRaw],
    ...(claim?[]:[[dao,cashMint,PROTOCOL_DAO,22,9821],[creatorCash,cashMint,creator,12,9812]]),
  ];
  const tokenRows=(after)=>rows.map(([k,m,o,pre,post])=>({accountIndex:index(k),mint:key(m),owner:key(o),
    programId:key(TOKEN_PROGRAM_ID),uiTokenAmount:{amount:String(after?post:pre),decimals:6}}));
  const preBalances=keys.map(()=>2_039_280);
  preBalances[0]=10_000_000;
  const postBalances=[...preBalances]; postBalances[0]-=5000;
  const state={genesis:DEVNET_GENESIS,statuses:{context:{slot:12360},value:[{
    slot:12350,confirmationStatus:'finalized',confirmations:null,err:null}]},
    tx:{version:'legacy',slot:12350,transaction:{message,signatures:[signature]},meta:{err:null,fee:5000,
      preBalances,postBalances,preTokenBalances:tokenRows(false),postTokenBalances:tokenRows(true)}}};
  const {rpc,calls}=history(state,signature);
  return {state,verified,rpc,calls,verify:()=> (claim?verifyDevnetClaimReceipt:verifyDevnetSellReceipt)(rpc,verified),
    index:{cash:index(cash),yes:index(yes),no:index(no),vault:index(vault)}};
}

test('sell attributes exact YES reduction and net proceeds, not gross vault debit',async()=>{
  const f=await exitFixture('sell'), r=await f.verify();
  assert.equal(r.status,'finalized-component-sell');
  assert.equal(r.perpLeg,false);
  assert.equal(r.yes.deltaRaw,'-1953913');
  assert.equal(r.cash.deltaRaw,'960397');
  assert.equal(r.no.deltaRaw,'0');
  assert.equal(r.marketVaultDebitRaw,'979996');
  assert.equal(r.protocolFeeRaw,'9799');
  assert.equal(r.creatorFeeRaw,'9800');
  assert.equal(r.networkFeeLamports,5000);
});

test('sell refuses wrong sold quantity, proceeds below floor and nonconserving vault debit',async()=>{
  for(const [role,amount] of [['yes',1],['cash',3_899_999],['vault',4_020_005],['no',18]]) {
    const f=await exitFixture('sell');
    f.state.tx.meta.postTokenBalances.find(x=>x.accountIndex===f.index[role]).uiTokenAmount.amount=String(amount);
    await assert.rejects(f.verify(),{code:'ambiguous-balances'});
  }
});

test('claim pays only the reviewed winner at par and accounts for both burns',async()=>{
  for(const winner of ['yes','no']) {
    const f=await exitFixture('claim',{winner}),r=await f.verify();
    assert.equal(r.status,'finalized-component-claim');
    assert.equal(r.winningSide,winner);
    assert.equal(r.payoutRaw,winner==='yes'?'1953913':'17');
    assert.equal(r.marketVaultDebitRaw,r.payoutRaw);
    assert.equal(r.cash.deltaRaw,r.payoutRaw);
    assert.equal(r.yes.deltaRaw,'-1953913');
    assert.equal(r.no.deltaRaw,'-17');
    assert.equal(r.ataRentLamports,0);
    assert.equal(r.protocolFeeRaw,undefined);
  }
});

test('claim refuses altered opening holdings, residual tokens, a wrong payout or added fees',async()=>{
  for(const [rows,role,amount] of [
    ['pre','no',18],['post','no',1],['post','cash',4_953_930],['post','vault',3_046_088],
  ]) {
    const f=await exitFixture('claim');
    f.state.tx.meta[`${rows}TokenBalances`].find(x=>x.accountIndex===f.index[role]).uiTokenAmount.amount=String(amount);
    await assert.rejects(f.verify(),{code:'ambiguous-balances'});
  }
  const f=await exitFixture('claim'); f.state.tx.meta.postBalances[0]--;
  await assert.rejects(f.verify(),{code:'ambiguous-balances'});
});

test('exit receipt rejects changed signed amount, action, account and out-of-order resolution before RPC',async()=>{
  for(const [action,options] of [
    ['sell',{wrongAmount:true}],['claim',{wrongAmount:true}],
    ['sell',{reviewOverrides:{cashAccount:key(creator)}}],
    ['claim',{reviewOverrides:{resolutionSlot:12348}}],
    ['claim',{reviewOverrides:{resolutionEvidenceSha256:'unknown'}}],
  ]) {
    const f=await exitFixture(action,options);
    await assert.rejects(f.verify(),{code:'review-unverified'});
    assert.deepEqual(f.calls,[]);
  }
  const f=await exitFixture('sell');
  await assert.rejects(verifyDevnetClaimReceipt(f.rpc,f.verified),{code:'review-unverified'});
  assert.deepEqual(f.calls,[]);
});

test('claim recovers across independent RPCs but conflicting payout evidence stays unresolved',async()=>{
  const f=await exitFixture('claim');
  const backupState={...f.state,tx:{...f.state.tx,meta:structuredClone(f.state.tx.meta)}};
  const backup=history(backupState,f.verified.originalSignature);
  const rpcs={primary:f.rpc,backup:backup.rpc};
  const r=await reconcileDevnetClaimReceipt(rpcs,f.verified);
  assert.equal(r.verification,'two-provider-agreement');
  f.state.noTransaction=true;
  const recovered=await reconcileDevnetClaimReceipt(rpcs,f.verified);
  assert.deepEqual(recovered.finalizedBy,['backup']);
  backupState.tx.meta.postTokenBalances.find(x=>x.accountIndex===f.index.cash).uiTokenAmount.amount='4953914';
  await assert.rejects(reconcileDevnetClaimReceipt(rpcs,f.verified),{code:'provider-disagreement'});
});

test('original finalized devnet sell drives only its linked paper exit, even with late delivery',async()=>{
  const {reconcileClose}=require('../src/paper-devnet-close-reconcile.cjs');
  const f=await exitFixture('sell');
  f.state.tx.blockTime=start+40;
  const nowMs=(start+901)*1000;
  const a=f.verified.artifact;
  const position={market:a.terms.market,owner:a.feePayer,cutoff:a.terms.endTs,
    hedgeRaw:BigInt(a.sellYesRaw),paperLots:100,approvedHash:f.verified.approvedHash,
    originalSignature:f.verified.originalSignature,termsHash:a.termsHash,
    open:{marketAddress:'paper-sol',slot:1,side:'long',quantityBase:1,entryPriceUsd:100,entryFeeUsd:.03}};
  const tape={market:{marketPubkey:'paper-sol',marketStatus:'active',baseLotsDecimals:2,takerFee:.00035},
    book:{slot:2,venueTimeMs:nowMs-20,bids:[[99,5]],asks:[[100,5]]}};
  const params={rpc:f.rpc,intent:f.verified,position,tape,nowMs,settings:{maxBookAgeMs:2000,worstPriceBps:50}};
  const result=await reconcileClose(params);
  assert.equal(result.state,'hedge-sold-paper-close-pending');
  assert.equal(result.receipt.cash.deltaRaw,'960397');
  assert.equal(result.paper.status,'paper-closed');
  assert.equal((await reconcileClose({...params,position:{...position,paperLots:0}})).state,'both-closed');
  assert.equal((await reconcileClose({...params,tape:{...tape,book:{...tape.book,bids:[[99,.1]]}}})).paperRefusal,'insufficient-depth');
  assert.equal((await reconcileClose({...params,position:{...position,originalSignature:'another'}})).state,'evidence-conflict');
  f.state.tx.blockTime=null;
  assert.equal((await reconcileClose(params)).state,'evidence-conflict');
});

test('signature lookup distinguishes chain progress, landed errors and missing history without attributing a fill',async()=>{
  const {readDevnetSignatureStatus}=require('../src/devnet-receipt.cjs');
  const signature=bs58.encode(Buffer.alloc(64,49));
  let lookup=0;
  let row;
  let genesis=DEVNET_GENESIS;
  const rpc={getGenesisHash:async()=>genesis, getSignatureStatuses:async(sigs,opts)=>{
    lookup++;
    assert.deepEqual(sigs,[signature]);
    assert.deepEqual(opts,{searchTransactionHistory:true});
    return {context:{slot:21},value:[row]};
  }};
  for(const [status,commitment,execution] of [
    [null,null,'unknown'],
    [{slot:20,confirmationStatus:'confirmed',confirmations:2,err:null},'confirmed','success'],
    [{slot:20,confirmationStatus:'finalized',confirmations:null,err:{InstructionError:[1,{Custom:1}]}},'finalized','error'],
  ]){
    row=status;
    assert.deepEqual(await readDevnetSignatureStatus(rpc,signature),{cluster:'devnet',signature,contextSlot:21,
      commitment,transactionSlot:status?.slot??null,execution,attributedFill:false});
  }
  row={slot:20,confirmationStatus:'finalized',confirmations:3,err:null};
  await assert.rejects(readDevnetSignatureStatus(rpc,signature),{code:'finality-disagreement'});
  genesis='different';
  await assert.rejects(readDevnetSignatureStatus(rpc,signature),{code:'wrong-cluster'});
  await assert.rejects(readDevnetSignatureStatus(rpc,'bad'),{code:'review-unverified'});
  assert.equal(lookup,4);
});

test('durable linked close rolls back a failed write and persists one paper fill across competing workers',async t=>{
  const {mkdtempSync,rmSync}=require('node:fs');
  const {tmpdir}=require('node:os');
  const {join}=require('node:path');
  const {DatabaseSync}=require('node:sqlite');
  const {openPaperDevnetCloses}=require('../src/paper-devnet-close-store.cjs');
  const directory=mkdtempSync(join(tmpdir(),'hedge-paper-close-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const f=await exitFixture('sell');
  f.state.tx.blockTime=start+40;
  const nowMs=(start+901)*1000;
  const a=f.verified.artifact;
  const position={market:a.terms.market,owner:a.feePayer,cutoff:a.terms.endTs,
    hedgeRaw:BigInt(a.sellYesRaw),paperLots:100,approvedHash:f.verified.approvedHash,
    originalSignature:f.verified.originalSignature,termsHash:a.termsHash,
    open:{marketAddress:'paper-sol',slot:1,side:'long',quantityBase:1,entryPriceUsd:100,entryFeeUsd:.03}};
  const snapshot=(bid=99,size=5,age=20)=>({nowMs:nowMs+3000,
    tape:{market:{marketPubkey:'paper-sol',marketStatus:'active',baseLotsDecimals:2,takerFee:.00035},
      book:{slot:2,venueTimeMs:nowMs+3000-age,bids:[[bid,size]],asks:[[100,5]]}}});
  const args={id:'pos-1',owner:position.owner,intent:f.verified,rpc:f.rpc,nowMs,
    getPaperSnapshot:()=>snapshot(),settings:{maxBookAgeMs:2000,worstPriceBps:50}};
  const first=openPaperDevnetCloses(directory);
  t.after(()=>first.close());
  assert.equal(first.bind(args.id,position).paperLots,100);
  assert.throws(()=>first.bind('another-id',position),/UNIQUE/);
  assert.throws(()=>first.bind(args.id,{...position,paperLots:101}),/already bound/);
  assert.throws(()=>first.status(key(creator),args.id),/unknown/);
  f.state.noTransaction=true;
  assert.equal((await first.advance({...args,getPaperSnapshot:()=>assert.fail('read before proof')})).state,'sell-unresolved');
  f.state.noTransaction=false;
  assert.equal((await first.advance({...args,getPaperSnapshot:()=>snapshot(99,.1)})).paperRefusal,'insufficient-depth');
  assert.equal((await first.advance({...args,getPaperSnapshot:()=>snapshot(99,5,3000)})).paperRefusal,'stale-or-mismatched');
  const fault=new DatabaseSync(join(directory,'paper-devnet-closes.sqlite'));
  t.after(()=>fault.close());
  fault.exec(`CREATE TRIGGER broken_close BEFORE UPDATE ON paper_positions BEGIN SELECT RAISE(ABORT,'disk fault'); END;`);
  await assert.rejects(first.advance(args),/disk fault/);
  assert.deepEqual(first.status(args.owner,args.id),{state:'close-not-applied',paperLots:100,closure:null});
  fault.exec('DROP TRIGGER broken_close;');
  const second=openPaperDevnetCloses(directory);
  t.after(()=>second.close());
  const race=await Promise.all([first.advance(args),second.advance({...args,getPaperSnapshot:()=>snapshot(98)})]);
  assert.deepEqual(race.map(r=>r.applied).sort(),[false,true]);
  assert.deepEqual(race[0].closure,race[1].closure);
  assert.equal(race[0].closure.receipt.cash.deltaRaw,'960397');
  assert.equal(race[0].closure.closedPaperLots,100);
  assert.equal(race[0].closure.paperFillAtMs,nowMs+3000);
  const reopened=openPaperDevnetCloses(directory);
  t.after(()=>reopened.close());
  assert.equal((await reopened.advance({...args,rpc:null,getPaperSnapshot:()=>assert.fail('repriced')})).state,'both-closed');
  assert.equal(reopened.status(args.owner,args.id).paperLots,0);
  assert.equal((await reopened.advance({...args,intent:{...f.verified,originalSignature:'another'}})).state,'evidence-conflict');
});

const {mkdtempSync,rmSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {openDevnetSwapIntents}=require('../src/devnet-swap-intent.cjs');

async function coordinator(t, action='buy') {
  const f=action==='buy'?await fixture():await exitFixture(action);
  const dir=mkdtempSync(join(tmpdir(),'hedge-devnet-intents-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const landed=f.state.statuses.value[0], receipt=f.state.tx;
  f.state.statuses.value[0]=null;
  f.state.tx=null;
  const {expectedWallet:owner,originalSignature:signature,artifact}=f.verified;
  const tx=new VersionedTransaction(receipt.transaction.message,[bs58.decode(signature)]);
  const input={...f.verified,action,packet:tx.serialize()};
  const state={now:(start+35)*1000,sends:0};
  const open=()=>openDevnetSwapIntents(dir,{clock:()=>state.now});
  const config={commitment:'confirmed',minContextSlot:artifact.simulationSlot};
  const primary=Object.assign(f.rpc,{
    async getBlockHeight(opts) {assert.deepEqual(opts,config);return state.height??150;},
    async isBlockhashValid(blockhash,opts) {
      assert.equal(blockhash,artifact.blockhash); assert.deepEqual(opts,config);
      return {context:{slot:state.context??12360},value:state.valid??true};
    },
    async sendRawTransaction(bytes,opts) {
      state.sends++;
      assert.deepEqual(Buffer.from(bytes),Buffer.from(input.packet));
      assert.deepEqual(opts,{skipPreflight:false,preflightCommitment:'confirmed',minContextSlot:12347,maxRetries:0});
      if (state.loseAck) throw Error('ambiguous');
      return state.returned??signature;
    },
  });
  const advance=(store,extra={})=>store.advance({owner,signature,primary,...extra});
  return {f,open,state,input,advance,receipt,landed,owner,signature,dir};
}

test('buy journals exact signed bytes, loses acknowledgment, then records first confirmed/finalized after restart',async t=>{
  const c=await coordinator(t);
  let store=c.open();
  try {
    assert.equal(await store.recordSigned(c.input),c.signature);
    assert.equal(await store.recordSigned(c.input),c.signature);
    assert.equal((await c.advance(store)).state,'signed');
    c.state.loseAck=true;
    assert.equal((await c.advance(store,{submit:true})).state,'submission-unresolved');
    store.close();
    store=c.open();
    assert.equal((await c.advance(store,{submit:true})).state,'submission-unresolved');
    assert.equal(c.state.sends,1);
    c.state.now+=1200;
    c.f.state.statuses.value[0]={...c.landed,confirmationStatus:'confirmed',confirmations:2};
    const confirmed=await c.advance(store);
    assert.equal(confirmed.commitment,'confirmed');
    assert.equal(confirmed.attributedFill,false);
    c.state.now+=2500;
    c.f.state.statuses.value[0]=c.landed;
    assert.equal((await c.advance(store)).attributedFill,false);
    c.state.now+=400;
    c.f.state.tx=c.receipt;
    const final=await c.advance(store);
    assert.equal(final.state,'finalized');
    assert.equal(final.receipt.yes.deltaRaw,'1953913');
    assert.deepEqual(final.observedTimingMs,{rpcAcknowledgment:null,confirmedOrBetter:1200,
      finalizedStatus:3700,exactFinalizedProof:4100});
    c.state.now+=300000;
    c.f.state.noStatuses=true;
    assert.deepEqual(await c.advance(store,{submit:true}),final);
    assert.equal(c.state.sends,1);
  } finally {store.close();}
});

test('sell races two explicit requests; one sends and neither trusts a different returned signature',async t=>{
  const c=await coordinator(t,'sell'), a=c.open(), b=c.open();
  try {
    await a.recordSigned(c.input);
    c.state.returned=bs58.encode(Buffer.alloc(64,49));
    const results=await Promise.all([c.advance(a,{submit:true}),c.advance(b,{submit:true})]);
    assert.deepEqual(results.map(r=>[r.signature,r.state]),[[c.signature,'submission-unresolved'],
      [c.signature,'submission-unresolved']]);
    assert.equal(c.state.sends,1);
    c.state.now+=1250000; // sale proof can be recovered after expiry
    const independent=history({...c.f.state,statuses:{...c.f.state.statuses,value:[c.landed]},tx:c.receipt},c.signature);
    const final=await c.advance(b,{submit:true,backup:independent.rpc});
    assert.equal(final.receipt.status,'finalized-component-sell');
    assert.equal(final.receipt.cash.deltaRaw,'960397');
    assert.deepEqual(final.receipt.finalizedBy,['backup']);
    assert.equal(c.state.sends,1);
  } finally {a.close();b.close();}
});

test('swap arm rejects wrong approval, wrong packet, stale context, expired height and wrong cluster',async t=>{
  const c=await coordinator(t), store=c.open();
  try {
    await assert.rejects(store.recordSigned({...c.input,approvedHash:'f'.repeat(64)}),{code:'review-unverified'});
    const wrong=VersionedTransaction.deserialize(c.input.packet);
    wrong.signatures[0][0]^=1;
    await assert.rejects(store.recordSigned({...c.input,packet:wrong.serialize()}),{code:'review-unverified'});
    await store.recordSigned(c.input);
    c.state.context=12346;
    assert.equal((await c.advance(store,{submit:true})).state,'lifetime-unverified');
    c.state.context=12360;
    c.state.height=201;
    assert.equal((await c.advance(store,{submit:true})).state,'expired-unsent');
    c.state.height=150;
    c.state.now=c.input.artifact.reviewExpiresAtMs;
    assert.equal((await c.advance(store,{submit:true})).state,'expired-unsent');
    c.f.state.genesis='not devnet';
    await assert.rejects(c.advance(store,{submit:true}),{code:'wrong-cluster'});
    assert.equal(c.state.sends,0);
  } finally {store.close();}
});

test('status already observed on backup cannot rearm even if both providers forget it later',async t=>{
  const c=await coordinator(t), a=c.open();
  try {
    await a.recordSigned(c.input);
    const secondary={...c.f.state,statuses:{...c.f.state.statuses,value:[
      {...c.landed,confirmationStatus:'processed',confirmations:0},
    ]}};
    const backup=history(secondary,c.signature).rpc;
    assert.equal((await c.advance(a,{submit:true,backup})).state,'awaiting-proof');
    secondary.statuses.value[0]=null;
    assert.equal((await c.advance(a,{submit:true,backup})).state,'submission-unresolved');
    assert.equal(c.state.sends,0);
  } finally {a.close();}
});

test('exact finalized failure is durable but never books a fill',async t=>{
  const c=await coordinator(t), store=c.open();
  try {
    await store.recordSigned(c.input);
    assert.equal((await c.advance(store,{submit:true})).state,'submitted');
    c.state.now+=900;
    c.f.state.statuses.value[0]={...c.landed,err:'AccountNotFound'};
    c.f.state.tx=c.receipt;
    c.f.state.tx.meta.err='AccountNotFound';
    const terminal=await c.advance(store);
    assert.equal(terminal.state,'finalized-failed');
    assert.equal(terminal.attributedFill,false);
    assert.equal(terminal.receipt,undefined);
    assert.equal(terminal.observedTimingMs.exactFinalizedProof,900);
    assert.equal(c.state.sends,1);
  } finally {store.close();}
});

test('if the deadline crosses after durable arming, do not send or reopen after restart',async t=>{
  const c=await coordinator(t);
  const a=c.open();
  const invalidAt=c.input.artifact.reviewExpiresAtMs;
  let checks=0;
  const b=openDevnetSwapIntents(c.dir,{clock:()=>++checks===3?invalidAt:invalidAt-1});
  try {
    await a.recordSigned(c.input);
    assert.equal((await c.advance(b,{submit:true})).reason,'dispatch-deadline-unverified');
    assert.equal((await c.advance(a,{submit:true})).state,'submission-unresolved');
    assert.equal(c.state.sends,0);
  } finally {b.close();a.close();}
});
