// React bindings for the live Phoenix feed.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { feed } from './chain';
import { fetchCandles, fetchStats, type MarketStats } from './lib/feed.ts';

export function useFeed() {
  return useSyncExternalStore(feed.subscribe, feed.get);
}

/** Start the socket once; reconnect right away when the tab becomes visible or the network returns. */
export function useFeedLifecycle() {
  useEffect(() => {
    feed.start();
    const wake = () => { if (document.visibilityState === 'visible') feed.wake(); };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    return () => { document.removeEventListener('visibilitychange', wake); window.removeEventListener('online', wake); };
  }, []);
}

export interface DayStats { open: number; high: number; low: number; volume: number }
/** 24h open/high/low/volume from hourly candles, refreshed every minute. */
export function useDayStats(): DayStats | null {
  const [s, setS] = useState<DayStats | null>(null);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const c = (await fetchCandles('SOL', '1h', 25)).slice(-24);
        if (alive && c.length) setS({ open: c[0].o, high: Math.max(...c.map((x) => x.h)), low: Math.min(...c.map((x) => x.l)), volume: c.reduce((a, x) => a + x.v, 0) });
      } catch { /* stats are optional */ }
    };
    load(); const t = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  return s;
}

/** Last price direction for a brief up/down flash. */
export function useTickDirection(value: number): 'up' | 'down' | null {
  const [state, setState] = useState<{ v: number; dir: 'up' | 'down' | null }>({ v: value, dir: null });
  useEffect(() => {
    if (!value || value === state.v) return;
    setState({ v: value, dir: state.v && value < state.v ? 'down' : 'up' });
    const t = setTimeout(() => setState((s) => ({ ...s, dir: null })), 700);
    return () => clearTimeout(t);
  }, [value]);
  return state.dir;
}

/** Phoenix mainnet stats (funding, OI, volume), shared by all components, refreshed every 30s. */
let stats: MarketStats | null = null;
const statSubs = new Set<() => void>();
let statTimer: any = null, statLoadedAt = 0;
async function loadStats() {
  if (Date.now() - statLoadedAt < 20_000) return;
  statLoadedAt = Date.now();
  try { stats = await fetchStats('SOL'); statSubs.forEach((f) => f()); } catch { statLoadedAt = Date.now() - 10_000; /* retry in ~10s */ }
}
// Module-level (stable) subscribe: an inline one would resubscribe, and refetch, on every render.
function subscribeStats(f: () => void) {
  statSubs.add(f);
  if (!statTimer) { loadStats(); statTimer = setInterval(loadStats, 30_000); }
  return () => { statSubs.delete(f); };
}
const getStats = () => stats;
export function useMarketStats(): MarketStats | null {
  return useSyncExternalStore(subscribeStats, getStats);
}

/** ms until the next full hour, when Phoenix settles funding. */
export function useNextFunding(): number {
  const [ms, setMs] = useState(() => 3_600_000 - (Date.now() % 3_600_000));
  useEffect(() => { const t = setInterval(() => setMs(3_600_000 - (Date.now() % 3_600_000)), 1000); return () => clearInterval(t); }, []);
  return ms;
}
