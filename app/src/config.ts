// Runtime configuration. Everything here ends up in the public bundle: no secrets beyond
// domain-restricted RPC keys.
const env = import.meta.env;

export type Cluster = 'devnet' | 'mainnet';
/** devnet: real pm-AMM hedges (mUSDC), simulated Phoenix perps. mainnet: real Phoenix + atomic hedge. */
export const CLUSTER: Cluster = env.VITE_CLUSTER === 'mainnet' ? 'mainnet' : 'devnet';
export const PAPER_PERPS = CLUSTER === 'devnet';

/**
 * RPC endpoints the browser talks to. Default: our own /api/rpc proxy, which holds the provider keys
 * server-side (ORBITFLARE_RPC_URL, HELIUS_RPC_URL) and falls back between them. VITE_RPC_URLS is only
 * for keyless/public endpoints: anything in a VITE_ variable is readable by every visitor.
 */
const origin = typeof location !== 'undefined' ? location.origin : 'http://localhost';
// On devnet the browser can also reach the keyless public RPC directly if our proxy is down.
export const RPC_URLS: string[] = String(env.VITE_RPC_URLS || origin + '/api/rpc' + (CLUSTER === 'devnet' ? ',https://api.devnet.solana.com' : ''))
  .split(',').map((s) => s.trim()).filter(Boolean).map((u) => (u.startsWith('/') ? origin + u : u));
/** Phoenix only exists on mainnet; prices and market data come from its public API either way. */
export const PHOENIX_RPC_URL: string = env.VITE_PHOENIX_RPC_URL || 'https://api.mainnet-beta.solana.com';

export const CHAIN = CLUSTER === 'devnet' ? 'solana:devnet' : 'solana:mainnet';
export const COLLATERAL_MINT = CLUSTER === 'devnet' ? '3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ' : 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const COLLATERAL_SYMBOL = CLUSTER === 'devnet' ? 'mUSDC' : 'USDC';
export const FAUCET_URL = 'https://pm-amm-devnet.vercel.app';
export const SOL_FAUCET_URL = 'https://faucet.solana.com';
export const PRIORITY_MICROLAMPORTS = Number(env.VITE_PRIORITY_MICROLAMPORTS || (CLUSTER === 'devnet' ? 0 : 20_000));
export const EXPLORER = (sig: string) => 'https://solscan.io/tx/' + sig + (CLUSTER === 'devnet' ? '?cluster=devnet' : '');
export const EXPLORER_ADDR = (a: string) => 'https://solscan.io/account/' + a + (CLUSTER === 'devnet' ? '?cluster=devnet' : '');
export const PM_AMM_URL = 'https://predict-pm-amm.dev';
export const PHOENIX_URL = 'https://phoenix.trade';
export const BUILD = (env.VITE_BUILD || 'dev') as string;
