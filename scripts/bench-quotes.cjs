'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { availableParallelism, cpus } = require('node:os');
const { performance, monitorEventLoopDelay } = require('node:perf_hooks');
const { setTimeout: sleep } = require('node:timers/promises');
const { quoteService } = require('../src/quote-service.cjs');
const { replayPm } = require('../src/lab.cjs');

const qualification = process.argv[2] === '--qualify';
const rolloverSmoke = process.argv[2] === '--rollover-smoke';
const duration = qualification ? 1800 : rolloverSmoke ? 3 : Number(process.argv[2] ?? 10);
const rotateEveryMs = qualification || rolloverSmoke ? duration * 1000 / 3 : Infinity;
if (!qualification && (!Number.isInteger(duration) || duration < 1 || duration > 650)) {
  throw Error('Use --qualify or duration in seconds (1–650)');
}
const ms = n => Number(n.toFixed(3));
function percentiles(samples) {
  samples.sort((a,b) => a-b);
  return Object.fromEntries([50,95,99].map(p => ['p'+p, ms(samples[Math.ceil(samples.length*p/100)-1])]));
}

// Deterministic stress fixture using the pinned AMM math, without chain or signer access.
function fixture(windowNumber, nextPoolSlot) {
  const origin = 1_800_000_000 + windowNumber * 900;
  const cutoff = origin + 900;
  const catalog = { address:'fixture-pool-'+windowNumber, authority:'fixture-resolver',
    name:'SOL below 97', tradeEndTs:cutoff };
  const settings = { symbol:'SOL', side:'long', capitalUsd:1000, leverage:20,
    maxPremiumMicro:100_000_000, premiumsMicro:Array.from({length:64},(_,i)=>(i+1)*1_000_000),
    coverage:0.025, slippageBps:100, worstPriceBps:50, maxBookAgeMs:5000, maxPmAgeMs:5000,
    minTimeLeftSec:90, stressExitUsd:95, stressSettlementUsd:95,
    approvedMarket: catalog, event: { symbol:'SOL', rule:'below', strikeUsd:97, observationTs:cutoff, priceSource:'fixture' } };
  const fixed = n => (BigInt(n) << 48n).toString();
  let slot = 0, fail = false, offset = 0;
  const start = performance.now();
  const wall = () => origin * 1000 + 500 + Math.floor(performance.now()-start) + offset;
  const svc = quoteService(settings, { async read() {
    const poolSlot=nextPoolSlot();
    if (fail) throw Error('synthetic RPC outage');
    return replayPm({ ...catalog, observedAtMs:wall(), slot:poolSlot, startTs:origin,
      endTs:cutoff, lastAccrualTs:origin, resolved:false, winningSide:0,
      lZeroBits:fixed(42_000_000), reserveYesBits:fixed(500_000_000), reserveNoBits:fixed(500_000_000) });
  } }, {wall});
  let epoch=svc.reset();
  function book(thin=false, ageMs=0) {
    const size=thin ? 2 : 128;
    assert.ok(svc.book(epoch, { market:{symbol:'SOL', marketStatus:'active', marketPubkey:'paper',
      baseLotsDecimals:2, takerFee:0.00035}, book: {symbol:'SOL', slot:++slot, venueTimeMs:wall()-ageMs,
      asks:Array.from({length:size},(_,i)=>[100+i*0.003,thin?0.02:16]),
      bids:Array.from({length:size},(_,i)=>[99-i*0.003,thin?0.02:16])} }));
  }
  return {svc,book,reset:()=>{epoch=svc.reset();},atCutoff:()=>{offset+=cutoff*1000-wall();},
    outage:value=>{fail=value;}};
}

async function main() {
  let reads=0, windowNumber=0, active=fixture(windowNumber,()=>++reads);
  const server=createServer((req,res)=>active.svc.server.emit('request',req,res));
  await new Promise((ok,no)=>server.once('error',no).listen(0,'127.0.0.1',ok));
  const url = 'http://127.0.0.1:'+server.address().port+'/quote';
  try {
    assert.ok(await active.svc.refresh());
    const report = { startedAt:new Date().toISOString(), node:process.version,
      cpu:cpus()[0]?.model, availableCpus:availableParallelism(),
      fixture:{levelsPerSide:[128,2], premiumCandidates:64,
        steadyWindows:qualification?3:1, syntheticRolloverEverySec:qualification?600:null,
        transport:'loopback', upstream:'in-process fixture'}, phases:{} };
    for (const [label, thin] of [['deep',false],['thin',true]]) {
      active.book(thin);
      assert.equal(active.svc.quote().status,'preview');
      const hot=[], cold=[], baseline = reads;
      for(let i=0;i<2000;i++){
        if(i%20===0)active.book(thin);
        const t=performance.now();assert.equal(active.svc.quote().status,'preview');
        (i%20===0?cold:hot).push(performance.now()-t);
      }
      assert.equal(reads,baseline);
      report.phases[label+'Compute']={hotMs:percentiles(hot), firstAfterBookMs:percentiles(cold), rpcReads:0};
    }
    async function httpPhase(label, seconds, rate, expected, refresh=true) {
      const expectedCode = expected==='preview'?200:503;
      const latency=[], endToEnd=[], statuses={};
      const lag=monitorEventLoopDelay({resolution:10});
      const baseline=reads;
      let issued=0, failed=0, dropped=0, peak=0, refreshes=0, rotations=0;
      let rssPeak=process.memoryUsage.rss();
      const pending=new Set();
      lag.enable();
      const started=performance.now();
      let nextRefresh=0;
      let nextBook=0;
      const total=seconds*rate;
      try{
        while(issued<total){
          const elapsed=performance.now()-started;
          if(label==='steady'&&rotations<2&&elapsed>=(rotations+1)*rotateEveryMs){
            active=fixture(++windowNumber,()=>++reads);
            rotations++;nextRefresh=nextBook=0;
          }
          if(refresh&&elapsed>=nextRefresh){
            assert.ok(await active.svc.refresh());refreshes++;nextRefresh=elapsed+1000;
            rssPeak=Math.max(rssPeak,process.memoryUsage.rss());
          }
          if(refresh&&elapsed>=nextBook){active.book();nextBook=elapsed+100;}
          const due=Math.min(total,Math.floor(elapsed*rate/1000)+1);
          while(issued<due){
            const scheduled=started+issued++*1000/rate;
            if(pending.size>=128){dropped++; continue;}
            const sent=performance.now();
            const p=fetch(url,{signal:AbortSignal.timeout(2000)}).then(async response=>{
              const body=await response.json();
              const now=performance.now();
              latency.push(now-sent);endToEnd.push(now-scheduled);
              statuses[body.status]=(statuses[body.status]??0)+1;
              if(response.status!==expectedCode||body.status!==expected||(expectedCode===200&&body.executable!==false))failed++;
            }).catch(()=>{failed++;}).finally(()=>pending.delete(p));
            pending.add(p);peak=Math.max(peak,pending.size);
          }
          if(issued<total)await sleep(Math.max(0,started+issued*1000/rate-performance.now()));
        }
        await Promise.all(pending);
        const remaining=seconds*1000-(performance.now()-started);
        if(remaining>0)await sleep(Math.ceil(remaining));
      }finally{lag.disable();}
      report.phases[label]={offeredPerSec:rate, total, statuses, dropped, failed, peakInflight:peak,
        elapsedSec:ms((performance.now()-started)/1000), rotations, rssPeakMiB:ms(rssPeak/1048576),
        roundTripMs:percentiles(latency), scheduledToDoneMs:percentiles(endToEnd),
        eventLoopP99Ms:ms(lag.percentile(99)/1e6), rssMiB:ms(process.memoryUsage.rss()/1048576),
        backgroundReads:refreshes, requestReads:reads-baseline-refreshes};
      if (qualification) console.error(JSON.stringify({checkpoint:label,...report.phases[label]}));
      assert.equal(reads-baseline,refreshes,'only scheduled fixture reads may touch the venue');
      assert.equal(latency.length+dropped,total);
      assert.equal(failed,0);
      assert.equal(dropped,0);
    }
    await httpPhase('steady',duration,100,'preview');
    await httpPhase('burst',1,1000,'preview');
    active.book(false, 5001);
    await httpPhase('staleBook',1,100,'stale-data',false);
    active.reset();
    await httpPhase('disconnected',1,100,'book-unavailable',false);
    active.book();
    active.outage(true); assert.equal(await active.svc.refresh(),false);
    await httpPhase('rpcOutage',1,100,'pool-unavailable',false);
    active.outage(false); assert.ok(await active.svc.refresh());
    await httpPhase('recovered',1,100,'preview');
    active.atCutoff();
    active.book();assert.ok(await active.svc.refresh());
    await httpPhase('cutoff',1,100,'no-qualifying-hedge',false);
    if (qualification || rolloverSmoke) assert.equal(report.phases.steady.rotations,2);
    if (qualification) {
      assert.equal(report.phases.steady.statuses.preview,180_000);
      for (const label of ['deepCompute','thinCompute']) {
        assert.ok(report.phases[label].hotMs.p99<=5,label+' hot compute p99 > 5 ms');
      }
      assert.ok(report.phases.steady.roundTripMs.p95<=50,'steady loopback HTTP p95 > 50 ms');
      report.localQualificationPassed=true;
    }
    report.finishedAt=new Date().toISOString();
    console.log(JSON.stringify(report,null,2));
  } finally {server.closeAllConnections();await new Promise(r=>server.close(r));}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
