// Runtime configuration. Everything is public: the app has no server and holds no secrets.
const env = import.meta.env;
export const RPC_URL: string = env.VITE_RPC_URL || 'https://api.mainnet-beta.solana.com';
export const CHAIN = 'solana:mainnet';
/** Only markets created by this authority are shown (the catalog is checked against chain). */
export const MARKET_AUTHORITY: string = env.VITE_MARKET_AUTHORITY || '';
export const CATALOG_URL: string = env.VITE_CATALOG_URL || '/markets.json';
export const PRIORITY_MICROLAMPORTS = Number(env.VITE_PRIORITY_MICROLAMPORTS || 20_000);
export const EXPLORER = (sig: string) => 'https://solscan.io/tx/' + sig + (RPC_URL.includes('127.0.0.1') ? '?cluster=custom&customUrl=' + encodeURIComponent(RPC_URL) : '');
