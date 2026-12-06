import { useEffect, useRef, useState } from 'react';
import { DS } from './ds';
import { usd, fmt, hhmm } from './format';
import { PayoffChart } from './PayoffChart';
import { Explain } from './Explain';
import { makePlan, PlanError, eligible, type Executable, type Market } from './lib/plan.ts';
import { upfront, type Side } from './lib/hedge.ts';
import { executeOpen, phx, pm } from './chain';
import { COLLATERAL_SYMBOL, PAPER_PERPS } from './config';
import type { Connected } from './wallet';

const { Button, Notice, SideToggle } = DS;
const SIZES = ['0.5', '1', '5', '10'];
const when = (ts: number) => new Date(ts * 1000).toISOString().slice(5, 10) + ' ' + hhmm(ts * 1000) + ' UTC';

export function Trade({ markets, conn, margin, usdc, onDone, onError, onConnect }: {
  markets: Market[]; conn: Connected | null; margin: number; usdc: number;
  onDone: (msg: string, sig: string | null, child?: number, market?: string, outcome?: string) => void; onError: (msg: string) => void; onConnect: () => void;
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
  const inputs = { side, size: sizeNum, leverage, hedgePct, slippageBps: slippage };

  async function refresh() {
    if (!sizeOk) { setPlan(null); setProblem('Size must be 0.01 to 500 SOL.'); return; }
    const n = ++seq.current;
    try {
      const p = await makePlan(phx, pm, markets, inputs, chosen || undefined);
      if (n === seq.current) { setPlan(p); setProblem(null); }
    } catch (e) {
      if (n === seq.current) { setPlan(null); setProblem(e instanceof PlanError ? e.message : String((e as Error).message ?? e)); }
    }
  }
  useEffect(() => { refresh(); const t = setInterval(refresh, 10_000); return () => clearInterval(t); }, [side, size, leverage, hedgePct, slippage, chosen, markets]);

  const choices = plan ? eligible(markets, side, plan.perp.avgPrice).slice(0, 20) : [];
  const needMargin = plan ? Math.max(0, plan.perp.margin + plan.perp.fee - margin) : 0;
  const needUsdc = plan?.hedge ? Math.max(0, plan.hedge.premium - usdc) : 0;
  const hedged = !!plan?.hedge;

  async function open() {
    if (!conn || !plan) return;
    setStage('preparing');
    try {
      const fresh = await makePlan(phx, pm, markets, inputs, plan.market?.address);
      if (hedged && !fresh.hedge) throw new Error((fresh.note ?? 'The hedge is no longer available.') + ' Nothing was executed.');
      const { sig, child } = await executeOpen(conn, fresh, setStage);
      const what = 'Opened ' + (PAPER_PERPS ? 'simulated ' : '') + side + ' ' + fmt(sizeNum) + ' SOL';
      onDone(fresh.hedge ? what + ' with ' + fmt(fresh.hedge.tokens) + ' ' + COLLATERAL_SYMBOL + ' of cover' : what + ' (no hedge)', sig, child, fresh.market?.address, fresh.hedge?.outcome);
    } catch (e) { onError((e as Error).message); }
    finally { setStage(null); refresh(); }
  }

  return (
    <section className="app-trade">
      <div className="app-col">
        <h2 className="app-h2">Trade SOL with a built-in hedge</h2>
        <p className="app-lede">
          {PAPER_PERPS
            ? 'Devnet demo: the perp is simulated from the live Phoenix order book; the hedge is a real pm-AMM trade on devnet. The perp is only recorded once the hedge confirms.'
            : 'One transaction opens a Phoenix SOL perp and, when a market fits, buys pm-AMM outcome tokens that pay out if SOL moves against you by expiry. Either both legs execute or neither does.'}
        </p>
        {plan?.hedge ? <PayoffChart plan={plan} /> : <div className="app-chart-empty">{problem ?? plan?.note ?? (hedgePct === 0 ? 'Hedge is off: this is a plain perp.' : 'Loading prices…')}</div>}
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
        <label className="app-field">Hedge <strong>{hedgePct === 0 ? 'off' : hedgePct + '%'}</strong>{hedgePct > 0 && ' of the loss at the strike'}
          <input type="range" min={0} max={100} step={5} value={hedgePct} onChange={(e) => setHedgePct(Number(e.target.value))} />
        </label>
        {hedgePct > 0 && (
          <label className="app-select">Hedge market
            <select value={chosen || plan?.market?.address || ''} onChange={(e) => setChosen(e.target.value)}>
              {choices.length === 0 && <option value="">None available</option>}
              {choices.map((m) => <option key={m.address} value={m.address}>{m.name} · pool {usd(m.poolUsd, 0)} · {when(m.endTs)}</option>)}
            </select>
          </label>
        )}
        <label className="app-select">Slippage
          <select value={slippage} onChange={(e) => setSlippage(Number(e.target.value))}>
            {[50, 100, 200].map((b) => <option key={b} value={b}>{b / 100}%</option>)}
          </select>
        </label>

        {plan && (
          <dl className="app-review">
            <div><dt>Perp entry (est.)</dt><dd>{usd(plan.perp.avgPrice)} · limit {usd(plan.perp.priceLimit)}</dd></div>
            <div><dt>Margin{PAPER_PERPS ? ' (simulated)' : ' (isolated)'}</dt><dd>{usd(plan.perp.margin)} · liquidation ≈ {usd(plan.perp.liquidation)}</dd></div>
            {plan.hedge && plan.market && <>
              <div><dt>Hedge</dt><dd>{plan.hedge.outcome.toUpperCase()} on “{plan.market.name}”</dd></div>
              <div><dt>Hedge cost</dt><dd>{usd(plan.hedge.premium)} {COLLATERAL_SYMBOL} for ≥ {fmt(plan.hedge.minTokens)} {COLLATERAL_SYMBOL} payout</dd></div>
              <div><dt>Resolves</dt><dd>by the market creator after {when(plan.hedge.endTs)}</dd></div>
            </>}
            <div><dt>Taker fee</dt><dd>{usd(plan.perp.fee)}</dd></div>
            <div><dt>You commit</dt><dd><strong>{usd(upfront(plan))}</strong></dd></div>
          </dl>
        )}
        {problem && <Notice tone="warn" title={problem} />}
        {plan?.note && hedgePct > 0 && <Notice tone="info" title={plan.note} />}
        {conn && plan && needMargin > 0 && <Notice tone="warn" title={PAPER_PERPS ? 'Paper balance too low for this margin' : 'Deposit ' + usd(needMargin) + ' more to Phoenix'}>{PAPER_PERPS ? 'Lower the size or leverage.' : 'Perp margin comes from your Phoenix account. Use Deposit above.'}</Notice>}
        {conn && needUsdc > 0 && <Notice tone="warn" title={'You need ' + usd(needUsdc) + ' more ' + COLLATERAL_SYMBOL + ' in your wallet'}>{PAPER_PERPS ? 'Use the faucet above.' : 'The hedge is paid from wallet USDC.'}</Notice>}
        {!conn
          ? <Button variant="primary" onClick={onConnect}>Connect wallet</Button>
          : <Button variant="primary" disabled={!plan || !!stage || needMargin > 0 || needUsdc > 0} onClick={open}>
              {stage ? stage + '…' : (hedged ? 'Open hedged ' : 'Open ') + side + (hedged ? '' : ' (no hedge)')}
            </Button>}
        <Explain />
        <p className="hb-caption">The hedge pays at expiry only; the perp can be liquidated before that. Hedge markets are third-party pm-AMM markets resolved by their creators. Prices refresh every 10s and are re-quoted right before you sign.</p>
      </div>
    </section>
  );
}
