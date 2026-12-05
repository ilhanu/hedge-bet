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

async function start() {
  let t = Date.UTC(2026, 11, 5, 12, 1, 0);
  const server = http.createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const venue = createFixtureVenue({ now: () => t });
  const coordinator = createIntentCoordinator({ venue });
  const auth = createWalletAuth({ origin, genesis: venue.genesis, wall: () => t });
  server.on('request', createBrowserApi({ coordinator, auth, origin, venue, fixture: true }));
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
