// Live SOL-PERP candles from the Phoenix WebSocket feed, with the trade overlaid: entry, liquidation
// and the hedge strike (shaded where the hedge pays). Plain SVG, sized to its container.
import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { TIMEFRAMES, type Candle, type Timeframe } from './lib/feed.ts';
import { pct, price } from './format';

export interface Overlays { entry?: number; liquidation?: number; strike?: number; paysBelow?: boolean; strikeNote?: string }

const PAD = { l: 8, r: 70, t: 14, b: 26 };
const SLOT = 9; // px per candle

function niceStep(range: number, target: number) {
  const raw = range / Math.max(1, target), mag = 10 ** Math.floor(Math.log10(raw)), n = raw / mag;
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
}
const timeLabel = (t: number, tf: Timeframe) => {
  const d = new Date(t);
  if (tf === '1d' || tf === '4h') return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return d.toISOString().slice(11, 16);
};

export function PriceChart({ candles, timeframe, onTimeframe, last, overlays, loading, symbol = "SOL" }: {
  candles: Candle[]; timeframe: Timeframe; onTimeframe: (tf: Timeframe) => void; last: number; overlays: Overlays; loading?: boolean; symbol?: "SOL" | "BTC";
}) {
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(720);
  const [H, setH] = useState(380);
  useEffect(() => {
    const el = box.current; if (!el) return;
    const ro = new ResizeObserver(([{ contentRect }]) => {
      if (!contentRect.width || !contentRect.height) return;
      setW(Math.round(contentRect.width));
      setH(Math.round(contentRect.height));
    });
    ro.observe(el); return () => ro.disconnect();
  }, []);
  const [hover, setHover] = useState<number | null>(null);

  const plotW = W - PAD.l - PAD.r, plotH = H - PAD.t - PAD.b;
  const n = Math.max(10, Math.floor(plotW / SLOT));
  const vis = useMemo(() => {
    const v = candles.slice(-n);
    // Let the live candle follow the mark between candle messages.
    if (v.length && last > 0) { const c = v[v.length - 1]; v[v.length - 1] = { ...c, c: last, h: Math.max(c.h, last), l: Math.min(c.l, last) }; }
    return v;
  }, [candles, n, last]);

  const geo = useMemo(() => {
    if (!vis.length) return null;
    let lo = Math.min(...vis.map((c) => c.l)), hi = Math.max(...vis.map((c) => c.h));
    const minRange = (lo + hi) / 2 * 0.004;
    if (hi - lo < minRange) { const m = (hi + lo) / 2; lo = m - minRange / 2; hi = m + minRange / 2; }
    // Overlays close to the action widen the scale; far ones are pinned to the edge instead.
    const reach = Math.max((hi - lo) * 0.9, (lo + hi) / 2 * 0.012);
    for (const v of [overlays.entry, overlays.liquidation, overlays.strike]) if (v && v > lo - reach && v < hi + reach) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    const padY = (hi - lo) * 0.08; lo -= padY; hi += padY;
    const sy = (p: number) => PAD.t + (hi - p) / (hi - lo) * plotH;
    const x0 = PAD.l + plotW - vis.length * SLOT;
    const sx = (i: number) => x0 + i * SLOT + SLOT / 2;
    const step = niceStep(hi - lo, plotH / 56);
    const ticks: number[] = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
    return { lo, hi, sy, sx, ticks };
  }, [vis, overlays, plotH, plotW]);

  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    if (!geo) return;
    const r = e.currentTarget.getBoundingClientRect();
    const px = (e.clientX - r.left) / r.width * W;
    const i = Math.round((px - geo.sx(0)) / SLOT);
    setHover(i >= 0 && i < vis.length ? i : null);
  };

  const hc = hover !== null ? vis[hover] : vis[vis.length - 1];
  const prev = hover !== null ? vis[hover - 1] : vis[vis.length - 2];
  const lastUp = vis.length ? vis[vis.length - 1].c >= vis[vis.length - 1].o : true;

  const pins = { top: 0, bottom: 0 }; // stack labels of off-scale overlays
  const line = (v: number | undefined, cls: string, label: string, note?: string) => {
    if (!geo || !v) return null;
    const inside = v >= geo.lo && v <= geo.hi;
    const y = inside ? geo.sy(v) : v > geo.hi ? PAD.t + 10 + 16 * pins.top++ : PAD.t + plotH - 10 - 16 * pins.bottom++;
    const away = last ? (v - last) / last : 0;
    return (
      <g className={'pc-ov ' + cls}>
        {inside && <line x1={PAD.l} x2={PAD.l + plotW} y1={y} y2={y} />}
        <g transform={'translate(' + (PAD.l + plotW - 6) + ',' + y + ')'}>
          <text textAnchor="end" dy={inside ? -5 : 4}>{(inside ? '' : v > geo.hi ? '↑ ' : '↓ ') + label + ' ' + price(v) + (inside ? '' : ' (' + pct(away, 1) + ')') + (note ? ' · ' + note : '')}</text>
        </g>
      </g>
    );
  };

  // x-axis labels roughly every 110px
  const every = Math.max(1, Math.round(110 / SLOT));
  const zone = geo && overlays.strike ? (() => {
    const s = Math.min(Math.max(overlays.strike!, geo.lo), geo.hi);
    const y = geo.sy(s);
    return overlays.paysBelow ? { y, h: PAD.t + plotH - y } : { y: PAD.t, h: y - PAD.t };
  })() : null;

  return (
    <div className="pc">
      <div className="pc-head">
        <div className="pc-ohlc" aria-live="off">
          {hc ? <>
            <span>O <b>{price(hc.o)}</b></span><span>H <b>{price(hc.h)}</b></span><span>L <b>{price(hc.l)}</b></span><span>C <b>{price(hc.c)}</b></span>
            {prev && <span className={hc.c >= prev.c ? 'is-up' : 'is-down'}>{pct((hc.c - prev.c) / prev.c)}</span>}
          </> : <span className="hb-caption">{symbol}/USD · Phoenix mark price</span>}
        </div>
        <div className="seg" role="tablist" aria-label="Timeframe">
          {TIMEFRAMES.map((tf) => <button key={tf} role="tab" aria-selected={tf === timeframe} onClick={() => onTimeframe(tf)}>{tf}</button>)}
        </div>
      </div>
      <div className="pc-box" ref={box}>
        {!geo ? (
          <div className="pc-empty" style={{ height: H }}>{loading === false ? 'No price data yet' : <span className="skeleton-text">Loading live prices…</span>}</div>
        ) : (
          <svg viewBox={'0 0 ' + W + ' ' + H} width="100%" height={H} role="img" aria-label={symbol + ' price chart, ' + timeframe + ' candles, last ' + price(last)}
            onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
            {geo.ticks.map((v) => (
              <g key={v} className="pc-grid">
                <line x1={PAD.l} x2={PAD.l + plotW} y1={geo.sy(v)} y2={geo.sy(v)} />
                <text x={W - PAD.r + 8} y={geo.sy(v) + 4}>{price(v)}</text>
              </g>
            ))}
            {vis.map((c, i) => i % every === (vis.length - 1) % every && i > 2 && (
              <text key={'t' + c.t} className="pc-time" x={geo.sx(i)} y={H - 8} textAnchor="middle">{timeLabel(c.t, timeframe)}</text>
            ))}
            {zone && zone.h > 0 && <rect className="pc-zone" x={PAD.l} width={plotW} y={zone.y} height={zone.h} />}
            {vis.map((c, i) => {
              const up = c.c >= c.o, x = geo.sx(i), yo = geo.sy(c.o), yc = geo.sy(c.c);
              return (
                <g key={c.t} className={up ? 'pc-up' : 'pc-down'}>
                  <line x1={x} x2={x} y1={geo.sy(c.h)} y2={geo.sy(c.l)} />
                  <rect x={x - 3} width={6} y={Math.min(yo, yc)} height={Math.max(1, Math.abs(yc - yo))} rx={1} />
                </g>
              );
            })}
            {line(overlays.strike, 'is-strike', 'Hedge strike', overlays.strikeNote)}
            {line(overlays.liquidation, 'is-liq', 'Liquidation')}
            {line(overlays.entry, 'is-entry', 'Entry')}
            {last > 0 && last >= geo.lo && last <= geo.hi && (
              <g className={'pc-last ' + (lastUp ? 'is-up' : 'is-down')}>
                <line x1={PAD.l} x2={PAD.l + plotW} y1={geo.sy(last)} y2={geo.sy(last)} />
                <rect x={W - PAD.r + 2} y={geo.sy(last) - 10} width={PAD.r - 4} height={20} rx={4} />
                <text x={W - PAD.r + 8} y={geo.sy(last) + 4}>{price(last)}</text>
              </g>
            )}
            {hover !== null && hc && (
              <g className="pc-cross">
                <line x1={geo.sx(hover)} x2={geo.sx(hover)} y1={PAD.t} y2={PAD.t + plotH} />
                <text x={geo.sx(hover)} y={H - 8} textAnchor="middle" className="pc-cross-t">{new Date(hc.t).toISOString().slice(timeframe === '1d' ? 5 : 11, timeframe === '1d' ? 10 : 16)}</text>
              </g>
            )}
          </svg>
        )}
      </div>
      <p className="pc-note hb-caption">Phoenix {symbol}/USD mark price, {timeframe} candles, streamed live.{overlays.strike ? ' Shaded: where your hedge pays at expiry.' : ''}</p>
    </div>
  );
}
