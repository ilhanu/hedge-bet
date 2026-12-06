'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const { createHash }=require('node:crypto');
const { spawnSync }=require('node:child_process');
const { BN,BorshAccountsCoder,convertIdlToCamelCase }=require('@anchor-lang/core');
const { PublicKey,SystemProgram,SYSVAR_CLOCK_PUBKEY,Message,TransactionMessage,ComputeBudgetProgram }=require('@solana/web3.js');
const { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync }=require('@solana/spl-token');
const { PROTOCOL_DAO, deriveMarketPda,deriveMarketVault,deriveYesMint,deriveNoMint }=require('@pm-amm/sdk');
const { quoteDevnetBuy,prepareDevnetBuy,rebuildDevnetBuyReview,quoteDevnetSell,prepareDevnetSell,rebuildDevnetExitReview,WALLET }=require('../src/devnet-review.cjs');
const {reviewDevnetTestSwap}=require('../src/devnet-review.cjs');
const {parseReview}=require('../src/wallet-review.cjs');
const {NAME,TERMS}=require('../src/devnet-test-provision.cjs');
const bs58=require('bs58');
const { DEVNET_GENESIS,PM_PROGRAM,M_USDC }=require('../src/venues.cjs');
const { SOL_USD,RULE }=require('../src/settlement.cjs');
const idl=require('@pm-amm/sdk/idl/pm_amm.json');
const coder=new BorshAccountsCoder(convertIdlToCamelCase(idl));
const pk=x=>new PublicKey(x), p=pk(PM_PROGRAM), cm=pk(M_USDC), w=pk(WALLET);
const creator=pk(Buffer.alloc(32,23)), wrong=pk(Buffer.alloc(32,24)), hash=pk(Buffer.alloc(32,25)).toBase58();
const id=47n, market=deriveMarketPda(p,id), ym=deriveYesMint(p,market), nm=deriveNoMint(p,market), vault=deriveMarketVault(p,market);
const ata=(m,o)=>getAssociatedTokenAddressSync(m,o,true), cash=ata(cm,w), yes=ata(ym,w), no=ata(nm,w);
const start=1_800_000_000, now=(start+30)*1000, slot=12345;
const config={schema:1,cluster:'devnet',genesis:DEVNET_GENESIS,collateralMint:M_USDC,market:market.toBase58(),
  authority:creator.toBase58(),name:'SOL fixture',rule:RULE,feed:SOL_USD,strikeMicro:'150000000',
  startTs:start,endTs:start+900,termsEvidenceSha256:'2'.repeat(64)};
const order={wallet:WALLET,side:'yes',premiumRaw:1_000_000,minOutputRaw:1000};
const info=(owner,data,lamports=5_000_000)=>({owner,data,lamports,executable:false,rentEpoch:0});
function token(m,o,amount=0) {
  const b=Buffer.alloc(165);
  m.toBuffer().copy(b); o.toBuffer().copy(b,32);
  b.writeBigUInt64LE(BigInt(amount),64); b[108]=1;
  return info(TOKEN_PROGRAM_ID,b);
}
function mint(auth) {
  const b=Buffer.alloc(82); b.writeUInt32LE(1);
  auth.toBuffer().copy(b,4); b[44]=6; b[45]=1;
  return info(TOKEN_PROGRAM_ID,b);
}
const rpcFormat=a=>({...a,owner:a.owner.toBase58(),data:[a.data.toString('base64'),'base64']});
async function fixture(o={}) {
  const contextSlot=o.slot??slot;
  const owner=o.testOnly?w:creator;
  const fixed=(v)=>new BN((BigInt(v)*(1n<<48n)).toString());
  const m={authority:owner,marketId:new BN(id.toString()),collateralMint:cm,yesMint:ym,noMint:nm,vault,
    startTs:new BN(o.testOnly?start-100:start),endTs:new BN(start+900),lZero:fixed(10_000_000),
    reserveYes:fixed(500_000_000),reserveNo:fixed(500_000_000),lastAccrualTs:new BN(start),
    cumYesPerShare:new BN(0),cumNoPerShare:new BN(0),totalYesDistributed:new BN(0),totalNoDistributed:new BN(0),
    totalLpShares:new BN(1),resolved:false,winningSide:0,bump:0,
    name:[...Buffer.from((o.testOnly?NAME:config.name).padEnd(64,'\0'))],initialPriceBps:5000,group:PublicKey.default,
    unclaimedExcessYes:new BN(0),unclaimedExcessNo:new BN(0),...o.market};
  const data=await coder.encode('market',m), padded=Buffer.concat([data,Buffer.alloc(443-data.length)]);
  const clock=Buffer.alloc(40); clock.writeBigInt64LE(BigInt(o.chainTs??start+30),32);
  const a=[{...info(pk('BPFLoaderUpgradeab1e11111111111111111111111'),Buffer.alloc(0)),executable:true},info(p,padded),mint(creator),mint(market),mint(market),
    token(cm,market,o.openingVault??5_000_000),info(SystemProgram.programId,Buffer.alloc(0),o.sol??10_000_000),
    token(cm,o.cashOwner??w,o.cash??2_000_000),o.yes??null,o.no??null,token(cm,PROTOCOL_DAO,o.openingDao??0),token(cm,owner,o.testOnly?(o.cash??2_000_000):0),
    info(pk('Sysvar1111111111111111111111111111111111111'),clock)];
  const calls=[];
  const rpc={
    async getGenesisHash(){calls.push('genesis');return o.genesis??DEVNET_GENESIS;},
    async getMultipleAccountsInfoAndContext(keys,opt){
      calls.push('snapshot');
      assert.deepEqual(keys,[p,market,cm,ym,nm,vault,w,cash,yes,no,ata(cm,PROTOCOL_DAO),ata(cm,owner),SYSVAR_CLOCK_PUBKEY]);
      assert.equal(opt.commitment,'confirmed');
      if(o.expectedMinSlot!==undefined) assert.equal(opt.minContextSlot,o.expectedMinSlot);
      return {context:{slot:contextSlot},value:a};
    },
    async getMinimumBalanceForRentExemption(size){assert.equal(size,165);return 2_039_280;},
    async getLatestBlockhashAndContext(opt){assert.equal(opt.minContextSlot,contextSlot);return {context:{slot:contextSlot+1},
      value:{blockhash:hash,lastValidBlockHeight:200}};},
    async getFeeForMessage(message){assert.equal(message.recentBlockhash,hash);return {context:{slot:contextSlot+1},value:5000};},
    async simulateTransaction(tx,opt){
      calls.push('simulate');
      assert.deepEqual(opt,{sigVerify:false,replaceRecentBlockhash:false,commitment:'confirmed',minContextSlot:contextSlot+1,
        accounts:{encoding:'base64',addresses:[cash,yes,no,...(o.testOnly?[vault,ata(cm,PROTOCOL_DAO)]:[])].map(k=>k.toBase58())}});
      assert.equal(tx.signatures.length,1); assert.ok(tx.signatures[0].every(b=>b===0));
      assert.equal(tx.message.recentBlockhash,hash);
      o.onSim?.();
      return {context:{slot:contextSlot+2},value:{err:o.err??null,unitsConsumed:415_000,
        accounts:[token(cm,w,o.postCash??1_000_000),token(ym,w,o.postYes??1_950_000),token(nm,w,o.postNo??0),
          ...(o.testOnly?[token(cm,market,o.postVault??5_980_000),token(cm,PROTOCOL_DAO,o.postDao??10_000)]:[])].map(rpcFormat)}};
    },
    async getBlockHeight(opt){assert.equal(opt.minContextSlot,contextSlot+2);return o.height??101;},
  };
  return {rpc,calls};
}
const reason=code=>({code});
test('unsigned devnet review binds exact single-payer bytes, recipients and on-chain min output',async()=>{
  const {rpc,calls}=await fixture(), q=await quoteDevnetBuy(rpc,config,order,()=>now);
  const r=await prepareDevnetBuy(rpc,config,q,()=>now+5);
  assert.deepEqual(calls,['genesis','snapshot','genesis','snapshot','simulate']);
  assert.equal(q.status,'component-quote');
  assert.equal(r.status,'unsigned-review');
  assert.equal(r.approvalGranted,false);
  assert.equal(r.perpLeg,false);
  assert.equal(r.premiumMUsdc,'1.000000');
  assert.equal(r.minYes,'0.001000');
  assert.equal(r.feeLamports,5000);
  assert.equal(r.maxAtaRentLamports,4_078_560);
  assert.deepEqual(r.createOutcomeAccounts,[yes,no].map(k=>k.toBase58()));
  assert.deepEqual(r.simulation,{debitRaw:'1000000',yesCreditRaw:'1950000',unitsConsumed:415000});
  const {reviewHash,messageBase64,...review}=r;
  assert.equal(reviewHash,createHash('sha256').update(JSON.stringify(review)).digest('hex'));
  const bytes=Buffer.from(messageBase64,'base64');
  assert.equal(r.messageHash,createHash('sha256').update(bytes).digest('hex'));
  const rebuilt=await rebuildDevnetBuyReview(review,WALLET);
  assert.deepEqual(Buffer.from(rebuilt.message.serialize()),bytes);
  const decompiled=TransactionMessage.decompile(Message.from(bytes));
  assert.equal(decompiled.payerKey.toBase58(),WALLET);
  assert.deepEqual(decompiled.instructions.map(ix=>ix.programId),[ComputeBudgetProgram.programId,
    ASSOCIATED_TOKEN_PROGRAM_ID,ASSOCIATED_TOKEN_PROGRAM_ID,p]);
  const swap=decompiled.instructions.at(-1);
  assert.deepEqual(swap.keys.map(x=>x.pubkey),[w,market,cm,ym,nm,vault,cash,yes,no,ata(cm,PROTOCOL_DAO),ata(cm,creator),TOKEN_PROGRAM_ID]);
  assert.deepEqual(Array.from(swap.data.subarray(0,8)),idl.instructions.find(x=>x.name==='swap').discriminator);
  assert.equal(swap.data[8],0); // usdcToYes
  assert.equal(swap.data.readBigUInt64LE(9),1_000_000n);
  assert.equal(swap.data.readBigUInt64LE(17),1000n);
});
test('missing evidence, self-resolution and non-quarter-hour markets refuse without RPC',async()=>{
  const {rpc,calls}=await fixture();
  for(const c of [{...config,termsEvidenceSha256:null},{...config,startTs:start+1},
    {...config,startTs:start+1,endTs:start+901},{...config,authority:WALLET}])
    await assert.rejects(quoteDevnetBuy(rpc,c,order,()=>now),reason('unreviewed-market'));
  await assert.rejects(quoteDevnetBuy(rpc,config,{...order,wallet:creator.toBase58()},()=>now),reason('wallet-mismatch'));
  await assert.rejects(quoteDevnetBuy(rpc,config,{...order,premiumRaw:1_000_001},()=>now),reason('invalid-amount-or-side'));
  assert.deepEqual(calls,[]);
});
test('aligned catalog cannot hide a shifted on-chain factory start',async()=>{
  for(const delta of [-1,1]) {
    const {rpc,calls}=await fixture({market:{startTs:new BN(start+delta)}});
    await assert.rejects(quoteDevnetBuy(rpc,config,order,()=>now),reason('market-account-mismatch'));
    assert.deepEqual(calls,['genesis','snapshot']);
  }
});
test('wrong genesis is rejected before fetching any market or wallet account',async()=>{
  const {rpc,calls}=await fixture({genesis:'wrong'});
  await assert.rejects(quoteDevnetBuy(rpc,config,order,()=>now),reason('wrong-cluster'));
  assert.deepEqual(calls,['genesis']);
});
test('quote is bound to the exact terms, TTL, and exclusive buffered cutoff',async()=>{
  const {rpc,calls}=await fixture(), q=await quoteDevnetBuy(rpc,config,order,()=>now);
  await assert.rejects(prepareDevnetBuy(rpc,{...config,strikeMicro:'150000001'},q,()=>now),reason('quote-market-mismatch'));
  await assert.rejects(prepareDevnetBuy(rpc,config,q,()=>q.expiresAtMs),reason('stale-quote'));
  await assert.rejects(prepareDevnetBuy(rpc,config,{...q,expiresAtMs:q.expiresAtMs+1},()=>now),reason('stale-quote'));
  await assert.rejects(prepareDevnetBuy(rpc,config,q,()=>config.endTs*1000-30_000),reason('market-outside-review-window'));
  assert.deepEqual(calls,['genesis','snapshot']);
});
test('fresh read rejects regressed slot, stale clock, authority, resolved market and swapped wallet destinations',async()=>{
  const {rpc}=await fixture(), q=await quoteDevnetBuy(rpc,config,order,()=>now);
  for(const [args,code] of [[{slot:slot-1},'regressed-rpc-slot'],[{chainTs:start+10},'stale-chain-clock'],
    [{market:{authority:wrong}},'market-account-mismatch'],[{market:{resolved:true}},'market-not-open'],
    [{cashOwner:wrong},'token-account-mismatch'],[{no:token(ym,w)},'token-account-mismatch']]){
    const f=await fixture(args);
    await assert.rejects(prepareDevnetBuy(f.rpc,config,q,()=>now),reason(code));
    assert.ok(!f.calls.includes('simulate'));
  }
});
test('insufficient mUSDC, SOL fee/rent and impossible minimum refuse before simulation',async()=>{
  const {rpc}=await fixture(), q=await quoteDevnetBuy(rpc,config,order,()=>now);
  for(const [args,changed,code] of [[{cash:999999},{},'insufficient-musdc'],[{sol:4_079_000},{},'insufficient-sol'],
    [{},{minOutputRaw:Number.MAX_SAFE_INTEGER},'min-output-unavailable']]){
    const f=await fixture(args);
    await assert.rejects(prepareDevnetBuy(f.rpc,config,{...q,...changed},()=>now),reason(code));
    assert.ok(!f.calls.includes('simulate'));
  }
});
test('simulation failure, drifted wallet deltas, expiry in flight and short blockhash lifetime emit no review',async()=>{
  const {rpc}=await fixture(), q=await quoteDevnetBuy(rpc,config,order,()=>now);
  for(const [args,code] of [[{err:{InstructionError:[3,{Custom:6007}]}},'simulation-refused'],
    [{postCash:999999},'simulation-deltas-mismatch'],[{postYes:999},'simulation-deltas-mismatch'],
    [{postNo:1},'simulation-deltas-mismatch'],[{height:186},'blockhash-unavailable']]){
    const f=await fixture(args);
    await assert.rejects(prepareDevnetBuy(f.rpc,config,q,()=>now),reason(code));
    assert.ok(f.calls.includes('simulate'));
  }
  let t=now;
  const f=await fixture({onSim(){t+=20_000;}});
  await assert.rejects(prepareDevnetBuy(f.rpc,config,q,()=>t),reason('stale-quote'));
});
test('CLI gives actionable refusal for unreviewed catalog without emitting an artifact',()=>{
  const r=spawnSync(process.execPath,['scripts/devnet-review.cjs','quote','configs/sol-paper.example.json','1000000','1000']);
  assert.equal(r.status,1); assert.equal(String(r.stdout),'');
  assert.match(String(r.stderr),/"reason":"unreviewed-market".+"next":"Use a trusted operator-reviewed/);
});

test('actual prepared pm-AMM review reaches the sign-only boundary and cleanly handles user rejection',async()=>{
  const { VersionedTransaction }=require('@solana/web3.js');
  const { makeWalletReviewProbe }=require('../src/wallet-review.cjs');
  const {rpc}=await fixture(), q=await quoteDevnetBuy(rpc,config,order,()=>now);
  const review=await prepareDevnetBuy(rpc,config,q,()=>now);
  let prompts=0;
  const signal=new AbortController().signal;
  const probe=makeWalletReviewProbe({clock:()=>now,readLifetime:async request=>{
    assert.deepEqual(request,{blockhash:review.blockhash,minContextSlot:review.simulationSlot});
    return {genesis:DEVNET_GENESIS,slot:review.simulationSlot,blockHeight:101,valid:true};
  },wallet:{
    session:()=>({account:WALLET,chain:'solana:devnet',signal}),
    signTransaction(packet){
      prompts++;
      const tx=VersionedTransaction.deserialize(packet);
      assert.equal(Buffer.from(tx.message.serialize()).toString('base64'),review.messageBase64);
      assert.ok(tx.signatures[0].every(b=>b===0));
      throw Object.assign(Error(),{code:4001});
    },
  }});
  await assert.rejects(probe(review,review.reviewHash),reason('wallet-rejected'));
  assert.equal(prompts,1);
});

const {rollingCoverage,quoteRollingBuy,prepareRollingBuy}=require('../src/devnet-rolling.cjs');
const encodeCatalog=(markets,extra={})=>{
  const bytes=Buffer.from(JSON.stringify({schema:'devnet-quarter-catalog-v1',genesis:DEVNET_GENESIS,markets,...extra}));
  return [bytes,createHash('sha256').update(bytes).digest('hex')];
};
const nextConfig={...config,market:deriveMarketPda(p,id+1n).toBase58(),startTs:start+900,endTs:start+1800};
test('catalog coverage hands off exactly at the boundary, with an explicit cutoff and no early routing',()=>{
  const files=encodeCatalog([nextConfig,config]);
  assert.deepEqual(rollingCoverage(...files,now),{status:'candidate',cluster:'devnet',startTs:start,endTs:start+900,
    quoteCutoffMs:(start+870)*1000,market:config.market,nextMarket:nextConfig.market,nextStartTs:start+900,liveStateChecked:false});
  assert.equal(rollingCoverage(...files,(start+870)*1000).status,'cutoff');
  assert.equal(rollingCoverage(...files,(start+900)*1000).market,nextConfig.market);
  assert.equal(rollingCoverage(...files,(start+1800)*1000).status,'missing-reviewed-window');
});
test('pinned catalog strictly rejects wrong digest, cluster, ambiguous quarter or reused market',()=>{
  const files=encodeCatalog([config]);
  assert.throws(()=>rollingCoverage(files[0],'a'.repeat(64),now),reason('rolling-catalog-unpinned'));
  assert.throws(()=>rollingCoverage(...encodeCatalog([config],{genesis:'wrong'}),now),reason('invalid-rolling-catalog'));
  for(const rows of [[config,{...nextConfig,startTs:start,endTs:start+900}],
    [config,{...nextConfig,market:config.market}]])
    assert.throws(()=>rollingCoverage(...encodeCatalog(rows),now),reason('ambiguous-rolling-catalog'));
  assert.throws(()=>rollingCoverage(...encodeCatalog([{...config,startTs:start-300}]),now),reason('unreviewed-market'));
});
test('rolling quote reaches unsigned exact review; catalog changes and expiry never reroute it',async()=>{
  const files=encodeCatalog([config,nextConfig]);
  const {rpc,calls}=await fixture(), q=await quoteRollingBuy(rpc,...files,order,()=>now);
  assert.equal(q.market,config.market); assert.equal(q.rollingCatalogSha256,files[1]);
  const review=await prepareRollingBuy(rpc,...files,q,()=>now);
  assert.equal(review.terms.market,config.market); assert.equal(review.approvalGranted,false);
  await assert.rejects(prepareRollingBuy(rpc,...encodeCatalog([config]),q,()=>now),reason('rolling-quote-catalog-mismatch'));
  await assert.rejects(prepareRollingBuy(rpc,...files,{...q,market:nextConfig.market},()=>now),reason('quote-market-mismatch'));
  await assert.rejects(prepareRollingBuy(rpc,...files,q,()=>(start+900)*1000),reason('market-outside-review-window'));
  await assert.rejects(quoteRollingBuy(rpc,...files,order,()=>(start+870)*1000),reason('no-reviewed-current-route'));
  assert.deepEqual(calls,['genesis','snapshot','genesis','snapshot','simulate']);
});
test('bad live pool state is not hidden by a reviewed next-quarter entry',async()=>{
  const {rpc,calls}=await fixture({market:{resolved:true}});
  await assert.rejects(quoteRollingBuy(rpc,...encodeCatalog([config,nextConfig]),order,()=>now),reason('market-not-open'));
  assert.deepEqual(calls,['genesis','snapshot']);
});

const sellOrder={wallet:WALLET,action:'sell',side:'yes',sellYesRaw:1_950_000,minCashRaw:900_000};
const sellFixture=o=>fixture({yes:token(ym,w,1_950_000),no:token(nm,w,12),cash:1_000_000,
  postCash:1_960_397,postYes:0,postNo:12,...o});

test('early sell simulates exact burn and net cash credit; pinned receipt reconstruction agrees',async()=>{
  const {rpc,calls}=await sellFixture();
  const q=await quoteDevnetSell(rpc,config,sellOrder,()=>now);
  const review=await prepareDevnetSell(rpc,config,q,()=>now+5);
  assert.equal(q.action,'sell');
  assert.equal(review.approvalGranted,false);
  assert.equal(review.action,'sell');
  assert.equal(review.maxAtaRentLamports,0);
  assert.deepEqual(review.createOutcomeAccounts,[]);
  assert.deepEqual(review.simulation,{yesDebitRaw:'1950000',cashCreditRaw:'960397',unitsConsumed:415000});
  const {parseReview}=require('../src/wallet-review.cjs');
  const parsed=parseReview(review,review.reviewHash);
  const rebuilt=await rebuildDevnetExitReview(parsed.review,WALLET,'sell');
  assert.deepEqual(parsed.bytes,Buffer.from(rebuilt.message.serialize()));
  const ixs=TransactionMessage.decompile(parsed.message).instructions;
  assert.deepEqual(ixs.map(ix=>ix.programId),[ComputeBudgetProgram.programId,p]);
  assert.equal(ixs[1].data[8],2); // yesToUsdc
  assert.equal(ixs[1].data.readBigUInt64LE(9),1_950_000n);
  assert.equal(ixs[1].data.readBigUInt64LE(17),900_000n);
  assert.deepEqual(calls,['genesis','snapshot','genesis','snapshot','simulate']);
});

test('early sell refuses a different market, expiry, missing accounts, lost balance or below-minimum quote',async()=>{
  const {rpc}=await sellFixture(), q=await quoteDevnetSell(rpc,config,sellOrder,()=>now);
  await assert.rejects(prepareDevnetSell(rpc,{...config,strikeMicro:'150000001'},q,()=>now),reason('quote-market-mismatch'));
  await assert.rejects(prepareDevnetSell(rpc,config,q,()=>config.endTs*1000-30_000),reason('market-outside-review-window'));
  await assert.rejects(prepareDevnetSell(rpc,config,q,()=>q.expiresAtMs),reason('stale-quote'));
  await assert.rejects(prepareDevnetBuy(rpc,config,{...q,...order},()=>now),reason('quote-action-mismatch'));
  for(const [args,changed,code] of [[{no:null},{},'missing-sell-account'],[{yes:token(ym,w,1_949_999)},{},'insufficient-yes'],
    [{},{minCashRaw:Number.MAX_SAFE_INTEGER},'min-output-unavailable'],[{market:{resolved:true}},{},'market-not-open']]){
    const f=await sellFixture(args);
    await assert.rejects(prepareDevnetSell(f.rpc,config,{...q,...changed},()=>now),reason(code));
    assert.ok(!f.calls.includes('simulate'));
  }
});

test('early sell rejects any partial burn, low net cash, changed NO or simulated chain error',async()=>{
  const {rpc}=await sellFixture(), q=await quoteDevnetSell(rpc,config,sellOrder,()=>now);
  for(const [args,code] of [[{postCash:1_899_999},'simulation-deltas-mismatch'],[{postYes:1},'simulation-deltas-mismatch'],
    [{postNo:11},'simulation-deltas-mismatch'],[{err:'BlockhashNotFound'},'simulation-refused']]){
    const f=await sellFixture(args);
    await assert.rejects(prepareDevnetSell(f.rpc,config,q,()=>now),reason(code));
    assert.ok(f.calls.includes('simulate'));
  }
});

const testScope={testOnly:true,listed:false,cluster:'devnet',genesis:DEVNET_GENESIS,collateralMint:M_USDC,
  market:market.toBase58(),authority:WALLET,name:NAME,testTerms:TERMS,startTs:start-100,endTs:start+900,
  provisionSignature:bs58.encode(Buffer.alloc(64,7)),provisionApprovalHash:'1'.repeat(64),provisionSlot:slot};
const testBuy={...order,action:'buy'};
test('private test-pool buy review preserves gross instruction input and reconciles the creator rebate',async()=>{
  const {rpc,calls}=await fixture({testOnly:true,postCash:1_010_000});
  const r=await reviewDevnetTestSwap(rpc,testScope,testBuy,()=>now);
  assert.equal(r.status,'unsigned-devnet-test-only-swap-review');
  assert.equal(r.approvalGranted,false);
  assert.equal(r.terms.provisionSignature,testScope.provisionSignature);
  assert.equal(r.terms.listed,false);
  assert.equal(r.creatorFeeAccount,null);
  assert.equal(r.premiumRaw,1_000_000);
  assert.deepEqual(r.simulation,{debitRaw:'990000',yesCreditRaw:'1950000',vaultDeltaRaw:'980000',
    daoCreditRaw:'10000',grossDebitRaw:'1000000',creatorFeeRetainedRaw:'10000',unitsConsumed:415000});
  const tx=TransactionMessage.decompile(Message.from(Buffer.from(r.messageBase64,'base64')));
  assert.equal(tx.instructions.at(-1).keys[10].pubkey.toBase58(),PM_PROGRAM);
  assert.equal(tx.instructions.at(-1).keys[10].isWritable,false);
  assert.equal(tx.instructions.at(-1).data.readBigUInt64LE(9),1_000_000n);
  assert.equal(tx.instructions.at(-1).data.readBigUInt64LE(17),1000n);
  assert.throws(()=>parseReview(r,r.reviewHash),reason('review-mismatch'));
  await assert.rejects(quoteDevnetBuy(rpc,testScope,testBuy,()=>now),reason('unreviewed-market'));
  assert.deepEqual(calls,['genesis','snapshot','genesis','snapshot','simulate']);
});
test('test-pool review accepts the 1s blockTime vs Clock drift seen on devnet',async()=>{
  for(const drift of [-1,1]) {
    const {rpc}=await fixture({testOnly:true,postCash:1_010_000,market:{startTs:new BN(start-100+drift)}});
    const r=await reviewDevnetTestSwap(rpc,testScope,testBuy,()=>now);
    assert.equal(r.status,'unsigned-devnet-test-only-swap-review');
  }
});
test('early sale requires full current YES on the original test pool, an open window and exact simulation deltas',async()=>{
  const o={testOnly:true,yes:token(ym,w,1_950_000),no:token(nm,w),postYes:0,
    postCash:2_970_200,postVault:4_020_000,postDao:9_800};
  const sell={wallet:WALLET,side:'yes',action:'sell',sellYesRaw:1_950_000,minCashRaw:960_000};
  const f=await fixture(o), r=await reviewDevnetTestSwap(f.rpc,testScope,sell,()=>now);
  assert.equal(r.sellYesRaw,1_950_000);
  assert.equal(r.simulation.cashCreditRaw,'970200');
  const tx=TransactionMessage.decompile(Message.from(Buffer.from(r.messageBase64,'base64')));
  assert.equal(tx.instructions.at(-1).data.readBigUInt64LE(9),1_950_000n);
  assert.equal(tx.instructions.at(-1).data.readBigUInt64LE(17),960_000n);
  await assert.rejects(reviewDevnetTestSwap(f.rpc,testScope,{...sell,sellYesRaw:1_949_999},()=>now),reason('unexpected-test-holdings'));
  await assert.rejects(reviewDevnetTestSwap(f.rpc,testScope,sell,()=>testScope.endTs*1000-30_000),reason('market-outside-review-window'));
  for(const changes of [{postCash:2_970_201},{postYes:1},{postNo:1}]) {
    const bad=await fixture({...o,...changes});
    await assert.rejects(reviewDevnetTestSwap(bad.rpc,testScope,sell,()=>now),reason('simulation-deltas-mismatch'));
  }
});
test('test review refuses false provision scope, changed market layout, missing slot floor and inconsistent cash movement',async()=>{
  const f=await fixture({testOnly:true,postCash:1_010_000});
  await assert.rejects(reviewDevnetTestSwap(f.rpc,{...testScope,listed:true},testBuy,()=>now),reason('unverified-test-provision'));
  assert.deepEqual(f.calls,[]);
  for(const [changes,scope,error] of [
    [{market:{startTs:new BN(start-94)}},testScope,'market-account-mismatch'],
    [{market:{startTs:new BN(start-106)}},testScope,'market-account-mismatch'],
    [{},{...testScope,provisionSlot:slot+1},'regressed-rpc-slot'],
    [{postCash:1_011_000},testScope,'simulation-deltas-mismatch'],
    [{yes:token(ym,w,1)},testScope,'unexpected-test-holdings'],
  ]) {
    const f=await fixture({testOnly:true,postCash:1_010_000,...changes});
    await assert.rejects(reviewDevnetTestSwap(f.rpc,scope,testBuy,()=>now),reason(error));
  }
});

const walletReview=require('../src/wallet-review.cjs');
const {parseTestSwapIntent,makeDevnetTestSwapSigner}=require('../src/devnet-test-swap-sign.cjs');
const {openDevnetSwapIntents,openDevnetTestSwapIntents}=require('../src/devnet-swap-intent.cjs');
const {recoverTestIntent,readTestSwapPreflight}=require('../src/devnet-test-recovery.cjs');
const {testOnlyReceipts,verifyDevnetBuyReceipt}=require('../src/devnet-receipt.cjs');
const {VersionedTransaction}=require('@solana/web3.js');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const provisionStore={finalizedSwapScope(signature){
  assert.equal(signature,testScope.provisionSignature);
  return testScope;
}};
async function swapEvidence(selling=false,{alternate=false, buildReview, openingCash=2_000_000, openingVault=5_000_000, openingDao=0}={}) {
  const f=await fixture(selling?{testOnly:true,yes:token(ym,w,1_950_000),no:token(nm,w),postYes:0,
    postCash:2_970_200,postVault:4_020_000,postDao:9_800}:{testOnly:true,postCash:1_010_000});
  const action=selling?'sell':'buy';
  const artifact=buildReview ? await buildReview() : await reviewDevnetTestSwap(f.rpc,testScope,selling?
    {wallet:WALLET,action,side:'yes',sellYesRaw:1_950_000,minCashRaw:alternate?960_001:960_000}
    :{...testBuy,minOutputRaw:testBuy.minOutputRaw+Number(alternate)},()=>now);
  const {parsed:{message}}=await parseTestSwapIntent(artifact,artifact.reviewHash,provisionStore,action);
  const tx=new VersionedTransaction(message);
  const sig=Buffer.alloc(64,(selling?9:8)+(alternate?10:0));
  tx.signatures[0]=sig;
  const signature=bs58.encode(sig), packet=tx.serialize(), approvedHash=artifact.reviewHash;
  const keys=message.staticAccountKeys.map(k=>k.toBase58());
  const idx=k=>keys.indexOf(k.toBase58());
  const preBalances=keys.map(()=>100),postBalances=preBalances.slice();
  preBalances[0]=10_000_000;
  let rent=0;
  if(!selling) for(const key of [yes,no]) {
    const i=idx(key);
    preBalances[i]=0;postBalances[i]=2_039_280;rent+=postBalances[i];
  }
  postBalances[0]=preBalances[0]-artifact.feeLamports-rent;
  const row=(address,mint,owner,amount)=>({accountIndex:idx(address),mint:mint.toBase58(),owner:owner.toBase58(),
    programId:TOKEN_PROGRAM_ID.toBase58(),uiTokenAmount:{amount:String(amount),decimals:6}});
  const balances=(walletCash,poolCash,daoCash,yesRaw,noRaw)=>[
    row(cash,cm,w,walletCash),row(vault,cm,market,poolCash),row(ata(cm,PROTOCOL_DAO),cm,PROTOCOL_DAO,daoCash),
    ...(yesRaw===null?[]:[row(yes,ym,w,yesRaw),row(no,nm,w,noRaw)]),
  ];
  const receipt={slot:artifact.simulationSlot,version:'legacy',blockTime:start+31,transaction:{message,signatures:[signature]},
    meta:{err:null,fee:artifact.feeLamports,preBalances,postBalances,
      preTokenBalances:selling?balances(openingCash,openingVault,openingDao,1_950_000,0):balances(2_000_000,5_000_000,0,null),
      postTokenBalances:selling?balances(openingCash+970_200,openingVault-980_000,openingDao+9_800,0,0):balances(1_010_000,5_980_000,10_000,1_950_000,0)}};
  let status=null,body=null,sends=0,ms=now;
  const rpc={
    getGenesisHash:async()=>DEVNET_GENESIS,
    getSignatureStatuses:async()=>({context:{slot:receipt.slot+1},value:[status]}),
    getTransaction:async()=>body,
    getBlockHeight:async()=>95,
    isBlockhashValid:async()=>({context:{slot:receipt.slot+1},value:true}),
    async sendRawTransaction(bytes,options) {
      sends++;
      assert.deepEqual(Buffer.from(bytes),Buffer.from(packet));
      assert.equal(options.skipPreflight,false);
      assert.equal(options.maxRetries,0);
      throw Error('RPC acknowledgment lost');
    },
  };
  return {rpc,receipt,packet,action,signature,artifact,approvedHash,clock:()=>ms,setClock:n=>{ms=n;},
    record:{artifact,approvedHash,expectedWallet:WALLET,action,packet},
    input:{artifact,approvedHash,expectedWallet:WALLET,originalSignature:signature},
    sends:()=>sends,observe:(commitment,tx=null,err=null)=>{status=commitment?{slot:receipt.slot,confirmationStatus:commitment,confirmations:null,err}:null;body=tx;}};
}
test('test-swap wallet path requires independent approval, original provision, exact bytes and valid wallet signature',async()=>{
  const f=await swapEvidence(), calls=[];
  const signer=store=>makeDevnetTestSwapSigner({wallet:{session:()=>session,
    async signTransaction(bytes) { calls.push(Buffer.from(bytes));return f.packet; }},
    rpc:f.rpc,clock:f.clock,provisionStore:store});
  const session={account:WALLET,chain:'solana:devnet',signal:new AbortController().signal};
  await assert.rejects(signer(provisionStore)(f.artifact,'0'.repeat(64)),{code:'approval-required'});
  await assert.rejects(signer({finalizedSwapScope:()=>({...testScope,provisionSlot:slot+1})})(f.artifact,f.approvedHash),
    {code:'review-mismatch'});
  const changed=structuredClone(f.artifact);
  changed.premiumRaw--;
  const {messageBase64,reviewHash,...review}=changed;
  changed.reviewHash=createHash('sha256').update(JSON.stringify(review)).digest('hex');
  await assert.rejects(signer(provisionStore)(changed,changed.reviewHash),/test swap message mismatch/);
  assert.equal(calls.length,0);
  // Saved payer has no exported key; deliberately invalid signature must fail real crypto.
  await assert.rejects(signer(provisionStore)(f.artifact,f.approvedHash),{code:'invalid-wallet-response'});
  assert.equal(calls.length,1);
});
test('test-swap durable dispatch recovers the original lost acknowledgment after restart and records exact economics',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hedge-test-swap-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const f=await swapEvidence();
  const open=()=>openDevnetTestSwapIntents(join(dir,'devnet-test-swap-intents'),{clock:f.clock,provisionStore});
  const a=open(),b=open(), sol=openDevnetSwapIntents(dir,{clock:f.clock});
  const advance={owner:WALLET,signature:f.signature,primary:f.rpc,submit:true};
  try {
    await assert.rejects(a.recordSigned(f.record),{code:'review-unverified'}); // real crypto
    t.mock.method(walletReview,'verifyMessageSignature',()=>true);
    await assert.rejects(sol.recordSigned(f.record),{code:'review-unverified'});
    assert.equal(await a.recordSigned(f.record),f.signature);
    assert.equal(await b.recordSigned(f.record),f.signature);
    await Promise.all([a.advance(advance),b.advance(advance)]);
    assert.equal(f.sends(),1);
  } finally { a.close();b.close();sol.close(); }
  const lookup=recoverTestIntent(dir,'swap',f.approvedHash);
  assert.deepEqual(lookup,{state:'recorded',cluster:'devnet',testOnly:true,kind:'swap',
    signature:f.signature,nextAction:'swap-status',attemptArmed:true,acknowledged:false});
  assert.equal(recoverTestIntent(dir,'swap','0'.repeat(64)).state,'not-recorded');
  const recovered=open();
  try {
    f.setClock(now+900);
    f.observe('confirmed');
    const pending=await recovered.advance({...advance,submit:false});
    assert.equal(pending.attributedFill,false);
    assert.equal(pending.observedTimingMs.confirmedOrBetter,900);
    const sellInput={signature:f.signature,rpc:{},minCashRaw:960_000};
    assert.equal(readTestSwapPreflight(dir,'buy',testScope.provisionSignature).signature,f.signature);
    assert.equal(readTestSwapPreflight(dir,'sell',f.signature).state,'verified-test-buy-required');
    await assert.rejects(recovered.reviewSellFromBuy(sellInput),{code:'verified-test-buy-required'});
    await assert.rejects(recovered.reviewSellFromBuy({...sellInput,signature:bs58.encode(Buffer.alloc(64,7))}),
      {code:'verified-test-buy-required'});
    f.setClock(now+1400);
    f.observe('finalized',f.receipt);
    const final=await recovered.advance(advance);
    assert.equal(final.state,'finalized');
    assert.equal(final.receipt.status,'finalized-test-only-buy');
    assert.equal(final.receipt.testOnly,true);
    assert.equal(final.receipt.provisionSignature,testScope.provisionSignature);
    assert.equal(final.receipt.cash.deltaRaw,'-990000');
    assert.equal(final.receipt.grossDebitRaw,'1000000');
    assert.equal(final.receipt.creatorFeeRetainedRaw,'10000');
    assert.equal(final.receipt.protocolFeeRaw,'10000');
    assert.equal(final.observedTimingMs.exactFinalizedProof,1400);
    const sellFixture={testOnly:true, expectedMinSlot:f.receipt.slot, yes:token(ym,w,1_950_000),no:token(nm,w),
      postYes:0,postCash:2_970_200,postVault:4_020_000,postDao:9_800};
    const lagged=await fixture({...sellFixture,slot:f.receipt.slot-1});
    await assert.rejects(recovered.reviewSellFromBuy({...sellInput,rpc:lagged.rpc}),{code:'regressed-rpc-slot'});
    const changed=await fixture({...sellFixture,slot:f.receipt.slot,yes:token(ym,w,1_950_001)});
    await assert.rejects(recovered.reviewSellFromBuy({...sellInput,rpc:changed.rpc}),{code:'unexpected-test-holdings'});
    const sell=await fixture({...sellFixture,slot:f.receipt.slot});
    const review=await recovered.reviewSellFromBuy({...sellInput,rpc:sell.rpc});
    assert.equal(review.terms.market,final.receipt.market);
    assert.equal(review.terms.provisionSignature,final.receipt.provisionSignature);
    assert.equal(review.sourceSlot,final.receipt.slot);
    assert.equal(review.sellYesRaw,1_950_000);
    assert.equal(review.minCashRaw,960_000);
    assert.equal(review.approvalGranted,false);
    assert.equal(f.sends(),1);
  } finally { recovered.close(); }
});
test('test-swap finalized sell requires exact metadata, full YES burn, no NO, and original open pool',async t=>{
  t.mock.method(walletReview,'verifyMessageSignature',()=>true);
  const f=await swapEvidence(true), proof=testOnlyReceipts(provisionStore);
  f.observe('finalized',f.receipt);
  const receipt=await proof.verify(f.rpc,f.input,'sell');
  assert.equal(receipt.status,'finalized-test-only-sell');
  assert.equal(receipt.cash.deltaRaw,'970200');
  assert.equal(receipt.yes.afterRaw,'0');
  assert.equal(receipt.marketVaultDebitRaw,'980000');
  const sellToken=(tx,mint)=>tx.meta.postTokenBalances.find(x=>x.mint===mint.toBase58());
  for(const [mutate,code] of [
    [tx=>sellToken(tx,ym).uiTokenAmount.amount='1','ambiguous-balances'],
    [tx=>sellToken(tx,nm).uiTokenAmount.amount='1','ambiguous-balances'],
    [tx=>tx.meta.postTokenBalances[0].uiTokenAmount.amount='2960000','ambiguous-balances'],
    [tx=>tx.blockTime=testScope.endTs,'finality-disagreement'],
    [tx=>tx.transaction.signatures=[bs58.encode(Buffer.alloc(64,7))],'transaction-mismatch'],
  ]) {
    const bad={...f.receipt,transaction:{...f.receipt.transaction},meta:structuredClone(f.receipt.meta)};
    mutate(bad);
    f.observe('finalized',bad);
    await assert.rejects(proof.verify(f.rpc,f.input,'sell'),{code});
  }
  f.observe('finalized',f.receipt);
  const {verifyDevnetSellReceipt}=require('../src/devnet-receipt.cjs');
  await assert.rejects(verifyDevnetSellReceipt(f.rpc,f.input),{code:'review-unverified'});
  const buy=await swapEvidence();
  buy.observe('finalized',buy.receipt);
  await assert.rejects(verifyDevnetBuyReceipt(buy.rpc,buy.input),{code:'review-unverified'});
});

test('distinct test-only buy and sell reviews race once per leg; finalized fills survive restart as blockers',async t=>{
  t.mock.method(walletReview,'verifyMessageSignature',()=>true);
  const dir=mkdtempSync(join(tmpdir(),'hedge-swap-leg-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const open=()=>openDevnetTestSwapIntents(join(dir,'devnet-test-swap-intents'),{clock:()=>now,provisionStore});
  let originalBuy;
  for(const selling of [false,true]) {
    const candidates=[await swapEvidence(selling),await swapEvidence(selling,{alternate:true})];
    const args=f=>({owner:WALLET,signature:f.signature,primary:f.rpc,submit:true});
    const workers=[open(),open()];
    let arrivals=0, release;
    const ready=new Promise(resolve=>{release=resolve;});
    for(const f of candidates) f.rpc.getBlockHeight=async()=>{
      if(++arrivals===2) release();
      await ready;
      return 95;
    };
    let results;
    const race=async()=>{
      try {
        for(const [i,f] of candidates.entries()) await workers[i].recordSigned(f.record);
        assert.notEqual(candidates[0].approvedHash,candidates[1].approvedHash);
        results=await Promise.all(candidates.map((f,i)=>workers[i].advance(args(f))));
      } finally { workers.forEach(w=>w.close()); }
    };
    // A timeout makes a regression that never reaches both lifetime reads fail.
    const timer=setTimeout(()=>release(),1_000);
    try { await race(); } finally { clearTimeout(timer); }
    assert.equal(arrivals,2);
    assert.deepEqual(results.map(r=>r.state).sort(),['blocked-by-original-test-swap','submission-unresolved']);
    const winner=candidates.find(f=>f.sends()===1), loser=candidates.find(f=>f.sends()===0);
    assert.ok(winner && loser);
    const preflight=()=>readTestSwapPreflight(dir,selling?'sell':'buy',
      selling?originalBuy:testScope.provisionSignature);
    assert.deepEqual(preflight(),{state:'check-original',cluster:'devnet',testOnly:true,signature:winner.signature});
    const restarted=open();
    try {
      assert.equal((await restarted.advance(args(loser))).blockingSignature,winner.signature);
      winner.observe('finalized',winner.receipt);
      assert.equal((await restarted.advance({...args(winner),submit:false})).state,'finalized');
      assert.equal((await restarted.advance(args(loser))).blockingSignature,winner.signature);
      assert.deepEqual(preflight(),{state:'verified-original',cluster:'devnet',testOnly:true,signature:winner.signature});
      if(!selling) {
        originalBuy=winner.signature;
        assert.equal(readTestSwapPreflight(dir,'sell',originalBuy).state,'no-local-blocker');
      }
      assert.equal(loser.sends(),0);
    } finally { restarted.close(); }
  }
});

test('observed test-only original blocks a competitor until exact finalized failure',async t=>{
  t.mock.method(walletReview,'verifyMessageSignature',()=>true);
  const dir=mkdtempSync(join(tmpdir(),'hedge-swap-failure-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const a=await swapEvidence(), b=await swapEvidence(false,{alternate:true});
  const args=f=>({owner:WALLET,signature:f.signature,primary:f.rpc,submit:true});
  const store=openDevnetTestSwapIntents(join(dir,'devnet-test-swap-intents'),{clock:()=>now,provisionStore});
  t.after(()=>store.close());
  await store.recordSigned(a.record);
  await store.recordSigned(b.record);
  const preflight=()=>readTestSwapPreflight(dir,'buy',testScope.provisionSignature);
  assert.equal(preflight().state,'no-local-blocker');
  a.observe('processed');
  assert.equal((await store.advance({...args(a),submit:false})).state,'awaiting-proof');
  a.observe(null);
  assert.equal((await store.advance(args(b))).blockingSignature,a.signature);
  const err={InstructionError:[1,{Custom:5}]};
  a.observe('finalized',null,err);
  const incomplete=await store.advance({...args(a),submit:false});
  assert.equal(incomplete.state,'awaiting-proof');
  assert.equal(incomplete.attributedFill,false);
  a.observe('finalized',a.receipt,err);
  const conflict=await store.advance({...args(a),submit:false});
  assert.equal(conflict.state,'needs-review');
  assert.equal(conflict.reason,'finality-disagreement');
  assert.equal(conflict.attributedFill,false);
  assert.equal(preflight().signature,a.signature);
  assert.equal((await store.advance(args(b))).blockingSignature,a.signature);
  a.observe('finalized',{...a.receipt,meta:{...a.receipt.meta,err}},err);
  assert.equal((await store.advance({...args(a),submit:false})).state,'finalized-failed');
  assert.equal(preflight().state,'no-local-blocker');
  assert.equal((await store.advance(args(b))).state,'submission-unresolved');
  assert.equal(a.sends(),0);
  assert.equal(b.sends(),1);
});

test('timed test-only round trip resumes the two original swap signatures and exits without settlement',async t=>{
  t.mock.method(walletReview,'verifyMessageSignature',()=>true);
  const {watchTestSwap}=require('../src/devnet-test-swap-watch.cjs');
  const dir=mkdtempSync(join(tmpdir(),'hedge-timed-test-swap-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let wall=now;
  const open=()=>openDevnetTestSwapIntents(join(dir,'devnet-test-swap-intents'),{clock:()=>wall,provisionStore});
  async function submitAndFollow(f) {
    const params={owner:WALLET,signature:f.signature,primary:f.rpc};
    const writer=open();
    try {
      assert.equal(await writer.recordSigned(f.record),f.signature);
      assert.equal((await writer.advance({...params,submit:true})).state,'submission-unresolved');
    } finally { writer.close(); }
    const original=recoverTestIntent(dir,'swap',f.approvedHash);
    assert.equal(original.signature,f.signature);
    assert.equal(original.acknowledged,false);
    const reader=open(), output=[];
    let elapsed=0;
    try {
      assert.equal(await watchTestSwap({signature:original.signature,intervalMs:500,timeoutMs:3000,
        now:()=>elapsed,wait:async ms=>{elapsed+=ms;wall+=ms;},emit:s=>output.push(s),
        observe:signature=>{
          assert.equal(signature,f.signature);
          if(elapsed===500) f.observe('confirmed');
          if(elapsed===1000) f.observe('finalized');
          if(elapsed===1500) f.observe('finalized',f.receipt);
          return reader.advance({...params,submit:false});
        }}),'finalized',JSON.stringify(output));
      assert.deepEqual(output.map(s=>s.state),['submission-unresolved','awaiting-proof','awaiting-proof','finalized']);
      assert.deepEqual(output.at(-1).observedTimingMs,{
        rpcAcknowledgment:null,confirmedOrBetter:500,finalizedStatus:1000,exactFinalizedProof:1500,
      });
      assert.equal(f.sends(),1);
      return output.at(-1).receipt;
    } finally { reader.close(); }
  }
  const buy=await swapEvidence();
  assert.equal(readTestSwapPreflight(dir,'buy',testScope.provisionSignature).state,'no-local-blocker');
  const opened=await submitAndFollow(buy);
  assert.equal(opened.cash.deltaRaw,'-990000');
  const sellSnapshot=await fixture({testOnly:true,slot:opened.slot,expectedMinSlot:opened.slot,
    cash:1_010_000,openingVault:5_980_000,openingDao:10_000,yes:token(ym,w,1_950_000),no:token(nm,w),
    postYes:0,postCash:1_980_200,postVault:5_000_000,postDao:19_800});
  assert.equal(readTestSwapPreflight(dir,'sell',buy.signature).state,'no-local-blocker');
  const sell=await swapEvidence(true,{openingCash:1_010_000,openingVault:5_980_000,openingDao:10_000,
    async buildReview(){
      const reader=open();
      try {
        return await reader.reviewSellFromBuy({signature:buy.signature,rpc:sellSnapshot.rpc,minCashRaw:960_000});
      } finally { reader.close(); }
    }});
  const closed=await submitAndFollow(sell);
  assert.ok(closed.slot>opened.slot);
  assert.equal(closed.provisionSignature,opened.provisionSignature);
  assert.equal(closed.market,opened.market);
  assert.equal(closed.cash.deltaRaw,'970200');
  assert.equal(closed.yes.afterRaw,'0');
  assert.equal(readTestSwapPreflight(dir,'sell',buy.signature).signature,sell.signature);
  assert.equal(buy.sends()+sell.sends(),2);
});
