import test from 'node:test';
import assert from 'node:assert/strict';
import { createRpcProxy, createLimiter, refuse, upstreamsFromEnv, scanMarkets, PM_AMM_PROGRAM } from '../app/src/lib/rpcproxy.ts';

const ok = (result) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
const call = (method, params = []) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });

test('proxy refuses methods and scans the app does not need', () => {
  assert.equal(refuse({ method: 'getSlot' }), null);
  assert.match(refuse({ method: 'requestAirdrop' }), /not allowed/);
  assert.match(refuse({ method: 'getProgramAccounts', params: ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', {}] }), /only for pm-AMM/);
  assert.match(refuse({ method: 'getProgramAccounts', params: [PM_AMM_PROGRAM, { filters: [{ dataSize: 443 }] }] }), /memcmp/);
  assert.equal(refuse({ method: 'getProgramAccounts', params: [PM_AMM_PROGRAM, { filters: [{ dataSize: 443 }, { memcmp: { offset: 48, bytes: 'x' } }] }] }), null);
});

test('proxy falls back to the second upstream when the first rejects the key, keys never echoed', async () => {
  const seen = [];
  const fetch = async (url) => { seen.push(url); return url.includes('primary') ? new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32402, message: 'invalid API key' } }), { status: 403 }) : ok(42); };
  const h = createRpcProxy({ upstreams: ['https://primary?api_key=SECRET1', 'https://backup?api-key=SECRET2'], fetch });
  const r = await h('POST', call('getSlot'), 'ip1');
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.text).result, 42);
  assert.deepEqual(seen.map((u) => u.split('?')[0]), ['https://primary', 'https://backup']);
  assert.ok(!r.text.includes('SECRET'));
  const denied = await h('POST', call('requestAirdrop', ['x', 1]), 'ip1');
  assert.equal(denied.status, 403);
});

test('proxy rate limits per client and rejects junk', async () => {
  const h = createRpcProxy({ upstreams: ['https://a'], fetch: async () => ok(1), limiter: createLimiter(2, 10_000) });
  assert.equal((await h('POST', call('getSlot'), 'ip')).status, 200);
  assert.equal((await h('POST', call('getSlot'), 'ip')).status, 200);
  assert.equal((await h('POST', call('getSlot'), 'ip')).status, 429);
  assert.equal((await h('POST', call('getSlot'), 'other')).status, 200);
  assert.equal((await h('GET', '', 'z')).status, 405);
  assert.equal((await h('POST', '{bad', 'z')).status, 400);
});

test('proxy abandons a stalled upstream and uses the next provider', async () => {
  const seen = [];
  const watchdog = setTimeout(() => {}, 1000); // AbortSignal.timeout uses an unref'd timer in Node.
  try {
    const h = createRpcProxy({
      upstreams: ['https://stalled', 'https://healthy'], timeoutMs: 20,
      fetch: async (url, { signal }) => {
        seen.push(url);
        if (url.endsWith('healthy')) return ok(42);
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      },
    });
    const r = await h('POST', call('getSlot'), 'ip');
    assert.equal(JSON.parse(r.text).result, 42);
    assert.deepEqual(seen, ['https://stalled', 'https://healthy']);
  } finally { clearTimeout(watchdog); }
});

test('upstreams from env keep order: OrbitFlare then Helius', () => {
  const pub = 'https://api.devnet.solana.com';
  assert.deepEqual(upstreamsFromEnv({ ORBITFLARE_RPC_URL: 'a', HELIUS_RPC_URL: 'b' }), ['a', 'b', pub]);
  assert.deepEqual(upstreamsFromEnv({ RPC_UPSTREAMS: 'x, y' }), ['x', 'y', pub]);
  assert.deepEqual(upstreamsFromEnv({}), [pub]);
  assert.deepEqual(upstreamsFromEnv({ ORBITFLARE_RPC_URL: 'a', VITE_CLUSTER: 'mainnet' }), ['a']);
  assert.deepEqual(upstreamsFromEnv({ ORBITFLARE_RPC_URL: 'a', RPC_PUBLIC_FALLBACK: '0' }), ['a']);
});

test('rpc proxy: identical market scans are served from a short cache with the caller id', async () => {
  let calls = 0;
  const f = async () => { calls++; return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: [{ pubkey: 'x' }] }), { status: 200 }); };
  const proxy = createRpcProxy({ upstreams: ['https://a'], fetch: f, limiter: () => true });
  const scan = (id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'getProgramAccounts', params: [PM_AMM_PROGRAM, { filters: [{ dataSize: 443 }, { memcmp: { offset: 0, bytes: 'a' } }] }] });
  const a = await proxy('POST', scan(1), 'ip'), b = await proxy('POST', scan(7), 'ip');
  assert.equal(calls, 1);
  assert.equal(JSON.parse(b.text).id, 7);
  assert.deepEqual(JSON.parse(b.text).result, JSON.parse(a.text).result);
});

test('scanMarkets: validates input, falls through failing upstreams, returns rows', async () => {
  const mint = '3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ';
  assert.equal((await scanMarkets(['https://a'], 'BTC', mint)).status, 400);
  assert.equal((await scanMarkets(['https://a'], 'SOL', 'nope')).status, 400);
  const seen = [];
  const f = async (u, init) => { seen.push(u); const b = JSON.parse(init.body); assert.equal(b.method, 'getProgramAccounts'); return u === 'https://bad' ? new Response('x', { status: 403 }) : new Response(JSON.stringify({ result: [{ pubkey: 'p' }] }), { status: 200 }); };
  const r = await scanMarkets(['https://bad', 'https://good'], 'SOL', mint, f);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.rows, [{ pubkey: 'p' }]);
  assert.deepEqual(seen, ['https://bad', 'https://good']);
});
