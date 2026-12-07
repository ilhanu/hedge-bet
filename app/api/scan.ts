// Vercel Edge Function: GET /api/scan?prefix=SOL&mint=<collateral> -> pm-AMM market accounts.
// CDN-cached for 30 s (stale up to 2 min while refreshing), so every visitor shares one chain scan.
import { scanMarkets, upstreamsFromEnv } from '../src/lib/rpcproxy.ts';

export const config = { runtime: 'edge' };

export default async function handler(req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const { status, body } = await scanMarkets(upstreamsFromEnv(process.env as Record<string, string | undefined>), q.get('prefix') ?? '', q.get('mint') ?? '');
  const cache = status === 200 ? 'public, s-maxage=30, stale-while-revalidate=120' : 'no-store';
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': cache, 'cdn-cache-control': cache } });
}
