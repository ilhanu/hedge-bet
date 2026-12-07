// Live Phoenix market data over WebSocket (perp-api.phoenix.trade/v1/ws): L2 book, mark price and
// candles for one symbol. Plain WebSocket, no SDK: the protocol is three JSON subscriptions.
// Reconnects with backoff, resubscribes, and treats a silent socket as dead. Runs in browsers and in
// Node (global WebSocket), so it is unit-testable with a fake socket.
import type { Book } from './hedge.ts';

export const PHOENIX_WS = 'wss://perp-api.phoenix.trade/v1/ws';
export const PHOENIX_REST = 'https://perp-api.phoenix.trade';
export const TIMEFRAMES = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];
export const TF_MS: Record<Timeframe, number> = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '1h': 3600e3, '4h': 14400e3, '1d': 86400e3 };

export interface Candle { t: number; o: number; h: number; l: number; c: number; v: number } // t: ms, bucket start
export type FeedStatus = 'connecting' | 'live' | 'reconnecting' | 'offline';

export interface FeedState {
  status: FeedStatus;
  book: Book | null;
  bookAt: number;          // ms, local receive time of the last book
  mark: number;            // Phoenix mark price (0 until known)
  mid: number;             // book mid (0 until known)
  candles: Candle[];       // ascending, current timeframe
  timeframe: Timeframe;
  lastMessageAt: number;
  version: number;         // bumps on every change, for cheap change detection
}

/** Phoenix candles carry both trade and mark OHLC. Trades are sparse, so prefer mark prices. */
export function normCandle(raw: any): Candle {
  const t = Number(raw.time);
  const pick = (mark: unknown, trade: unknown) => (Number.isFinite(Number(mark)) && Number(mark) > 0 ? Number(mark) : Number(trade));
  return {
    t: t < 1e12 ? t * 1000 : t,
    o: pick(raw.markOpen, raw.open), h: pick(raw.markHigh, raw.high), l: pick(raw.markLow, raw.low), c: pick(raw.markClose, raw.close),
    v: Number(raw.volumeQuote ?? 0),
  };
}

/** Insert or replace a candle by bucket start, keep ascending order and at most max candles. */
export function mergeCandle(list: Candle[], c: Candle, max = 600): Candle[] {
  const last = list[list.length - 1];
  if (last && c.t === last.t) return [...list.slice(0, -1), c];
  if (!last || c.t > last.t) return (list.length >= max ? list.slice(list.length - max + 1) : list).concat(c);
  const i = list.findIndex((x) => x.t === c.t);
  if (i < 0) return list; // older than our window and unknown: ignore
  const next = list.slice(); next[i] = c; return next;
}

const levels = (rows: any[]): { price: number; size: number }[] =>
  (rows ?? []).map((r: any) => (Array.isArray(r) ? { price: Number(r[0]), size: Number(r[1]) } : { price: Number(r.price), size: Number(r.size) }))
    .filter((l) => l.price > 0 && l.size > 0);

export async function fetchCandles(symbol: string, tf: Timeframe, limit = 300, fetchImpl: typeof fetch = fetch, apiUrl = PHOENIX_REST): Promise<Candle[]> {
  const r = await fetchImpl(apiUrl + '/v1/candles/' + symbol + '?timeframe=' + tf + '&limit=' + limit);
  if (!r.ok) throw new Error('Phoenix candles ' + r.status);
  const rows = (await r.json()) as any[];
  return rows.map(normCandle).filter((c) => c.c > 0).sort((a, b) => a.t - b.t);
}

export interface MarketStats { mark: number; oracle: number; prevDayMark: number; openInterest: number; dayVolumeUsd: number; fundingPerHour: number; at: number }

/** Phoenix mainnet stats for all markets. Phoenix reports funding percent per hour; we use a fraction. */
export async function fetchStats(fetchImpl: typeof fetch = fetch, apiUrl = PHOENIX_REST): Promise<Record<string, MarketStats>> {
  const r = await fetchImpl(apiUrl + '/v1/markets/stats/latest');
  if (!r.ok) throw new Error('Phoenix stats ' + r.status);
  const { markets } = await r.json();
  if (!Array.isArray(markets)) throw new Error('Phoenix stats: no markets');
  return Object.fromEntries(markets.filter(m => typeof m?.symbol === 'string').map(m => [m.symbol, {
    mark: Number(m.mark_price), oracle: Number(m.oracle_price), prevDayMark: Number(m.prev_day_mark_price),
    openInterest: Number(m.open_interest), dayVolumeUsd: Number(m.day_volume_usd),
    fundingPerHour: Number(m.current_funding_rate) / 100, at: Number(m.timestamp_ms),
  }]));
}

export interface FeedOptions {
  symbol: string;
  url?: string;
  timeframe?: Timeframe;
  WebSocketImpl?: any;            // defaults to globalThis.WebSocket
  fetchImpl?: typeof fetch;
  staleMs?: number;               // no message for this long -> reconnect
  now?: () => number;
}

export function createFeed(opts: FeedOptions) {
  const { symbol, url = PHOENIX_WS, staleMs = 15_000 } = opts;
  const WS = opts.WebSocketImpl ?? (globalThis as any).WebSocket;
  const fetchImpl: typeof fetch = opts.fetchImpl ?? ((input: any, init?: any) => fetch(input, init));
  const now = opts.now ?? Date.now;
  let state: FeedState = { status: 'connecting', book: null, bookAt: 0, mark: 0, mid: 0, candles: [], timeframe: opts.timeframe ?? '15m', lastMessageAt: 0, version: 0 };
  const listeners = new Set<() => void>();
  let ws: any = null, attempt = 0, closed = true;
  let retryTimer: any = null, staleTimer: any = null, historySeq = 0;

  const set = (patch: Partial<FeedState>) => { state = { ...state, ...patch, version: state.version + 1 }; listeners.forEach((l) => l()); };
  const send = (msg: unknown) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  const subs = () => [
    { channel: 'l2Book', coin: symbol },
    { channel: 'markPrice', symbol },
    { channel: 'candles', symbol, timeframe: state.timeframe },
  ];

  const cache = new Map<Timeframe, { at: number; candles: Candle[] }>();
  async function loadHistory(tf: Timeframe, attempt = 0): Promise<void> {
    const seq = ++historySeq;
    const hit = cache.get(tf);
    if (hit && now() - hit.at < 60_000) { set({ candles: hit.candles }); }
    try {
      const hist = await fetchCandles(symbol, tf, 300, fetchImpl);
      cache.set(tf, { at: now(), candles: hist });
      if (seq !== historySeq || closed) return;
      // Keep live candles that are newer than the snapshot.
      let merged = hist;
      for (const c of state.candles) if (!hist.length || c.t >= hist[hist.length - 1].t) merged = mergeCandle(merged, c);
      set({ candles: merged });
    } catch {
      // Rate limited or offline: retry with backoff while this timeframe is still selected.
      if (attempt < 4 && !closed) setTimeout(() => { if (state.timeframe === tf && seq === historySeq) loadHistory(tf, attempt + 1); }, 1500 * 2 ** attempt);
    }
  }

  function onMessage(data: string) {
    let m: any;
    try { m = JSON.parse(data); } catch { return; }
    const t = now();
    state.lastMessageAt = t;
    if (m.channel === 'l2Book' && (m.coin ?? m.market) === symbol) {
      const book = { bids: levels(m.bids), asks: levels(m.asks) };
      if (!book.bids.length || !book.asks.length) return;
      set({ book, bookAt: t, mid: (book.bids[0].price + book.asks[0].price) / 2, status: 'live' });
    } else if (m.channel === 'markPrice' && m.symbol === symbol) {
      const mark = Number(m.markPrice);
      if (mark > 0 && (mark !== state.mark || state.status !== 'live')) set({ mark, status: 'live' });
    } else if (m.channel === 'candle' && m.symbol === symbol && m.timeframe === state.timeframe && m.candle) {
      const c = normCandle(m.candle);
      if (c.c > 0) set({ candles: mergeCandle(state.candles, c), status: 'live' });
    }
  }

  function armStale() {
    clearTimeout(staleTimer);
    staleTimer = setTimeout(() => {
      if (closed) return;
      if (now() - state.lastMessageAt >= staleMs) { try { ws?.close(); } catch { /* ignore */ } }
      else armStale();
    }, staleMs);
  }

  function connect() {
    if (closed) return;
    if (!WS) { set({ status: 'offline' }); return; }
    clearTimeout(retryTimer);
    const sock = new WS(url);
    ws = sock;
    sock.onopen = () => {
      if (ws !== sock) return;
      attempt = 0;
      state.lastMessageAt = now();
      for (const s of subs()) send({ type: 'subscribe', subscription: s });
      armStale();
    };
    sock.onmessage = (e: any) => { if (ws === sock) onMessage(typeof e.data === 'string' ? e.data : String(e.data)); };
    sock.onerror = () => { /* onclose follows */ };
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null; clearTimeout(staleTimer);
      if (closed) return;
      attempt++;
      set({ status: attempt > 4 ? 'offline' : 'reconnecting' });
      const delay = Math.min(10_000, 500 * 2 ** Math.min(attempt, 5)) * (0.75 + Math.random() * 0.5);
      retryTimer = setTimeout(connect, delay);
    };
  }

  return {
    get: () => state,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    start() { if (!closed) return; closed = false; connect(); loadHistory(state.timeframe); },
    setTimeframe(tf: Timeframe) {
      if (tf === state.timeframe) return;
      send({ type: 'unsubscribe', subscription: { channel: 'candles', symbol, timeframe: state.timeframe } });
      set({ timeframe: tf, candles: [] });
      send({ type: 'subscribe', subscription: { channel: 'candles', symbol, timeframe: tf } });
      loadHistory(tf);
    },
    /** Reconnect immediately if the socket is down (e.g. the tab became visible again). */
    wake() { if (!ws && !closed) { attempt = 0; connect(); } },
    /** Book if it is younger than maxAgeMs, else null (callers fall back to REST). */
    freshBook(maxAgeMs = 5_000): Book | null { return state.book && now() - state.bookAt <= maxAgeMs ? state.book : null; },
    close() { closed = true; clearTimeout(retryTimer); clearTimeout(staleTimer); try { ws?.close(); } catch { /* ignore */ } ws = null; },
  };
}

export type Feed = ReturnType<typeof createFeed>;
