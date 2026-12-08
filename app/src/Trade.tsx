// Order ticket. USD notional is converted using the active Phoenix market's price and lot size.
// The plan is re-quoted from the live WebSocket book every
// couple of seconds and once more right before signing.
import { useEffect, useMemo, useRef, useState } from 'react';
import { DS } from './ds';
import { usd, usdCompact, price, dateTime, signedUsd, pct } from './format';
import { makePlan, orderLimit, planFromBook, PlanError, eligible, MAX_SUGGESTIONS, type Executable, type Market, type OrderLimit } from './lib/plan.ts';
import { hedgeOutcome, sizeFromUsd, upfront, type Side } from './lib/hedge.ts';
import { checkTriggers, oppositeSize, reducePaper, type PaperAccount } from './lib/paper.ts';
import { executeOpen, loadPaper, pm } from './chain';
import { useAsset, useFeed, useMarketStats, useVenue } from './market';
import { EXPLORER, PAPER_PERPS } from './config';
import { Icon, Spinner } from './ui';
import { TradePreview } from './TradePreview';
import type { Asset } from './lib/discover';
import type { Connected } from './wallet';

const { SideToggle } = DS;
const SIZES = [50, 100, 250, 500, 1000];
const LEVERAGE_CAP = 10;
const HEDGES = [0, 25, 50, 75, 100];
const STAGES: Record<string, string> = { preparing: 'Re-quoting…', simulating: 'Simulating…', signing: 'Approve in wallet…', sending: 'Sending…', confirming: 'Confirming…' };
const LIMIT_LABEL = { ticket: 'order cap', book: 'order-book depth', margin: 'available margin', market: 'hedge market depth', usdc: 'wallet USDC for the hedge' };

export const paysLabel = (side: Side, strike: number, asset: Asset = 'SOL') => asset + ' ' + (side === 'long' ? '<' : '>') + ' ' + price(strike);
/** Market-implied chance that a hedge market pays for this side (outcome token price). */
export function payChance(m: Market, side: Side, entry: number): number | null {
  if (!m.terms) return null;
  const o = hedgeOutcome(side, entry, m.terms.strike, m.terms.kind);
  if (!o || !(m.priceYes >= 0)) return null;
  return o === 'yes' ? m.priceYes : 1 - m.priceYes;
}
const chanceText = (c: number | null) => (c === null ? '—' : c < 0.01 ? '<1%' : c > 0.99 ? '>99%' : Math.round(c * 100) + '%');

export function Trade({ active, lotSize, markets, conn, paper, margin, usdc, sol, onDone, onError, onConnect, onFaucet, faucetBusy, onPlan, inlinePreview }: {
  paper: PaperAccount | null;
  active: boolean; lotSize: number | null; markets: Market[]; conn: Connected | null; margin: number; usdc: number | null; sol: number | null;
  onDone: (msg: string, sig: string | null, child?: number, market?: string, outcome?: string) => void; onError: (msg: string) => void;
  onConnect: () => void; onFaucet: (requestUsdc: boolean) => void; faucetBusy: boolean; onPlan: (p: Executable | null, stale: boolean) => void; inlinePreview: boolean;
}) {
  const asset = useAsset();
  const { phx } = useVenue();
  const id = (name: string) => asset === "SOL" ? name : name + "-BTC";
  const f = useFeed();
  const stats = useMarketStats();
  const ref = f.mid || f.mark;
  const [side, setSide] = useState<Side>('long');
  const [sizeUsd, setSizeUsd] = useState('100');
  const [requestedLeverage, setLeverage] = useState(3);
  const [maxLeverage, setMaxLeverage] = useState(LEVERAGE_CAP);
  const [hedgePct, setHedgePct] = useState(50);
  const [slippage, setSlippage] = useState(100);
  const [chosen, setChosen] = useState<string>('');
  const [showAll, setShowAll] = useState(false);
  const [useTpSl, setUseTpSl] = useState(false);
  const [tp, setTp] = useState('');
  const [sl, setSl] = useState('');
  const [plan, setPlan] = useState<Executable | null>(null);
  const [planKey, setPlanKey] = useState('');
  const [limit, setLimit] = useState<OrderLimit | null>(null);
  const [limitAt, setLimitAt] = useState('');
  const [pickOpen, setPickOpen] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [stage, setStage] = useState<string | null>(null);
  const [pendingSig, setPendingSig] = useState<string | null>(null);
  const seq = useRef(0);

  const usdNum = Number(sizeUsd.replace(/[,$\s]/g, ''));
  const leverage = Math.min(requestedLeverage, maxLeverage);
  const size = ref && lotSize ? sizeFromUsd(usdNum, ref, lotSize) : 0;
  const minUsd = ref ? Math.ceil(ref * (lotSize ?? 0) * 100) / 100 : 1;
  const maxUsd = ref ? (asset === "SOL" ? Math.floor(ref * 500) : 30_000) : 0;
  const sizeError = !sizeUsd ? 'Enter a position size.' : !(usdNum > 0) ? 'Enter a valid amount.' : ref && usdNum < minUsd ? 'Minimum size is ' + usd(minUsd) + '.' : ref && usdNum > maxUsd ? 'Maximum size is ' + usdCompact(maxUsd) + '.' : null;
  const offset = paper ? oppositeSize(paper, side) : 0;
  const inputs = { side, size, leverage, hedgePct, slippageBps: slippage, offset };
  const key = side + '|' + size + '|' + leverage + '|' + hedgePct + '|' + slippage + '|' + chosen + '|' + markets.length + '|' + offset;
  const limitKey = [conn?.account.address, margin, usdc, side, leverage, hedgePct, slippage, chosen, markets.length, offset].join('|');
  const currentLimit = limitAt === limitKey ? limit : null;
  const canUseMax = !!currentLimit?.usd && (hedgePct === 0 || usdc !== null);

  async function refresh() {
    const n = ++seq.current;
    if (!active || !ref || !lotSize) { setPlan(null); setProblem(null); setLimit(null); return; }
    try {
      const [mk, book] = await Promise.all([phx.market(), phx.book()]);
      if (n !== seq.current) return;
      const ceiling = Math.max(1, Math.min(LEVERAGE_CAP, Math.floor(mk.maxLeverage)));
      setMaxLeverage(ceiling);
      if (leverage > ceiling) return; // recalculate against the new venue limit
      let p: Executable | null = null, reason: string | null = null;
      if (!sizeError && size > 0) {
        try { p = planFromBook(mk, book, pm, markets, inputs, chosen || undefined); }
        catch (e) { reason = e instanceof PlanError ? e.message : String((e as Error).message ?? e); }
      }
      setPlan(p); setPlanKey(key); setProblem(reason);
      setLimit(conn ? orderLimit(mk, book, pm, markets, inputs, { reference: ref, ceilingUsd: maxUsd, margin, usdc }, chosen || p?.market?.address) : null);
      setLimitAt(limitKey);
    } catch (e) {
      if (n === seq.current) { setPlan(null); setPlanKey(key); setLimit(null); setProblem(String((e as Error).message ?? e)); }
    }
  }
  // Re-plan on input changes (debounced) and keep following the live book.
  useEffect(() => { if (!active || stage) return; const t = setTimeout(refresh, 120); return () => { clearTimeout(t); ++seq.current; }; }, [key, sizeError, markets, active, limitKey, !!lotSize, !!ref, stage]);
  useEffect(() => { if (!active || stage) return; const t = setInterval(refresh, f.status === 'live' ? 2_500 : 10_000); return () => clearInterval(t); }, [key, f.status, stage, sizeError, markets, active, limitKey]);
  const stale = !!plan && planKey !== key;
  useEffect(() => { onPlan(plan, stale); }, [plan, stale, onPlan]);

  const selected = hedgePct > 0 ? plan?.market?.address ?? chosen : '';
  const choices = useMemo(() => {
    if (!plan) return [];
    const ranked = eligible(markets, side, plan.perp.avgPrice, Date.now() / 1000, plan.perp.liquidation);
    return ranked.slice(0, MAX_SUGGESTIONS).concat(ranked.slice(MAX_SUGGESTIONS).filter((m) => m.address === selected));
  }, [markets, side, plan?.perp.avgPrice, plan?.perp.liquidation, selected]);
  const visibleChoices = showAll ? choices : choices.slice(0, 4).concat(choices.slice(4).filter((m) => m.address === selected));
  const selectedMarket = markets.find(m => m.address === selected && m.terms) ?? null;
  const marketCards = pickOpen && choices.length ? visibleChoices : selectedMarket ? [selectedMarket] : [];
  const availableMargin = paper && plan?.reduction ? reducePaper(paper, side, plan.reduction).balance : margin;
  const needMargin = plan ? Math.max(0, plan.perp.margin + plan.perp.fee - availableMargin) : 0;
  const needUsdc = plan?.hedge && usdc !== null ? Math.max(0, plan.hedge.premium - usdc) : 0;
  // A hedge creates YES/NO token accounts (~0.002 SOL rent each) and pays the fee: block below 0.006 SOL.
  const needSol = !!conn && !!plan?.hedge && sol !== null && sol < 0.006;
  const hedged = !!plan?.hedge;
  const best = f.book ? (side === 'long' ? f.book.asks[0]?.price : f.book.bids[0]?.price) : undefined;
  const estSlip = plan && best ? Math.abs(plan.perp.avgPrice - best) / best : null;
  const tpNum = useTpSl && tp ? Number(tp) : undefined, slNum = useTpSl && sl ? Number(sl) : undefined;
  const reduceOnly = !!plan?.reduction && !plan.perp.size;
  const triggerError = plan?.perp.size && useTpSl ? checkTriggers(side, plan.perp.avgPrice, plan.perp.liquidation, tpNum, slNum) : null;
  const chance = plan?.market ? payChance(plan.market, side, plan.perp.avgPrice) : null;
  const lossAtStrike = plan?.hedge ? Math.abs(plan.perp.avgPrice - plan.hedge.strike) * plan.perp.size : 0;
  const fillText = plan && planKey === key ? plan.reduction
    ? 'Closes ' + plan.reduction.size.toPrecision(4) + ' ' + asset + (reduceOnly ? ' · existing hedges stay' : ' · opens ' + usd(plan.perp.notional) + ' opposite')
    : usd(plan.perp.notional) + ' estimated exposure' : 'Estimating exposure…';

  function useMax() {
    if (!currentLimit || !canUseMax) return;
    if (currentLimit.market) setChosen(currentLimit.market.address);
    setSizeUsd(String(currentLimit.usd));
  }

  async function open() {
    if (!conn || !plan || planKey !== key || (hedgePct > 0 && !reduceOnly && !plan.hedge)) return;
    setStage('preparing');
    try {
      if (PAPER_PERPS && Math.abs(oppositeSize(loadPaper(conn.account.address, asset), side) - offset) > 1e-9)
        throw new Error('Your paper position changed. Review the refreshed order before trading.');
      const fresh = await makePlan(phx, pm, markets, inputs, plan.market?.address);
      if (hedged && !fresh.hedge) throw new Error((fresh.note ?? 'The hedge is no longer available.') + ' Nothing was executed.');
      if (!PAPER_PERPS && fresh.perp.margin + fresh.perp.fee > margin + 1e-9) throw new Error('The refreshed quote exceeds your available margin. Reduce the position size.');
      if (fresh.hedge && usdc !== null && fresh.hedge.premium > usdc) throw new Error('The refreshed hedge premium exceeds your wallet USDC balance.');
      const err = useTpSl && fresh.perp.size ? checkTriggers(side, fresh.perp.avgPrice, fresh.perp.liquidation, tpNum, slNum) : null;
      if (err) throw new Error(err + ' Nothing was executed.');
      const { sig, child, hedgeOnly } = await executeOpen(conn, fresh, (s, sig) => { setStage(s); if (sig) setPendingSig(sig); }, useTpSl ? { tp: tpNum, sl: slNum } : {}, asset);
      if (hedgeOnly) {
        onDone('Hedge bought; paper account changed before confirmation. Find the tokens under Hedge tokens.', sig);
        return;
      }
      const what = fresh.reduction ? (fresh.perp.size ? 'Flipped ' + asset + ' to ' + side + ' ' + usd(fresh.perp.notional) : 'Reduced ' + asset + ' by ' + fresh.reduction.size.toPrecision(4) + ' ' + asset) + ' (paper)'
        : 'Opened ' + asset + ' ' + side + ' ' + usd(fresh.perp.notional) + (PAPER_PERPS ? ' (paper)' : '');
      onDone(fresh.hedge ? what + ' with a ' + usd(fresh.hedge.minTokens) + ' hedge' : what, sig, child, fresh.market?.address, fresh.hedge?.outcome);
    } catch (e) { onError((e as Error).message); }
    finally { setStage(null); setPendingSig(null); refresh(); }
  }

  let cta: { label: string; disabled: boolean; action?: () => void } = { label: reduceOnly ? 'Reduce position' : plan?.reduction ? 'Flip to ' + side : (hedged ? 'Open hedged ' : 'Open ') + side, disabled: !plan || planKey !== key || (hedgePct > 0 && !hedged && !reduceOnly) || !!sizeError || !!triggerError };
  if (plan && hedgePct > 0 && !hedged && !reduceOnly) cta = { label: 'No hedge available', disabled: true };
  if (!conn) cta = { label: 'Connect wallet to trade', disabled: false, action: onConnect };
  else if (stage) cta = { label: STAGES[stage] ?? stage + '…', disabled: true };
  else if (needMargin > 0) cta = { label: PAPER_PERPS ? 'Not enough paper margin' : 'Deposit to Phoenix first', disabled: true };
  else if (PAPER_PERPS && hedged && (usdc === null || sol === null)) cta = { label: 'Checking wallet funds…', disabled: true };
  else if ((needSol || needUsdc > 0) && PAPER_PERPS) cta = { label: faucetBusy ? 'Requesting test funds…' : 'Get test funds', disabled: faucetBusy, action: () => onFaucet(needUsdc > 0) };
  else if (needUsdc > 0) cta = { label: 'Not enough USDC for the hedge', disabled: true };

  return (
    <section className="card ticket" aria-label="Order ticket">
      <div className="ticket-body" tabIndex={0} role="region" aria-label="Order settings">
      <div className="ticket-content" onFocus={e => {
        if (!e.target.matches('input[type="range"]')) return;
        // A shorter quote can clamp scrollTop even with scroll anchoring off.
        // Reserve only enough content to preserve the current reading position.
        const body = e.currentTarget.parentElement!;
        e.currentTarget.style.minHeight = body.scrollTop + body.clientHeight - parseFloat(getComputedStyle(body).paddingBlockStart) - parseFloat(getComputedStyle(body).paddingBlockEnd) + 'px';
      }} onBlur={e => { if (e.target.matches('input[type="range"]')) e.currentTarget.style.minHeight = ''; }}>
      <div className="ticket-pair"><img src={asset === "BTC" ? "/btc.svg" : "/sol.svg"} alt="" width="18" height="18" /> {asset}/USD <span className="mode-label">{PAPER_PERPS ? 'Paper perp' : 'Perp'}</span></div>
      <fieldset className="ticket-fields" disabled={!!stage}>
      <SideToggle value={side} onChange={(s: Side) => { if (!stage) { setSide(s); setChosen(''); setTp(''); setSl(''); } }} />

      <div className="fld">
        <div className="fld-head"><label htmlFor={id("size")}>Position size</label>{conn && (PAPER_PERPS ? <span className="hb-caption">{usd(margin)} paper margin</span>
          : <a className="hb-caption" href={"#trading-account-" + asset}>{usd(margin)} margin</a>)}</div>
        <div className={'money' + (sizeError && sizeUsd ? ' is-bad' : '')}>
          <span aria-hidden="true">$</span>
          <input id={id("size")} inputMode="decimal" autoComplete="off" value={sizeUsd} onChange={(e) => setSizeUsd(e.target.value.replace(/[^0-9.,]/g, ''))} aria-invalid={!!sizeError} aria-describedby={id("size-hint")} />
          <span className="money-unit">USD</span>
        </div>
        <div className="chips" role="group" aria-label="Quick sizes">
          {SIZES.map((s) => <button key={s} type="button" aria-pressed={usdNum === s} onClick={() => setSizeUsd(String(s))}>{usdCompact(s)}</button>)}
          {conn && <button type="button" disabled={!canUseMax} onClick={useMax}
            title={hedgePct > 0 && usdc === null ? 'Waiting for wallet USDC balance' : currentLimit ? 'Estimated max ' + usd(currentLimit.usd) + ' · limited by ' + LIMIT_LABEL[currentLimit.reason] : 'Calculating available position size'}>Max</button>}
        </div>
        <p id={id("size-hint")} className={'fld-hint' + (sizeError && sizeUsd ? ' is-bad' : '')}>{sizeError && sizeUsd ? sizeError : fillText}</p>
      </div>

      <div className="fld">
        <div className="fld-head"><label htmlFor={id("lev")}>Leverage</label><span className="pill-val">{leverage}x</span></div>
        <input id={id("lev")} className="range" type="range" min={1} max={maxLeverage} step={1} value={leverage} disabled={maxLeverage === 1} aria-valuetext={leverage + 'x'} onChange={(e) => setLeverage(Number(e.target.value))} style={{ '--fill': ((leverage - 1) / Math.max(1, maxLeverage - 1)) * 100 + '%' } as any} />
        <div className="ticks lev-ticks" role="group" aria-label="Leverage presets">{Array.from({ length: maxLeverage }, (_, i) => <button key={i} type="button" style={{ left: (i / Math.max(1, maxLeverage - 1)) * 100 + '%' }} aria-pressed={leverage === i + 1} onClick={() => setLeverage(i + 1)}>{i + 1}x</button>)}</div>
      </div>

      <div className="fld">
        <div className="fld-head"><label htmlFor={id("hedge")}>Cover at strike</label><span className="pill-val is-hedge">{hedgePct === 0 ? 'Off' : hedgePct + '%'}</span></div>
        <input id={id("hedge")} className="range is-hedge" type="range" min={0} max={100} step={5} value={hedgePct} aria-valuetext={hedgePct ? hedgePct + '%' : 'Off'} onChange={(e) => setHedgePct(Number(e.target.value))} style={{ '--fill': hedgePct + '%' } as any} />
        <div className="ticks">{HEDGES.map((h) => <button key={h} type="button" aria-pressed={hedgePct === h} onClick={() => setHedgePct(h)}>{h === 0 ? 'Off' : h + '%'}</button>)}</div>
      </div>

      </fieldset>

      <fieldset className="ticket-fields" disabled={!!stage}>
      {!sizeError && currentLimit && !(PAPER_PERPS && needUsdc > 0) && size > currentLimit.size + 1e-12 && <p className="fld-hint is-bad" role="status">{currentLimit.usd ? 'Estimated max ' + usd(currentLimit.usd) + ' · limited by ' + LIMIT_LABEL[currentLimit.reason] : 'No size available at these settings · limited by ' + LIMIT_LABEL[currentLimit.reason]}.</p>}

      {hedgePct > 0 && !reduceOnly && (
        <div className="fld">
          <div className="fld-head"><span className="fld-label" id={id("mkt-label")}>Hedge market</span>
            {!pickOpen && (choices.length > 1 || !selected) && <button type="button" className="hm-more" onClick={() => setPickOpen(true)}>Change market</button>}
          </div>
          {marketCards.length === 0 && !choices.length ? (
            !plan && !markets.length && <p className="msg"><Icon name="info" size={14} /> Loading hedge markets…</p>
          ) : (
            <div className="hm-list" role="radiogroup" aria-labelledby={id("mkt-label")}>
              {marketCards.map((m) => {
                const c = plan ? payChance(m, side, plan.perp.avgPrice) : null;
                const on = m.address === selected;
                return (
                  <button key={m.address} type="button" role="radio" aria-checked={on} className={'hm' + (on ? ' is-on' : '')} onClick={() => { if (pickOpen) { setChosen(m.address); setPickOpen(false); setShowAll(false); } else setPickOpen(true); }}>
                    <span className="hm-main"><b>{paysLabel(side, m.terms!.strike, asset)}</b>{on && !chosen && <span className="hm-tag">Suggested</span>}</span>
                    <span className="hm-meta">{dateTime(m.endTs)}{pickOpen && <> · pool {usdCompact(m.poolUsd)}</>}</span>
                    <span className="hm-chance" title="Market-implied chance that this hedge pays"><b>{chanceText(c)}</b><small>chance</small></span>
                  </button>
                );
              })}
              {pickOpen && choices.length > 4 && <button type="button" className="hm-more" onClick={() => setShowAll((v) => !v)}>{showAll ? 'Show fewer' : 'Show all ' + choices.length + ' markets'}</button>}
              {pickOpen && <button type="button" className="hm-more is-muted" onClick={() => { setPickOpen(false); setShowAll(false); }}>Done</button>}
            </div>
          )}
        </div>
      )}

      {hedgePct > 0 && chosen && <button type="button" className="hm-more" onClick={() => setChosen('')}>Use suggested market</button>}
      </fieldset>

      {inlinePreview && <TradePreview plan={plan} stale={stale} />}

      {problem && <p className="msg is-warn" role="status"><Icon name="alert" size={14} /> {problem}</p>}
      {plan?.note && hedgePct > 0 && <p className="msg" role="status"><Icon name="info" size={14} /> {plan.note}</p>}

      <div className="ticket-extras">
      <details className="adv">
        <summary>Order options{useTpSl ? ' · TP/SL on' : ''}</summary>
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
              <p className={'fld-hint' + (triggerError ? ' is-bad' : '')}>{triggerError ?? 'Closes the paper perp only. Your hedge stays in your wallet.'}</p>
            </>
          )}
        </div>
      )}

        <div className="fld-head"><span>Max slippage</span>
          <div className="seg" role="group" aria-label="Max slippage">{[50, 100, 200].map((b) => <button key={b} type="button" aria-pressed={slippage === b} onClick={() => setSlippage(b)}>{b / 100}%</button>)}</div>
        </div>

      </fieldset>
      </details>

      <details className="adv details">
      <summary>Order details</summary>
      <dl className="sum">
        {plan?.reduction && <div><dt>Reduce existing exposure</dt><dd>{plan.reduction.size.toPrecision(4)} {asset}<small>{price(plan.reduction.price)} est. fill · {usd(plan.reduction.fee)} fee</small></dd></div>}
        {!reduceOnly && <>
        <div><dt>Entry price</dt><dd>{plan ? price(plan.perp.avgPrice) : '—'}</dd></div>
        <div><dt>Liquidation price</dt><dd className="is-liq">{plan ? price(plan.perp.liquidation) : '—'}</dd></div>
        <div><dt>Margin{PAPER_PERPS ? ' (paper)' : ''}</dt><dd>{plan ? usd(plan.perp.margin) : '—'}</dd></div>
        <div title="Estimated from the live Phoenix book versus your maximum"><dt>Slippage</dt><dd>{estSlip === null ? '—' : 'est. ' + (estSlip * 100).toFixed(3) + '%'}<small>max {slippage / 100}%</small></dd></div>
        {plan?.hedge && plan.market && <>
          <div className="sum-hedge"><dt>Protection</dt><dd><strong>{usd(plan.hedge.minTokens)}</strong> if {paysLabel(side, plan.hedge.strike, asset)}<small>covers {Math.round((plan.hedge.minTokens / Math.max(lossAtStrike, 1e-9)) * 100)}% of the {usd(lossAtStrike)} loss there · at {dateTime(plan.hedge.endTs)}{chance !== null ? ' · ' + chanceText(chance) + ' chance' : ''}</small></dd></div>
          <div><dt>Contract</dt><dd>{plan.hedge.outcome.toUpperCase()}<small>{plan.market.name}</small></dd></div>
          <div><dt>Hedge cost</dt><dd>{usd(plan.hedge.premium)}</dd></div>
        </>}
        <div><dt>Trading fee</dt><dd>{plan ? usd(plan.perp.fee) : '—'}</dd></div>
        <div title="Phoenix mainnet funding rate, settled hourly on your position"><dt>Funding (per hour)</dt><dd>{plan && stats ? signedUsd(-(side === 'long' ? 1 : -1) * plan.perp.notional * stats.fundingPerHour, 3) : '—'}<small>{stats ? pct(stats.fundingPerHour, 4) + '/h, ' + (stats.fundingPerHour >= 0 ? 'longs pay shorts' : 'shorts pay longs') : ''}</small></dd></div>
        <div className="sum-total"><dt>Total</dt><dd>{plan ? usd(upfront(plan)) : '—'}</dd></div>
        </>}
      </dl>
      <details className="tx-anatomy">
        <summary>Transaction anatomy</summary>
        {PAPER_PERPS && <>
          <strong>This deployment · Solana devnet</strong>
          <ol>
            <li>Re-quote the paper perp against the live Phoenix order book.</li>
            <li>If cover is on, add the compute budget, ensure both outcome token accounts exist, and build a pm-AMM swap with a minimum token output.</li>
            <li>Simulate the swap, ask for a wallet signature, and confirm on devnet. Record the paper perp after confirmation. With cover off, there is no on-chain transaction.</li>
          </ol>
        </>}
        <strong>{PAPER_PERPS ? 'Separate mainnet implementation · tested on a fork' : 'Mainnet · single Solana v0 transaction'}</strong>
        <ol>
          <li>Set the compute budget. Register the isolated Phoenix subaccount if needed, sync it, and move margin into it.</li>
          <li>Place an immediate-or-cancel perp order with a minimum fill equal to the full size.</li>
          <li>If covered, ensure the outcome token accounts exist and swap on pm-AMM with a minimum output. If either leg fails, the transaction rolls back.</li>
        </ol>
        <p><a href="https://github.com/ilhanu/hedge-bet/blob/main/test/fork/e2e.test.mjs" target="_blank" rel="noreferrer">See the Surfpool fork tests</a> (not live mainnet transactions).</p>
      </details>
      </details>
      </div>
      </div></div>
      <div className="ticket-action">
      <button className={'btn btn-cta ' + (cta.action ? 'btn-primary' : side === 'short' ? 'is-short' : 'is-long')} disabled={cta.disabled} onClick={cta.action ?? open}>
        {(stage || faucetBusy) && <Spinner />} {cta.label}{!cta.action && !stage && plan && !cta.disabled ? ' · ' + usd(reduceOnly ? plan.reduction!.size * plan.reduction!.price : plan.perp.notional, 0) : ''}
      </button>
      {pendingSig && <p className="msg" role="status"><Spinner /> Sent, waiting for confirmation. <a href={EXPLORER(pendingSig)} target="_blank" rel="noreferrer">View transaction</a></p>}

      </div>
    </section>
  );
}
