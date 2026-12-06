import { useEffect, useRef, useState } from 'react';
import { DS } from './ds';
import { usd, fmt, hhmm } from './format';
import { PayoffChart } from './PayoffChart';
import { makePlan, openInstructions, PlanError, eligible, type Executable, type Market } from './lib/plan.ts';
import { upfront, type Side } from './lib/hedge.ts';
import { phx, pm, sendIxs } from './chain';
import type { Connected } from './wallet';

const { Button, Notice, SideToggle } = DS;
const SIZES = ['0.5', '1', '5', '10'];

export function Trade({ markets, conn, collateral, usdc, onDone, onError, onConnect }: {
  markets: Market[]; conn: Connected | null; collateral: number; usdc: number;
  onDone: (msg: string, sig: string, child?: number, market?: string, outcome?: string) => void; onError: (msg: string) => void; onConnect: () => void;
}) {
  const [side, setSide] = useState<Side>('long');
  const [size, setSize] = useState('1');
  const [leverage, setLeverage] = useState(3);
  const [hedgePct, setHedgePct] = useState(50);
  const [slippage, setSlippage] = useState(100);
  const [chosen, setChosen] = useState<string>('');
  const [plan, setPlan] = useState<Executable | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [stage, setStage] = useState<string | null>(null);
  const seq = useRef(0);

  const sizeNum = Number(size);
  const sizeOk = /^\d+(\.\d{1,2})?$/.test(size) && sizeNum >= 0.01 && sizeNum <= 500;

  async function refresh() {
    if (!sizeOk || !markets.length) { setPlan(null); setProblem(markets.length ? 'Size must be 0.01 to 500 SOL.' : null); return; }
    const n = ++seq.current;
    try {
      const p = await makePlan(phx, pm, markets, { side, size: sizeNum, leverage, hedgePct, slippageBps: slippage }, chosen || undefined);
      if (n === seq.current) { setPlan(p); setProblem(null); }
    } catch (e) {
      if (n === seq.current) { setPlan(null); setProblem(e instanceof PlanError ? e.message : String((e as Error).message ?? e)); }
    }
  }
  useEffect(() => { refresh(); const t = setInterval(refresh, 10_000); return () => clearInterval(t); }, [side, size, leverage, hedgePct, slippage, chosen, markets]);

  const choices = plan ? eligible(markets, side, plan.perp.avgPrice) : [];
  const needCollateral = plan ? Math.max(0, plan.perp.margin - collateral) : 0;
  const needUsdc = plan ? Math.max(0, plan.hedge.premium - usdc) : 0;

  async function open() {
    if (!conn || !plan) return;
    setStage('preparing');
    try {
      const fresh = await makePlan(phx, pm, markets, { side, size: sizeNum, leverage, hedgePct, slippageBps: slippage }, plan.market.address);
      const { ixs, child } = await openInstructions(phx, pm, conn.account.address, fresh);
      const sig = await sendIxs(conn, ixs, 1_200_000, setStage);
      onDone('Opened ' + side + ' ' + fmt(sizeNum) + ' SOL with ' + fmt(fresh.hedge.tokens) + ' USDC of cover', sig, child, fresh.market.address, fresh.hedge.outcome);
    } catch (e) { onError((e as Error).message); }
    finally { setStage(null); refresh(); }
  }

  return (
    <section className="app-trade">
      <div className="app-col">
        <h2 className="app-h2">Trade SOL with a built-in hedge</h2>
        <p className="app-lede">One transaction opens a Phoenix SOL perp and buys pm-AMM outcome tokens that pay out if SOL moves against you by expiry. Either both legs execute or neither does.</p>
        {plan ? <PayoffChart plan={plan} /> : <div className="app-chart-empty">{problem ?? 'Loading prices…'}</div>}
      </div>
      <div className="app-col app-ticket">
        <SideToggle value={side} onChange={(s: Side) => { setSide(s); setChosen(''); }} />
        <label className="app-field">Size (SOL)
          <input inputMode="decimal" value={size} onChange={(e) => setSize(e.target.value.trim())} aria-invalid={!sizeOk} />
          <span className="app-chips">{SIZES.map((s) => <button key={s} type="button" aria-pressed={size === s} onClick={() => setSize(s)}>{s}</button>)}</span>
        </label>
        <label className="app-field">Leverage <strong>{leverage}x</strong>
          <input type="range" min={1} max={10} step={1} value={leverage} onChange={(e) => setLeverage(Number(e.target.value))} />
        </label>
        <label className="app-field">Hedge <strong>{hedgePct}%</strong> of the loss at the strike
          <input type="range" min={10} max={100} step={5} value={hedgePct} onChange={(e) => setHedgePct(Number(e.target.value))} />
        </label>
        <label className="app-select">Hedge market
          <select value={chosen || plan?.market.address || ''} onChange={(e) => setChosen(e.target.value)}>
            {choices.length === 0 && <option value="">None available</option>}
            {choices.map((m) => <option key={m.address} value={m.address}>{(side === 'long' ? 'SOL below ' : 'SOL at/above ') + usd(m.strike)} · {new Date(m.endTs * 1000).toISOString().slice(5, 10)} {hhmm(m.endTs * 1000)} UTC</option>)}
          </select>
        </label>
        <label className="app-select">Slippage
          <select value={slippage} onChange={(e) => setSlippage(Number(e.target.value))}>
            {[50, 100, 200].map((b) => <option key={b} value={b}>{b / 100}%</option>)}
          </select>
        </label>

        {plan && (
          <dl className="app-review">
            <div><dt>Perp entry (est.)</dt><dd>{usd(plan.perp.avgPrice)} · limit {usd(plan.perp.priceLimit)}</dd></div>
            <div><dt>Margin (isolated)</dt><dd>{usd(plan.perp.margin)} · liquidation ≈ {usd(plan.perp.liquidation)}</dd></div>
            <div><dt>Hedge</dt><dd>{plan.hedge.outcome.toUpperCase()} on SOL {plan.hedge.outcome === 'yes' ? 'below' : 'at/above'} {usd(plan.hedge.strike)} at {hhmm(plan.hedge.endTs * 1000)} UTC</dd></div>
            <div><dt>Hedge cost</dt><dd>{usd(plan.hedge.premium)} for ≥ {fmt(plan.hedge.minTokens)} USDC payout</dd></div>
            <div><dt>Taker fee</dt><dd>{usd(plan.perp.fee)}</dd></div>
            <div><dt>You commit</dt><dd><strong>{usd(upfront(plan))}</strong></dd></div>
          </dl>
        )}
        {problem && plan === null && markets.length > 0 && <Notice tone="warn" title={problem} />}
        {markets.length === 0 && <Notice tone="info" title="No hedge markets are open yet">New markets are listed here as soon as they are created.</Notice>}
        {conn && plan && needCollateral > 0 && <Notice tone="warn" title={'Deposit ' + usd(needCollateral) + ' more to Phoenix'}>Perp margin comes from your Phoenix account. Use Deposit above.</Notice>}
        {conn && plan && needUsdc > 0 && <Notice tone="warn" title={'You need ' + usd(needUsdc) + ' more USDC in your wallet'}>The hedge is paid from wallet USDC.</Notice>}
        {!conn
          ? <Button variant="primary" onClick={onConnect}>Connect wallet</Button>
          : <Button variant="primary" disabled={!plan || !!stage || needCollateral > 0 || needUsdc > 0} onClick={open}>{stage ? stage + '…' : 'Open hedged ' + side}</Button>}
        <p className="hb-caption">Hedge payout is fixed at expiry; between now and then the perp can still be liquidated. Prices refresh every 10s and are re-quoted right before you sign.</p>
      </div>
    </section>
  );
}
