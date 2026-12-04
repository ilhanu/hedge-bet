'use strict';
// Single-source cache for adapters with consecutive sequence numbers (not slots).
// Values are immutable snapshots owned by the adapter, never partial deltas.
function feedCache(maxAgeMs, clock = () => performance.now()) {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) throw new RangeError('maxAgeMs');
  let epoch = 0, seq = -1, at = -Infinity, value = null;
  function reset() { epoch++; seq = -1; at = -Infinity; value = null; return epoch; }
  function put(token, n, v, observedAt, snapshot = false) {
    if (token !== epoch) return false;
    const now = clock();
    if (!Number.isSafeInteger(n) || n < 0 || !Number.isFinite(observedAt) ||
        observedAt > now || now - observedAt >= maxAgeMs || observedAt < at ||
        v == null || (!snapshot && (seq < 0 || n !== seq + 1)) ||
        (snapshot && seq >= 0)) { reset(); return false; }
    seq = n; at = observedAt; value = v; return true;
  }
  function get() {
    const age = clock() - at;
    return age >= 0 && age < maxAgeMs ? value : null;
  }
  return {reset, put, get};
}
module.exports = {feedCache};
