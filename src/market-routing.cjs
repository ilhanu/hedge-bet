'use strict';
const {WINDOW_SECONDS}=require('./factory-window.cjs');
const time=n=>Number.isSafeInteger(n)&&n>=0;
function ladderExpiries(now,{count=2,lead=900}={}) {
  if(!time(now)||!time(lead)||lead<301||!Number.isInteger(count)||count<1||count>3||
      now>Number.MAX_SAFE_INTEGER-lead-count*WINDOW_SECONDS) throw new RangeError('invalid ladder bounds');
  const first=Math.ceil((now+lead)/WINDOW_SECONDS)*WINDOW_SECONDS;
  return Array.from({length:count},(_,i)=>first+i*WINDOW_SECONDS);
}
// Only consume a previously authenticated catalog combined with fresh executable-depth checks.
// Synthetic probe accounts can exercise timing, but must never enter the live catalog.
function routeMarket(rows,now,{minSeconds=0,maxSeconds=1800,bufferSeconds=90}={}) {
  if(![now,minSeconds,maxSeconds,bufferSeconds].every(time)||!bufferSeconds||minSeconds>maxSeconds)
    throw new RangeError('invalid routing bounds');
  const eligible=row=>row?.state==='ready'&&row.reviewed===true&&row.fresh===true&&row.executable===true&&
    typeof row.market==='string'&&row.market.length>0&&time(row.startTs)&&time(row.endTs)&&row.startTs<=now&&
    row.endTs%WINDOW_SECONDS===0&&row.endTs-now>bufferSeconds&&
    row.endTs-now>=minSeconds&&row.endTs-now<=maxSeconds;
  const row=rows.filter(eligible).sort((a,b)=>a.endTs-b.endTs||
    (a.market<b.market?-1:a.market>b.market?1:0))[0];
  return row?{market:row.market,endTs:row.endTs,secondsRemaining:row.endTs-now,quoteCutoffTs:row.endTs-bufferSeconds}:null;
}
module.exports={ladderExpiries,routeMarket};
