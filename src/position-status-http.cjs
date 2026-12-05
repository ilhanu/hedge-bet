'use strict';

const { PublicKey } = require('@solana/web3.js');
const { POSITION_ID, MAX_POSITION_PAGE } = require('./position-store.cjs');

// Mount only behind real session verification. authenticate returns the
// wallet identity of the verified session, or null; never trust a request
// header containing an address. Genesis is service configuration.
function positionStatusHttp({ positionStatus, listPositions, authenticate, genesis }) {
  if (typeof positionStatus !== 'function' || typeof authenticate !== 'function' ||
      typeof genesis !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{20,44}$/.test(genesis)) {
    throw new Error('configured cluster, linked store and session verifier required');
  }
  return async function handle(req, res) {
    const send = (code, value) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(value));
    };
    const route = /^\/v1\/positions\/([A-Za-z0-9_-]{1,100})$/.exec(req.url);
    const collection = typeof listPositions === 'function' &&
      (req.url === '/v1/positions' || req.url.startsWith('/v1/positions?'));
    if ((!route && !collection) || req.method !== 'GET') return send(404, { state: 'not-found' });
    try {
      const session = await authenticate(req);
      const owner = session?.owner;
      if (typeof owner !== 'string' || owner.length > 44) return send(401, { state: 'authentication-required' });
      try {
        if (new PublicKey(owner).toBase58() !== owner) return send(401, { state: 'authentication-required' });
      } catch {
        return send(401, { state: 'authentication-required' });
      }
      if (collection) {
        const badPage = () => send(400, { state: 'invalid-position-page' });
        if (req.url.length > 256) return badPage();
        // Accept only URL-safe values in their canonical, unescaped form.
        const params = new Map();
        if (req.url.includes('?')) {
          for (const pair of req.url.slice(req.url.indexOf('?') + 1).split('&')) {
            const match = /^(after|limit)=([A-Za-z0-9_-]+)$/.exec(pair);
            if (!match || params.has(match[1])) return badPage();
            params.set(match[1], match[2]);
          }
        }
        const after = params.get('after');
        const rawLimit = params.get('limit');
        if ((after !== undefined && !POSITION_ID.test(after)) ||
            (rawLimit !== undefined && (!/^[1-9][0-9]?$/.test(rawLimit) || Number(rawLimit) > MAX_POSITION_PAGE))) {
          return badPage();
        }
        return send(200, await listPositions({ genesis, owner, after, limit: rawLimit === undefined ? undefined : Number(rawLimit) }));
      }
      const result = await positionStatus({ genesis, owner, id: route[1] });
      if (result.state === 'not-found') return send(404, { state: 'not-found' });
      if (result.state === 'reconciliation-required') return send(409, {
        state: result.state, reason: result.reason, lastAcceptedSlot: result.lastAcceptedSlot, actions: [],
      });
      return send(200, result);
    } catch {
      return send(503, { state: 'status-unavailable' });
    }
  };
}

module.exports = { positionStatusHttp };
