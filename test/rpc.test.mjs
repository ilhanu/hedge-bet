import test from 'node:test';
import assert from 'node:assert/strict';
import { createPicker, RETRY_PRIMARY_MS } from '../app/src/lib/rpc.ts';

test('rpc picker: primary first, fails over, returns to primary later', () => {
  let t = 0;
  const p = createPicker(2, () => t);
  assert.deepEqual(p.order(), [0, 1]);
  p.failed(0);
  assert.deepEqual(p.order(), [1, 0]);
  t += RETRY_PRIMARY_MS - 1;
  assert.deepEqual(p.order(), [1, 0]);
  t += 2;
  assert.deepEqual(p.order(), [0, 1]);
  p.failed(1); // a failure on the non-current provider does not move traffic
  assert.deepEqual(p.order(), [0, 1]);
});
