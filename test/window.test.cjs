'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { solWindow } = require('../src/window.cjs');
test('quarter hours are half-open across UTC midnight', () => {
  assert.deepEqual(solWindow(86399), { start: 85500, observation: 86400 });
  assert.deepEqual(solWindow(86400), { start: 86400, observation: 87300 });
});
test('reject ambiguous fractions, negatives and unsafe timestamp arithmetic', () => {
  for (const bad of [1.5, -1, Infinity, '0', Number.MAX_SAFE_INTEGER]) assert.throws(() => solWindow(bad), RangeError);
});
