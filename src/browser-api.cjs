'use strict';
// Loopback-only HTTP adapter for the browser intent flow. Not for public exposure:
// it binds 127.0.0.1, checks Host and Origin, and serves one built single-page app.
const fs = require('node:fs');
const path = require('node:path');
const { ApiError } = require('./browser-intents.cjs');

const MAX_BODY = 16 * 1024;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.json': 'application/json', '.jpg': 'image/jpeg', '.webmanifest': 'application/manifest+json' };
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; " +
  "frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const ID = '[A-Za-z0-9_-]{8,80}';

const STREAM = { intervalMs: 1000, heartbeatMs: 15000, maxTotal: 32, maxPerOwner: 4 };

function createBrowserApi({ coordinator: co, auth, origin, venue, fixture = false, staticDir = null, stream: streamOpts = {} }) {
  const host = new URL(origin).host;
  const S = { ...STREAM, ...streamOpts };
  let dropNextSubmitResponse = false;
  const streams = new Set();

  // Live snapshots as server-sent events over a fetch stream (the session token stays in the Authorization
  // header, never in a URL). The session is re-checked on every tick; a signed-out stream gets markets only
  // and is told so. Bounded per owner and in total so an idle tab cannot pin the process.
  function openStream(req, res, owner) {
    const mine = [...streams].filter(x => x.owner === owner).length;
    if (streams.size >= S.maxTotal || (owner && mine >= S.maxPerOwner)) throw new ApiError(429, 'too-many-streams', 'Too many live streams open; close another tab or use polling.');
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-accel-buffering': 'no' });
    const entry = { owner };
    streams.add(entry);
    let seq = 0, lastBeat = Date.now();
    const write = (event, data) => { if (!res.destroyed) res.write(`event: ${event}\nid: ${++seq}\ndata: ${JSON.stringify(data)}\n\n`); };
    const tick = () => {
      try {
        if (owner && auth.authenticate(req)?.owner !== owner) { write('session-ended', { state: 'authentication-required' }); return stop(); }
        write('snapshot', { ...co.snapshot(owner), wallet: owner });
        if (Date.now() - lastBeat > S.heartbeatMs) { res.write(': keep-alive\n\n'); lastBeat = Date.now(); }
      } catch (e) { console.error('browser-api stream', e); write('error', { state: 'error', code: 'internal' }); stop(); }
    };
    const timer = setInterval(tick, S.intervalMs);
    function stop() { clearInterval(timer); streams.delete(entry); if (!res.destroyed) res.end(); }
    req.on('close', stop);
    res.on('close', stop);
    tick();
    return undefined;
  }
  const routes = [
    ['GET', /^\/v1\/health$/, false, () => ({ state: 'ok', mode: fixture ? 'fixture' : 'live', cluster: venue.cluster, genesis: venue.genesis,
      atMs: venue.clock(), notice: fixture ? 'Fixture mode: simulated venues, no network, no real funds.' : undefined })],
    ['GET', /^\/v1\/markets$/, false, () => co.markets()],
    ['GET', /^\/v1\/stream$/, 'optional', (m, b, req, owner, res) => openStream(req, res, owner)],
    ['POST', /^\/v1\/auth\/challenge$/, false, (m, b) => {
      const r = auth.issue(b.wallet);
      if (r.state !== 'sign-message') throw new ApiError(r.state === 'invalid-wallet' ? 400 : 429, r.state, 'Cannot issue a login challenge');
      return r;
    }],
    ['POST', /^\/v1\/auth\/session$/, false, (m, b) => {
      const r = auth.exchange(b);
      if (r.state !== 'authenticated') throw new ApiError(401, r.state, 'Wallet proof required');
      return r;
    }],
    ['POST', /^\/v1\/auth\/logout$/, false, (m, b, req) => { auth.logout(req); return { state: 'logged-out' }; }],
    ['GET', /^\/v1\/session$/, true, (m, b, req, owner) => ({ state: 'authenticated', wallet: owner })],
    // Quotes are browsable before sign-in; an anonymous quote is bound to the wallet that first uses it.
    ['POST', /^\/v1\/quotes$/, 'optional', (m, b, req, owner) => co.quote(owner, b)],
    ['POST', /^\/v1\/intents$/, true, (m, b, req, owner) => co.createIntent(owner, b)],
    ['GET', /^\/v1\/intents$/, true, (m, b, req, owner) => ({ intents: co.list(owner) })],
    ['GET', /^\/v1\/intents\/pending$/, true, (m, b, req, owner) => ({ intents: co.pending(owner) })],
    ['GET', new RegExp(`^/v1/intents/by-client/(${ID})$`), true, (m, b, req, owner) => co.recover(owner, m[1])],
    ['GET', new RegExp(`^/v1/intents/(${ID})$`), true, (m, b, req, owner) => co.status(owner, m[1])],
    ['POST', new RegExp(`^/v1/intents/(${ID})/signed$`), true, (m, b, req, owner, res) => {
      const out = co.submit(owner, m[1], b);
      if (fixture && dropNextSubmitResponse) {
        // Truncate the reply after the work is done. (A bare reset is retried by browsers, which the
        // idempotent replay then answers; a truncated body is the case the client must recover from.)
        dropNextSubmitResponse = false;
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.write('{"state":');
        setTimeout(() => res.destroy(), 20);
        return undefined;
      }
      return out;
    }],
    ['POST', new RegExp(`^/v1/intents/(${ID})/reject$`), true, (m, b, req, owner) => co.reject(owner, m[1])],
    ['GET', /^\/v1\/positions$/, true, (m, b, req, owner) => ({ positions: co.positions(owner) })],
    ['GET', new RegExp(`^/v1/positions/(${ID})$`), true, (m, b, req, owner) => co.position(owner, m[1])],
    ['POST', new RegExp(`^/v1/positions/(${ID})/exit-quote$`), true, (m, b, req, owner) => co.exitQuote(owner, m[1], b)],
    ['POST', new RegExp(`^/v1/positions/(${ID})/close-paper-perp$`), true, (m, b, req, owner) => co.closePaperPerp(owner, m[1])],
  ];
  if (fixture) {
    const control = () => ({ ...venue.control(), ...co.ops(), dropNextSubmitResponse, scenarios: venue.scenarios });
    routes.push(['GET', /^\/fixture\/control$/, false, control]);
    routes.push(['POST', /^\/fixture\/control$/, false, (m, b) => {
      const { entriesPaused, dropNextSubmitResponse: drop, ...rest } = b;
      try { venue.setControl(rest); } catch (e) { throw new ApiError(400, 'invalid-control', e.message); }
      if (entriesPaused !== undefined) co.setOps({ entriesPaused });
      if (drop !== undefined) dropNextSubmitResponse = !!drop;
      return control();
    }]);
  } else {
    // Operator switch for live mode belongs behind operator auth; not exposed here.
  }

  function send(res, code, value, extra = {}) {
    if (res.destroyed) return;
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra });
    res.end(JSON.stringify(value));
  }
  function serveStatic(req, res) {
    if (!staticDir) return send(res, 404, { state: 'not-found' });
    const url = new URL(req.url, origin);
    let rel = decodeURIComponent(url.pathname);
    if (rel.includes('\0')) return send(res, 400, { state: 'bad-path' });
    let file = path.resolve(staticDir, `.${rel}`);
    if (!file.startsWith(path.resolve(staticDir) + path.sep) && file !== path.resolve(staticDir)) return send(res, 404, { state: 'not-found' });
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(staticDir, 'index.html');
    const type = TYPES[path.extname(file)] ?? 'application/octet-stream';
    const immutable = /\/assets\//.test(file) && !file.endsWith('.html');
    res.writeHead(200, { 'content-type': type, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      'content-security-policy': CSP, 'cross-origin-opener-policy': 'same-origin', 'x-frame-options': 'DENY',
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  }

  return async function handle(req, res) {
    if (req.headers.host !== host) return send(res, 421, { state: 'wrong-host' }); // DNS-rebinding guard
    const pathname = req.url.split('?')[0];
    if (!pathname.startsWith('/v1/') && !pathname.startsWith('/fixture/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { state: 'method-not-allowed' });
      return serveStatic(req, res);
    }
    const hit = routes.find(([method, re]) => re.test(pathname) && method === req.method);
    if (!hit) return send(res, routes.some(([, re]) => re.test(pathname)) ? 405 : 404, { state: 'not-found' });
    const [, re, needsAuth, fn] = hit;
    let body = {};
    if (req.method === 'POST') {
      if (req.headers.origin !== origin) return send(res, 403, { state: 'origin-refused' });
      if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return send(res, 415, { state: 'json-required' });
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) return send(res, 413, { state: 'body-too-large' }); chunks.push(chunk); }
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { return send(res, 400, { state: 'invalid-json' }); }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { state: 'invalid-json' });
    }
    let owner = null;
    if (needsAuth) {
      owner = auth.authenticate(req)?.owner ?? null;
      if (!owner && needsAuth !== 'optional') return send(res, 401, { state: 'authentication-required' });
    }
    try {
      const out = await fn(re.exec(pathname), body, req, owner, res);
      if (out !== undefined) send(res, 200, out);
    } catch (e) {
      if (e instanceof ApiError) return send(res, e.status, { state: 'error', code: e.code, message: e.message, ...(e.details ?? {}) });
      console.error('browser-api', e);
      send(res, 500, { state: 'error', code: 'internal', message: 'Internal error' });
    }
  };
}

module.exports = { createBrowserApi, CSP, STREAM };
