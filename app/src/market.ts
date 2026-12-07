// React bindings for the live Phoenix feed.
import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { venueFor } from './chain';
import type { Asset } from './lib/discover';
import { fetchCandles, fetchStats, type MarketStats } from './lib/feed.ts';

export const AssetContext = createContext<Asset>('SOL');
export const useAsset = () => useContext(AssetContext);
export const useVenue = () => venueFor(useAsset());

export function useFeed() {
  const { feed } = useVenue();
  return useSyncExternalStore(feed.subscribe, feed.get);
}

/** Start the socket once; reconnect right away when the tab becomes visible or the network returns. */
export function useFeedLifecycle() {
  const { feed } = useVenue();
  useEffect(() => {
    feed.start();
    const wake = () => { if (document.visibilityState === 'visible') feed.wake(); };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    return () => { document.removeEventListener('visibilitychange', wake); window.removeEventListener('online', wake); feed.close(); };
  }, [feed]);
}

export interface DayStats { open: number; high: number; low: number; volume: number }
/** 24h open/high/low/volume from hourly candles, refreshed every minute. */
export function useDayStats(): DayStats | null {
  const asset = useAsset();
  const [s, setS] = useState<DayStats | null>(null);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const c = (await fetchCandles(asset, '1h', 25)).slice(-24);
        if (alive && c.length) setS({ open: c[0].o, high: Math.max(...c.map((x) => x.h)), low: Math.min(...c.map((x) => x.l)), volume: c.reduce((a, x) => a + x.v, 0) });
      } catch { /* stats are optional */ }
    };
    load(); const t = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(t); };
  }, [asset]);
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

/** Both assets use the same Phoenix stats endpoint and poller. */
const statsStore = (() => {
  let stats: Record<string, MarketStats> = {}, timer: ReturnType<typeof setInterval> | undefined;
  const listeners = new Set<() => void>();
  const load = () => fetchStats().then(value => {
    stats = value;
    listeners.forEach(fn => fn());
  }).catch(() => undefined);
  return {
    get: (asset: Asset) => stats[asset] ?? null,
    subscribe(fn: () => void) {
      listeners.add(fn);
      if (!timer) { load(); timer = setInterval(load, 30_000); }
      return () => { listeners.delete(fn); if (!listeners.size) { clearInterval(timer); timer = undefined; } };
    },
  };
})();
export function useMarketStats(): MarketStats | null {
  const asset = useAsset();
  return useSyncExternalStore(statsStore.subscribe, () => statsStore.get(asset));
}

/** ms until the next full hour, when Phoenix settles funding. */
export function useNextFunding(): number {
  const [ms, setMs] = useState(() => 3_600_000 - (Date.now() % 3_600_000));
  useEffect(() => { const t = setInterval(() => setMs(3_600_000 - (Date.now() % 3_600_000)), 1000); return () => clearInterval(t); }, []);
  return ms;
}
