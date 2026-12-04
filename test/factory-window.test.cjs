'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {exactQuarterWindow,factoryWindowAt} = require('../src/factory-window.cjs');

test('absolute expiry on a quarter does not imply a quarter-hour market',()=>{
  const start = 86400, end = start+900;
  assert.equal(exactQuarterWindow(start,end),true);
  assert.equal(exactQuarterWindow(start-1,end),false);
  assert.equal(exactQuarterWindow(start+1,end),false);
  assert.equal(exactQuarterWindow(start+1,end+1),false);
  assert.deepEqual(factoryWindowAt(start-23,end),
    {startTs:start-23,endTs:end,duration:923,passesMinimum:true,alignedExpiry:true,exactQuarterWindow:false});
});

test('one second of execution drift breaks exactness but not factory acceptance',()=>{
  const start=86400,end=start+900;
  for (const drift of [-2,-1,0,1,2]) {
    const actual=factoryWindowAt(start+drift,end);
    assert.equal(actual.passesMinimum,true);
    assert.equal(actual.exactQuarterWindow,drift===0);
  }
  assert.equal(factoryWindowAt(end-301,end).passesMinimum,true);
  assert.equal(factoryWindowAt(end-300,end).passesMinimum,false);
  assert.equal(factoryWindowAt(end,end).passesMinimum,false);
});

test('invalid inputs never qualify for review',()=>{
  for (const value of [0,-900,86400.5,'86400',86400n,NaN,Infinity,Number.MAX_SAFE_INTEGER+1,null]) {
    assert.equal(exactQuarterWindow(value,87300),false);
    assert.equal(exactQuarterWindow(86400,value),false);
    assert.throws(()=>factoryWindowAt(value,87300),RangeError);
  }
});
