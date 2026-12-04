'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { evaluate, closePaper, replayPm } = require('../src/lab.cjs');
const { acceptBook } = require('../src/phoenix-tape.cjs');
const { appendEvent, readJournal } = require('../src/journal.cjs');
const clockMs = 1_000_000;
const market = { symbol: 'SOL', marketStatus: 'active', baseLotsDecimals: 2, takerFee: 0.00035, marketPubkey: 'paper' };
const book = { symbol: 'SOL', slot: 1, venueTimeMs: clockMs - 20, bids: [[99, 500]], asks: [[100, 500]] };
const tape = { market, book };
const settings = { capitalUsd: 1000, leverage: 20, side: 'long', maxPremiumMicro: 100_000_000,
  premiumsMicro: [10_000_000, 100_000_000], coverage: 0.5, slippageBps: 100, worstPriceBps: 50,
  maxBookAgeMs: 5000, maxPmAgeMs: 5000, minTimeLeftSec: 90, stressExitUsd: 95, stressSettlementUsd: 95,
  approvedMarket: { address: 'market', name: 'SOL event', authority: 'resolver', tradeEndTs: 2000 },
  event: { symbol: 'SOL', rule: 'below', strikeUsd: 97, observationTs: 2000, priceSource: 'specified test feed' } };
const pm = { meta: { address: 'market', name: 'SOL event', authority: 'resolver', observedAtMs: clockMs }, endTs: 2000, open: true,
  quote: (direction, amount) => ({ out: direction === 'usdcToYes' ? amount * 8 : amount / 10, fee: amount / 50 }) };

test('paper sweep reserves premium and entry fees, uses executable coverage, and meets cap', () => {
  const out = evaluate({ tape, settings, pm, clockMs });
  assert.equal(out.status, 'approved-market-sweep');
  assert.equal(out.lowestTestedMeetingTarget, 100_000_000);
  assert.ok(out.rows[0].perp.notionalUsd > out.rows[2].perp.notionalUsd);
  assert.ok(out.rows[2].perp.notionalUsd / 20 + out.rows[2].perp.entryFeeUsd <= 900);
  assert.equal(out.rows[2].pmBuy.minOutputMicro, 792_000_000);
});

test('wrong authority is diagnostic only; stale snapshot cannot size', () => {
  const probe = evaluate({ tape, settings, pm: { ...pm, meta: { ...pm.meta, authority: 'other' } }, clockMs });
  assert.equal(probe.status, 'paper-and-diagnostic-quotes');
  assert.equal(probe.lowestTestedMeetingTarget, null);
  assert.equal(evaluate({ tape, settings, pm, clockMs: clockMs + 6000 }).status, 'stale-data');
});

test('a recovery above the binary strike gets zero coverage despite a perp loss', () => {
  const out = evaluate({ tape, settings: { ...settings, stressSettlementUsd: 99 }, pm, clockMs });
  assert.equal(out.rows[2].stress.wins, false);
  assert.equal(out.rows[2].coverageAtMin, 0);
});

test('paper close walks the opposite side and refuses old or inadequate depth', () => {
  const [row] = evaluate({ tape, settings, clockMs }).rows;
  assert.equal(closePaper(row.perp, tape, settings, clockMs).status, 'stale-or-mismatched');
  const next = { ...tape, book: { ...book, slot: 2 } };
  const closed = closePaper(row.perp, next, settings, clockMs);
  assert.equal(closed.status, 'paper-closed');
  assert.ok(closed.netPaperPnlUsd < closed.grossPnlUsd);
  assert.equal(closePaper(row.perp, { ...next, book: { ...next.book, bids: [[98, 1]] } }, settings, clockMs).status, 'insufficient-depth');
});

test('WebSocket book gate rejects stale and duplicate updates', () => {
  const m = { market: 'SOL', ts: clockMs - 300, slot: 33n, slotIndex: 2, bids: book.bids, asks: book.asks };
  const first = acceptBook(m, null, clockMs);
  assert.equal(first.slot, 33);
  assert.equal(acceptBook(m, first, clockMs), null);
  assert.equal(acceptBook({ ...m, slot: 34n, ts: clockMs - 5001 }, first, clockMs), null);
  assert.equal(acceptBook({ ...m, slotIndex: 3 }, first, clockMs).slotIndex, 3);
});

test('captured reserve bits replay a deterministic pm-AMM quote without RPC', () => {
  const fixed = val => (BigInt(val) << 48n).toString();
  const meta = { startTs: 900, endTs: 2000, lastAccrualTs: 950, resolved: false, winningSide: 0,
    lZeroBits: fixed(Math.round(50_000_000 / (Math.sqrt(1050) * 0.3989422804014327))), reserveYesBits: fixed(50_000_000), reserveNoBits: fixed(50_000_000) };
  const a = replayPm(meta).quote('usdcToYes', 1_000_000, 1000);
  assert.ok(a.out > 0);
  assert.equal(a.fee, 20_000);
  assert.deepEqual(replayPm(meta).quote('usdcToYes', 1_000_000, 1000), a);
  assert.equal(replayPm(meta).quote('usdcToYes', 1_000_000, 2000), null);
});

test('journal is private, append-only and labels paper vs devnet evidence', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hedge-journal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'events.jsonl');
  appendEvent(file, 'paper-position-open', { mode: 'paper' }, 'a');
  appendEvent(file, 'paper-position-exit-attempt', { mode: 'paper' }, 'b');
  assert.deepEqual(readJournal(file).map(e => e.id), ['a','b']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('HTTP paired preview has no per-request RPC, no unhedged fallback after disconnect',async(t)=>{
  const {quoteService}=require('../src/quote-service.cjs');
  let calls=0;
  const service=quoteService({...settings,symbol:'SOL'},{read:async()=>{calls++;return {...pm,meta:{...pm.meta,slot:42}};}},{wall:()=>clockMs,mono:()=>1});
  await new Promise(resolve=>service.server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(r=>service.server.close(r)));
  const get=()=>fetch('http://127.0.0.1:'+service.server.address().port+'/quote');
  const epoch=service.reset(); assert.ok(service.book(epoch,tape));
  assert.equal((await get()).status,503);assert.ok(await service.refresh());
  for(let i=0;i<3;i++){const res=await get();assert.equal(res.status,200);const q=await res.json();
    assert.equal(q.executable,false);assert.equal(q.hedge.minOutputMicro,792000000);assert.equal(q.poolSlot,42);}
  assert.equal(calls,1);service.reset();assert.equal(service.book(epoch,tape),false);assert.equal((await get()).status,503);
});

test('cached preview matches the full sweep and reprices on time, book or pool changes', async () => {
  const {quoteService}=require('../src/quote-service.cjs');
  let now=clockMs, clock=0, reads=0, buys=0, sells=0, multiplier=8;
  const mkPool=() => {
    const rate=multiplier;
    return {...pm,meta:{...pm.meta,observedAtMs:now,slot:42},quote(dir,amount,seconds){
      if(dir==='usdcToYes'){buys++;return {out:amount*rate+seconds,fee:amount/50};}
      sells++;return pm.quote(dir,amount);
    }};
  };
  const s={...settings,symbol:'SOL',premiumsMicro:[10_000_000,100_000_000]};
  const service=quoteService(s,{read:async()=>{reads++;return mkPool();}},{wall:()=>now,mono:()=>clock});
  assert.ok(service.book(0,tape));
  assert.ok(await service.refresh());
  const first=service.quote();
  assert.equal(first.status,'preview');
  const hits=buys;
  assert.equal(sells,0,'preview must not calculate diagnostic sell quotes');
  assert.equal(service.quote(),first);
  assert.equal(buys,hits);
  assert.throws(()=>{ first.hedge.minOutputMicro=0; },TypeError);
  const reference=evaluate({tape,pm:mkPool(),settings:s,clockMs:now}).rows.find(row=>row.selectable);
  assert.deepEqual(first.hedge,reference.pmBuy);
  assert.deepEqual(first.perp,reference.perp);
  assert.equal(first.modeledCoverage,reference.coverageAtMin);

  now+=1000;clock+=1000;
  const accrued=service.quote();
  assert.equal(accrued.hedge.amountOutMicro,first.hedge.amountOutMicro+1);
  assert.ok(service.book(0,{...tape,book:{...book,slot:2,venueTimeMs:now}}));
  assert.equal(service.quote().bookSlot,2);
  multiplier=9;
  assert.ok(await service.refresh());
  const refreshed=service.quote();
  assert.equal(refreshed.poolSlot,42,'same RPC context slot does not imply identical state');
  assert.ok(refreshed.hedge.minOutputMicro>accrued.hedge.minOutputMicro);
  assert.equal(reads,2);
});

test('preview memo cannot cross source expiry, entry buffer or pool trading cutoff',async()=>{
  const {quoteService}=require('../src/quote-service.cjs');
  let now=clockMs+100, clock=0, cutoff=2000;
  const make=(maxBookAgeMs,minTimeLeftSec)=>quoteService({...settings,symbol:'SOL',maxBookAgeMs,minTimeLeftSec},{
    read:async()=>({...pm,endTs:cutoff,meta:{...pm.meta,observedAtMs:now,slot:42}}),
  },{wall:()=>now,mono:()=>clock});
  const short=make(125,90);
  assert.ok(short.book(0,tape));assert.ok(await short.refresh());
  assert.equal(short.quote().status,'preview');
  clock+=6; // no change to wall time or second
  assert.equal(short.quote().status,'stale-data');

  async function check(minTime, lastValid) {
    const svc=make(5000,minTime);
    now=lastValid;clock=100;
    assert.ok(svc.book(0,{...tape,book:{...book,venueTimeMs:now}}));assert.ok(await svc.refresh());
    assert.equal(svc.quote().status,'preview');
    now++;clock++;
    assert.equal(svc.quote().status,'no-qualifying-hedge');
  }
  await check(90,1_910_000); // exactly 90 seconds left; refuses one millisecond later
  await check(0,1_999_999); // cutoff remains exclusive even with a zero buffer
});
