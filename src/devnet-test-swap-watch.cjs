'use strict';
const {setTimeout:sleep}=require('node:timers/promises');
const {performance}=require('node:perf_hooks');

const finished=new Set(['finalized','finalized-failed','needs-review']);

// Uses only a signature-scoped observer. A polling deadline is not a chain
// timeout, and doesn't alter submission state or permit another send.
async function watchTestIntent({kind,signature,observe,emit,intervalMs=1500,timeoutMs=45000,
  now=()=>performance.now(),wait=sleep}) {
  const provision=kind==='provision';
  if (!provision && kind!=='swap') throw Error('invalid test intent watch kind');
  if (!Number.isSafeInteger(intervalMs) || intervalMs<500 || intervalMs>5000 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs<intervalMs || timeoutMs>60000)
    throw Error('invalid test swap watch limits');
  const end=now()+timeoutMs;
  let previous, observed=false;
  while (now()<end) {
    const status=await observe(signature);
    if (status?.signature!==signature || status.cluster!=='devnet' || status.testOnly!==true)
      throw Error('unexpected test intent status');
    if (provision && (status.listed!==false ||
        (status.state==='finalized' && status.provisioned!==true)))
      throw Error('unexpected test provision proof');
    if (!provision && status.state==='finalized' &&
        (status.attributedFill!==true || status.receipt?.signature!==signature ||
          status.receipt.testOnly!==true || !['buy','sell'].includes(status.action) ||
          status.receipt.status!==`finalized-test-only-${status.action}`))
      throw Error('unexpected test swap proof');
    observed=true;
    const key=JSON.stringify(status);
    if (key!==previous) emit(status);
    previous=key;
    if (finished.has(status.state)) return status.state;
    const remaining=end-now();
    if (remaining>0) await wait(Math.min(intervalMs,remaining));
  }
  emit({state:'watch-deadline',cluster:'devnet',testOnly:true,signature,
    observed, retry:provision?'provision-watch':'swap-watch', resend:false});
  return 'watch-deadline';
}

const watchTestSwap=opts=>watchTestIntent({...opts,kind:'swap'});
const watchTestProvision=opts=>watchTestIntent({...opts,kind:'provision'});
module.exports={watchTestSwap,watchTestProvision};
