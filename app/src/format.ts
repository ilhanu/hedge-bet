export const utc = (ms: number) => new Date(ms).toISOString().slice(11, 19) + ' UTC';
export const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
export const usd = (n: number, d = 2) => `$${n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
export const micro = (n: number) => n / 1e6;
export const fmt = (n: number, d = 2) => n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
export const signedFmt = (n: number, d = 2) => (n > 0 ? '+' : n < 0 ? '−' : '') + fmt(Math.abs(n), d);
export const short = (s: string) => (s.length > 12 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s);
export function countdown(ms: number) {
  if (ms <= 0) return 'now';
  const s = Math.ceil(ms / 1000), m = Math.floor(s / 60);
  return m ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}
export const marketTitle = (strikeUsd: number, outcome: 'yes' | 'no' | undefined, endTs: number) =>
  `SOL ${outcome === 'no' ? 'at or above' : 'below'} ${usd(strikeUsd)} at ${hhmm(endTs * 1000)} UTC`;
export const randomId = () => {
  const b = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_');
};
