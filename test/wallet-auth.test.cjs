'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Keypair, PublicKey } = require('@solana/web3.js');
const { ed25519 } = require('@noble/curves/ed25519');
const { createWalletAuth } = require('../src/wallet-auth.cjs');

const origin = 'http://127.0.0.1:43919';
const genesis = Keypair.generate().publicKey.toBase58();
const sign = (message, wallet) => Buffer.from(ed25519.sign(Buffer.from(message), wallet.secretKey.slice(0, 32))).toString('base64');
const authHeader = token => ({ headers: { authorization: `Bearer ${token}` } });
function fixture() {
  let w = 1_796_390_000_000, m = 10;
  const config = { origin, genesis, wall: () => w, mono: () => m };
  const wallet = Keypair.generate();
  return { config, wallet, owner: wallet.publicKey.toBase58(), auth: createWalletAuth(config),
    move: (wallDelta, monoDelta) => { w += wallDelta; m += monoDelta; } };
}
test('wallet session verifies the exact scoped message, consumes proof once and supports logout', () => {
  const { config, auth, wallet, owner } = fixture();
  const issued = auth.issue(owner);
  assert.match(issued.message, /does not authorize a trade or any transaction/);
  for (const value of [origin, genesis, owner, issued.challenge]) assert.ok(issued.message.includes(value));
  const signature = sign(issued.message, wallet);
  for (const bad of [sign(issued.message, Keypair.generate()), sign(issued.message + '\n', wallet),
    sign(issued.message.replace(origin, 'https://other.invalid'), wallet), signature.slice(0, -2)]) {
    assert.equal(auth.exchange({ challenge: issued.challenge, signature: bad }).state, 'wallet-proof-required');
  }
  const exact = { challenge: issued.challenge, signature };
  const session = auth.exchange(exact);
  assert.equal(session.state, 'authenticated');
  assert.deepEqual(auth.authenticate(authHeader(session.token)), { owner });
  const restarted = createWalletAuth(config);
  assert.equal(restarted.exchange(exact).state, 'wallet-proof-required');
  assert.equal(restarted.authenticate(authHeader(session.token)), null);
  assert.equal(auth.exchange(exact).state, 'wallet-proof-required');
  auth.logout(authHeader(session.token));
  assert.equal(auth.authenticate(authHeader(session.token)), null);
});
test('exact expiry, monotonic expiry when wall stalls and wall regression refuse proof or session', () => {
  for (const [w, m] of [[120_000, 120_000], [0, 120_000], [-1, 1]]) {
    const { auth, wallet, owner, move } = fixture();
    const c = auth.issue(owner);
    move(w, m);
    assert.equal(auth.exchange({ challenge: c.challenge, signature: sign(c.message, wallet) }).state, 'wallet-proof-required');
  }
  const { auth, wallet, owner, move } = fixture();
  const c = auth.issue(owner);
  move(119_999, 119_999);
  const s = auth.exchange({ challenge: c.challenge, signature: sign(c.message, wallet) });
  assert.equal(s.state, 'authenticated');
  move(899_999, 899_999);
  assert.deepEqual(auth.authenticate(authHeader(s.token)), { owner });
  move(1, 1);
  assert.equal(auth.authenticate(authHeader(s.token)), null);
});
test('noncanonical, off-curve and weak wallet keys are not accepted', () => {
  const { config, auth, owner } = fixture();
  const [pda] = PublicKey.findProgramAddressSync([Buffer.from('login')], new PublicKey(owner));
  const identity = new PublicKey(Buffer.concat([Buffer.from([1]), Buffer.alloc(31)]));
  for (const key of [` ${owner}`, pda.toBase58(), identity.toBase58(), '1'.repeat(32)]) {
    assert.equal(auth.issue(key).state, 'invalid-wallet');
  }
  assert.throws(() => createWalletAuth({ ...config, origin: 'https://app.example' }), /loopback/);
  assert.throws(() => createWalletAuth({ ...config, origin: origin + '/subpath' }), /loopback/);
});
