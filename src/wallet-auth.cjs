'use strict';

const { createHash, createPublicKey, randomBytes, verify } = require('node:crypto');
const { ed25519 } = require('@noble/curves/ed25519');
const { PublicKey } = require('@solana/web3.js');

const opaque = /^[A-Za-z0-9_-]{43}$/;
const digest = value => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const pubkeyPrefix = Buffer.from('302a300506032b6570032100', 'hex');

function walletBytes(owner) {
  if (typeof owner !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(owner)) return null;
  try {
    const key = new PublicKey(owner);
    if (key.toBase58() !== owner) return null;
    const bytes = key.toBuffer();
    const point = ed25519.ExtendedPoint.fromHex(bytes, false);
    return point.isSmallOrder() || !point.isTorsionFree() ? null : bytes;
  } catch { return null; }
}

function createWalletAuth({ origin, genesis, wall = Date.now, mono = () => performance.now() }) {
  // A read-only local adapter, not production authentication infrastructure.
  const audience = new URL(origin);
  if (audience.origin !== origin || audience.protocol !== 'http:' || audience.hostname !== '127.0.0.1' ||
      typeof genesis !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{20,44}$/.test(genesis)) {
    throw new Error('explicit loopback origin and configured genesis required');
  }
  const challenges = new Map(), sessions = new Map();
  function now() {
    const w = wall(), m = mono();
    if (!Number.isSafeInteger(w) || w < 0 || w > 8.64e15 - 900_000 || !Number.isFinite(m) || m < 0)
      throw new Error('invalid authentication clock');
    return { w, m };
  }
  const lifetime = (t, ttl) => ({ issued: t.w, expiresAtMs: t.w + ttl, start: t.m, end: t.m + ttl });
  const live = (row, t) => row && t.w >= row.issued && t.w < row.expiresAtMs && t.m >= row.start && t.m < row.end;
  function room(map, cap, t) {
    if (map.size < cap) return true;
    for (const [k, row] of map) if (!live(row, t)) map.delete(k);
    return map.size < cap;
  }

  function issue(owner) {
    const pubkey = walletBytes(owner);
    if (!pubkey) return { state: 'invalid-wallet' };
    const t = now();
    if (!room(challenges, 512, t)) return { state: 'authentication-busy' };
    const challenge = random(), bounds = lifetime(t, 120_000);
    const message = [
      'Hedge Bet | Read-only wallet login',
      'This only grants access to position status. It does not authorize a trade or any transaction.',
      `Origin: ${origin}`, `Solana genesis: ${genesis}`, `Wallet: ${owner}`, `Nonce: ${challenge}`,
      `Issued at: ${new Date(bounds.issued).toISOString()}`, `Expires at: ${new Date(bounds.expiresAtMs).toISOString()}`,
    ].join('\n');
    challenges.set(challenge, { ...bounds, owner, pubkey, message });
    return { state: 'sign-message', challenge, message, expiresAtMs: bounds.expiresAtMs };
  }

  function exchange({ challenge, signature }) {
    const refused = { state: 'wallet-proof-required' };
    if (typeof challenge !== 'string' || !opaque.test(challenge) ||
        typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return refused;
    const t = now(), row = challenges.get(challenge);
    if (!live(row, t)) { challenges.delete(challenge); return refused; }
    const proof = Buffer.from(signature, 'base64');
    if (proof.length !== 64 || proof.toString('base64') !== signature) return refused;
    const key = createPublicKey({ format: 'der', type: 'spki', key: Buffer.concat([pubkeyPrefix, row.pubkey]) });
    if (!verify(null, Buffer.from(row.message, 'utf8'), key, proof)) return refused;
    const acceptedAt = now();
    if (!live(row, acceptedAt)) { challenges.delete(challenge); return refused; }
    if (!room(sessions, 1024, acceptedAt)) return { state: 'authentication-busy' };
    // Synchronous consume + issue in a single process. No shared/multi-instance use.
    challenges.delete(challenge);
    const token = random(), bounds = lifetime(acceptedAt, 900_000);
    sessions.set(digest(token), { ...bounds, owner: row.owner });
    return { state: 'authenticated', token, expiresAtMs: bounds.expiresAtMs };
  }

  function bearer(req) {
    const auth = req.headers.authorization;
    const match = typeof auth === 'string' && /^Bearer ([A-Za-z0-9_-]{43})$/.exec(auth);
    return match ? digest(match[1]) : null;
  }
  function authenticate(req) {
    const id = bearer(req);
    if (!id) return null;
    const row = sessions.get(id);
    if (!live(row, now())) { sessions.delete(id); return null; }
    return { owner: row.owner };
  }

  return { issue, exchange, authenticate, logout: req => { const id = bearer(req); if (id) sessions.delete(id); } };
}

module.exports = { createWalletAuth };
