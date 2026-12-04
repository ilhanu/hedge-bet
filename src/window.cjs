'use strict';
// Half-open UTC intervals. No wall clock, I/O, allocation of Dates, or implicit roll.
function solWindow(unixSeconds) {
  if (!Number.isSafeInteger(unixSeconds) || unixSeconds < 0 ||
      unixSeconds > Number.MAX_SAFE_INTEGER - 900) throw new RangeError('Expected unix seconds');
  const start = unixSeconds - unixSeconds % 900;
  return { start, observation: start + 900 };
}
module.exports = { solWindow };
