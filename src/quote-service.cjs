'use strict';
const http=require('node:http');
const {evaluate,quoteTiming,timingIsFresh,beforeEntryCutoff}=require('./lab.cjs');
const {pmCache}=require('./pm-cache.cjs');
// Trusted configuration only; requests cannot replace catalog terms or inputs.
function quoteService(settings, venue, {wall=Date.now,mono=()=>performance.now(), positionStatusHandler}={}) {
  settings=structuredClone(settings);
  const c=settings.approvedMarket;
  if(!c?.address||!c.authority||!c.name||!Number.isSafeInteger(c.tradeEndTs)) throw Error('reviewed catalog entry required');
  const pool=pmCache(venue,c,settings.maxPmAgeMs,mono);
  let tape=null,memo=null,bookAt,bookSourceAge,epoch=0,floorSlot=-1,floorIndex=-1;
  function reset(){tape=memo=null;return ++epoch;}
  function book(token, input){
    if(token!==epoch)return false;
    const b=input?.book,m=input?.market, index=b?.slotIndex??0;
    const now=wall();
    tape=memo=null;
    if(!b||m?.symbol!==settings.symbol||b.symbol!==settings.symbol||
      !Number.isSafeInteger(b.slot)||b.slot<0||!Number.isSafeInteger(index)||index<0||
      b.slot<floorSlot||(b.slot===floorSlot&&index<=floorIndex)||
      !Number.isSafeInteger(b.venueTimeMs)||b.venueTimeMs>now||
      !Array.isArray(b.bids)||!Array.isArray(b.asks)||!b.bids.length||!b.asks.length||
      !(b.bids[0][0]<b.asks[0][0]))return false;
    for(const [levels,sign] of [[b.bids,-1],[b.asks,1]]) {
      if(!levels.every(([p,q],i)=>Number.isFinite(p)&&p>0&&Number.isFinite(q)&&q>0&&(!i||sign*(p-levels[i-1][0])>0)))return false;
    }
    bookAt=mono();bookSourceAge=now-b.venueTimeMs;
    floorSlot=b.slot;floorIndex=index;tape=structuredClone(input);return true;
  }
  // At most one preview per accepted book/pool and Unix second. Accrual changes
  // with time, while freshness can change inside a second: always recheck it.
  function refuse(status){memo=null;return {status};}
  function quote(){
    if(!tape)return refuse('book-unavailable');
    const pm=pool.read(c);if(!pm)return refuse('pool-unavailable');
    const now=wall(), elapsed=mono()-bookAt;
    const timing=quoteTiming(tape,pm,now);
    if(!(elapsed>=0 && bookSourceAge+elapsed<=settings.maxBookAgeMs)||
      timing.bookAgeMs<0||!timingIsFresh(timing,settings))return refuse('stale-data');
    const second=Math.floor(now/1000);
    if(!pm.open||!beforeEntryCutoff(pm,settings,now))
      return refuse('no-qualifying-hedge');
    if(memo?.pm===pm&&memo.second===second)return memo.result;
    const r=evaluate({tape,pm,settings,clockMs:now,previewOnly:true});
    const pick=r.rows.find(x=>x.selectable);
    const result=Object.freeze(pick ? {status:'preview',executable:false,bookSlot:tape.book.slot,
      poolSlot:pm.meta.slot,perp:Object.freeze(pick.perp),hedge:Object.freeze(pick.pmBuy),
      modeledCoverage:pick.coverageAtMin} : {status:'no-qualifying-hedge'});
    memo={pm,second,result};
    return result;
  }
  const server=http.createServer((req,res)=>{
    const send=(code,v)=>{res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(v));};
    if(positionStatusHandler && (req.url === '/v1/positions' || req.url.startsWith('/v1/positions?') || req.url.startsWith('/v1/positions/'))) return void positionStatusHandler(req,res);
    if(req.url!=='/quote'||req.method!=='GET')return send(404,{status:'not-found'});
    try{const r=quote();send(r.status==='preview'?200:503,r);}catch{return send(503,{status:'invalid-market-data'});}
  });
  return {server,refresh:()=>pool.refresh().then(ok=>{memo=null;return ok;}),reset,book,quote};
}
module.exports={quoteService};
