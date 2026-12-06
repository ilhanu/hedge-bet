'use strict';
// Strictly unsigned, single pm-AMM swap. No wallet access, send RPC or caller-supplied instructions.
const { createHash } = require('node:crypto');
const { BorshAccountsCoder, convertIdlToCamelCase } = require('@anchor-lang/core');
const { PmAmmClient, PROTOCOL_DAO, decodeName, deriveMarketPda, deriveMarketVault, deriveYesMint,
  deriveNoMint } = require('@pm-amm/sdk');
const { PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, ComputeBudgetProgram, TransactionMessage,
  VersionedTransaction } = require('@solana/web3.js');
const { TOKEN_PROGRAM_ID, ACCOUNT_SIZE, getAssociatedTokenAddressSync, unpackAccount, unpackMint,
  createAssociatedTokenAccountIdempotentInstruction } = require('@solana/spl-token');
const { quoteSwap } = require('./vendor/pm-amm-helpers.mts');
const { DEVNET_GENESIS, PM_PROGRAM, M_USDC } = require('./venues.cjs');
const { RULE, SOL_USD } = require('./settlement.cjs');
const { exactQuarterWindow } = require('./factory-window.cjs');

const asKey = x => new PublicKey(x);
const key = k => k.toBase58();
const PROGRAM = asKey(PM_PROGRAM), CASH = asKey(M_USDC);
const LOADER = asKey('BPFLoaderUpgradeab1e11111111111111111111111');
const WALLET = '7ZBj3RYFBpZkM1yL68ym1MbhqH9Nv2jnFzKaBDPrbVsB';
const SYSVAR = asKey('Sysvar1111111111111111111111111111111111111');
const COMMITMENT = 'confirmed', QUOTE_MS = 30_000, CUTOFF_BUFFER_MS = 30_000, REVIEW_MS = 20_000;
const CU_CAP = 1_000_000, FEE_CAP = 10_000, RENT_CAP = 5_000_000, PREMIUM_CAP = 1_000_000;
const coder = new BorshAccountsCoder(convertIdlToCamelCase(require('@pm-amm/sdk/idl/pm_amm.json')));
const hash = data => createHash('sha256').update(data).digest('hex');
const pos = x => Number.isSafeInteger(x) && x > 0;
const uint = x => Number.isSafeInteger(x) && x >= 0;
const isHash = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const fmt = x => { const s = String(x).padStart(7,'0'); return s.slice(0,-6)+'.'+s.slice(-6); };
class ReviewRefused extends Error {
  constructor(code) { super(code); this.code = code; }
}
function requireThat(ok, code) { if (!ok) throw new ReviewRefused(code); }
function pubkey(x) {
  try { return typeof x === 'string' && key(asKey(x)) === x && x !== key(PublicKey.default); }
  catch { return false; }
}
function catalog(c, wallet = WALLET) {
  requireThat(c?.schema === 1 && c.cluster === 'devnet' && c.genesis === DEVNET_GENESIS &&
    c.collateralMint === M_USDC && pubkey(c.market) && pubkey(c.authority) && c.authority !== wallet &&
    c.authority !== key(PROTOCOL_DAO) && typeof c.name === 'string' && c.name.trim().length > 0 &&
    !/[\p{Cc}\p{Cf}]/u.test(c.name) && Buffer.byteLength(c.name) <= 64 &&
    isHash(c.termsEvidenceSha256) && c.rule === RULE && c.feed === SOL_USD &&
    typeof c.strikeMicro === 'string' && /^[1-9][0-9]{0,19}$/.test(c.strikeMicro) &&
    exactQuarterWindow(c.startTs,c.endTs) && c.endTs < Number.MAX_SAFE_INTEGER / 1000,
  'unreviewed-market');
  const {schema,cluster,genesis,collateralMint,market,authority,name,rule,feed,strikeMicro,startTs,endTs,termsEvidenceSha256} = c;
  const terms = {schema,cluster,genesis,collateralMint,market,authority,name,rule,feed,strikeMicro,startTs,endTs,termsEvidenceSha256};
  return {terms, termsHash:hash(JSON.stringify(terms))};
}
// Only the separate private provisioning worker supplies this scope. It is
// deliberately incompatible with the reviewed SOL catalog and signing parser.
function testCatalog(c) {
  const {NAME, TERMS}=require('./devnet-test-provision.cjs');
  requireThat(c?.testOnly === true && c.listed === false && c.cluster === 'devnet' &&
    c.genesis === DEVNET_GENESIS && c.collateralMint === M_USDC && c.authority === WALLET &&
    c.name === NAME && c.testTerms === TERMS && pubkey(c.market) &&
    typeof c.provisionSignature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(c.provisionSignature) &&
    isHash(c.provisionApprovalHash) && pos(c.provisionSlot) && pos(c.startTs) &&
    pos(c.endTs) && c.endTs < Number.MAX_SAFE_INTEGER / 1000 && c.endTs % 900 === 0 &&
    c.endTs-c.startTs >= 300 && c.endTs-c.startTs <= 1800,'unverified-test-provision');
  const {testOnly,listed,cluster,genesis,collateralMint,market,authority,name,testTerms,
    provisionSignature,provisionApprovalHash,provisionSlot,startTs,endTs}=c;
  const terms={testOnly,listed,cluster,genesis,collateralMint,market,authority,name,testTerms,
    provisionSignature,provisionApprovalHash,provisionSlot,startTs,endTs};
  return {terms,termsHash:hash(JSON.stringify(terms))};
}
function intended(i) {
  requireThat(i?.wallet === WALLET, 'wallet-mismatch');
  requireThat(i.side === 'yes' && pos(i.premiumRaw) && i.premiumRaw <= PREMIUM_CAP && pos(i.minOutputRaw),
    'invalid-amount-or-side');
  return {wallet:WALLET,side:'yes',premiumRaw:i.premiumRaw,minOutputRaw:i.minOutputRaw};
}
const ata = (mint, owner) => getAssociatedTokenAddressSync(mint, owner, true);
function scope(terms, payer = WALLET) {
  const market = asKey(terms.market), creator = asKey(terms.authority), wallet = asKey(payer);
  const yesMint = deriveYesMint(PROGRAM,market), noMint = deriveNoMint(PROGRAM,market);
  return {market,creator,wallet,yesMint,noMint,vault:deriveMarketVault(PROGRAM,market),
    cash:ata(CASH,wallet),yes:ata(yesMint,wallet),no:ata(noMint,wallet),
    daoCash:ata(CASH,PROTOCOL_DAO),creatorCash:ata(CASH,creator)};
}
function token(address, a, mint, owner, absent = false) {
  if (!a && absent) return 0n;
  try {
    if (a?.executable || a?.data?.length !== ACCOUNT_SIZE) throw Error();
    const t = unpackAccount(address,a,TOKEN_PROGRAM_ID);
    if (!t.mint.equals(mint) || !t.owner.equals(owner) || !t.isInitialized || t.isFrozen || t.isNative ||
        t.delegate || t.closeAuthority) throw Error();
    return t.amount;
  } catch { throw new ReviewRefused('token-account-mismatch'); }
}
function mint(address,a,authority) {
  try {
    if (a?.executable || a?.data?.length !== 82) throw Error();
    const m = unpackMint(address,a,TOKEN_PROGRAM_ID);
    if (!m.isInitialized || m.decimals !== 6 || (authority && !m.mintAuthority?.equals(authority))) throw Error();
  } catch { throw new ReviewRefused('mint-mismatch'); }
}
// A test provision records the finalized tx blockTime, but the program stamps
// Market.start_ts from the Clock sysvar while executing; on devnet they were
// observed 1s apart. The market stays pinned by PDA, authority, name, mints and
// endTs. Reviewed SOL catalog terms still require the exact on-chain value.
const TEST_START_TOLERANCE_S = 5;
function startMatches(onChain, terms) {
  if (!terms.testOnly) return onChain.toString() === String(terms.startTs);
  const drift = Number(onChain.toString()) - terms.startTs;
  return Number.isSafeInteger(drift) && Math.abs(drift) <= TEST_START_TOLERANCE_S;
}
function confirmedSlot(context, floor = 0) {
  requireThat(uint(context?.slot) && context.slot >= floor,'regressed-rpc-slot');
  return context.slot;
}
function liveClock(terms, now) {
  requireThat(uint(now) && now >= terms.startTs*1000 && now < terms.endTs*1000-CUTOFF_BUFFER_MS,
    'market-outside-review-window');
}
async function snapshot(rpc, terms, s, floor, clock) {
  const began = clock();
  liveClock(terms,began);
  requireThat(await rpc.getGenesisHash() === DEVNET_GENESIS,'wrong-cluster');
  const req = [PROGRAM,s.market,CASH,s.yesMint,s.noMint,s.vault,s.wallet,s.cash,s.yes,s.no,s.daoCash,s.creatorCash,SYSVAR_CLOCK_PUBKEY];
  const {context,value} = await rpc.getMultipleAccountsInfoAndContext(req,{commitment:COMMITMENT,minContextSlot:floor});
  const slot = confirmedSlot(context,floor), now = clock();
  liveClock(terms,now);
  requireThat(now >= began && now-began < QUOTE_MS,'stale-snapshot');
  requireThat(Array.isArray(value) && value.length === req.length,'invalid-rpc-snapshot');
  const [program,ma,cm,ym,nm,vault,wallet,cash,yes,no,dao,creator,chainClock] = value;
  requireThat(program?.executable === true && program.owner.equals(LOADER),'program-unavailable');
  requireThat(chainClock?.owner?.equals(SYSVAR) && chainClock.data.length === 40,'invalid-chain-clock');
  const chainTs = Number(chainClock.data.readBigInt64LE(32));
  requireThat(pos(chainTs) && Math.abs(chainTs - Math.floor(now/1000)) <= 10,'stale-chain-clock');
  liveClock(terms,chainTs*1000);
  requireThat(ma && !ma.executable && ma.owner.equals(PROGRAM) && ma.data.length === 443,'market-account-mismatch');
  let m;
  try { m=coder.decode('market',ma.data); }
  catch { throw new ReviewRefused('market-account-mismatch'); }
  requireThat(deriveMarketPda(PROGRAM,BigInt(m.marketId.toString())).equals(s.market) && m.group.equals(PublicKey.default) &&
    m.collateralMint.equals(CASH) && m.authority.equals(s.creator) && m.vault.equals(s.vault) &&
    m.yesMint.equals(s.yesMint) && m.noMint.equals(s.noMint) && decodeName(m.name) === terms.name &&
    startMatches(m.startTs,terms) && m.endTs.toString() === String(terms.endTs),'market-account-mismatch');
  requireThat(!m.resolved && m.winningSide === 0 && !m.lZero.isZero() && !m.reserveYes.isZero() &&
    !m.reserveNo.isZero() && BigInt(m.lastAccrualTs.toString()) <= BigInt(chainTs),'market-not-open');
  mint(CASH,cm); mint(s.yesMint,ym,s.market); mint(s.noMint,nm,s.market);
  const vaultRaw=token(s.vault,vault,CASH,s.market), daoRaw=token(s.daoCash,dao,CASH,PROTOCOL_DAO);
  requireThat(vaultRaw>0n,'market-not-open');
  const creatorRaw=token(s.creatorCash,creator,CASH,s.creator);
  const cashRaw=token(s.cash,cash,CASH,s.wallet,true);
  requireThat(!terms.testOnly || (s.creatorCash.equals(s.cash) && creatorRaw===cashRaw),'token-account-mismatch');
  return {began,slot,chainTs,m,cash,yes,no,vaultRaw,daoRaw,cashRaw,
    yesRaw:token(s.yes,yes,s.yesMint,s.wallet,true),
    noRaw:token(s.no,no,s.noMint,s.wallet,true),
    lamports:wallet && !wallet.executable && wallet.owner.equals(SystemProgram.programId) &&
      wallet.data.length === 0 && uint(wallet.lamports) ? wallet.lamports : 0};
}
function estimate(snap, intent) {
  const q = quoteSwap(snap.m,'usdcToYes',intent.premiumRaw,snap.chainTs);
  requireThat(pos(q.out) && q.out >= intent.minOutputRaw && uint(q.fee),'min-output-unavailable');
  return {expectedYesRaw:q.out, indicativeSwapFeeRaw:q.fee};
}
async function quoteDevnetBuy(rpc, c, input, clock=Date.now) {
  const {terms,termsHash}=catalog(c), intent=intended(input);
  const snap = await snapshot(rpc,terms,scope(terms),0,clock);
  return {status:'component-quote',cluster:'devnet',...intent,termsHash,market:terms.market,
    sourceSlot:snap.slot,sourceChainTs:snap.chainTs,snapshotStartedMs:snap.began,
    expiresAtMs:Math.min(snap.began+QUOTE_MS,terms.endTs*1000-CUTOFF_BUFFER_MS),...estimate(snap,intent)};
}
function intendedSell(i) {
  requireThat(i?.wallet === WALLET, 'wallet-mismatch');
  requireThat(i.action === 'sell' && i.side === 'yes' && pos(i.sellYesRaw) && pos(i.minCashRaw),
    'invalid-amount-or-side');
  return {wallet:WALLET,action:'sell',side:'yes',sellYesRaw:i.sellYesRaw,minCashRaw:i.minCashRaw};
}
function estimateSell(snap,intent) {
  requireThat(snap.cash && snap.yes && snap.no,'missing-sell-account');
  requireThat(snap.yesRaw>=BigInt(intent.sellYesRaw),'insufficient-yes');
  const q=quoteSwap(snap.m,'yesToUsdc',intent.sellYesRaw,snap.chainTs);
  requireThat(pos(q.out) && q.out>=intent.minCashRaw && uint(q.fee),'min-output-unavailable');
  return {expectedCashRaw:q.out,indicativeSwapFeeRaw:q.fee};
}
async function quoteDevnetSell(rpc,c,input,clock=Date.now) {
  const {terms,termsHash}=catalog(c), intent=intendedSell(input);
  const snap=await snapshot(rpc,terms,scope(terms),0,clock);
  return {status:'component-quote',cluster:'devnet',...intent,termsHash,market:terms.market,
    sourceSlot:snap.slot,sourceChainTs:snap.chainTs,snapshotStartedMs:snap.began,
    expiresAtMs:Math.min(snap.began+QUOTE_MS,terms.endTs*1000-CUTOFF_BUFFER_MS),...estimateSell(snap,intent)};
}
function postAccount(a) {
  requireThat(Array.isArray(a?.data) && a.data[1] === 'base64' && typeof a.data[0] === 'string' &&
    a.data[0].length === 220 && pubkey(a.owner),'simulation-deltas-mismatch');
  return {...a,owner:asKey(a.owner),data:Buffer.from(a.data[0],'base64')};
}
async function buildSwapMessage(rpc,s,direction,amountIn,minOutput,pending,blockhash) {
  const setup=pending.map(([m,a])=>createAssociatedTokenAccountIdempotentInstruction(s.wallet,a,s.wallet,m));
  const swap=await PmAmmClient.readOnly(rpc,PROGRAM,CASH).ix.swap({
    signer:s.wallet,market:s.market,direction,amountIn,minOutput,
    creatorAuthority:s.creator,collateralMint:CASH});
  const expected=[s.wallet,s.market,CASH,s.yesMint,s.noMint,s.vault,s.cash,s.yes,s.no,s.daoCash,s.creator.equals(s.wallet)?PROGRAM:s.creatorCash,TOKEN_PROGRAM_ID];
  requireThat(swap.programId.equals(PROGRAM) && swap.keys.length === expected.length &&
    (!s.creator.equals(s.wallet) || swap.keys[10].isWritable===false) &&
    swap.keys.every((k,i)=>k.pubkey.equals(expected[i]) && k.isSigner === (i===0)),'instruction-mismatch');
  return new TransactionMessage({payerKey:s.wallet,recentBlockhash:blockhash,instructions:[
    ComputeBudgetProgram.setComputeUnitLimit({units:CU_CAP}),...setup,swap]}).compileToLegacyMessage();
}
const buildBuyMessage=(rpc,s,intent,pending,blockhash)=>
  buildSwapMessage(rpc,s,'usdcToYes',intent.premiumRaw,intent.minOutputRaw,pending,blockhash);
// Independently reconstruct the reviewed semantics from the pinned SDK and
// market-derived addresses. The SDK's fully specified builder does no RPC.
async function rebuildDevnetBuyReview(r, expectedWallet) {
  requireThat(pubkey(expectedWallet) && r.feePayer === expectedWallet,'wallet-mismatch');
  const {terms,termsHash}=catalog(r.terms,expectedWallet), s=scope(terms,expectedWallet);
  const fields={sourceCash:s.cash,destinationYes:s.yes,noAccount:s.no,marketVault:s.vault,
    protocolFeeAccount:s.daoCash,creatorFeeAccount:s.creatorCash,outcomeMint:s.yesMint};
  requireThat(r.termsHash===termsHash && Object.entries(fields).every(([f,pk])=>r[f]===key(pk)) &&
    pos(r.premiumRaw) && r.premiumRaw<=PREMIUM_CAP && pos(r.minYesRaw) &&
    pos(r.feeLamports) && r.feeLamports<=FEE_CAP && uint(r.maxAtaRentLamports) && r.maxAtaRentLamports<=RENT_CAP &&
    pubkey(r.blockhash) && Array.isArray(r.createOutcomeAccounts),'review-mismatch');
  const pending=[[s.yesMint,s.yes],[s.noMint,s.no]].filter(([,a])=>r.createOutcomeAccounts.includes(key(a)));
  requireThat(pending.length===r.createOutcomeAccounts.length && pending.every(([,a],i)=>key(a)===r.createOutcomeAccounts[i]) &&
    (r.maxAtaRentLamports>0)===(pending.length>0),'review-mismatch');
  const message=await buildBuyMessage({},s,{premiumRaw:r.premiumRaw,minOutputRaw:r.minYesRaw},pending,r.blockhash);
  return {message,scope:s};
}
// Reconstruct the one pinned instruction from an exact review. Does not
// simulate or approve an exit. Requires existing canonical SPL accounts.
async function rebuildDevnetExitReview(r, expectedWallet, action) {
  requireThat(r.action===action && pubkey(expectedWallet) && r.feePayer===expectedWallet,'review-mismatch');
  const {terms,termsHash}=catalog(r.terms,expectedWallet), s=scope(terms,expectedWallet);
  const fields={cashAccount:s.cash,yesAccount:s.yes,noAccount:s.no,marketVault:s.vault};
  const common={signer:s.wallet,market:s.market,collateralMint:CASH};
  const client=PmAmmClient.readOnly({},PROGRAM,CASH);
  requireThat(r.termsHash===termsHash && Object.entries(fields).every(([f,pk])=>r[f]===key(pk)) &&
    pos(r.feeLamports) && r.feeLamports<=FEE_CAP && pubkey(r.blockhash) &&
    r.maxAtaRentLamports===0 && Array.isArray(r.createOutcomeAccounts) && r.createOutcomeAccounts.length===0,'review-mismatch');
  let ix, expected;
  if(action==='sell') {
    requireThat(pos(r.sellYesRaw) && pos(r.minCashRaw) && r.protocolFeeAccount===key(s.daoCash) &&
      r.creatorFeeAccount===key(s.creatorCash),'review-mismatch');
    return {message:await buildSwapMessage({},s,'yesToUsdc',r.sellYesRaw,r.minCashRaw,[],r.blockhash),scope:s};
  } else {
    requireThat(action==='claim' && ['yes','no'].includes(r.winningSide) && uint(r.expectedYesRaw) && uint(r.expectedNoRaw) &&
      pos(r.winningSide==='yes'?r.expectedYesRaw:r.expectedNoRaw) && isHash(r.resolutionEvidenceSha256) &&
      pos(r.resolutionSlot) && r.resolutionSlot<=r.simulationSlot,'review-mismatch');
    ix=await client.ix.claimWinnings({...common,amount:r.winningSide==='yes'?r.expectedYesRaw:r.expectedNoRaw});
    expected=[s.wallet,s.market,CASH,s.yesMint,s.noMint,s.vault,s.yes,s.no,s.cash,TOKEN_PROGRAM_ID];
  }
  requireThat(ix.programId.equals(PROGRAM) && ix.keys.length===expected.length &&
    ix.keys.every((k,i)=>k.pubkey.equals(expected[i]) && k.isSigner===(i===0)),'instruction-mismatch');
  const message=new TransactionMessage({payerKey:s.wallet,recentBlockhash:r.blockhash,instructions:[
    ComputeBudgetProgram.setComputeUnitLimit({units:CU_CAP}),ix]}).compileToLegacyMessage();
  return {message,scope:s};
}
// The store supplies the original finalized provision, never caller-asserted SOL terms.
async function rebuildDevnetTestSwapReview(r, provision, action) {
  const {terms,termsHash}=testCatalog(provision);
  const s=scope(terms);
  const selling=action==='sell';
  requireThat((selling ? r.action==='sell' : action==='buy' && !Object.hasOwn(r,'action')) &&
    r.feePayer===WALLET && r.termsHash===termsHash && hash(JSON.stringify(r.terms))===termsHash &&
    r.creatorFeeAccount===null && r.protocolFeeAccount===key(s.daoCash) && r.marketVault===key(s.vault) &&
    pos(r.feeLamports) && r.feeLamports<=FEE_CAP && uint(r.maxAtaRentLamports) &&
    r.maxAtaRentLamports<=RENT_CAP && pubkey(r.blockhash) && Array.isArray(r.createOutcomeAccounts) &&
    pos(r.sourceSlot) && r.sourceSlot>=terms.provisionSlot && r.simulationSlot>=r.sourceSlot &&
    r.reviewExpiresAtMs>terms.startTs*1000 && r.reviewExpiresAtMs<=terms.endTs*1000-CUTOFF_BUFFER_MS,
    'review-mismatch');
  const pending=[[s.yesMint,s.yes],[s.noMint,s.no]].filter(([,a])=>r.createOutcomeAccounts.includes(key(a)));
  requireThat(pending.length===r.createOutcomeAccounts.length && pending.every(([,a],i)=>key(a)===r.createOutcomeAccounts[i]) &&
    (r.maxAtaRentLamports>0)===(pending.length>0),'review-mismatch');
  let message;
  if(selling) {
    requireThat(!pending.length && r.cashAccount===key(s.cash) && r.yesAccount===key(s.yes) &&
      r.noAccount===key(s.no) && pos(r.sellYesRaw) && pos(r.minCashRaw),'review-mismatch');
    message=await buildSwapMessage({},s,'yesToUsdc',r.sellYesRaw,r.minCashRaw,[],r.blockhash);
  } else {
    requireThat(r.sourceCash===key(s.cash) && r.destinationYes===key(s.yes) && r.noAccount===key(s.no) &&
      r.outcomeMint===key(s.yesMint) && pos(r.premiumRaw) && r.premiumRaw<=PREMIUM_CAP && pos(r.minYesRaw),
      'review-mismatch');
    message=await buildBuyMessage({},s,{premiumRaw:r.premiumRaw,minOutputRaw:r.minYesRaw},pending,r.blockhash);
  }
  return {message,scope:s};
}
async function prepareSwap(rpc,c,quote,clock,selling,testOnly=false) {
  const {terms,termsHash}=(testOnly ? testCatalog : catalog)(c), intent=selling?intendedSell(quote):intended(quote), s=scope(terms);
  requireThat(selling || !Object.hasOwn(quote,'action'),'quote-action-mismatch');
  const started=clock();
  const maxDeadline=terms.endTs*1000-CUTOFF_BUFFER_MS;
  const fresh = () => {
    const now=clock();
    liveClock(terms,now);
    requireThat(now>=started && now<quote.expiresAtMs && now<started+REVIEW_MS,'stale-quote');
  };
  requireThat(quote.status === (testOnly ? 'test-only-component-quote' : 'component-quote') && quote.cluster === 'devnet' && quote.termsHash === termsHash &&
    quote.market === terms.market,'quote-market-mismatch');
  requireThat(uint(quote.sourceSlot) && uint(quote.snapshotStartedMs) && quote.snapshotStartedMs<=started &&
    quote.expiresAtMs === Math.min(quote.snapshotStartedMs+QUOTE_MS,maxDeadline),'stale-quote');
  fresh();
  const snap=await snapshot(rpc,terms,s,quote.sourceSlot,clock);
  fresh();
  if(testOnly) verifyTestHoldings(snap,intent,selling);
  if(!selling) requireThat(snap.cashRaw>=BigInt(intent.premiumRaw),'insufficient-musdc');
  const pricing=selling?estimateSell(snap,intent):estimate(snap,intent);
  const pending=selling?[]:[[s.yesMint,s.yes,snap.yes],[s.noMint,s.no,snap.no]].filter(row=>!row[2]);
  const rentPerAccount=pending.length ? await rpc.getMinimumBalanceForRentExemption(ACCOUNT_SIZE,COMMITMENT) : 0;
  const rent= pending.length*rentPerAccount;
  requireThat((!pending.length || pos(rentPerAccount)) && uint(rent) && rent<=RENT_CAP,'rent-unavailable');
  requireThat(snap.lamports>rent,'insufficient-sol');
  const {context:bhCtx,value:bh}=await rpc.getLatestBlockhashAndContext({commitment:COMMITMENT,minContextSlot:snap.slot});
  const bhSlot=confirmedSlot(bhCtx,snap.slot);
  requireThat(pubkey(bh?.blockhash) && pos(bh.lastValidBlockHeight),'blockhash-unavailable');
  const sellFields=selling?{action:'sell',cashAccount:key(s.cash),yesAccount:key(s.yes),noAccount:key(s.no),
    sellYesRaw:intent.sellYesRaw,sellYes:fmt(intent.sellYesRaw),minCashRaw:intent.minCashRaw,
    minCashMUsdc:fmt(intent.minCashRaw)}:null;
  const sharedFields={feePayer:WALLET,marketVault:key(s.vault),protocolFeeAccount:key(s.daoCash),
    creatorFeeAccount:testOnly?null:key(s.creatorCash),maxAtaRentLamports:rent,createOutcomeAccounts:pending.map(([,a])=>key(a)),
    blockhash:bh.blockhash,terms,termsHash};
  const message=selling?await buildSwapMessage(rpc,s,'yesToUsdc',intent.sellYesRaw,intent.minCashRaw,[],bh.blockhash)
    :await buildBuyMessage(rpc,s,intent,pending,bh.blockhash);
  const tx = new VersionedTransaction(message);
  const fee=await rpc.getFeeForMessage(message,COMMITMENT);
  const feeSlot=confirmedSlot(fee.context,bhSlot);
  requireThat(pos(fee.value) && fee.value<=FEE_CAP,'fee-unavailable');
  requireThat(snap.lamports>=fee.value+rent,'insufficient-sol');
  fresh();
  const observed=[s.cash,s.yes,s.no,...(testOnly?[s.vault,s.daoCash]:[])];
  const {context:simCtx,value:sim}=await rpc.simulateTransaction(tx,{
    sigVerify:false,replaceRecentBlockhash:false,commitment:COMMITMENT,minContextSlot:feeSlot,
    accounts:{encoding:'base64',addresses:observed.map(key)}});
  const simSlot=confirmedSlot(simCtx,feeSlot);
  requireThat(sim?.err === null && pos(sim.unitsConsumed) && sim.unitsConsumed <= CU_CAP,'simulation-refused');
  requireThat(sim.accounts?.length === observed.length,'simulation-deltas-mismatch');
  const [postCash,postYes,postNo,postVault,postDao]=sim.accounts.map(postAccount);
  const cashDelta=token(s.cash,postCash,CASH,s.wallet)-snap.cashRaw;
  const yesDelta=token(s.yes,postYes,s.yesMint,s.wallet)-snap.yesRaw;
  let testAccounting={};
  if(testOnly) {
    // The SDK marks the optional creator ATA absent for a self-trade.
    // The creator's share stays with the payer; gross input is not net debit.
    const vaultDelta=token(s.vault,postVault,CASH,s.market)-snap.vaultRaw;
    const daoDelta=token(s.daoCash,postDao,CASH,PROTOCOL_DAO)-snap.daoRaw;
    const gross=selling?0n:BigInt(intent.premiumRaw);
    const creatorFeeRetained=gross+cashDelta;
    requireThat(daoDelta>=0n && cashDelta+vaultDelta+daoDelta===0n &&
      (selling?vaultDelta<0n && daoDelta<=-vaultDelta*2n/100n
        :vaultDelta>0n && creatorFeeRetained>=0n && creatorFeeRetained+daoDelta<=gross*2n/100n),
      'simulation-deltas-mismatch');
    testAccounting={vaultDeltaRaw:String(vaultDelta),daoCreditRaw:String(daoDelta),
      ...(selling?{}:{grossDebitRaw:String(gross),creatorFeeRetainedRaw:String(creatorFeeRetained)})};
  }
  requireThat((selling?yesDelta===-BigInt(intent.sellYesRaw) && cashDelta>=BigInt(intent.minCashRaw)
    :(testOnly ? cashDelta<0n : cashDelta===-BigInt(intent.premiumRaw)) &&
      yesDelta>=BigInt(intent.minOutputRaw)) &&
    token(s.no,postNo,s.noMint,s.wallet)===snap.noRaw,'simulation-deltas-mismatch');
  const height=await rpc.getBlockHeight({commitment:COMMITMENT,minContextSlot:simSlot});
  requireThat(uint(height) && bh.lastValidBlockHeight-height>=15,'blockhash-unavailable');
  fresh();
  const bytes=Buffer.from(message.serialize());
  const buyFields=selling?null:{sourceCash:key(s.cash),destinationYes:key(s.yes),noAccount:key(s.no),outcomeMint:key(s.yesMint),
    premiumRaw:intent.premiumRaw,premiumMUsdc:fmt(intent.premiumRaw),minYesRaw:intent.minOutputRaw,minYes:fmt(intent.minOutputRaw)};
  const simulation=selling?{yesDebitRaw:String(-yesDelta),cashCreditRaw:String(cashDelta)}
    :{debitRaw:String(-cashDelta),yesCreditRaw:String(yesDelta)};
  const review = {status:testOnly?'unsigned-devnet-test-only-swap-review':'unsigned-review',approvalGranted:false,componentOnly:true,perpLeg:false,...sharedFields,
    ...(selling?sellFields:buyFields),...pricing,feeLamports:fee.value,sourceSlot:snap.slot,simulationSlot:simSlot,
    simulation:{...simulation,...testAccounting,unitsConsumed:sim.unitsConsumed},lastValidBlockHeight:bh.lastValidBlockHeight,
    reviewExpiresAtMs:Math.min(quote.expiresAtMs,started+REVIEW_MS),messageHash:hash(bytes)};
  return {...review,reviewHash:hash(JSON.stringify(review)),messageBase64:bytes.toString('base64')};
}
function verifyTestHoldings(snap,intent,selling) {
  requireThat(snap.noRaw===0n && (selling ?
    snap.yesRaw===BigInt(intent.sellYesRaw) : snap.yesRaw===0n),
  'unexpected-test-holdings');
}
async function reviewDevnetTestSwap(rpc,c,input,clock=Date.now,{minSourceSlot=c?.provisionSlot}={}) {
  const {terms,termsHash}=testCatalog(c);
  const selling=input?.action==='sell';
  requireThat(selling || input?.action==='buy','invalid-amount-or-side');
  const intent=selling?intendedSell(input):intended(input);
  requireThat(pos(minSourceSlot) && minSourceSlot>=terms.provisionSlot,'review-mismatch');
  const snap=await snapshot(rpc,terms,scope(terms),minSourceSlot,clock);
  verifyTestHoldings(snap,intent,selling);
  const quote={status:'test-only-component-quote',cluster:'devnet',...intent,termsHash,market:terms.market,
    sourceSlot:snap.slot,sourceChainTs:snap.chainTs,snapshotStartedMs:snap.began,
    expiresAtMs:Math.min(snap.began+QUOTE_MS,terms.endTs*1000-CUTOFF_BUFFER_MS)};
  return prepareSwap(rpc,terms,quote,clock,selling,true);
}
const prepareDevnetBuy=(rpc,c,q,clock=Date.now)=>prepareSwap(rpc,c,q,clock,false);
const prepareDevnetSell=(rpc,c,q,clock=Date.now)=>prepareSwap(rpc,c,q,clock,true);
module.exports={validateDevnetMarketTerms:catalog,DEVNET_REVIEW_CUTOFF_MS:CUTOFF_BUFFER_MS,quoteDevnetBuy,prepareDevnetBuy,quoteDevnetSell,prepareDevnetSell,rebuildDevnetBuyReview,rebuildDevnetExitReview,rebuildDevnetTestSwapReview,reviewDevnetTestSwap,ReviewRefused,WALLET};
