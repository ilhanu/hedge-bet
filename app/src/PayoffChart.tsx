import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { Quote } from './api';
import { usd } from './format';

/** Result at settlement for a SOL price, with and without the hedge (hedge at its minimum payout). */
export function outcomeModel(q: Quote) {
  const p = q.perp, h = q.hedge, strike = q.market.terms!.strikeUsd, dir = p.side === 'long' ? 1 : -1;
  const margin = p.notionalUsd / p.leverage, liq = p.liquidationEstimateUsd as number;
  const without = (x: number) => {
    const liquidated = p.side === 'long' ? x <= liq : x >= liq;
    return liquidated ? -margin : (x - p.entryPriceUsd) * p.quantityBase * dir - p.entryFeeUsd - x * p.quantityBase * p.takerFeeRate;
  };
  const pays = (x: number) => (x < strike) === (q.market.outcome === 'yes');
  const hedgeNet = (x: number) => ((pays(x) ? h.minOutputMicro : 0) - h.premiumMicro) / 1e6;
  return { strike, liq, entry: p.entryPriceUsd as number, dir, without, with: (x: number) => without(x) + hedgeNet(x), pays,
    premium: h.premiumMicro / 1e6, payout: h.minOutputMicro / 1e6 };
}

const H = 220, PAD = { l: 40, r: 64, t: 26, b: 26 };

export function PayoffChart({ quote }: { quote: Quote }) {
  const m = useMemo(() => outcomeModel(quote), [quote]);
  const id = useId();
  // Draw at the real pixel width so text stays legible on phones.
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(600);
  useEffect(() => {
    const el = box.current; if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(300, Math.round(e.contentRect.width))));
    ro.observe(el); return () => ro.disconnect();
  }, []);
  const span = Math.max(Math.abs(m.entry - m.strike) * 3, m.entry * 0.015);
  const x0 = m.entry - span, x1 = m.entry + span;
  const xs = useMemo(() => {
    const pts: number[] = [];
    for (let i = 0; i <= 120; i++) pts.push(x0 + (x1 - x0) * i / 120);
    pts.push(m.strike - 1e-6, m.strike);
    if (m.liq > x0 && m.liq < x1) pts.push(m.liq - 1e-6, m.liq + 1e-6);
    return pts.sort((a, b) => a - b);
  }, [x0, x1, m]);
  const ys = xs.flatMap(x => [m.with(x), m.without(x)]);
  const pad = (Math.max(...ys) - Math.min(...ys)) * 0.12 || 1;
  const y0 = Math.min(...ys, 0) - pad, y1 = Math.max(...ys, 0) + pad;
  const sx = (x: number) => PAD.l + (x - x0) / (x1 - x0) * (W - PAD.l - PAD.r);
  const sy = (y: number) => PAD.t + (y1 - y) / (y1 - y0) * (H - PAD.t - PAD.b);
  const path = (f: (x: number) => number) => xs.map((x, i) => `${i ? 'L' : 'M'}${sx(x).toFixed(1)},${sy(f(x)).toFixed(1)}`).join('');
  const [hover, setHover] = useState<number | null>(null);
  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect(), px = (e.clientX - r.left) / r.width * W;
    setHover(Math.min(x1, Math.max(x0, x0 + (px - PAD.l) / (W - PAD.l - PAD.r) * (x1 - x0))));
  };
  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    const step = (x1 - x0) / 40, cur = hover ?? m.entry;
    if (e.key === 'ArrowLeft') setHover(Math.max(x0, cur - step));
    else if (e.key === 'ArrowRight') setHover(Math.min(x1, cur + step));
    else if (e.key === 'Escape') setHover(null);
    else return;
    e.preventDefault();
  };
  // Protection zone: the side of the strike where the hedge pays.
  const zoneA = m.dir > 0 ? x0 : m.strike, zoneB = m.dir > 0 ? m.strike : x1;
  const liqIn = m.liq > x0 && m.liq < x1;
  const labelX = x1; // direct labels at the right edge
  const withEnd = m.with(labelX), withoutEnd = m.without(labelX);
  const apart = sy(withoutEnd) - sy(withEnd); // positive when "With" is above
  const gap = Math.abs(apart) < 14 ? (apart >= 0 ? -1 : 1) * (14 - Math.abs(apart)) / 2 : 0;
  const hx = hover ?? null;

  return (
    <figure className="app-chart" aria-labelledby={`${id}-cap`}>
      <figcaption id={`${id}-cap`} className="app-chart-cap">
        <span>Your result at {new Date(quote.market.endTs * 1000).toISOString().slice(11, 16)} UTC, by SOL price</span>
        <span className="app-legend" aria-hidden="true">
          <span><i className="k-with" />With protection</span><span><i className="k-without" />Without</span>
        </span>
      </figcaption>
      <div className="app-chart-box" ref={box}>
        <svg viewBox={`0 0 ${W} ${H}`} role="img" tabIndex={0} aria-label={`Chart. With protection, a fall to ${usd(m.strike - m.dir * m.entry * 0.01)} gives ${usd(m.with(m.strike - m.dir * m.entry * 0.01))} instead of ${usd(m.without(m.strike - m.dir * m.entry * 0.01))}. Use the arrow keys to read values.`}
          onPointerMove={onMove} onPointerLeave={() => setHover(null)} onKeyDown={onKey} onBlur={() => setHover(null)}>
          <rect className="z-pay" x={sx(zoneA)} y={PAD.t} width={sx(zoneB) - sx(zoneA)} height={H - PAD.t - PAD.b} />
          <text className="z-pay-label" x={(sx(zoneA) + sx(zoneB)) / 2} y={H - PAD.b - 8} textAnchor="middle">Protection pays</text>
          {liqIn && <rect className="z-liq" x={m.dir > 0 ? sx(x0) : sx(m.liq)} y={PAD.t} width={m.dir > 0 ? sx(m.liq) - sx(x0) : sx(x1) - sx(m.liq)} height={H - PAD.t - PAD.b} />}
          <line className="g-zero" x1={PAD.l} x2={W - PAD.r} y1={sy(0)} y2={sy(0)} />
          <text className="t-axis" x={PAD.l - 6} y={sy(0) + 4} textAnchor="end">$0</text>
          <line className="g-mark" x1={sx(m.strike)} x2={sx(m.strike)} y1={PAD.t} y2={H - PAD.b} />
          <line className="g-mark g-now" x1={sx(m.entry)} x2={sx(m.entry)} y1={PAD.t} y2={H - PAD.b} />
          <text className="t-axis" x={sx(m.strike)} y={H - 8} textAnchor="middle">strike {usd(m.strike)}</text>
          <text className="t-axis t-now" x={sx(m.entry)} y={PAD.t - 8} textAnchor="middle">now {usd(m.entry)}</text>
          <path className="s-without" d={path(m.without)} />
          <path className="s-with" d={path(m.with)} />
          <text className="t-label" x={W - PAD.r + 8} y={sy(withEnd) + 4 + gap}>With</text>
          <text className="t-label" x={W - PAD.r + 8} y={sy(withoutEnd) + 4 - gap}>Without</text>
          {hx !== null && (
            <g className="x-hair">
              <line x1={sx(hx)} x2={sx(hx)} y1={PAD.t} y2={H - PAD.b} />
              <circle cx={sx(hx)} cy={sy(m.with(hx))} r={4} className="d-with" />
              <circle cx={sx(hx)} cy={sy(m.without(hx))} r={4} className="d-without" />
            </g>
          )}
        </svg>
        {hx !== null && (
          <div className="app-tip" style={{ left: `${sx(hx) / W * 100}%` }} role="status">
            <span className="hb-caption">If SOL is {usd(hx)}</span>
            <span><i className="k-with" /><strong>{signedUsd(m.with(hx))}</strong> with</span>
            <span><i className="k-without" /><strong>{signedUsd(m.without(hx))}</strong> without</span>
          </div>
        )}
      </div>
      {liqIn ? <p className="hb-caption app-chart-note">Shaded red: your position would be closed early (liquidated) before the protection pays.</p>
        : <p className="hb-caption app-chart-note">Liquidation is around {usd(m.liq)}, beyond this range. Protection pays only at settlement and cannot stop it.</p>}
    </figure>
  );
}
export const signedUsd = (n: number) => `${n < 0 ? '−' : n > 0 ? '+' : ''}${usd(Math.abs(n))}`;
