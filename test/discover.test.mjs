import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTerms } from '../app/src/lib/discover.ts';
import { hedgeOutcome, outcomePays } from '../app/src/lib/hedge.ts';

test('parseTerms: real devnet/mainnet SOL market names', () => {
  const ok = {
    'SOL > $67 on Dec 7 20:00 UTC': ['above', 67],
    'SOL > $58.5 on Dec 7 08:00 UTC · 24h': ['above', 58.5],
    'Will SOL close above $70 on Dec 8?': ['above', 70],
    'SOL ≥ $52 at 2026-12-17': ['above', 52],
    'SOL below $58': ['below', 58],
    'SOL/USD < 61.5 at Dec 9 12:00 UTC': ['below', 61.5],
    'TW:SOL<=59:2026-12-07T16:00Z': ['below', 59],
    'TW:SOL>=65.21:2026-12-07T16:00Z': ['above', 65.21],
  };
  for (const [name, [kind, strike]] of Object.entries(ok)) assert.deepEqual(parseTerms(name), { kind, strike }, name);
  for (const name of ['SOL -5% by Dec 11 16:00 UTC', 'SOL closes above $300 by Jan 31', 'BTC > $56,000 on Dec 14 20:00 UTC',
    'ABG:SOL:DN:59.5400:1796599171:D', 'Will this market reach 25 traders by close (Dec 8, 18:00 UTC)?', 'SOL above $60 and below $70', 'Wagenn private canary market'])
    assert.equal(parseTerms(name), null, name);
});

test('hedge side and payout for "above" markets', () => {
  assert.equal(hedgeOutcome('long', 62, 58, 'above'), 'no');   // long fears SOL < 58 = NO on "SOL > 58"
  assert.equal(hedgeOutcome('short', 62, 67, 'above'), 'yes'); // short fears SOL > 67 = YES on "SOL > 67"
  assert.equal(hedgeOutcome('long', 62, 67, 'above'), null);
  assert.equal(outcomePays('above', 'no', 58, 57), true);
  assert.equal(outcomePays('above', 'no', 58, 59), false);
  assert.equal(outcomePays('below', 'yes', 58, 57), true);
});
