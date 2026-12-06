import test from 'node:test';
import assert from 'node:assert/strict';
import { createFeed, mergeCandle, normCandle } from '../app/src/lib/feed.ts';
import { sizeFromUsd } from '../app/src/lib/hedge.ts';

class FakeWS {
  static all = [];
  constructor(url) { this.url = url; this.sent = []; this.readyState = 0; FakeWS.all.push(this); }
  send(d) { this.sent.push(JSON.parse(d)); }
  close() { this.readyState = 3; this.onclose?.(); }
  open() { this.readyState = 1; this.onopen?.(); }
  msg(o) { this.onmessage?.({ data: JSON.stringify(o) }); }
}
const noFetch = async () => ({ ok: true, json: async () => [] });

test('feed: normCandle prefers mark OHLC and converts seconds to ms', () => {
  const c = normCandle({ time: 1796600460, open: 1, high: 1, low: 1, close: 1, markOpen: 60.9, markHigh: 61, markLow: 60.8, markClose: 60.95, volumeQuote: 5 });
  assert.deepEqual(c, { t: 1796600460000, o: 60.9, h: 61, l: 60.8, c: 60.95, v: 5 });
  assert.equal(normCandle({ time: 1796600460000, open: 2, high: 3, low: 1, close: 2 }).c, 2);
});

test('feed: mergeCandle replaces the live bucket, appends new ones, caps length', () => {
  const a = (t, c) => ({ t, o: c, h: c, l: c, c, v: 0 });
  let l = [a(1, 1), a(2, 2)];
  l = mergeCandle(l, a(2, 5)); assert.deepEqual(l.map((x) => x.c), [1, 5]);
  l = mergeCandle(l, a(3, 6)); assert.deepEqual(l.map((x) => x.t), [1, 2, 3]);
  l = mergeCandle(l, a(4, 7), 3); assert.deepEqual(l.map((x) => x.t), [2, 3, 4]);
  assert.equal(mergeCandle(l, a(0, 1)), l);
});

test('feed: subscribes on open, tracks book/mark/candles, resubscribes after reconnect', async () => {
  FakeWS.all = [];
  let t = 1000;
  const f = createFeed({ symbol: 'SOL', WebSocketImpl: FakeWS, fetchImpl: noFetch, now: () => t, timeframe: '1m' });
  f.start();
  const ws = FakeWS.all[0];
  ws.open();
  assert.deepEqual(ws.sent.map((s) => s.subscription.channel), ['l2Book', 'markPrice', 'candles']);
  ws.msg({ channel: 'l2Book', coin: 'SOL', bids: [[60.9, 19]], asks: [[61.1, 4]] });
  ws.msg({ channel: 'markPrice', symbol: 'SOL', markPrice: 60.95 });
  ws.msg({ channel: 'candle', symbol: 'SOL', timeframe: '1m', candle: { time: 60, open: 1, high: 1, low: 1, close: 1, markOpen: 60, markHigh: 61, markLow: 59, markClose: 60.5 } });
  ws.msg({ channel: 'candle', symbol: 'SOL', timeframe: '5m', candle: { time: 60, close: 99 } });
  const s = f.get();
  assert.equal(s.status, 'live');
  assert.equal(s.mid, 61);
  assert.equal(s.mark, 60.95);
  assert.equal(s.candles.length, 1);
  assert.deepEqual(f.freshBook(), { bids: [{ price: 60.9, size: 19 }], asks: [{ price: 61.1, size: 4 }] });
  t += 10_000;
  assert.equal(f.freshBook(5_000), null);

  f.setTimeframe('5m');
  assert.deepEqual(ws.sent.slice(-2).map((m) => m.type + ':' + m.subscription.timeframe), ['unsubscribe:1m', 'subscribe:5m']);
  assert.equal(f.get().candles.length, 0);

  ws.close();
  assert.equal(f.get().status, 'reconnecting');
  f.wake(); // reconnect immediately instead of waiting for the backoff
  const ws2 = FakeWS.all.at(-1);
  assert.notEqual(ws2, ws);
  ws2.open();
  assert.deepEqual(ws2.sent.map((m) => m.subscription.channel + (m.subscription.timeframe ?? '')), ['l2Book', 'markPrice', 'candles5m']);
  f.close();
});

test('sizeFromUsd: floors USD notional to 0.01 SOL lots', () => {
  assert.equal(sizeFromUsd(100, 60.93), 1.64);
  assert.equal(sizeFromUsd(0.5, 60.93), 0);
  assert.equal(sizeFromUsd(61, 61), 1);
  assert.equal(sizeFromUsd(100, 0), 0);
});
