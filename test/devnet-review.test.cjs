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
  const fixed=(v)=>new BN((BigInt(v)*(1n<<48n)).toString());
  const m={authority:creator,marketId:new BN(id.toString()),collateralMint:cm,yesMint:ym,noMint:nm,vault,
    startTs:new BN(start),endTs:new BN(start+900),lZero:fixed(10_000_000),
    reserveYes:fixed(500_000_000),reserveNo:fixed(500_000_000),lastAccrualTs:new BN(start),
    cumYesPerShare:new BN(0),cumNoPerShare:new BN(0),totalYesDistributed:new BN(0),totalNoDistributed:new BN(0),
    totalLpShares:new BN(1),resolved:false,winningSide:0,bump:0,
    name:[...Buffer.from(config.name.padEnd(64,'\0'))],initialPriceBps:5000,group:PublicKey.default,
    unclaimedExcessYes:new BN(0),unclaimedExcessNo:new BN(0),...o.market};
  const data=await coder.encode('market',m), padded=Buffer.concat([data,Buffer.alloc(443-data.length)]);
  const clock=Buffer.alloc(40); clock.writeBigInt64LE(BigInt(o.chainTs??start+30),32);
  const a=[{...info(pk('BPFLoaderUpgradeab1e11111111111111111111111'),Buffer.alloc(0)),executable:true},info(p,padded),mint(creator),mint(market),mint(market),
    token(cm,market,5_000_000),info(SystemProgram.programId,Buffer.alloc(0),o.sol??10_000_000),
    token(cm,o.cashOwner??w,o.cash??2_000_000),o.yes??null,o.no??null,token(cm,PROTOCOL_DAO),token(cm,creator),
    info(pk('Sysvar1111111111111111111111111111111111111'),clock)];
  const calls=[];
  const rpc={
    async getGenesisHash(){calls.push('genesis');return o.genesis??DEVNET_GENESIS;},
    async getMultipleAccountsInfoAndContext(keys,opt){
      calls.push('snapshot');
      assert.deepEqual(keys,[p,market,cm,ym,nm,vault,w,cash,yes,no,ata(cm,PROTOCOL_DAO),ata(cm,creator),SYSVAR_CLOCK_PUBKEY]);
      assert.equal(opt.commitment,'confirmed');
      return {context:{slot:o.slot??slot},value:a};
    },
    async getMinimumBalanceForRentExemption(size){assert.equal(size,165);return 2_039_280;},
    async getLatestBlockhashAndContext(opt){assert.equal(opt.minContextSlot,slot);return {context:{slot:slot+1},
      value:{blockhash:hash,lastValidBlockHeight:200}};},
    async getFeeForMessage(message){assert.equal(message.recentBlockhash,hash);return {context:{slot:slot+1},value:5000};},
    async simulateTransaction(tx,opt){
      calls.push('simulate');
      assert.deepEqual(opt,{sigVerify:false,replaceRecentBlockhash:false,commitment:'confirmed',minContextSlot:slot+1,
        accounts:{encoding:'base64',addresses:[cash,yes,no].map(k=>k.toBase58())}});
      assert.equal(tx.signatures.length,1); assert.ok(tx.signatures[0].every(b=>b===0));
      assert.equal(tx.message.recentBlockhash,hash);
      o.onSim?.();
      return {context:{slot:slot+2},value:{err:o.err??null,unitsConsumed:415_000,
        accounts:[token(cm,w,o.postCash??1_000_000),token(ym,w,o.postYes??1_950_000),token(nm,w,o.postNo??0)].map(rpcFormat)}};
    },
    async getBlockHeight(opt){assert.equal(opt.minContextSlot,slot+2);return o.height??101;},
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
