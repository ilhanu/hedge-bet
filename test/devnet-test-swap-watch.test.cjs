'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {join}=require('node:path');
const {watchTestSwap,watchTestProvision}=require('../src/devnet-test-swap-watch.cjs');

const makeStatus=(state,extra={})=>({signature:'original',cluster:'devnet',testOnly:true,state,...extra});
function harness(rows) {
  let ms=0, calls=0;
  const output=[];
  return {output, runs:()=>calls, run:(opts,watch=watchTestSwap)=>watch({
    signature:'original',intervalMs:500,timeoutMs:3000,now:()=>ms,
    wait:async delay=>{ms+=delay;},emit:s=>output.push(s),
    observe:async signature=>{assert.equal(signature,'original'); return rows[Math.min(calls++,rows.length-1)];},
    ...opts,
  })};
}
test('test-swap watcher measures progress on the original signature and waits for exact finalized proof',async()=>{
  const uncertain=makeStatus('submission-unresolved');
  const confirmed=makeStatus('awaiting-proof',{commitment:'confirmed',observedTimingMs:{confirmedOrBetter:500}});
  const finalized=makeStatus('awaiting-proof',{commitment:'finalized',observedTimingMs:{confirmedOrBetter:500,finalizedStatus:1500}});
  const proved=makeStatus('finalized',{action:'buy',attributedFill:true,
    receipt:{signature:'original',testOnly:true,status:'finalized-test-only-buy'},observedTimingMs:{confirmedOrBetter:500,finalizedStatus:1500,exactFinalizedProof:2000}});
  const h=harness([uncertain,confirmed,confirmed,finalized,proved]);
  assert.equal(await h.run(),'finalized');
  assert.equal(h.runs(),5);
  assert.deepEqual(h.output,[uncertain,confirmed,finalized,proved]);
});
test('watch deadline leaves absent or unavailable history unresolved, with no resend',async()=>{
  const status=makeStatus('status-unavailable');
  const h=harness([status]);
  assert.equal(await h.run(),'watch-deadline');
  assert.equal(h.runs(),6);
  assert.deepEqual(h.output,[status,{state:'watch-deadline',cluster:'devnet',
    testOnly:true,signature:'original',observed:true,retry:'swap-watch',resend:false}]);
});
test('test-swap watcher stops on failure or mismatch without accepting another signature',async()=>{
  for (const state of ['finalized-failed','needs-review']) {
    const h=harness([makeStatus(state)]);
    assert.equal(await h.run(),state);
    assert.equal(h.runs(),1);
  }
  const h=harness([makeStatus('finalized',{signature:'another'})]);
  await assert.rejects(h.run(),/unexpected test intent status/);
  assert.equal(h.output.length,0);
});
test('attended devnet wrapper refuses piped approval before preparing a review',()=>{
  const cli=join(__dirname,'..','scripts','attend-devnet-test.sh');
  const r=spawnSync('bash',[cli,'provision'],{input:'a'.repeat(64)+'\n',encoding:'utf8'});
  assert.equal(r.status,2);
  assert.match(r.stderr,/piped approval is not accepted/);
  assert.equal(r.stdout,'');
});

test('provision watcher follows a lost acknowledgment through confirmed and finalized proof',async()=>{
  const base={listed:false,provisioned:false};
  const rows=[
    makeStatus('submission-unresolved',base),
    makeStatus('awaiting-finality',{...base,commitment:'confirmed'}),
    makeStatus('awaiting-proof',base),
    makeStatus('finalized',{...base,provisioned:true,seedRaw:'10000000'}),
  ];
  const h=harness(rows);
  assert.equal(await h.run({},watchTestProvision),'finalized');
  assert.deepEqual(h.output,rows);
});
test('provision watcher fails closed on a swap or finalized status lacking seed proof',async()=>{
  for (const extra of [{attributedFill:true},{listed:true,provisioned:true},{listed:false,provisioned:false}]) {
    const h=harness([makeStatus('finalized',extra)]);
    await assert.rejects(h.run({},watchTestProvision),/unexpected test provision proof/);
    assert.deepEqual(h.output,[]);
  }
});
test('provision watch deadline offers observation only on the same signature',async()=>{
  const h=harness([makeStatus('awaiting-proof',{listed:false,provisioned:false})]);
  assert.equal(await h.run({},watchTestProvision),'watch-deadline');
  assert.deepEqual(h.output.at(-1),{state:'watch-deadline',cluster:'devnet',
    testOnly:true,signature:'original',observed:true,retry:'provision-watch',resend:false});
});

test('test-swap watcher refuses finalized status without exact same-leg fill proof',async()=>{
  for (const receipt of [undefined,
    {signature:'other',testOnly:true,status:'finalized-test-only-sell'},
    {signature:'original',testOnly:true,status:'finalized-test-only-buy'},
    {signature:'original',testOnly:false,status:'finalized-test-only-sell'}]) {
    const h=harness([makeStatus('finalized',{action:'sell',attributedFill:true,receipt})]);
    await assert.rejects(h.run(),/unexpected test swap proof/);
    assert.deepEqual(h.output,[]);
  }
});
