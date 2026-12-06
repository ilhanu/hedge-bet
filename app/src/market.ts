// React bindings for the live Phoenix feed.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { feed } from './chain';
import { fetchCandles } from './lib/feed.ts';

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
