'use strict';

const WINDOW_SECONDS = 900;
const MIN_FACTORY_SECONDS = 300;
const isTs = n => Number.isSafeInteger(n) && n > 0;
const aligned = t => t % WINDOW_SECONDS === 0;
function exactQuarterWindow(startTs, endTs) {
  return isTs(startTs) && isTs(endTs) && aligned(startTs) && endTs - startTs === WINDOW_SECONDS;
}

// The standalone factory takes endTs only. The bank's Clock sets startTs.
// A deterministic aligned expiry is not a deterministic aligned 900s market.
function factoryWindowAt(executionTs, endTs) {
  if (!isTs(executionTs) || !isTs(endTs)) throw new RangeError('Expected positive integer chain seconds');
  const duration = endTs - executionTs;
  return {startTs:executionTs, endTs, duration,
    passesMinimum:duration > MIN_FACTORY_SECONDS,
    alignedExpiry:aligned(endTs),
    exactQuarterWindow:exactQuarterWindow(executionTs,endTs)};
}
module.exports = {WINDOW_SECONDS, MIN_FACTORY_SECONDS, exactQuarterWindow, factoryWindowAt};
