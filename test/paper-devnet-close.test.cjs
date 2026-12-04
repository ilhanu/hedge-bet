'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {linkedClose}=require('../src/paper-devnet-close.cjs');
const base={now:900,cutoff:1000,trigger:'user',market:'original',owner:'owner',hedgeRaw:20n,paperLots:3,expectedIntentId:'original-close'};
const sell={market:base.market,owner:base.owner,hedgeRaw:20n,intentId:'original-close',state:'finalized',
 executedAt:999,cashRaw:10n,minCashRaw:9n,signature:'original-sale'};
test('one close request prepares sale; exact success triggers one reduce-only paper close',()=>{
 assert.equal(linkedClose(base).action,'prepare-full-hedge-sell');
 const result=linkedClose({...base,sell});
 assert.deepEqual(result,{state:'hedge-sold-paper-close-pending',action:'close-paper-reduce-only',
  closeLots:3,idempotencyKey:'original-close',signature:'original-sale'});
 assert.deepEqual(linkedClose({...base,sell,paperLots:0}),{state:'both-closed'});
});
test('scheduled exit begins before cutoff, not after; expiry does not invent a sale',()=>{
 assert.equal(linkedClose({...base,trigger:'scheduled'}).state,'open');
 assert.equal(linkedClose({...base,trigger:'scheduled',now:910}).action,'prepare-full-hedge-sell');
 assert.equal(linkedClose({...base,now:970}).state,'too-late-to-start-sell');
 assert.deepEqual(linkedClose({...base,now:1000}),{
 state:'expired-paper-open',hedge:'awaiting-resolution',action:'offer-paper-only-close'});
});
test('lost acknowledgment after cutoff reconciles original; late receipt can still prove both close',()=>{
 assert.equal(linkedClose({...base,now:1001,sell:{...sell,state:'unknown'}}).action,'reconcile-original');
 assert.equal(linkedClose({...base,now:1001,sell}).action,'close-paper-reduce-only');
});
test('wrong pool or size, late chain execution, or slippage cannot trigger paper close',()=>{
 for(const bad of [{intentId:'unrelated'},{market:'next'},{hedgeRaw:1n},{executedAt:1000},{cashRaw:8n},{owner:'other'}])
  assert.equal(linkedClose({...base,sell:{...sell,...bad}}).state,'evidence-conflict');
 assert.equal(linkedClose({...base,sell:{...sell,state:'failed'}}).state,'awaiting-sell-review');
});
