'use strict';

const http = require('node:http');
const { createWalletAuth } = require('./wallet-auth.cjs');
const { positionStatusHttp } = require('./position-status-http.cjs');

// Accept only small, length-delimited JSON. Chunked requests are unnecessary
// for authentication and are refused before accepting any body.
async function readJson(req, keys) {
  const size = req.headers['content-length'];
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
      req.headers['transfer-encoding'] || typeof size !== 'string' ||
      !/^[1-9][0-9]{0,3}$/.test(size) || Number(size) > 1024) return null;
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > Number(size)) return null;
    chunks.push(chunk);
  }
  if (length !== Number(size)) return null;
  try {
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!body || Object.keys(body).length !== keys.length ||
        !keys.every(key => Object.hasOwn(body, key) && typeof body[key] === 'string')) return null;
    return body;
  } catch { return null; }
}

function localStatusService({ origin, genesis, positionStatus, listPositions, wall, mono }) {
  const auth = createWalletAuth({ origin, genesis, wall, mono });
  const status = positionStatusHttp({ positionStatus, listPositions, authenticate: auth.authenticate, genesis });
  const host = new URL(origin).host;
  const isExactAuthPost = req => req.method === 'POST' && req.headers.origin === origin;
  async function handle(req, res) {
    const send = (code, body, close = false) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff', ...(close ? { connection: 'close' } : {}) });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== host ||
          (req.headers.origin !== undefined && req.headers.origin !== origin)) {
        return send(403, { state: 'origin-refused' }, true);
      }
      if (req.url === '/v1/positions' || req.url.startsWith('/v1/positions?') || req.url.startsWith('/v1/positions/')) return await status(req, res);
      if (!['/v1/auth/challenge', '/v1/auth/session', '/v1/auth/logout'].includes(req.url))
        return send(404, { state: 'not-found' }, true);
      if (!isExactAuthPost(req)) return send(403, { state: 'origin-refused' }, true);

      if (req.url === '/v1/auth/logout') {
        auth.logout(req);
        return send(200, { state: 'logged-out' }, true);
      }
      const issuing = req.url === '/v1/auth/challenge';
      const body = await readJson(req, issuing ? ['owner'] : ['challenge', 'signature']);
      if (!body) return send(400, { state: 'invalid-auth-request' }, true);
      const result = issuing ? auth.issue(body.owner) : auth.exchange(body);
      const code = { 'invalid-wallet': 400, 'authentication-busy': 429, 'wallet-proof-required': 401 }[result.state] || 200;
      return send(code, result);
    } catch {
      if (!res.headersSent && !res.destroyed) send(503, { state: 'status-unavailable' }, true);
    }
  }
  const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 5_000,
    connectionsCheckingInterval: 1000, keepAliveTimeout: 2000, maxHeaderSize: 8192 }, handle);
  server.maxConnections = 64;
  return server;
}

module.exports = { localStatusService };
