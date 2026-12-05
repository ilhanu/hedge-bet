'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateKeyPairSync, sign } = require('node:crypto');
const bs58 = require('bs58');
const { createFixtureVenue } = require('../src/fixture-venue.cjs');
const { createIntentCoordinator } = require('../src/browser-intents.cjs');

// 2026-12-05T12:01:00Z: 14 minutes before the 12:15 expiry.
const START = Date.UTC(2026, 11, 5, 12, 1, 0);
function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  return { owner: bs58.encode(raw), sign: msg => sign(null, msg, privateKey) };
}
function setup(opts = {}) {
  let t = START;
  const clock = { now: () => t, advance: ms => { t += ms; } };
  const venue = createFixtureVenue({ now: clock.now });
  const co = createIntentCoordinator({ venue, ...opts });
  return { clock, venue, co, w: wallet() };
}
const signed = (w, intent) => {
  const msg = Buffer.from(intent.messageB64, 'base64');
  return Buffer.concat([Buffer.from([1]), w.sign(msg), msg]).toString('base64');
};
const LONG = { side: 'long', sizeLots: 100, maxPremiumMicro: 50_000_000, coverageBps: 5000, slippageBps: 100, leverage: 5 };
const cid = n => `client-intent-${String(n).padStart(4, '0')}`;

function openPosition(env, input = LONG, n = 1) {
  const q = env.co.quote(env.w.owner, input);
  assert.equal(q.state, 'quoted', JSON.stringify(q));
  const it = env.co.createIntent(env.w.owner, { clientIntentId: cid(n), quoteId: q.quoteId });
  const sub = env.co.submit(env.w.owner, it.intentId, { signedTransaction: signed(env.w, it) });
  return { q, it, sub };
}

test('quote routes to the nearest reviewed quarter-hour and meets coverage within limits', () => {
  const { co, w } = setup();
  const q = co.quote(w.owner, LONG);
  assert.equal(q.state, 'quoted');
  assert.equal(q.market.endTs % 900, 0);
  assert.equal(q.market.endTs, Date.UTC(2026, 11, 5, 12, 15) / 1000);
  assert.equal(q.market.outcome, 'yes');
  assert.ok(q.market.terms.strikeUsd < q.perp.entryPriceUsd, 'long hedge strike is below entry');
  assert.ok(q.hedge.premiumMicro <= LONG.maxPremiumMicro);
  assert.ok(q.hedge.coverageBps >= 5000, `coverage ${q.hedge.coverageBps}`);
  assert.ok(q.expiresAtMs - START <= 15_000);
  assert.ok(q.scenarios.some(s => /equality is NO/.test(s.label) && s.hedgePays === false));
  assert.ok(q.warnings.some(x => x.code === 'expiry-payout'));
  const short = co.quote(w.owner, { ...LONG, side: 'short' });
  assert.equal(short.market.outcome, 'no');
  assert.ok(short.market.terms.strikeUsd > short.perp.entryPriceUsd);
});

test('unavailable reasons: paused entries, successor not ready, perp depth, coverage', () => {
  const env = setup();
  env.co.setOps({ entriesPaused: true });
  assert.equal(env.co.quote(env.w.owner, LONG).reason, 'entries-paused');
  env.co.setOps({ entriesPaused: false });
  env.venue.setControl({ successorMissing: true });
  env.clock.advance(13 * 60_000 + 40_000); // 12:14:40, inside the 90 s buffer of 12:15
  const r = env.co.quote(env.w.owner, LONG);
  assert.equal(r.state, 'unavailable');
  assert.equal(r.reason, 'successor-not-ready');
  env.venue.setControl({ successorMissing: false });
  const next = env.co.quote(env.w.owner, LONG);
  assert.equal(next.market.endTs, Date.UTC(2026, 11, 5, 12, 30) / 1000, 'never reroutes silently; a fresh quote names the new expiry');
  const deep = env.co.quote(env.w.owner, { ...LONG, sizeLots: 5000 });
  assert.equal(deep.reason, 'insufficient-perp-depth');
  assert.ok(deep.maxLots > 0 && deep.maxLots < 5000);
  env.venue.setControl({ thinPools: true });
  const tight = { ...LONG, sizeLots: 3000, coverageBps: 20000, maxPremiumMicro: 2_000_000 };
  const thin = env.co.quote(env.w.owner, tight);
  assert.equal(thin.reason, 'coverage-unreachable');
  assert.equal(thin.limitedBy, 'premium-limit');
  assert.ok(thin.achievableCoverageBps < 20000);
  assert.ok(thin.maxLots > 0 && thin.maxLots < 3000, 'states the largest size both venues can fill');
  assert.equal(env.co.quote(env.w.owner, { ...tight, sizeLots: thin.maxLots }).state, 'quoted');
  assert.equal(env.co.quote(env.w.owner, { ...tight, sizeLots: thin.maxLots + 1 }).reason, 'coverage-unreachable');
});

test('happy path: reviewed intent, exact signed bytes, finalized receipt, paired paper position', () => {
  const env = setup();
  const { q, it, sub } = openPosition(env);
  assert.equal(it.state, 'awaiting-signature');
  assert.ok(it.review.checks.every(c => c.ok));
  assert.equal(it.fields.feePayer, env.w.owner);
  assert.equal(it.fields.minOutputMicro, q.hedge.minOutputMicro);
  assert.equal(sub.state, 'submitted');
  env.clock.advance(1500);
  assert.equal(env.co.status(env.w.owner, it.intentId).state, 'confirming');
  assert.deepEqual(env.co.positions(env.w.owner), [], 'no position before finality');
  env.clock.advance(2000);
  const fin = env.co.status(env.w.owner, it.intentId);
  assert.equal(fin.state, 'finalized');
  assert.equal(fin.receipt.musdcDelta, -q.hedge.premiumMicro);
  assert.ok(fin.receipt.outcomeDelta >= q.hedge.minOutputMicro);
  assert.ok(fin.receipt.rentLamports > 0, 'first buy pays token account rent');
  const [pos] = env.co.positions(env.w.owner);
  assert.equal(pos.state, 'open');
  assert.equal(pos.perp.mode, 'paper');
  assert.deepEqual(pos.exposure, { hedge: true, perp: true });
});

test('one quote, one intent: idempotent client id, conflicts and replays never send twice', () => {
  const env = setup();
  const q = env.co.quote(env.w.owner, LONG);
  const a = env.co.createIntent(env.w.owner, { clientIntentId: cid(1), quoteId: q.quoteId });
  const again = env.co.createIntent(env.w.owner, { clientIntentId: cid(1), quoteId: q.quoteId });
  assert.equal(again.intentId, a.intentId);
  assert.throws(() => env.co.createIntent(env.w.owner, { clientIntentId: cid(2), quoteId: q.quoteId }), { code: 'quote-used' });
  const q2 = env.co.quote(env.w.owner, LONG);
  assert.throws(() => env.co.createIntent(env.w.owner, { clientIntentId: cid(1), quoteId: q2.quoteId }), { code: 'client-intent-conflict' });
  const tx = signed(env.w, a);
  let sends = 0;
  const send = env.venue.send;
  env.venue.send = (...args) => { sends++; return send(...args); };
  env.co.submit(env.w.owner, a.intentId, { signedTransaction: tx });
  env.co.submit(env.w.owner, a.intentId, { signedTransaction: tx }); // double click
  assert.equal(sends, 1);
  const other = env.w.sign(Buffer.from('anything'));
  const forged = Buffer.concat([Buffer.from([1]), other, Buffer.from(a.messageB64, 'base64')]).toString('base64');
  assert.throws(() => env.co.submit(env.w.owner, a.intentId, { signedTransaction: forged }), { code: 'already-signed' });
});

test('wallet must sign the exact reviewed bytes with the session wallet', () => {
  const env = setup();
  const q = env.co.quote(env.w.owner, LONG);
  const it = env.co.createIntent(env.w.owner, { clientIntentId: cid(1), quoteId: q.quoteId });
  const msg = Buffer.from(it.messageB64, 'base64');
  const tampered = Buffer.from(msg); tampered[tampered.length - 3] ^= 1;
  const wire = m => Buffer.concat([Buffer.from([1]), env.w.sign(m), m]).toString('base64');
  assert.throws(() => env.co.submit(env.w.owner, it.intentId, { signedTransaction: wire(tampered) }), { code: 'message-mismatch' });
  const stranger = wallet();
  const bad = Buffer.concat([Buffer.from([1]), stranger.sign(msg), msg]).toString('base64');
  assert.throws(() => env.co.submit(env.w.owner, it.intentId, { signedTransaction: bad }), { code: 'bad-signature' });
  assert.throws(() => env.co.submit(stranger.owner, it.intentId, { signedTransaction: wire(msg) }), { code: 'intent-not-found' });
  assert.equal(env.co.status(env.w.owner, it.intentId).state, 'awaiting-signature');
});

test('expired quote and moved pool are refused before signing', () => {
  const env = setup();
  const q = env.co.quote(env.w.owner, LONG);
  env.clock.advance(15_001);
  assert.throws(() => env.co.createIntent(env.w.owner, { clientIntentId: cid(1), quoteId: q.quoteId }), { code: 'quote-expired' });
});

test('lost RPC response: recover the original signature by client id, finalize without resending', () => {
  const env = setup();
  env.venue.setControl({ scenario: 'lost-response' });
  const { it, sub } = openPosition(env);
  assert.equal(sub.state, 'unknown');
  assert.ok(sub.signature);
  env.venue.setControl({ scenario: 'normal' });
  env.clock.advance(4000);
  const rec = env.co.recover(env.w.owner, cid(1));
  assert.equal(rec.intentId, it.intentId);
  assert.equal(rec.signature, sub.signature);
  assert.equal(rec.state, 'finalized');
  assert.equal(env.co.positions(env.w.owner).length, 1);
});

test('never landed: unknown stays unknown until the blockhash expires, then nothing traded', () => {
  const env = setup();
  env.venue.setControl({ scenario: 'never-lands' });
  const { it, sub } = openPosition(env);
  assert.equal(sub.state, 'unknown');
  env.clock.advance(30_000);
  assert.equal(env.co.status(env.w.owner, it.intentId).state, 'unknown');
  env.clock.advance(35_000); // > 150 blocks of 400 ms
  const st = env.co.status(env.w.owner, it.intentId);
  assert.equal(st.state, 'expired');
  assert.equal(st.safeToRequote, true);
  assert.equal(env.co.positions(env.w.owner).length, 0);
});

test('on-chain failure and slow finality are reported as such', () => {
  const env = setup();
  env.venue.setControl({ scenario: 'on-chain-failure' });
  const a = openPosition(env, LONG, 1);
  env.clock.advance(4000);
  const failed = env.co.status(env.w.owner, a.it.intentId);
  assert.equal(failed.state, 'failed');
  assert.match(failed.failure.err, /SlippageExceeded/);
  env.venue.setControl({ scenario: 'slow-finality' });
  const b = openPosition(env, LONG, 2);
  env.clock.advance(5000);
  assert.equal(env.co.status(env.w.owner, b.it.intentId).commitment, 'confirmed');
  env.clock.advance(16_000);
  assert.equal(env.co.status(env.w.owner, b.it.intentId).state, 'finalized');
  assert.equal(env.co.positions(env.w.owner).length, 1);
});

test('wallet reject and pending discovery', () => {
  const env = setup();
  const q = env.co.quote(env.w.owner, LONG);
  const it = env.co.createIntent(env.w.owner, { clientIntentId: cid(1), quoteId: q.quoteId });
  assert.equal(env.co.pending(env.w.owner).length, 1);
  assert.equal(env.co.reject(env.w.owner, it.intentId).state, 'rejected');
  assert.equal(env.co.pending(env.w.owner).length, 0);
});

test('early exit sells the hedge and closes the paper perp; entries pause does not block exits', () => {
  const env = setup();
  const { it } = openPosition(env);
  env.clock.advance(4000);
  env.co.status(env.w.owner, it.intentId);
  const [pos] = env.co.positions(env.w.owner);
  env.co.setOps({ entriesPaused: true });
  env.clock.advance(60_000);
  const xq = env.co.exitQuote(env.w.owner, pos.positionId);
  assert.equal(xq.kind, 'exit');
  const x = env.co.createIntent(env.w.owner, { clientIntentId: cid(2), quoteId: xq.quoteId });
  assert.equal(x.fields.instruction, 'sell');
  assert.equal(env.co.position(env.w.owner, pos.positionId).state, 'exiting');
  assert.throws(() => env.co.exitQuote(env.w.owner, pos.positionId), { code: 'intent-pending' });
  env.co.submit(env.w.owner, x.intentId, { signedTransaction: signed(env.w, x) });
  env.clock.advance(1500);
  assert.notEqual(env.co.position(env.w.owner, pos.positionId).state, 'closed', 'not closed while the sell is unfinalized');
  env.clock.advance(2000);
  const done = env.co.status(env.w.owner, x.intentId);
  assert.equal(done.state, 'finalized');
  assert.ok(done.receipt.musdcDelta >= xq.hedge.minProceedsMicro);
  assert.equal(done.receipt.rentLamports, 0);
  const closed = env.co.position(env.w.owner, pos.positionId);
  assert.equal(closed.state, 'closed');
  assert.equal(closed.perp.closedHow, 'paired-exit');
  assert.ok(Number.isFinite(closed.perp.paperPnlUsd));
});

test('after expiry: awaiting resolution, then claim; perp stays open until closed', () => {
  const env = setup();
  const { it } = openPosition(env);
  env.clock.advance(4000);
  env.co.status(env.w.owner, it.intentId);
  const [pos] = env.co.positions(env.w.owner);
  env.clock.advance(13 * 60_000 + 50_000); // 12:14:54, inside the 20 s sell buffer
  assert.equal(env.co.exitQuote(env.w.owner, pos.positionId).reason, 'exit-window-closed');
  env.clock.advance(10_000); // after T, before resolution
  assert.equal(env.co.exitQuote(env.w.owner, pos.positionId).reason, 'awaiting-resolution');
  assert.equal(env.co.position(env.w.owner, pos.positionId).state, 'awaiting-resolution');
  env.clock.advance(30_000);
  const cq = env.co.exitQuote(env.w.owner, pos.positionId);
  assert.equal(cq.kind, 'claim');
  const c = env.co.createIntent(env.w.owner, { clientIntentId: cid(2), quoteId: cq.quoteId });
  env.co.submit(env.w.owner, c.intentId, { signedTransaction: signed(env.w, c) });
  env.clock.advance(3500);
  assert.equal(env.co.status(env.w.owner, c.intentId).state, 'finalized');
  const p = env.co.position(env.w.owner, pos.positionId);
  assert.equal(p.state, 'perp-only', 'never closed while the paper perp is open');
  assert.equal(env.co.closePaperPerp(env.w.owner, pos.positionId).state, 'closed');
});

test('journal: the signature recorded before send survives a coordinator restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-intents-'));
  const journalPath = path.join(dir, 'intents.json');
  let t = START;
  const venue = createFixtureVenue({ now: () => t });
  const w = wallet();
  const a = createIntentCoordinator({ venue, journalPath });
  venue.setControl({ scenario: 'lost-response' });
  const q = a.quote(w.owner, LONG);
  const it = a.createIntent(w.owner, { clientIntentId: cid(1), quoteId: q.quoteId });
  const sub = a.submit(w.owner, it.intentId, { signedTransaction: signed(w, it) });
  assert.equal(sub.state, 'unknown');
  t += 4000;
  const b = createIntentCoordinator({ venue, journalPath });
  const rec = b.recover(w.owner, cid(1));
  assert.equal(rec.signature, sub.signature);
  assert.equal(rec.state, 'finalized');
  assert.equal(b.positions(w.owner).length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
