// The numbers that matter, at a glance: what you put in, where you get liquidated, what the protection
// pays, and how the trade ends in the scenarios people actually ask about, with and without protection.
import { useEffect, useRef, useState } from 'react';
import { payoff, upfront } from './lib/hedge.ts';
import type { Executable } from './lib/plan.ts';
import { useAsset } from './market';
import { pct, price, signedUsd, usd } from './format';

/** Flash a value when it changes so input edits visibly move the numbers. */
function useFlash(value: string): string {
  const prev = useRef(value);
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (prev.current === value) return;
    prev.current = value; setOn(true);
    const t = setTimeout(() => setOn(false), 650);
    return () => clearTimeout(t);
  }, [value]);
  return on ? ' is-flash' : '';
}

function Kpi({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  const flash = useFlash(value);
  return (
    <div className={'kpi' + (tone ? ' is-' + tone : '')}>
      <span className="kpi-l">{label}</span>
      <b className={'kpi-v' + flash}>{value}</b>
      {sub && <span className="kpi-s">{sub}</span>}
    </div>
  );
}

function Cell({ v }: { v: number | null }) {
  const text = v === null ? '—' : signedUsd(v);
  const flash = useFlash(text);
  return <td className={(v === null ? '' : v >= 0 ? 'is-up' : 'is-down') + flash}>{text}</td>;
}

export function TradePreview({ plan, stale }: { plan: Executable | null; stale: boolean }) {
  const asset = useAsset();
  if (plan?.reduction && !plan.perp.size) return <div className="pv"><strong>Reduce {asset} exposure</strong>
    <span className="hb-caption">{plan.reduction.size.toPrecision(4)} {asset} at about {price(plan.reduction.price)} · {usd(plan.reduction.fee)} trading fee. Existing hedge tokens stay in your wallet.</span>
  </div>;
  if (!plan) {
    return (
      <div className="pv is-empty" aria-live="polite">
        <div className="kpis"><Kpi label="Upfront total" value="—" /><Kpi label="Liquidation" value="—" /><Kpi label="Hedge payout" value="—" /></div>
      </div>
    );
  }
  const { perp, hedge } = plan;
  const long = perp.side === 'long';
  const p = payoff(plan);
  const liqAway = (perp.liquidation - perp.avgPrice) / perp.avgPrice;
  const up = perp.avgPrice * (long ? 1.05 : 0.95);
  const down = perp.avgPrice * (long ? 0.95 : 1.05);
  const pastLiq = perp.liquidation * (long ? 0.999 : 1.001);
  const rows: { label: string; x: number }[] = [
    { label: asset + ' ' + (long ? '+5%' : '−5%') + ' (' + price(up) + ')', x: up },
    { label: asset + ' ' + (long ? '−5%' : '+5%') + ' (' + price(down) + ')', x: down },
  ];
  if (hedge && Math.abs(hedge.strike - down) / perp.avgPrice > 0.005) rows.push({ label: asset + ' at the strike (' + price(hedge.strike) + ')', x: long ? hedge.strike * 0.999 : hedge.strike * 1.001 });
  // A move past the liquidation price is the liquidation scenario: label it, don't repeat it.
  const beyond = (x: number) => (long ? x <= perp.liquidation : x >= perp.liquidation);
  for (const r of rows) if (beyond(r.x)) r.label += ' · liquidated';
  if (!rows.some((r) => beyond(r.x))) rows.push({ label: 'Liquidated (' + price(perp.liquidation) + ')', x: pastLiq });
  rows.sort((a, b) => (long ? b.x - a.x : a.x - b.x));
  // Worst case at expiry over a wide price range.
  let worstWithout = 0, worstWith = 0;
  for (let i = 0; i <= 200; i++) {
    const x = perp.avgPrice * (0.4 + (1.2 * i) / 200);
    worstWithout = Math.min(worstWithout, p.perpOnly(x));
    worstWith = Math.min(worstWith, p.hedged(x));
  }
  const saved = worstWith - worstWithout;
  const total = upfront(plan);

  return (
    <div className={'pv' + (stale ? ' is-stale' : '')} aria-live="polite" aria-busy={stale}>
      <div className="kpis">
        <Kpi label="Upfront total" value={usd(total)} sub={usd(perp.margin) + ' margin' + (hedge ? ' + ' + usd(hedge.premium) + ' premium' : '') + ' + ' + usd(perp.fee) + ' entry fee'} />
        <Kpi label="Liquidation" value={price(perp.liquidation)} sub={pct(liqAway, 1) + ' from entry'} tone="liq" />
        <Kpi label="Hedge payout" value={hedge ? usd(hedge.minTokens) : 'Off'} sub={hedge ? 'if ' + asset + ' ' + (long ? '<' : '>') + ' ' + price(hedge.strike) + ' at expiry' : 'perp only'} tone={hedge ? 'hedge' : undefined} />
      </div>
      <details className="adv"><summary>Compare expiry scenarios</summary>
      <table className="scn">
        <thead><tr><th scope="col">At expiry, if…</th><th scope="col">Unprotected</th>{hedge && <th scope="col">Protected</th>}</tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label}><th scope="row">{r.label}</th><Cell v={p.perpOnly(r.x)} />{hedge && <Cell v={p.hedged(r.x)} />}</tr>
          ))}
        </tbody>
      </table>
      {hedge ? (
        <div className="worst">
          <span>Worst shown at expiry</span>
          <div className="worst-bars" aria-hidden="true">
            <i className="wb-without" style={{ width: '100%' }} />
            <i className="wb-with" style={{ width: Math.max(4, (worstWith / Math.min(worstWithout, -1e-9)) * 100) + '%' }} />
          </div>
          <span><b className="is-down">{signedUsd(worstWithout)}</b> → <b className="is-hedge">{signedUsd(worstWith)}</b>{saved > 0.005 ? ' (' + usd(saved) + ' less)' : ''}</span>
        </div>
      ) : (
        <p className="pv-note">Without protection the most you can lose is your margin, {usd(perp.margin + perp.fee)} with fees.</p>
      )}
      </details>
    </div>
  );
}
