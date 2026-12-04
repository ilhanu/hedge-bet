'use strict';
const test=require('node:test'), a=require('node:assert/strict'), {pmCache}=require('../src/pm-cache.cjs');
test('warm reads validate catalog and perform no RPC; refresh coalesces and rejects regression',async()=>{
  let t=0,slot=9,calls=0;
  const spec={address:'A',authority:'R',name:'N',tradeEndTs:900};
  const c=pmCache({read:async()=>{calls++;return {meta:{address:'A',slot}};}},spec,100,()=>t);
  const x=c.refresh(); a.equal(x,c.refresh()); a.equal(await x,true);
  for(let i=0;i<100;i++) a.equal(c.read(spec).meta.slot,9);
  a.equal(calls,1);a.equal(c.read({...spec,authority:'X'}),null);
  t=100;a.equal(c.read(spec),null);
  slot=8;a.equal(await c.refresh(),false);a.equal(c.read(spec),null);
  slot=14;a.ok(await c.refresh());a.equal(c.read(spec).meta.slot,14);
});
