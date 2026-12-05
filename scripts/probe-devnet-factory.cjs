'use strict';
// Research only. No signing interface, no network writes, no liquidity, no
// published terms, no reusable transaction bytes in the output.
const {AccountLayout,TOKEN_PROGRAM_ID,getAssociatedTokenAddressSync,createAssociatedTokenAccountIdempotentInstruction}=require('@solana/spl-token');
const {randomBytes} = require('node:crypto');
const {BorshAccountsCoder,convertIdlToCamelCase} = require('@anchor-lang/core');
const {PmAmmClient,PROTOCOL_DAO,deriveMarketPda,deriveMarketVault,deriveYesMint,deriveNoMint} = require('@pm-amm/sdk');
const {Connection,PublicKey,SYSVAR_CLOCK_PUBKEY,ComputeBudgetProgram,TransactionMessage,VersionedTransaction} = require('@solana/web3.js');
const {DEVNET_RPC,DEVNET_GENESIS,PM_PROGRAM,M_USDC} = require('../src/venues.cjs');
const provision=require('../src/devnet-test-provision.cjs');
const {WALLET} = require('../src/devnet-review.cjs');
const {ladderExpiries}=require('../src/market-routing.cjs');
const {factoryWindowAt,WINDOW_SECONDS} = require('../src/factory-window.cjs');
const coder = new BorshAccountsCoder(convertIdlToCamelCase(require('@pm-amm/sdk/idl/pm_amm.json')));
const SYSVAR = 'Sysvar1111111111111111111111111111111111111';
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const COMMITMENT = 'finalized';
const address = key => key.toBase58();
const check = (ok,reason) => { if (!ok) throw Error(reason); };
function chainSeconds(data) {
  check(data?.length === 40,'invalid Clock layout');
  const unix = Number(data.readBigInt64LE(32));
  check(Number.isSafeInteger(unix) && unix > 0,'invalid Clock timestamp');
  return unix;
}
async function main() {
  const rpc = new Connection(DEVNET_RPC,{commitment:COMMITMENT,disableRetryOnRateLimit:true,
    fetch:(url,opts)=>fetch(url,{...opts,signal:AbortSignal.timeout(10_000)})});
  check(await rpc.getGenesisHash() === DEVNET_GENESIS,'not devnet');
  const program = new PublicKey(PM_PROGRAM), cash = new PublicKey(M_USDC), authority = new PublicKey(WALLET);
  const pd = PublicKey.findProgramAddressSync([program.toBuffer()],LOADER)[0];
  const {context,value} = await rpc.getMultipleAccountsInfoAndContext([program,SYSVAR_CLOCK_PUBKEY],COMMITMENT);
  const [deployed,clock] = value;
  check(deployed?.executable && deployed.owner.equals(LOADER) && deployed.data.length === 36 &&
    deployed.data.readUInt32LE(0) === 2 && deployed.data.subarray(4).equals(pd.toBuffer()),'unrecognized program');
  check(clock && !clock.executable && address(clock.owner) === SYSVAR,'invalid Clock owner');
  const observed = chainSeconds(clock.data);
  const endTs = Math.floor(observed/WINDOW_SECONDS)*WINDOW_SECONDS + 2*WINDOW_SECONDS;
  const client = PmAmmClient.readOnly(rpc,program,cash);
  const {context:bhContext,value:bh} = await rpc.getLatestBlockhashAndContext({
    commitment:COMMITMENT,minContextSlot:context.slot});

  async function simulate(expiry, expectOpen, seedRaw = 0n) {
    const marketId = BigInt(randomBytes(6).readUIntLE(0,6));
    const market = deriveMarketPda(program,marketId);
    const initialize = await client.ix.initializeMarket({
      authority,marketId,endTs:expiry,name:'Hedge Bet unsigned factory probe',initialPriceBps:0,collateralMint:cash});
    const vault=deriveMarketVault(program,market);
    const instructions=[ComputeBudgetProgram.setComputeUnitLimit({units:1_000_000}),initialize];
    if(seedRaw) instructions.push(await client.ix.depositLiquidity({signer:authority,market,amount:seedRaw,collateralMint:cash}));
    const message = new TransactionMessage({payerKey:authority,recentBlockhash:bh.blockhash,instructions}).compileToLegacyMessage();
    const tx = new VersionedTransaction(message);
    const result = await rpc.simulateTransaction(tx,{sigVerify:false,replaceRecentBlockhash:false,
      commitment:COMMITMENT,minContextSlot:bhContext.slot,
      accounts:{encoding:'base64',addresses:[address(market),address(SYSVAR_CLOCK_PUBKEY),...(seedRaw?[address(vault)]:[])]}});
    check(result.context.slot >= bhContext.slot,'regressed simulation slot');
    if (!expectOpen) {
      check(result.value.err && result.value.logs?.some(line=>line.includes('Error Code: InvalidDuration.')),
        'short-expiry probe did not fail with InvalidDuration');
      return {slot:result.context.slot,rejected:'InvalidDuration',requestedEndTs:expiry};
    }
    check(result.value.err === null,'absolute-expiry simulation failed: '+JSON.stringify(result.value.err));
    const [post,postClock,postVault] = result.value.accounts ?? [];
    check(post?.owner === PM_PROGRAM && !post.executable && post.data?.[1] === 'base64' &&
      postClock?.owner === SYSVAR && !postClock.executable && postClock.data?.[1] === 'base64','invalid post accounts');
    const data = Buffer.from(post.data[0],'base64');
    check(data.length === 443,'invalid simulated market layout');
    const m = coder.decode('market',data);
    const executionTs = chainSeconds(Buffer.from(postClock.data[0],'base64'));
    const timing = factoryWindowAt(executionTs, expiry);
    check(executionTs >= observed && executionTs - observed < 60 && timing.passesMinimum && timing.alignedExpiry &&
      m.startTs.toString() === String(executionTs) && m.endTs.toString() === String(expiry) &&
      m.authority.equals(authority) && m.marketId.toString() === String(marketId) && m.collateralMint.equals(cash) &&
      m.vault.equals(deriveMarketVault(program,market)) && m.yesMint.equals(deriveYesMint(program,market)) &&
      m.noMint.equals(deriveNoMint(program,market)) && m.group.equals(PublicKey.default) &&
      !m.resolved && m.winningSide === 0 && m.lZero.isZero() === !seedRaw,'unexpected initialized state');
    if(seedRaw) {
      check(postVault?.owner===address(TOKEN_PROGRAM_ID)&&!postVault.executable&&postVault.data?.[1]==='base64',
        'invalid simulated vault account');
      const rawVault=Buffer.from(postVault.data[0],'base64');
      check(rawVault.length===AccountLayout.span,'invalid simulated vault layout');
      const token=AccountLayout.decode(rawVault);
      check(token.mint.equals(cash)&&token.owner.equals(market)&&token.amount===seedRaw,'unexpected simulated seed delta');
    }
    return {slot:result.context.slot,...timing,seedRaw:String(seedRaw),unitsConsumed:result.value.unitsConsumed};
  }

  if (['--swap-smoke','--provision-review'].includes(process.argv[2])) {
    // Deliberately separate from the SOL hedge catalog. Fixed test terms:
    // no oracle or SOL claim; creator resolves NO if this market is ever persisted.
    const marketId=BigInt(randomBytes(6).readUIntLE(0,6) || 1);
    const market=deriveMarketPda(program,marketId);
    const vault=deriveMarketVault(program,market),yes=deriveYesMint(program,market),no=deriveNoMint(program,market);
    const ata=(mint,owner)=>getAssociatedTokenAddressSync(mint,owner,true);
    const traderCash=ata(cash,authority),traderYes=ata(yes,authority),traderNo=ata(no,authority),daoCash=ata(cash,PROTOCOL_DAO);
    const seed=provision.SEED_RAW,premium=1_000_000n,minYes=1_000_000n,minCash=900_000n;
    const init=await client.ix.initializeMarket({authority,marketId,endTs,
      name:provision.NAME,initialPriceBps:5000,collateralMint:cash});
    const deposit=await client.ix.depositLiquidity({signer:authority,market,amount:seed,collateralMint:cash});
    const setup=[
      ComputeBudgetProgram.setComputeUnitLimit({units:1_400_000}),init,deposit,
      createAssociatedTokenAccountIdempotentInstruction(authority,traderYes,authority,yes),
      createAssociatedTokenAccountIdempotentInstruction(authority,traderNo,authority,no),
      createAssociatedTokenAccountIdempotentInstruction(authority,daoCash,PROTOCOL_DAO,cash)
    ];
    if (process.argv[2]==='--provision-review') {
      // Only create + seed. No outcome ATAs, swap, or signed packet.
      const { message }=await provision.buildTestProvision({marketId:String(marketId),endTs,blockhash:bh.blockhash});
      const reviewedAtMs=Date.now();
      const addresses=[market,vault,traderCash,authority].map(address);
      const pre=await rpc.getMultipleAccountsInfoAndContext([market,vault,traderCash,authority],
        {commitment:COMMITMENT,minContextSlot:bhContext.slot});
      const [oldMarket,oldVault,oldCash,oldPayer]=pre.value;
      check(!oldMarket&&!oldVault&&oldPayer?.owner.equals(PublicKey.default)&&!oldPayer.executable&&
        oldPayer.data.length===0&&Number.isSafeInteger(oldPayer.lamports),'unexpected provision account state');
      const verifyToken=(raw,mint,owner)=>{
        const token=AccountLayout.decode(raw);
        check(raw.length===AccountLayout.span&&token.mint.equals(mint)&&token.owner.equals(owner)&&token.state===1,'invalid provision token account');
        return token.amount;
      };
      check(oldCash?.owner.equals(TOKEN_PROGRAM_ID)&&!oldCash.executable,'invalid funding account');
      const cashBefore=verifyToken(oldCash.data,cash,authority);
      const [fee,sim]=await Promise.all([
        rpc.getFeeForMessage(message,COMMITMENT),
        rpc.simulateTransaction(new VersionedTransaction(message),{commitment:COMMITMENT,
          minContextSlot:pre.context.slot,sigVerify:false,replaceRecentBlockhash:false,accounts:{encoding:'base64',addresses}}),
      ]);
      check(sim.context.slot===pre.context.slot&&fee.context.slot>=bhContext.slot&&
        Number.isSafeInteger(fee.value)&&fee.value>0&&!sim.value.err,'provision review needs an unchanged finalized bank and successful simulation');
      const [postMarket,postVault,postCash,postPayer]=sim.value.accounts??[];
      function bytes(account,owner) {
        check(account?.owner===owner&&!account.executable&&account.data?.[1]==='base64','invalid simulated provision account');
        return Buffer.from(account.data[0],'base64');
      }
      const m=coder.decode('market',bytes(postMarket,PM_PROGRAM));
      const from=Number(m.startTs.toString());
      check(Number.isSafeInteger(from)&&from>=observed&&from-observed<60&&m.endTs.toString()===String(endTs)&&
        !m.resolved&&m.winningSide===0&&!m.lZero.isZero()&&m.authority.equals(authority)&&
        m.marketId.toString()===String(marketId)&&m.vault.equals(vault)&&m.yesMint.equals(yes)&&m.noMint.equals(no)&&
        m.collateralMint.equals(cash)&&m.group.equals(PublicKey.default),'invalid provision market state');
      const tokenProgram=address(TOKEN_PROGRAM_ID);
      const vaultAfter=verifyToken(bytes(postVault,tokenProgram),cash,market);
      const debit=cashBefore-verifyToken(bytes(postCash,tokenProgram),cash,authority);
      check(vaultAfter===seed&&debit===seed,'unexpected provision collateral movement');
      const payerData=bytes(postPayer,address(PublicKey.default));
      const solDebit=oldPayer.lamports-postPayer.lamports;
      check(payerData.length===0&&Number.isSafeInteger(solDebit)&&solDebit>=fee.value,'unexpected simulated payer debit');
      const review={kind:provision.KIND,cluster:'devnet',genesis:DEVNET_GENESIS,
        testTerms:provision.TERMS,
        payer:WALLET,authority:WALLET,program:PM_PROGRAM,collateralMint:M_USDC,marketId:String(marketId),
        market:address(market),sourceCash:address(traderCash),vault:address(vault),yesMint:address(yes),noMint:address(no),
        simulatedStartTs:from,endTs,cashDebitRaw:String(debit),vaultAfterRaw:String(vaultAfter),
        feeLamports:fee.value,simulatedRentLamports:solDebit-fee.value,simulatedTotalLamports:solDebit,
        simulationSlot:sim.context.slot,unitsConsumed:sim.value.unitsConsumed,lastValidBlockHeight:bh.lastValidBlockHeight,
        blockhash:bh.blockhash,reviewedAtMs,reviewExpiresAtMs:reviewedAtMs+provision.REVIEW_MAX_MS,
        messageSha256:provision.digest(message.serialize()),signed:false,persisted:false,listed:false};
      const reviewHash=provision.digest(JSON.stringify(review));
      const artifact={...review,reviewHash,messageBase64:Buffer.from(message.serialize()).toString('base64')};
      // This only checks internal consistency. An operator must independently approve
      // the digest before any future sign-only flow; the producer cannot approve it.
      await provision.parseTestProvisionReview(artifact,reviewHash);
      console.log(JSON.stringify(artifact,null,2));
      return;
    }
    const swap=(direction,amountIn,minOutput)=>client.ix.swap({signer:authority,market,direction,
      amountIn,minOutput,creatorAuthority:authority,collateralMint:cash});
    const buy=await swap('usdcToYes',premium,minYes);
    const accounts=[traderCash,traderYes,traderNo,vault,daoCash];
    const expected=[[cash,authority],[yes,authority],[no,authority],[cash,market],[cash,PROTOCOL_DAO]];
    async function run(instructions){
      const message=new TransactionMessage({payerKey:authority,recentBlockhash:bh.blockhash,instructions}).compileToLegacyMessage();
      const tx=new VersionedTransaction(message);
      const {context,value}=await rpc.simulateTransaction(tx,{sigVerify:false,replaceRecentBlockhash:false,
        commitment:COMMITMENT,minContextSlot:bhContext.slot,accounts:{encoding:'base64',addresses:accounts.map(address)}});
      check(context.slot>=bhContext.slot&&!value.err,'smoke simulation failed: '+JSON.stringify(value.err));
      check(value.accounts?.length===accounts.length,'missing smoke account data');
      const amounts=value.accounts.map((account,i)=>{
        check(account?.owner===address(TOKEN_PROGRAM_ID)&&!account.executable&&account.data?.[1]==='base64','invalid token account');
        const b=Buffer.from(account.data[0],'base64');
        check(b.length===AccountLayout.span,'invalid token layout');
        const t=AccountLayout.decode(b),[mint,owner]=expected[i];
        check(t.mint.equals(mint)&&t.owner.equals(owner)&&t.state===1,'unexpected token account identity');
        return t.amount;
      });
      return {slot:context.slot,units:value.unitsConsumed,amounts};
    }
    const before=await run(setup);
    const entry=await run([...setup,buy]);
    const received=entry.amounts[1];
    check(before.amounts[1]===0n&&before.amounts[2]===0n&&before.amounts[3]===seed&&
      received>=minYes&&entry.amounts[2]===0n&&before.amounts[0]-entry.amounts[0]===990_000n&&entry.amounts[3]-before.amounts[3]===980_000n&&
      entry.amounts[4]-before.amounts[4]===10_000n,'invalid buy deltas');
    const sell=await swap('yesToUsdc',received,minCash);
    const exit=await run([...setup,buy,sell]);
    const proceeds=exit.amounts[0]-entry.amounts[0];
    check(exit.amounts[1]===0n&&exit.amounts[2]===0n&&proceeds>=minCash&&
      entry.amounts[3]-exit.amounts[3]===proceeds+exit.amounts[4]-entry.amounts[4],'invalid sell deltas');
    console.log(JSON.stringify({kind:'unsigned-devnet-test-only-roundtrip',genesis:DEVNET_GENESIS,
      market:address(market),owner:WALLET,terms:'fixed NO if resolved; no SOL settlement',sameCreatorAndTrader:true,
      seedRaw:String(seed),entry:{slot:entry.slot,inputRaw:String(premium),netSpentRaw:String(before.amounts[0]-entry.amounts[0]),yesReceivedRaw:String(received),units:entry.units},
      exit:{slot:exit.slot,soldYesRaw:String(received),netCashRaw:String(proceeds),remainingYesRaw:'0',units:exit.units},
      persisted:false,listed:false},null,2));
    return;
  }
  if (process.argv[2] === '--ladder') {
    const expiries=ladderExpiries(observed);
    const windows=await Promise.all(expiries.map(expiry=>simulate(expiry,true,10_000_000n)));
    check(windows[1].endTs-windows[0].endTs===WINDOW_SECONDS &&
      Math.max(...windows.map(w=>w.startTs))<windows[0].endTs,'ladder does not overlap');
    console.log(JSON.stringify({kind:'unsigned-devnet-ladder-create-and-seed',genesis:DEVNET_GENESIS,
      clockSlot:context.slot,clockTs:observed,windows,seedSimulated:true,persisted:false,listed:false},null,2));
    return;
  }
  const absoluteExpiry = await simulate(endTs,true);
  const shortExpiry = await simulate(observed+250,false);
  console.log(JSON.stringify({kind:'unsigned-factory-simulation',genesis:DEVNET_GENESIS,program:PM_PROGRAM,
    programData:address(pd),clockSlot:context.slot,clockTs:observed,absoluteExpiry,shortExpiry,
    resolver:'manual-authority; no oracle evidence supplied on chain'},null,2));
}
main().catch(e=>{ console.error(e.message); process.exitCode=1; });
