'use strict';
const test = require('node:test'), a = require('node:assert/strict');
const {feedCache} = require('../src/feed-cache.cjs');
test('gap invalidates cached data and fences late callbacks until new snapshot',()=>{
  let t=10; const c=feedCache(5,()=>t), e=c.reset();
  a.ok(c.put(e,22,'A',10,true)); a.ok(c.put(e,23,'B',10)); a.equal(c.get(),'B');
  a.equal(c.put(e,25,'gap',10),false); a.equal(c.get(),null);
  const next=c.reset(); a.ok(c.put(next,40,'C',10,true));
  a.equal(c.put(e,24,'late',10),false); a.equal(c.get(),'C');
  t=15; a.equal(c.get(),null);
});
test('stale snapshots and deltas without a baseline cannot initialize a feed',()=>{
  const c=feedCache(5,()=>10);
  a.equal(c.put(c.reset(),8,'late',5,true),false);
  a.equal(c.put(c.reset(),9,'orphan',10),false);
  a.equal(c.get(),null);
});
