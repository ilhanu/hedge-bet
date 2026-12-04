'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {ladderExpiries,routeMarket}=require('../src/market-routing.cjs');
const start=1796427900;
const row=(market,endTs,extra={})=>({market,startTs:start-300,endTs,state:'ready',reviewed:true,fresh:true,executable:true,...extra});
test('plans two overlapping aligned expiries with lead, across midnight',()=>{
 assert.deepEqual(ladderExpiries(86399),[87300,88200]);
 assert.throws(()=>ladderExpiries(100,{lead:300}));
});
test('routes near cutoff to next market without mutating earlier quote',()=>{
 const rows=[row('current',start+900),row('next',start+1800)];
 const original=routeMarket(rows,start+809);
 assert.equal(original.market,'current');
 assert.equal(routeMarket(rows,start+810).market,'next');
 assert.equal(original.market,'current');
 assert.equal(routeMarket(rows,start+810,{maxSeconds:900}),null);
});
test('rejects stale, unreviewed, unavailable and shifted expiries; respects minimum horizon',()=>{
 const rows=[row('unreviewed',start+900,{reviewed:false}),row('stale',start+900,{fresh:false}),
 row('no-depth',start+900,{executable:false}),row('shifted',start+901),row('future',start+1800,{startTs:start+1})];
 assert.equal(routeMarket(rows,start),null);
 assert.equal(routeMarket([row('short',start+900),row('long',start+1800)],start+1,{minSeconds:900}).market,'long');
});
