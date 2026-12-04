'use strict';
// This is a private, independently pinned catalog of reviewed terms, not an
// inventory importer. Chain freshness and executable pricing are checked only
// by the existing per-pool quote/review adapter.
const {createHash}=require('node:crypto');
const {WINDOW_SECONDS}=require('./factory-window.cjs');
const {DEVNET_GENESIS}=require('./venues.cjs');
const {validateDevnetMarketTerms,DEVNET_REVIEW_CUTOFF_MS,quoteDevnetBuy,prepareDevnetBuy,ReviewRefused}=require('./devnet-review.cjs');
const LIMIT=16, WINDOW_MS=WINDOW_SECONDS*1000;
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const check=(condition,reason)=>{if(!condition) throw new ReviewRefused(reason);};

function openCatalog(bytes,pinnedHash) {
  check(Buffer.isBuffer(bytes)&&bytes.length<=32_768&&typeof pinnedHash==='string'&&
    /^[0-9a-f]{64}$/.test(pinnedHash)&&digest(bytes)===pinnedHash,'rolling-catalog-unpinned');
  let file;
  try {file=JSON.parse(bytes.toString('utf8'));} catch {throw new ReviewRefused('invalid-rolling-catalog');}
  check(file?.schema==='devnet-quarter-catalog-v1'&&file.genesis===DEVNET_GENESIS&&
    Array.isArray(file.markets)&&file.markets.length<=LIMIT,'invalid-rolling-catalog');
  const byStart=new Map(), byMarket=new Map();
  for(const entry of file.markets) {
    const {terms,termsHash}=validateDevnetMarketTerms(entry);
    check(!byStart.has(terms.startTs)&&!byMarket.has(terms.market),'ambiguous-rolling-catalog');
    const row={terms,termsHash};
    byStart.set(terms.startTs,row); byMarket.set(terms.market,row);
  }
  return {byStart,byMarket};
}
function activeQuarter(c,nowMs) {
  check(Number.isSafeInteger(nowMs)&&nowMs>=0&&nowMs<=Number.MAX_SAFE_INTEGER-2*WINDOW_MS,'invalid-routing-clock');
  const startTs=Math.floor(nowMs/WINDOW_MS)*WINDOW_SECONDS, endTs=startTs+WINDOW_SECONDS;
  const row=c.byStart.get(startTs);
  const next=c.byStart.get(endTs);
  return {startTs,endTs,quoteCutoffMs:endTs*1000-DEVNET_REVIEW_CUTOFF_MS,
    row,next,windowState:!row?'missing-reviewed-window':
      nowMs>=endTs*1000-DEVNET_REVIEW_CUTOFF_MS?'cutoff':'candidate'};
}
function rollingCoverage(bytes,pinnedHash,nowMs=Date.now()) {
  const {startTs,endTs,quoteCutoffMs,row,next,windowState}=activeQuarter(openCatalog(bytes,pinnedHash),nowMs);
  return {status:windowState,cluster:'devnet',startTs,endTs,quoteCutoffMs,market:row?.terms.market??null,
    nextMarket:next?.terms.market??null,nextStartTs:endTs,liveStateChecked:false};
}
async function quoteRollingBuy(rpc,bytes,pinnedHash,input,clock=Date.now) {
  const {row,windowState}=activeQuarter(openCatalog(bytes,pinnedHash),clock());
  check(windowState==='candidate','no-reviewed-current-route');
  const quote=await quoteDevnetBuy(rpc,row.terms,input,clock);
  return {...quote,rollingCatalogSha256:pinnedHash};
}
async function prepareRollingBuy(rpc,bytes,pinnedHash,quote,clock=Date.now) {
  const c=openCatalog(bytes,pinnedHash);
  check(quote?.rollingCatalogSha256===pinnedHash,'rolling-quote-catalog-mismatch');
  const row=c.byMarket.get(quote.market);
  check(row&&row.termsHash===quote.termsHash,'quote-market-mismatch');
  return prepareDevnetBuy(rpc,row.terms,quote,clock);
}

module.exports={rollingCoverage,quoteRollingBuy,prepareRollingBuy};
