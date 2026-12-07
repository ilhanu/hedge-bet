// Order ticket. Everything the user sees is in USD; the SOL perp size is derived from the USD notional
// at the live Phoenix price (0.01 SOL lots). The plan is re-quoted from the live WebSocket book every
// couple of seconds and once more right before signing.
import { useEffect, useMemo, useRef, useState } from 'react';
import { DS } from './ds';
import { usd, usdCompact, price, until, dateTime, signedUsd, pct } from './format';
import { Explain } from './Explain';
import { makePlan, PlanError, eligible, type Executable, type Market } from './lib/plan.ts';
import { hedgeOutcome, sizeFromUsd, upfront, type Side } from './lib/hedge.ts';
import { checkTriggers } from './lib/paper.ts';
import { executeOpen, phx, pm } from './chain';
import { useFeed, useMarketStats } from './market';
import { EXPLORER, PAPER_PERPS, SOL_FAUCET_URL } from './config';
import { Icon, Spinner } from './ui';
import { TradePreview } from './TradePreview';
import type { Connected } from './wallet';

const { SideToggle } = DS;
const SIZES = [50, 100, 250, 500, 1000];
const LEVERAGE = [1, 2, 3, 5, 10];
const HEDGES = [0, 25, 50, 75, 100];
const STAGES: Record<string, string> = { preparing: 'Re-quoting…', simulating: 'Simulating…', signing: 'Approve in wallet…', sending: 'Sending…', confirming: 'Confirming…' };

export const paysLabel = (side: Side, strike: number) => 'SOL ' + (side === 'long' ? '<' : '>') + ' ' + price(strike);
/** Market-implied chance that a hedge market pays for this side (outcome token price). */
export function payChance(m: Market, side: Side, entry: number): number | null {
  if (!m.terms) return null;
  const o = hedgeOutcome(side, entry, m.terms.strike, m.terms.kind);
  if (!o || !(m.priceYes >= 0)) return null;
  return o === 'yes' ? m.priceYes : 1 - m.priceYes;
}
const chanceText = (c: number | null) => (c === null ? '—' : c < 0.01 ? '<1%' : c > 0.99 ? '>99%' : Math.round(c * 100) + '%');

export function Trade({ markets, conn, margin, usdc, sol, onDone, onError, onConnect, onFaucet, faucetBusy, onPlan }: {
  markets: Market[]; conn: Connected | null; margin: number; usdc: number | null; sol: number | null;
  onDone: (msg: string, sig: string | null, child?: number, market?: string, outcome?: string) => void; onError: (msg: string) => void;
  onConnect: () => void; onFaucet: () => void; faucetBusy: boolean; onPlan: (p: Executable | null) => void;
}) {
  const f = useFeed();
  const stats = useMarketStats();
  const ref = f.mid || f.mark;
  const [side, setSide] = useState<Side>('long');
  const [sizeUsd, setSizeUsd] = useState('100');
  const [leverage, setLeverage] = useState(3);
  const [hedgePct, setHedgePct] = useState(50);
  const [slippage, setSlippage] = useState(100);
  const [chosen, setChosen] = useState<string>('');
  const [showAll, setShowAll] = useState(false);
  const [useTpSl, setUseTpSl] = useState(false);
  const [tp, setTp] = useState('');
  const [sl, setSl] = useState('');
  const [plan, setPlan] = useState<Executable | null>(null);
  const [planKey, setPlanKey] = useState('');
  const [pickOpen, setPickOpen] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [stage, setStage] = useState<string | null>(null);
  const [pendingSig, setPendingSig] = useState<string | null>(null);
  const seq = useRef(0);

  const usdNum = Number(sizeUsd.replace(/[,$\s]/g, ''));
  const sizeSol = ref ? sizeFromUsd(usdNum, ref) : 0;
  const minUsd = ref ? Math.ceil(ref * 0.01 * 100) / 100 : 1;
  const maxUsd = ref ? Math.floor(ref * 500) : 0;
  const buyingPower = conn ? Math.max(0, margin * 0.98) * leverage : 0; // keep ~2% for fees
  const sizeError = !sizeUsd ? 'Enter a position size.' : !(usdNum > 0) ? 'Enter a valid amount.' : ref && usdNum < minUsd ? 'Minimum size is ' + usd(minUsd) + '.' : ref && usdNum > maxUsd ? 'Maximum size is ' + usdCompact(maxUsd) + '.' : null;
  const inputs = { side, size: sizeSol, leverage, hedgePct, slippageBps: slippage };
  const key = side + '|' + sizeSol + '|' + leverage + '|' + hedgePct + '|' + slippage + '|' + chosen + '|' + markets.length;
  const sizePct = buyingPower > 0 ? Math.min(100, Math.round((usdNum / buyingPower) * 100)) : 0;

  async function refresh() {
    if (sizeError || !sizeSol) { setPlan(null); setProblem(null); return; }
    const n = ++seq.current;
    try {
      const p = await makePlan(phx, pm, markets, inputs, chosen || undefined);
      if (n === seq.current) { setPlan(p); setPlanKey(key); setProblem(null); }
    } catch (e) {
      if (n === seq.current) { setPlan(null); setPlanKey(key); setProblem(e instanceof PlanError ? e.message : String((e as Error).message ?? e)); }
    }
  }
  // Re-plan on input changes (debounced) and keep following the live book.
  useEffect(() => { const t = setTimeout(refresh, 120); return () => clearTimeout(t); }, [key, sizeError]);
  useEffect(() => { if (stage) return; const t = setInterval(refresh, f.status === 'live' ? 2_500 : 10_000); return () => clearInterval(t); }, [key, f.status, stage, sizeError]);
  useEffect(() => { onPlan(plan); }, [plan]);

  const choices = useMemo(() => (plan ? eligible(markets, side, plan.perp.avgPrice, Date.now() / 1000, plan.perp.liquidation).slice(0, 30) : []), [markets, side, plan?.perp.avgPrice, plan?.perp.liquidation]);
  const selected = plan?.market?.address ?? '';
  const visibleChoices = (showAll ? choices : choices.slice(0, 4).concat(choices.slice(4).filter((m) => m.address === selected))).length ? (showAll ? choices : choices.slice(0, 4).concat(choices.slice(4).filter((m) => m.address === selected))) : choices.slice(0, 1);
  const needMargin = plan ? Math.max(0, plan.perp.margin + plan.perp.fee - margin) : 0;
  const needUsdc = plan?.hedge && usdc !== null ? Math.max(0, plan.hedge.premium - usdc) : 0;
  const balanceUnknown = !!conn && !!plan?.hedge && usdc === null;
  // A hedge creates YES/NO token accounts (~0.002 SOL rent each) and pays the fee: block below 0.006 SOL.
  const needSol = !!conn && !!plan?.hedge && sol !== null && sol < 0.006;
  const hedged = !!plan?.hedge;
  const best = f.book ? (side === 'long' ? f.book.asks[0]?.price : f.book.bids[0]?.price) : undefined;
  const estSlip = plan && best ? Math.abs(plan.perp.avgPrice - best) / best : null;
  const tpNum = useTpSl && tp ? Number(tp) : undefined, slNum = useTpSl && sl ? Number(sl) : undefined;
  const triggerError = plan && useTpSl ? checkTriggers(side, plan.perp.avgPrice, plan.perp.liquidation, tpNum, slNum) : null;
  const chance = plan?.market ? payChance(plan.market, side, plan.perp.avgPrice) : null;
  const lossAtStrike = plan?.hedge ? Math.abs(plan.perp.avgPrice - plan.hedge.strike) * plan.perp.size : 0;

  async function open() {
    if (!conn || !plan) return;
    setStage('preparing');
    try {
      const fresh = await makePlan(phx, pm, markets, inputs, plan.market?.address);
      if (hedged && !fresh.hedge) throw new Error((fresh.note ?? 'The hedge is no longer available.') + ' Nothing was executed.');
      const err = useTpSl ? checkTriggers(side, fresh.perp.avgPrice, fresh.perp.liquidation, tpNum, slNum) : null;
      if (err) throw new Error(err + ' Nothing was executed.');
      const { sig, child } = await executeOpen(conn, fresh, (s, sig) => { setStage(s); if (sig) setPendingSig(sig); }, useTpSl ? { tp: tpNum, sl: slNum } : {});
      const what = 'Opened ' + side + ' ' + usd(fresh.perp.notional) + (PAPER_PERPS ? ' (paper)' : '');
      onDone(fresh.hedge ? what + ' with a ' + usd(fresh.hedge.minTokens) + ' hedge' : what, sig, child, fresh.market?.address, fresh.hedge?.outcome);
    } catch (e) { onError((e as Error).message); }
    finally { setStage(null); setPendingSig(null); refresh(); }
  }

  let cta: { label: string; disabled: boolean; action?: () => void } = { label: (hedged ? 'Open hedged ' : 'Open ') + side, disabled: !plan || !!sizeError || !!triggerError };
  if (!conn) cta = { label: 'Connect wallet to trade', disabled: false, action: onConnect };
  else if (stage) cta = { label: STAGES[stage] ?? stage + '…', disabled: true };
  else if (balanceUnknown) cta = { label: 'Checking your balance…', disabled: true };
  else if (needMargin > 0) cta = { label: PAPER_PERPS ? 'Not enough paper margin' : 'Deposit to Phoenix first', disabled: true };
  else if ((needSol || needUsdc > 0) && PAPER_PERPS) cta = { label: faucetBusy ? 'Sending test funds…' : needSol ? 'Get free test funds (network fees)' : 'Get free test USDC for the hedge', disabled: faucetBusy, action: onFaucet };
  else if (needUsdc > 0) cta = { label: 'Not enough USDC for the hedge', disabled: true };

  return (
    <section className="card ticket" aria-label="Order ticket">
      <fieldset className="ticket-fields" disabled={!!stage}>
      <SideToggle value={side} onChange={(s: Side) => { if (!stage) { setSide(s); setChosen(''); setTp(''); setSl(''); } }} />

      <div className="fld">
        <div className="fld-head"><label htmlFor="size">Position size</label>{conn && <span className="hb-caption">Available {usd(margin)} {PAPER_PERPS ? 'paper margin' : 'margin'}</span>}</div>
        <div className={'money' + (sizeError && sizeUsd ? ' is-bad' : '')}>
          <span aria-hidden="true">$</span>
          <input id="size" inputMode="decimal" autoComplete="off" value={sizeUsd} onChange={(e) => setSizeUsd(e.target.value.replace(/[^0-9.,]/g, ''))} aria-invalid={!!sizeError} aria-describedby="size-hint" />
          <span className="money-unit">USD</span>
        </div>
        {conn && buyingPower > 0 ? (
          <div className="pct-row">
            <input className="range" type="range" min={0} max={100} step={5} value={sizePct} aria-label="Size as a share of buying power"
              onChange={(e) => setSizeUsd(String(Math.max(1, Math.floor((buyingPower * Number(e.target.value)) / 100))))} style={{ '--fill': sizePct + '%' } as any} />
            <span className="pct-val">{sizePct}%</span>
          </div>
        ) : null}
        <div className="chips" role="group" aria-label="Quick sizes">
          {SIZES.map((s) => <button key={s} type="button" aria-pressed={usdNum === s} onClick={() => setSizeUsd(String(s))}>{usdCompact(s)}</button>)}
        </div>
        <p id="size-hint" className={'fld-hint' + (sizeError && sizeUsd ? ' is-bad' : '')}>{sizeError && sizeUsd ? sizeError : plan ? 'Margin ' + usd(plan.perp.margin) + ' at ' + leverage + 'x leverage' + (conn ? ' · buying power ' + usdCompact(buyingPower) : '') : ' '}</p>
      </div>

      <div className="fld">
        <div className="fld-head"><label htmlFor="lev">Leverage</label><span className="pill-val">{leverage}x</span></div>
        <input id="lev" className="range" type="range" min={1} max={10} step={1} value={leverage} onChange={(e) => setLeverage(Number(e.target.value))} style={{ '--fill': ((leverage - 1) / 9) * 100 + '%' } as any} />
        <div className="ticks">{LEVERAGE.map((l) => <button key={l} type="button" aria-pressed={leverage === l} onClick={() => setLeverage(l)}>{l}x</button>)}</div>
      </div>

      <div className="fld">
        <div className="fld-head"><label htmlFor="hedge">Protection <span className="hb-caption">share of your loss covered at the strike</span></label><span className="pill-val is-hedge">{hedgePct === 0 ? 'Off' : hedgePct + '%'}</span></div>
        <input id="hedge" className="range is-hedge" type="range" min={0} max={100} step={5} value={hedgePct} onChange={(e) => setHedgePct(Number(e.target.value))} style={{ '--fill': hedgePct + '%' } as any} />
        <div className="ticks">{HEDGES.map((h) => <button key={h} type="button" aria-pressed={hedgePct === h} onClick={() => setHedgePct(h)}>{h === 0 ? 'Off' : h + '%'}</button>)}</div>
      </div>

      {hedgePct > 0 && (
        <div className="fld">
          <div className="fld-head"><span className="fld-label" id="mkt-label">Hedge market</span><span className="hb-caption">{choices.length ? choices.length + ' fit this trade' : ''}</span></div>
          {choices.length === 0 ? (
            <p className="msg"><Icon name="info" size={14} /> {plan ? 'No open pm-AMM market protects this trade right now. You can still trade the perp on its own.' : 'Loading hedge markets…'}</p>
          ) : (
            <div className="hm-list" role="radiogroup" aria-labelledby="mkt-label">
              {(pickOpen ? visibleChoices : visibleChoices.filter((m) => m.address === selected).slice(0, 1)).map((m, i) => {
                const c = plan ? payChance(m, side, plan.perp.avgPrice) : null;
                const on = m.address === selected;
                return (
                  <button key={m.address} type="button" role="radio" aria-checked={on} className={'hm' + (on ? ' is-on' : '')} onClick={() => { if (pickOpen) { setChosen(m.address); setPickOpen(false); setShowAll(false); } else setPickOpen(true); }}>
                    <span className="hm-main"><b>{paysLabel(side, m.terms!.strike)}</b>{m.address === choices[0]?.address ? <span className="hm-tag">Suggested</span> : null}</span>
                    <span className="hm-meta">{until(m.endTs)} · pool {usdCompact(m.poolUsd)}</span>
                    <span className="hm-chance" title="Market-implied chance that this hedge pays"><b>{chanceText(c)}</b><small>chance</small></span>
                  </button>
                );
              })}
              {!pickOpen && choices.length > 1 && <button type="button" className="hm-more" onClick={() => setPickOpen(true)}>Change market ({choices.length} fit)</button>}
              {pickOpen && choices.length > 4 && <button type="button" className="hm-more" onClick={() => setShowAll((v) => !v)}>{showAll ? 'Show fewer' : 'Show all ' + choices.length + ' markets'}</button>}
              {pickOpen && <button type="button" className="hm-more is-muted" onClick={() => { setPickOpen(false); setShowAll(false); }}>Done</button>}
            </div>
          )}
        </div>
      )}

      </fieldset>

      <TradePreview plan={plan} stale={!!plan && planKey !== key} />

      {problem && <p className="msg is-warn" role="status"><Icon name="alert" size={14} /> {problem}</p>}
      {plan?.note && hedgePct > 0 && <p className="msg" role="status"><Icon name="info" size={14} /> {plan.note}</p>}
      {needSol && <p className="msg is-warn"><Icon name="alert" size={14} /> The hedge is a devnet transaction and needs a little devnet SOL for fees. Use “Get free test funds”, <a href={SOL_FAUCET_URL} target="_blank" rel="noreferrer">the Solana faucet</a>, or set protection to Off.</p>}

      <button className={'btn btn-cta' + (side === 'short' ? ' is-short' : ' is-long')} disabled={cta.disabled} onClick={cta.action ?? open}>
        {(stage || faucetBusy) && <Spinner />} {cta.label}{!cta.action && !stage && plan && !cta.disabled ? ' · ' + usd(plan.perp.notional, 0) : ''}
      </button>
      {pendingSig && <p className="msg" role="status"><Spinner /> Sent, waiting for confirmation. <a href={EXPLORER(pendingSig)} target="_blank" rel="noreferrer">View transaction</a></p>}

      <fieldset className="ticket-fields" disabled={!!stage}>
      {PAPER_PERPS && (
        <div className="fld">
          <label className="check"><input type="checkbox" checked={useTpSl} onChange={(e) => setUseTpSl(e.target.checked)} /> Take profit / Stop loss</label>
          {useTpSl && (
            <>
              <div className="tpsl">
                <div className="money is-sm"><span aria-hidden="true">TP $</span><input inputMode="decimal" placeholder={plan ? price(plan.perp.avgPrice * (side === 'long' ? 1.05 : 0.95)).slice(1) : ''} value={tp} onChange={(e) => setTp(e.target.value.replace(/[^0-9.]/g, ''))} aria-label="Take profit price" /></div>
                <div className="money is-sm"><span aria-hidden="true">SL $</span><input inputMode="decimal" placeholder={plan ? price(plan.perp.avgPrice * (side === 'long' ? 0.97 : 1.03)).slice(1) : ''} value={sl} onChange={(e) => setSl(e.target.value.replace(/[^0-9.]/g, ''))} aria-label="Stop loss price" /></div>
              </div>
              <p className={'fld-hint' + (triggerError ? ' is-bad' : '')}>{triggerError ?? 'Closes the perp automatically at the live mark. A hedge stays in your wallet: sell it or hold it to expiry.'}</p>
            </>
          )}
        </div>
      )}

      <details className="adv">
        <summary>Advanced</summary>
        <div className="fld-head"><label htmlFor="slip">Max slippage</label>
          <div className="seg" role="group" aria-label="Max slippage">{[50, 100, 200].map((b) => <button key={b} type="button" aria-pressed={slippage === b} onClick={() => setSlippage(b)}>{b / 100}%</button>)}</div>
        </div>
      </details>

      </fieldset>

      <details className="adv details">
      <summary>Order details</summary>
      <dl className="sum">
        <div><dt>Entry price</dt><dd>{plan ? price(plan.perp.avgPrice) : '—'}</dd></div>
        <div><dt>Liquidation price</dt><dd className="is-liq">{plan ? price(plan.perp.liquidation) : '—'}</dd></div>
        <div><dt>Margin{PAPER_PERPS ? ' (paper)' : ''}</dt><dd>{plan ? usd(plan.perp.margin) : '—'}</dd></div>
        <div title="Estimated from the live Phoenix book versus your maximum"><dt>Slippage</dt><dd>{estSlip === null ? '—' : 'est. ' + (estSlip * 100).toFixed(3) + '%'}<small>max {slippage / 100}%</small></dd></div>
        {plan?.hedge && plan.market && <>
          <div className="sum-hedge"><dt>Protection</dt><dd><strong>{usd(plan.hedge.minTokens)}</strong> if {paysLabel(side, plan.hedge.strike)}<small>covers {Math.round((plan.hedge.minTokens / Math.max(lossAtStrike, 1e-9)) * 100)}% of the {usd(lossAtStrike)} loss there · at {dateTime(plan.hedge.endTs)}{chance !== null ? ' · ' + chanceText(chance) + ' chance' : ''}</small></dd></div>
          <div><dt>Hedge cost</dt><dd>{usd(plan.hedge.premium)}</dd></div>
        </>}
        <div><dt>Trading fee</dt><dd>{plan ? usd(plan.perp.fee) : '—'}</dd></div>
        <div title="Phoenix mainnet funding rate, settled hourly on your position"><dt>Funding (per hour)</dt><dd>{plan && stats ? signedUsd(-(side === 'long' ? 1 : -1) * plan.perp.notional * stats.fundingPerHour, 3) : '—'}<small>{stats ? pct(stats.fundingPerHour, 4) + '/h, ' + (stats.fundingPerHour >= 0 ? 'longs pay shorts' : 'shorts pay longs') : ''}</small></dd></div>
        <div className="sum-total"><dt>Total</dt><dd>{plan ? usd(upfront(plan)) : '—'}</dd></div>
      </dl>
      </details>
      <p className="fine">{PAPER_PERPS ? 'Perp is paper-traded at live Phoenix prices. The hedge is a real devnet transaction and the perp is only recorded once it confirms.' : 'Perp and hedge execute in one transaction: both fill or neither does.'} The hedge pays at expiry; the perp can be liquidated before that.</p>
      <Explain />
    </section>
  );
}
