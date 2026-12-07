// Vercel Edge Function: POST /api/rpc -> RPC providers, keys from server-side env vars
// (ORBITFLARE_RPC_URL, HELIUS_RPC_URL or RPC_UPSTREAMS). Never use VITE_ vars for keys.
// GET /api/rpc?health probes each upstream (hosts only) to check the deployment's configuration.
import { createRpcProxy, upstreamHealth, upstreamsFromEnv } from '../src/lib/rpcproxy.ts';

export const config = { runtime: 'edge' };

let proxy: ReturnType<typeof createRpcProxy> | null = null;
const env = () => process.env as Record<string, string | undefined>;

export default async function handler(req: Request): Promise<Response> {
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  if (req.method === 'GET' && new URL(req.url).searchParams.has('health')) {
    const ups = await upstreamHealth(upstreamsFromEnv(env()));
    return new Response(JSON.stringify({ ok: ups.some((u) => u.ok), upstreams: ups }), { status: 200, headers });
  }
  proxy ??= createRpcProxy({ upstreams: upstreamsFromEnv(env()) });
  const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown';
  const { status, text } = await proxy(req.method, req.method === 'POST' ? await req.text() : '', ip);
  return new Response(text, { status, headers });
}
