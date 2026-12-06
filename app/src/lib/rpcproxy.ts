// Server-side RPC proxy: keeps provider keys off the client. Only the JSON-RPC methods the app uses
// are forwarded, getProgramAccounts only for pm-AMM market scans, with ordered upstream fallback and a
// best-effort per-client rate limit. Pure Web APIs: runs on Vercel (edge) and in the Vite dev server.

export const PM_AMM_PROGRAM = 'GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y';
export const ALLOWED = new Set([
  'getAccountInfo', 'getMultipleAccounts', 'getBalance', 'getTokenAccountBalance', 'getProgramAccounts',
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

export interface ProxyOptions { upstreams: string[]; fetch?: typeof fetch; limiter?: (key: string) => boolean }

export function createRpcProxy({ upstreams, fetch: f = fetch, limiter = createLimiter(60, 10_000) }: ProxyOptions) {
  if (!upstreams.length) throw new Error('rpc proxy: no upstreams configured');
  let current = 0, since = 0;

  async function forward(body: string): Promise<{ status: number; text: string }> {
    if (current !== 0 && Date.now() - since > 120_000) current = 0;
    const order = [current, ...upstreams.map((_, i) => i).filter((i) => i !== current)];
    let last: { status: number; text: string } | null = null;
    for (const i of order) {
      try {
        const r = await f(upstreams[i], { method: 'POST', headers: { 'content-type': 'application/json' }, body });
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

/** Upstreams from env: RPC_UPSTREAMS (comma list) or ORBITFLARE_RPC_URL then HELIUS_RPC_URL. */
export function upstreamsFromEnv(env: Record<string, string | undefined>): string[] {
  const list = env.RPC_UPSTREAMS ? env.RPC_UPSTREAMS.split(',') : [env.ORBITFLARE_RPC_URL, env.HELIUS_RPC_URL];
  return list.map((s) => (s ?? '').trim()).filter(Boolean);
}
