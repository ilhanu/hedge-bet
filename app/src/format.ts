export const utc = (ms: number) => new Date(ms).toISOString().slice(11, 19) + ' UTC';
export const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
export const usd = (n: number, d = 2) => (n < 0 ? '−' : '') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
/** $1.1k / $2.3M for space-constrained labels. */
export const usdCompact = (n: number) => '$' + Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
export const signedUsd = (n: number, d = 2) => (n > 0 ? '+' : n < 0 ? '−' : '') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
export const pct = (n: number, d = 2) => (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n * 100).toFixed(d) + '%';
export const micro = (n: number) => n / 1e6;
export const fmt = (n: number, d = 2) => n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
export const signedFmt = (n: number, d = 2) => (n > 0 ? '+' : n < 0 ? '−' : '') + fmt(Math.abs(n), d);
export const short = (s: string) => (s.length > 12 ? s.slice(0, 4) + '…' + s.slice(-4) : s);
/** Price with enough decimals for SOL ($60.93) */
export const price = (n: number) => (n ? usd(n, n < 10 ? 4 : 2) : '—');
/** "in 5h 12m", "in 3d 4h", "ended" */
export function until(endSec: number, nowMs = Date.now()) {
  const s = Math.floor(endSec - nowMs / 1000);
  if (s <= 0) return 'ended';
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return 'in ' + (d ? d + 'd ' + h + 'h' : h ? h + 'h ' + m + 'm' : m + 'm');
}
export const dateTime = (sec: number) => new Date(sec * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC';
export function countdown(ms: number) {
  if (ms <= 0) return 'now';
  const s = Math.ceil(ms / 1000), m = Math.floor(s / 60);
  return m ? m + 'm ' + String(s % 60).padStart(2, '0') + 's' : s + 's';
}
