'use strict';
// Exactly one operator-reviewed candidate. Poll outside the request path.
// Solana context slots need not be consecutive; these are FULL snapshots.
function pmCache(pm, candidate, maxAgeMs, clock = () => performance.now()) {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) throw new RangeError('maxAgeMs');
  const spec = Object.freeze({...candidate});
  let pending, current, started, floor = -1;
  function refresh() {
    if (pending) return pending;
    const at = clock();
    pending = Promise.resolve().then(() => pm.read(spec)).then(s => {
      if (!s || s.meta.address !== spec.address || !Number.isSafeInteger(s.meta.slot) ||
          s.meta.slot < 0 || s.meta.slot < floor || clock()-at >= maxAgeMs) {
        current=null; return false;
      }
      floor=s.meta.slot; current=s; started=at; return true;
    }).catch(() => {current=null; return false;}).finally(()=>{pending=null;});
    return pending;
  }
  function read(c) {
    const age=clock()-started;
    return current && age >= 0 && age < maxAgeMs && c.address===spec.address &&
      c.authority===spec.authority && c.name===spec.name && c.tradeEndTs===spec.tradeEndTs ? current : null;
  }
  return {refresh,read};
}
module.exports={pmCache};
