'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { generateKeyPairSync, sign } = require('node:crypto');
const bs58 = require('bs58');
const { createFixtureVenue } = require('../src/fixture-venue.cjs');
const { createIntentCoordinator } = require('../src/browser-intents.cjs');
const { createWalletAuth } = require('../src/wallet-auth.cjs');
const { createBrowserApi } = require('../src/browser-api.cjs');

async function start(stream) {
  let t = Date.UTC(2026, 11, 5, 12, 1, 0);
  const server = http.createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const venue = createFixtureVenue({ now: () => t });
  const coordinator = createIntentCoordinator({ venue });
  const auth = createWalletAuth({ origin, genesis: venue.genesis, wall: () => t });
  server.on('request', createBrowserApi({ coordinator, auth, origin, venue, fixture: true, stream }));
  const call = async (method, path, body, { token, headers = {} } = {}) => {
    const res = await fetch(origin + path, { method, headers: { ...(body ? { 'content-type': 'application/json', origin } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  return { server, origin, call, advance: ms => { t += ms; } };
}
function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { owner: bs58.encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(12)), sign: m => sign(null, m, privateKey) };
}
async function login(api, w) {
  const ch = await api.call('POST', '/v1/auth/challenge', { wallet: w.owner });
  const sig = w.sign(Buffer.from(ch.body.message, 'utf8')).toString('base64');
  const s = await api.call('POST', '/v1/auth/session', { challenge: ch.body.challenge, signature: sig });
  assert.equal(s.status, 200);
  return s.body.token;
}
const wire = (w, it) => { const m = Buffer.from(it.messageB64, 'base64'); return Buffer.concat([Buffer.from([1]), w.sign(m), m]).toString('base64'); };

test('browser API: wallet login, quote, intent, lost HTTP response, recovery by client id', async t => {
  const api = await start();
  t.after(() => api.server.close());
  const w = wallet();
  const anon = await api.call('POST', '/v1/quotes', { side: 'long', sizeLots: 100, maxPremiumMicro: 50_000_000 });
  assert.equal(anon.body.state, 'quoted', 'browse prices before signing in');
  assert.equal((await api.call('POST', '/v1/intents', { clientIntentId: 'browser-intent-anon01', quoteId: anon.body.quoteId })).status, 401);
  const token = await login(api, w);
  const q = await api.call('POST', '/v1/quotes', { side: 'long', sizeLots: 100, maxPremiumMicro: 50_000_000 }, { token });
  assert.equal(q.body.state, 'quoted');
  const clientIntentId = 'browser-intent-000001';
  const it = await api.call('POST', '/v1/intents', { clientIntentId, quoteId: q.body.quoteId }, { token });
  assert.equal(it.body.state, 'awaiting-signature');
  await api.call('POST', '/fixture/control', { dropNextSubmitResponse: true });
  await assert.rejects(api.call('POST', `/v1/intents/${it.body.intentId}/signed`, { signedTransaction: wire(w, it.body) }, { token }));
  const rec = await api.call('GET', `/v1/intents/by-client/${clientIntentId}`, null, { token });
  assert.equal(rec.status, 200);
  assert.ok(rec.body.signature, 'the server kept the signature even though the browser never saw the reply');
  api.advance(4000);
  const fin = await api.call('GET', `/v1/intents/${it.body.intentId}`, null, { token });
  assert.equal(fin.body.state, 'finalized');
  const pos = await api.call('GET', '/v1/positions', null, { token });
  assert.equal(pos.body.positions.length, 1);
  assert.equal(pos.body.positions[0].owner, undefined);
});

test('browser API: origin, host, content type, size and ownership guards', async t => {
  const api = await start();
  t.after(() => api.server.close());
  const w = wallet(), other = wallet();
  const token = await login(api, w), otherToken = await login(api, other);
  const res = await fetch(api.origin + '/v1/quotes', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.test', authorization: `Bearer ${token}` }, body: '{}' });
  assert.equal(res.status, 403);
  const plain = await fetch(api.origin + '/v1/quotes', { method: 'POST', headers: { 'content-type': 'text/plain', origin: api.origin }, body: '{}' });
  assert.equal(plain.status, 415);
  const big = await api.call('POST', '/v1/quotes', { pad: 'x'.repeat(20_000) }, { token });
  assert.equal(big.status, 413);
  const wrongHost = await new Promise(resolve => http.get({ host: '127.0.0.1', port: new URL(api.origin).port, path: '/v1/health', headers: { host: 'attacker.test' } }, resolve));
  assert.equal(wrongHost.statusCode, 421);
  wrongHost.resume();
  const q = await api.call('POST', '/v1/quotes', { side: 'short', sizeLots: 50, maxPremiumMicro: 20_000_000 }, { token });
  const it = await api.call('POST', '/v1/intents', { clientIntentId: 'browser-intent-000002', quoteId: q.body.quoteId }, { token });
  assert.equal((await api.call('GET', `/v1/intents/${it.body.intentId}`, null, { token: otherToken })).status, 404);
  assert.equal((await api.call('POST', '/v1/intents', { clientIntentId: 'browser-intent-000003', quoteId: q.body.quoteId }, { token: otherToken })).status, 404);
  const bad = await api.call('POST', '/v1/quotes', { side: 'sideways' }, { token });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'invalid-input');
  await api.call('POST', '/fixture/control', { entriesPaused: true });
  const paused = await api.call('POST', '/v1/quotes', { side: 'long', sizeLots: 100, maxPremiumMicro: 50_000_000 }, { token });
  assert.equal(paused.body.reason, 'entries-paused');
  const markets = await api.call('GET', '/v1/markets');
  assert.equal(markets.body.entriesPaused, true);
  assert.ok(markets.body.markets.every(m => m.enterable === false));
});

// Reads server-sent events from a fetch stream until `until` returns true for a frame.
async function readEvents(res, until, timeoutMs = 3000) {
  const reader = res.body.getReader(), dec = new TextDecoder(), events = [];
  let buf = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, i); buf = buf.slice(i + 2);
      const ev = /^event: (.*)$/m.exec(frame)?.[1], data = /^data: (.*)$/m.exec(frame)?.[1];
      if (!ev) continue;
      events.push({ event: ev, data: JSON.parse(data) });
      if (until(events)) { await reader.cancel().catch(() => {}); return events; }
    }
  }
  await reader.cancel().catch(() => {});
  return events;
}

test('live stream: markets for everyone, positions with the money split for the session owner, ends on sign-out, bounded', async t => {
  const api = await start({ intervalMs: 50, maxPerOwner: 2, maxTotal: 3 });
  t.after(() => api.server.close());
  const open = token => fetch(api.origin + '/v1/stream', { headers: token ? { authorization: `Bearer ${token}` } : {} });

  const anonRes = await open();
  assert.equal(anonRes.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const anon = await readEvents(anonRes, ev => ev.length >= 2);
  assert.equal(anon[0].event, 'snapshot');
  assert.ok(anon[0].data.markets.markets.length > 0 && anon[0].data.slot > 0);
  assert.equal(anon[0].data.wallet, null);
  assert.equal(anon[0].data.positions, undefined, 'no positions without a session');

  // Open and finalize one hedged position, then watch it on the stream.
  const w = wallet(), token = await login(api, w);
  const q = await api.call('POST', '/v1/quotes', { side: 'long', sizeLots: 100, maxPremiumMicro: 50_000_000, leverage: 3 }, { token });
  const it = await api.call('POST', '/v1/intents', { clientIntentId: 'stream-intent-000001', quoteId: q.body.quoteId }, { token });
  await api.call('POST', `/v1/intents/${it.body.intentId}/signed`, { signedTransaction: wire(w, it.body) }, { token });
  api.advance(4000);
  assert.equal((await api.call('GET', `/v1/intents/${it.body.intentId}`, null, { token })).body.state, 'finalized');

  const mine = await readEvents(await open(token), ev => ev.some(e => e.data.positions?.length));
  const snap = mine.at(-1).data, pos = snap.positions[0];
  assert.equal(snap.wallet, w.owner);
  assert.equal(snap.intents.length, 1);
  assert.equal(pos.asOf.slot, snap.slot);
  const m = pos.money;
  assert.ok(m.perp.marginUsd > 0 && m.perp.inUsd === Math.round((m.perp.marginUsd + m.perp.feeUsd) * 100) / 100);
  assert.ok(Math.abs(m.perp.marginUsd - pos.perp.entryPriceUsd * pos.perp.quantityBase / 3) < 0.01, 'margin = notional / leverage');
  assert.equal(m.hedge.inMicro, it.body.fields.amountInMicro, 'hedge in = the premium the wallet signed for');
  assert.equal(m.hedge.basis, 'sell-value');
  assert.equal(m.perp.nowUsd, Math.round((m.perp.inUsd + pos.live.paperPerpPnlUsd) * 100) / 100);

  // Cap: two streams per owner.
  const a = await open(token), b = await open(token), c = await open(token);
  assert.equal(c.status, 429);
  // Sign-out ends the owner's open streams with an explicit event.
  await api.call('POST', '/v1/auth/logout', {}, { token, headers: { 'content-type': 'application/json', origin: api.origin } });
  for (const r of [a, b]) {
    const ev = await readEvents(r, e => e.some(x => x.event === 'session-ended'));
    assert.equal(ev.at(-1).event, 'session-ended');
  }
});
