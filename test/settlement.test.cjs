'use strict';
const test=require('node:test'), a=require('node:assert/strict');
const {SOL_USD,settlement}=require('../src/settlement.cjs');
const terms={observation:900,strikeMicro:'100000000'};
const row={id:SOL_USD,metadata:{prev_publish_time:899},price:{price:'10000000000',expo:-8,conf:'100',publish_time:901}};
test('strict comparator preserves a sub-micro difference and equality',()=>{
  a.equal(settlement(terms,row,902).outcome,'no');
  a.equal(settlement(terms,{...row,price:{...row.price,price:'9999999999'}},902).outcome,'yes');
});
test('never resolve an ambiguous or low quality observation',()=>{
  for(const r of [null,{...row,id:'other'},{...row,metadata:{}},{...row,metadata:{prev_publish_time:900}},
    {...row,metadata:{prev_publish_time:889}},...[
      {publish_time:899},{publish_time:906},{conf:'25000001'},{price:'0'},{price:100},{expo:-19}
    ].map(p=>({...row,price:{...row.price,...p}}))]) a.equal(settlement(terms,r,990).state,'unresolved');
  for(const t of [899,900]) a.equal(settlement(terms,row,t).state,'unresolved');
});
