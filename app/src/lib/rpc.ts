// RPC with ordered providers: the first is used for everything; later ones are fallbacks.
//  - transport failures (network, HTTP 401/403/429/5xx) and provider auth/rate-limit JSON-RPC errors
//    switch traffic to the next provider for a while, then the primary is retried;
//  - "method not supported" errors (e.g. requestAirdrop on a paid RPC) fall through to the next
//    provider for that one call only, without moving regular traffic off the primary;
//  - normal JSON-RPC results and program/simulation errors are returned as-is.
import { createDefaultRpcTransport, createSolanaRpcFromTransport } from '@solana/kit';

export const RETRY_PRIMARY_MS = 2 * 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UNSUPPORTED = new Set([-32600, -32601]);                       // invalid request / method not found
const PROVIDER_DOWN = new Set([-32401, -32402, -32403, -32429, -32005]); // missing/invalid key, forbidden, rate limited, node behind

export function createPicker(n: number, now = () => Date.now()) {
  let current = 0, since = 0;
  return {
    order(): number[] {
      if (current !== 0 && now() - since > RETRY_PRIMARY_MS) current = 0;
      return [current, ...Array.from({ length: n }, (_, i) => i).filter((i) => i !== current)];
    },
    failed(i: number) { if (i === current && n > 1) { current = (i + 1) % n; since = now(); } },
    get current() { return current; },
  };
}

type Verdict = 'ok' | 'skip' | 'down';
const judge = (body: any): Verdict => {
  const raw = body?.error?.code;
  if (raw === undefined || raw === null) return 'ok';
  const code = Number(raw); // kit's transport parses large/negative integers as bigint
  if (UNSUPPORTED.has(code)) return 'skip';
  if (PROVIDER_DOWN.has(code)) return 'down';
  return 'ok';
};

export function createFallbackRpc(urls: string[]) {
  if (!urls.length) throw new Error('no RPC URLs configured');
  const transports = urls.map((url) => createDefaultRpcTransport({ url }));
  const pick = createPicker(urls.length);
  const transport = (async (config: any) => {
    let last: any, err: unknown;
    // All providers failing at once is usually a burst rate limit: retry the round twice with backoff.
    for (let round = 0; round < 3; round++) {
    if (round) await sleep(400 * 2 ** round);
    last = undefined; err = undefined;
    for (const i of pick.order()) {
      try {
        const body = await transports[i](config);
        const v = judge(body);
        if (v === 'ok') return body;
        if (v === 'down') pick.failed(i);
        last = body;
      } catch (e) { err = e; pick.failed(i); }
    }
    if (last) return last;
    }
    throw err;
  }) as any;
  return createSolanaRpcFromTransport(transport);
}

/** fetch() for web3.js Connection with the same provider order and rules. */
export function createFallbackFetch(urls: string[]) {
  const pick = createPicker(urls.length);
  return async (_input: unknown, init?: RequestInit): Promise<Response> => {
    let last: Response | undefined, err: unknown;
    for (let round = 0; round < 3; round++) {
    if (round) await sleep(400 * 2 ** round);
    last = undefined; err = undefined;
    for (const i of pick.order()) {
      try {
        const r = await fetch(urls[i], init);
        if (!r.ok) { pick.failed(i); last = r; continue; }
        const v = judge(await r.clone().json().catch(() => null));
        if (v === 'ok') return r;
        if (v === 'down') pick.failed(i);
        last = r;
      } catch (e) { err = e; pick.failed(i); }
    }
    if (last && last.status !== 429 && last.status < 500) return last;
    }
    if (last) return last;
    throw err;
  };
}
