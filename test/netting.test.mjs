import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyAccount, open, openPaper, reducePaper } from '../app/src/lib/paper.ts';
import { planFromBook } from '../app/src/lib/plan.ts';
import { hedgeBasis } from '../app/src/lib/hedge-basis.ts';

const hedge = { market: 'm', outcome: 'yes', tokens: 10, premium: 4, sig: 's', name: 'Test' };
const long = { side: 'long', size: 2, entry: 100, margin: 40, liquidation: 90, fee: 2, funding: 2, hedge };

test('reducing returns proportional margin, realizes P&L once, and keeps the hedge in the wallet', () => {
  const a = openPaper(emptyAccount(), long, 10);
  const b = reducePaper(a, 'short', { size: 1, price: 110, fee: 1 }, 20);
  assert.equal(open(b)[0].size, 1);
  assert.equal(open(b)[0].funding, 1);
  assert.equal(b.balance, a.balance + 28);
  assert.equal(b.positions[1].pnl, 7);
  assert.equal(hedgeBasis(b, 'm', 'yes', 10), 4);
  const c = reducePaper(b, 'short', { size: 1, price: 110, fee: 1 }, 21);
  assert.equal(open(c).length, 0);
  assert.equal(c.balance - emptyAccount().balance, 14);
  assert.equal(hedgeBasis(c, 'm', 'yes', 10), 4);
  assert.equal(hedgeBasis(c, 'm', 'yes', 50), null);
});

test('a flip prices the close first and opens only the size left after walking the book', () => {
  const mk = { active: true, maxLeverage: 10, takerFee: .01, maintenanceShare: .5 };
  const book = { bids: [{ price: 100, size: 2 }, { price: 99, size: 2 }], asks: [{ price: 101, size: 2 }] };
  const i = { side: 'short', size: 3, leverage: 3, hedgePct: 0, slippageBps: 200, offset: 2 };
  const p = planFromBook(mk, book, {}, [], i);
  assert.deepEqual(p.reduction, { size: 2, price: 100, fee: 2 });
  assert.equal(p.perp.size, 1);
  assert.equal(p.perp.avgPrice, 99);
  const closeOnly = planFromBook(mk, book, {}, [], { ...i, size: 2, hedgePct: 50 });
  assert.equal(closeOnly.perp.size, 0);
  assert.equal(closeOnly.hedge, null);
});

test('hedge basis uses recorded premiums only, including detached hedge buys', () => {
  const a = openPaper(emptyAccount(), long, 10);
  assert.equal(hedgeBasis(a, 'm', 'yes', 5), 2);
  const b = { ...a, detachedHedges: [{ ...hedge, sig: 'second', tokens: 10, premium: 6 }] };
  assert.equal(hedgeBasis(b, 'm', 'yes', 20), 10);
  assert.equal(hedgeBasis(b, 'm', 'yes', 15), null);
  assert.equal(hedgeBasis(b, 'm', 'no', 1), null);
});
