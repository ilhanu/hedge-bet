// Vercel Edge Function: POST /api/rpc -> RPC providers, keys from server-side env vars
// (ORBITFLARE_RPC_URL, HELIUS_RPC_URL or RPC_UPSTREAMS). Never use VITE_ vars for keys.
import { createRpcProxy, upstreamsFromEnv } from '../src/lib/rpcproxy.ts';

export const config = { runtime: 'edge' };

let proxy: ReturnType<typeof createRpcProxy> | null = null;

export default async function handler(req: Request): Promise<Response> {
  proxy ??= createRpcProxy({ upstreams: upstreamsFromEnv(process.env as Record<string, string | undefined>) });
  const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown';
  const { status, text } = await proxy(req.method, req.method === 'POST' ? await req.text() : '', ip);
  return new Response(text, { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
