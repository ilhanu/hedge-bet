// Server-side RPC proxy: keeps provider keys off the client. Only the JSON-RPC methods the app uses
// are forwarded, getProgramAccounts only for pm-AMM market scans, with ordered upstream fallback and a
// best-effort per-client rate limit. Pure Web APIs: runs on Vercel (edge) and in the Vite dev server.

export const PM_AMM_PROGRAM = 'GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y';
export const ALLOWED = new Set([
  'getAccountInfo', 'getMultipleAccounts', 'getBalance', 'getTokenAccountBalance', 'getTokenAccountsByOwner', 'getProgramAccounts',
  'getLatestBlockhash', 'getBlockHeight', 'getSlot', 'getSignatureStatuses', 'getMinimumBalanceForRentExemption',
  'simulateTransaction', 'sendTransaction', 'getFeeForMessage', 'getRecentPrioritizationFees',
]);
const MAX_BATCH = 20;
const MAX_BODY = 64 * 1024;
const PROVIDER_DOWN = new Set([-32401, -32402, -32403, -32429, -32005]);
const UNSUPPORTED = new Set([-32600, -32601]);

type Call = { jsonrpc?: string; id?: unknown; method?: string; params?: unknown[] };
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** Why a single call is refused, or null if it may be forwarded. */
export function refuse(c: Call): string | null {
  if (!c || typeof c.method !== 'string') return 'invalid request';
  if (!ALLOWED.has(c.method)) return 'method not allowed: ' + c.method;
  if (c.method === 'getProgramAccounts') {
    const [program, cfg] = (c.params ?? []) as [string, any];
    if (program !== PM_AMM_PROGRAM) return 'getProgramAccounts only for pm-AMM';
    const filters: any[] = cfg?.filters ?? [];
    if (!filters.some((f) => Number(f?.dataSize) === 443)) return 'getProgramAccounts needs the market dataSize filter';
    if (!filters.some((f) => f?.memcmp)) return 'getProgramAccounts needs a memcmp filter';
  }
  return null;
}

/** Fixed-window limiter per key (per proxy instance: best effort, stops casual draining). */
export function createLimiter(limit: number, windowMs: number, now = () => Date.now()) {
  const hits = new Map<string, { n: number; start: number }>();
  return (key: string): boolean => {
    const t = now();
    const h = hits.get(key);
    if (!h || t - h.start >= windowMs) { hits.set(key, { n: 1, start: t }); if (hits.size > 10_000) hits.clear(); return true; }
    h.n++;
    return h.n <= limit;
  };
}

export interface ProxyOptions { upstreams: string[]; fetch?: typeof fetch; limiter?: (key: string) => boolean; timeoutMs?: number }

export function createRpcProxy({ upstreams, fetch: f = fetch, limiter = createLimiter(60, 10_000), timeoutMs = 4000 }: ProxyOptions) {
  if (!upstreams.length) throw new Error('rpc proxy: no upstreams configured');
  let current = 0, since = 0;
  // Every visitor runs the same market scan: serve identical getProgramAccounts calls from a short cache.
  const scanCache = new Map<string, { at: number; result: unknown }>();
  const SCAN_TTL = 20_000;

  async function forward(body: string): Promise<{ status: number; text: string }> {
    let parsed: any = null;
    try { parsed = JSON.parse(body); } catch { /* validated by the caller */ }
    const single = parsed && !Array.isArray(parsed) && parsed.method === 'getProgramAccounts' ? parsed : null;
    const key = single ? JSON.stringify(single.params) : null;
    if (key) {
      const hit = scanCache.get(key);
      if (hit && Date.now() - hit.at < SCAN_TTL) return { status: 200, text: JSON.stringify({ jsonrpc: '2.0', id: single.id ?? null, result: hit.result }) };
    }
    const out = await forwardRaw(body);
    if (key && out.status === 200) {
      try { const j = JSON.parse(out.text); if (j && 'result' in j) { scanCache.set(key, { at: Date.now(), result: j.result }); if (scanCache.size > 50) scanCache.clear(); } } catch { /* not cacheable */ }
    }
    return out;
  }

  async function forwardRaw(body: string): Promise<{ status: number; text: string }> {
    if (current !== 0 && Date.now() - since > 120_000) current = 0;
    const order = [current, ...upstreams.map((_, i) => i).filter((i) => i !== current)];
    let last: { status: number; text: string } | null = null;
    for (const i of order) {
      try {
        const r = await f(upstreams[i], { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(timeoutMs) });
        const text = await r.text();
        if (!r.ok) { if (i === current) { current = (i + 1) % upstreams.length; since = Date.now(); } last = { status: 502, text }; continue; }
        const codes = [JSON.parse(text)].flat().map((x: any) => Number(x?.error?.code)).filter((x) => !Number.isNaN(x));
        if (codes.some((c) => PROVIDER_DOWN.has(c))) { if (i === current) { current = (i + 1) % upstreams.length; since = Date.now(); } last = { status: 200, text }; continue; }
        if (codes.length && codes.every((c) => UNSUPPORTED.has(c))) { last = { status: 200, text }; continue; }
        return { status: 200, text };
      } catch { if (i === current) { current = (i + 1) % upstreams.length; since = Date.now(); } }
    }
    return last ?? { status: 502, text: JSON.stringify(rpcError(null, -32000, 'all RPC upstreams failed')) };
  }

  /** Handle one HTTP request body; clientKey is used for rate limiting (e.g. client IP). */
  return async function handle(method: string, raw: string, clientKey: string): Promise<{ status: number; text: string }> {
    const json = (status: number, v: unknown) => ({ status, text: JSON.stringify(v) });
    if (method !== 'POST') return json(405, rpcError(null, -32600, 'POST only'));
    if (raw.length > MAX_BODY) return json(413, rpcError(null, -32600, 'request too large'));
    if (!limiter(clientKey)) return json(429, rpcError(null, -32429, 'rate limited, slow down'));
    let parsed: Call | Call[];
    try { parsed = JSON.parse(raw); } catch { return json(400, rpcError(null, -32700, 'parse error')); }
    const calls = Array.isArray(parsed) ? parsed : [parsed];
    if (!calls.length || calls.length > MAX_BATCH) return json(400, rpcError(null, -32600, 'batch size 1..' + MAX_BATCH));
    for (const c of calls) { const why = refuse(c); if (why) return json(403, rpcError(c?.id, -32601, why)); }
    return forward(raw);
  };
}

export const PUBLIC_DEVNET = 'https://api.devnet.solana.com';

/**
 * Upstreams from env: RPC_UPSTREAMS (comma list) or ORBITFLARE_RPC_URL then HELIUS_RPC_URL. On devnet the
 * keyless public endpoint is always the last resort, so a missing or wrong key degrades instead of breaking
 * (disable with RPC_PUBLIC_FALLBACK=0).
 */
export function upstreamsFromEnv(env: Record<string, string | undefined>): string[] {
  const list = env.RPC_UPSTREAMS ? env.RPC_UPSTREAMS.split(',') : [env.ORBITFLARE_RPC_URL, env.HELIUS_RPC_URL];
  const out = list.map((s) => (s ?? '').trim()).filter(Boolean);
  if (env.VITE_CLUSTER !== 'mainnet' && env.RPC_PUBLIC_FALLBACK !== '0' && !out.includes(PUBLIC_DEVNET)) out.push(PUBLIC_DEVNET);
  return out;
}

/** Probe every upstream with getSlot. Reports hosts only, never keys or query strings. */
export async function upstreamHealth(upstreams: string[], f: typeof fetch = fetch) {
  return Promise.all(upstreams.map(async (u) => {
    const host = (() => { try { return new URL(u).host; } catch { return 'invalid url'; } })();
    const t0 = Date.now();
    try {
      const r = await f(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot' }) });
      const text = await r.text();
      let j: any = null; try { j = JSON.parse(text); } catch { /* not json */ }
      const ok = r.ok && typeof j?.result === 'number';
      return { host, ok, ms: Date.now() - t0, error: ok ? undefined : (j?.error?.message ?? 'HTTP ' + r.status + ' ' + text.slice(0, 60)) };
    } catch (e) { return { host, ok: false, ms: Date.now() - t0, error: String((e as Error).message ?? e) }; }
  }));
}

export const SCAN_PREFIXES = ['SOL', 'Will SOL', 'TW:SOL', 'BTC', 'Will BTC', 'TW:BTC'];
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * One pm-AMM market scan (unresolved markets in a collateral whose name starts with prefix), tried on each
 * upstream in order. Used by GET /api/scan, which the CDN caches so visitors share one scan.
 */
export async function scanMarkets(upstreams: string[], prefix: string, mint: string, f: typeof fetch = fetch): Promise<{ status: number; body: unknown }> {
  if (!SCAN_PREFIXES.includes(prefix) || !BASE58.test(mint)) return { status: 400, body: { error: 'bad prefix or mint' } };
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getProgramAccounts', params: [PM_AMM_PROGRAM, { encoding: 'base64', filters: [
    { dataSize: 443 },
    { memcmp: { offset: 48, bytes: mint, encoding: 'base58' } },
    { memcmp: { offset: 312, bytes: '1', encoding: 'base58' } },
    { memcmp: { offset: 315, bytes: btoa(prefix), encoding: 'base64' } },
  ] }] });
  for (const u of upstreams) {
    try {
      const r = await f(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      if (!r.ok) continue;
      const j: any = await r.json();
      if (Array.isArray(j?.result)) return { status: 200, body: { rows: j.result, at: Date.now() } };
    } catch { /* next upstream */ }
  }
  return { status: 502, body: { error: 'all RPC upstreams failed' } };
}
