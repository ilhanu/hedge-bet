// Vercel function (Node.js): POST /api/drip {wallet, usdc?} -> devnet SOL for fees (+ mUSDC fallback).
// Env: HB_DRIP_KEY (devnet-only keypair, JSON byte array). RPC: same upstreams as /api/rpc.
import { createDrip, handleDrip, parseKey } from '../src/lib/drip.ts';
import { upstreamsFromEnv } from '../src/lib/rpcproxy.ts';

let drip: ReturnType<typeof createDrip> | null | undefined;
function get() {
  if (drip !== undefined) return drip;
  const env = process.env as Record<string, string | undefined>;
  if (env.VITE_CLUSTER === 'mainnet' || !env.HB_DRIP_KEY) return (drip = null);
  try { drip = createDrip({ rpcUrls: upstreamsFromEnv(env), key: parseKey(env.HB_DRIP_KEY) }); } catch { drip = null; }
  return drip;
}

async function handle(req: Request): Promise<Response> {
  const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown';
  const { status, body } = await handleDrip(get(), req.method, req.method === 'POST' ? await req.text() : '', ip);
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
export const POST = handle;
export const GET = handle;
