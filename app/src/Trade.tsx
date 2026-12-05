import { useEffect, useRef, useState } from 'react';
import { DS } from './ds';
import { ApiError, NetworkError, call, type Markets, type Quote, type Unavailable } from './api';
import { countdown, fmt, hhmm, marketTitle, micro, usd, utc } from './format';
import { PayoffChart, outcomeModel, signedUsd } from './PayoffChart';

const { Button, Notice, MarketCard, TimeLadder, LegBreakdown, ScenarioGrid, Icon, Badge } = DS;

// Defaults (see docs/workbatches.md checkpoint 95):
//  - hedge 50%: halves the loss on a bad move for about half the cost of a full hedge;
//  - 1 SOL; 3x paper leverage keeps liquidation ~33% away, out of reach of one quarter-hour round;
//  - 1% slippage; the hedge price limit is automatic at 5% of the trade value unless set.
export const DEFAULTS = { side: 'long' as const, size: '1', hedgePct: 50, leverage: 3, slippageBps: '100' };
const HEDGE_MIN = 10, HEDGE_MAX = 100, AUTO_LIMIT_SHARE = 0.05;
const SIZES = ['0.5', '1', '5', '10'];
const hedgeWord = (pct: number) => (pct < 35 ? 'a light hedge' : pct < 65 ? 'about half' : pct < 90 ? 'most' : 'all');
const PLAIN: Record<string, { title: string; next?: string }> = {
  'entries-paused': { title: 'New trades are paused for now', next: 'Your open positions can still be closed or claimed.' },
  'successor-not-ready': { title: 'The next round is not open yet', next: 'The current round is about to close. Try again in a minute.' },
  'no-eligible-market': { title: 'No round is open right now', next: 'Try again in a minute.' },
  'insufficient-perp-depth': { title: 'That amount is too large right now' },
  'coverage-unreachable': { title: 'That big a hedge is not available right now', next: 'Slide the hedge lower or trade a smaller amount.' },
  'strike-not-adverse': { title: 'No hedge fits your entry right now', next: 'Try again in a minute.' },
};

export function Trade({ markets, serverNow, signedIn, onConnect, onQuoteReview, busy, blocked, requoteSignal, onUnauthorized }: {
  markets: Markets | null; serverNow: number; signedIn: boolean; onConnect: () => void; onQuoteReview: (q: Quote) => void;
  busy: boolean; blocked: string | null; requoteSignal: number; onUnauthorized: () => void;
}) {
  const [side, setSide] = useState<'long' | 'short'>(DEFAULTS.side);
  const [size, setSize] = useState(DEFAULTS.size);
  const [hedgePct, setHedgePct] = useState(DEFAULTS.hedgePct);
  const [limit, setLimit] = useState(''); // empty = automatic
  const [leverage, setLeverage] = useState(DEFAULTS.leverage);
  const [slippage, setSlippage] = useState(DEFAULTS.slippageBps);
  const [result, setResult] = useState<Quote | Unavailable | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const lots = Math.round(Number(size) * 100);
  const sizeError = !/^\d+(\.\d{1,2})?$/.test(size) || lots < 1 || lots > 5000 ? 'From 0.01 to 50 SOL' : undefined;
  const mark = markets?.markUsd ?? 0;
  const autoLimit = Math.min(250, Math.max(1, Math.ceil(Number(size) * mark * AUTO_LIMIT_SHARE)));
  const limitValue = limit.trim() === '' ? autoLimit : Number(limit);
  const premiumMicro = Math.round(limitValue * 1e6);
  const limitError = !(limitValue > 0) || premiumMicro > 250e6 ? 'Up to 250 mUSDC' : undefined;
  const slippageBps = Number(slippage);
  const slippageError = !(Number.isInteger(slippageBps) && slippageBps >= 10 && slippageBps <= 300) ? '10 to 300' : undefined;
  const invalid = !!(sizeError || limitError || slippageError) || !mark;

  async function getQuote() {
    clearTimeout(pending.current); // a manual refresh supersedes a scheduled automatic one
    if (invalid) return;
    const n = ++seq.current;
    setLoading(true); setError(null);
    try {
      const r = await call<Quote | Unavailable>('POST', '/v1/quotes', { side, sizeLots: lots, maxPremiumMicro: premiumMicro, coverageBps: hedgePct * 100, slippageBps, leverage });
      if (n === seq.current) setResult(r);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) onUnauthorized();
      if (n === seq.current) setError(e instanceof NetworkError ? 'Cannot reach the local server.' : (e as Error).message);
    } finally { if (n === seq.current) setLoading(false); }
  }
  // The price follows the ticket. The automatic limit tracks the mark, so it is not a dependency.
  useEffect(() => {
    if (invalid) { setResult(null); return; }
    pending.current = setTimeout(getQuote, 300);
    return () => clearTimeout(pending.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [side, size, hedgePct, limit, leverage, slippage, requoteSignal, invalid]);
  const quote = result?.state === 'quoted' ? result : null;
  const left = quote ? quote.expiresAtMs - serverNow : 0;
  useEffect(() => {
    if (!quote || blocked || busy || loading) return;
    if (left < 2500) void getQuote();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote, left < 2500, blocked, busy]);

  const row = quote ? markets?.markets.find(m => m.market === quote.market.market) : undefined;
  const endTs = quote?.market.endTs ?? markets?.markets.filter(m => m.enterable).sort((a, b) => a.endTs - b.endTs)[0]?.endTs;
  // Show the last good quote while a new one loads, so the slider does not make the page jump.
  const shown = quote ?? (loading && result?.state === 'quoted' ? result : null);

  return (
    <div className="app-ticket-wrap">
      <section className="hb-card app-col app-ticket" aria-label="Trade">
        <div className="app-row app-between">
          <h2 className="app-h2">Trade SOL, hedged</h2>
          {endTs && <Badge tone="neutral" icon="clock">Settles {hhmm(endTs * 1000)} UTC · {countdown(endTs * 1000 - serverNow)}</Badge>}
        </div>

        <div className="app-choice" role="radiogroup" aria-label="I think SOL will">
          {(['long', 'short'] as const).map(s => (
            <button key={s} type="button" role="radio" aria-checked={side === s} className={`is-${s}`} onClick={() => setSide(s)} data-testid={`side-${s}`}>
              <Icon name={s === 'long' ? 'arrow-up' : 'arrow-down'} /><span><strong>SOL goes {s === 'long' ? 'up' : 'down'}</strong><small>{s === 'long' ? 'Long' : 'Short'}</small></span>
            </button>
          ))}
        </div>

        <div className="app-amount">
          <label className="app-amount-box">
            <input aria-label="Amount" inputMode="decimal" value={size} onChange={e => setSize(e.target.value)} aria-invalid={sizeError ? 'true' : undefined} />
            <span>SOL</span>
          </label>
          <div className="app-chips">{SIZES.map(s => <button key={s} type="button" aria-pressed={size === s} onClick={() => setSize(s)}>{s}</button>)}</div>
        </div>
        {sizeError && <span className="hb-caption app-err">{sizeError}</span>}

        <div className="app-slider">
          <div className="app-row app-between">
            <label htmlFor="hedge-slider"><strong>Hedge</strong> <span className="hb-caption">covers {hedgeWord(hedgePct)} of a bad move</span></label>
            <strong className="hb-num app-slider-value">{hedgePct}%</strong>
          </div>
          <input id="hedge-slider" type="range" min={HEDGE_MIN} max={HEDGE_MAX} step={5} value={hedgePct} data-testid="hedge-slider"
            style={{ ['--fill' as string]: `${(hedgePct - HEDGE_MIN) / (HEDGE_MAX - HEDGE_MIN) * 100}%` }}
            onChange={e => setHedgePct(Number(e.target.value))} aria-valuetext={`${hedgePct}% hedge, ${hedgeWord(hedgePct)} of a bad move`} />
          <div className="app-slider-ticks" aria-hidden="true">
            {([[HEDGE_MIN, 'Light'], [50, 'Half'], [HEDGE_MAX, 'Full']] as const).map(([v, t]) => (
              <button key={t} type="button" tabIndex={-1} style={{ left: `${(v - HEDGE_MIN) / (HEDGE_MAX - HEDGE_MIN) * 100}%` }} onClick={() => setHedgePct(v)}>{t}</button>
            ))}
          </div>
        </div>

        <details className="app-more">
          <summary>More options</summary>
          <div className="app-grid2">
            <label className="app-select">Hedge price limit<span className="app-inline"><input value={limit} placeholder={`auto ${autoLimit}`} onChange={e => setLimit(e.target.value)} aria-invalid={limitError ? 'true' : undefined} /> mUSDC</span></label>
            <label className="app-select">Slippage<span className="app-inline"><input value={slippage} onChange={e => setSlippage(e.target.value)} aria-invalid={slippageError ? 'true' : undefined} /> bps</span></label>
            <label className="app-select">Leverage (paper)
              <select value={leverage} onChange={e => setLeverage(Number(e.target.value))}>{[1, 2, 3, 5, 10, 20].map(l => <option key={l} value={l}>{l}x</option>)}</select>
            </label>
          </div>
          {(limitError || slippageError) && <p className="hb-caption app-err">{limitError ?? slippageError}</p>}
        </details>

        {error && <Notice tone="danger" title="No price">{error}</Notice>}
        {result?.state === 'unavailable' && (
          <div data-testid="unavailable" data-reason={result.reason}>
            <Notice tone="warn" title={PLAIN[result.reason]?.title ?? 'Unavailable right now'}
              action={result.maxLots ? { label: `Use ${fmt(result.maxLots / 100)} SOL`, onClick: () => setSize(String(result.maxLots! / 100)) }
                : ['successor-not-ready', 'no-eligible-market', 'strike-not-adverse'].includes(result.reason) ? { label: 'Check again', icon: 'refresh', onClick: () => getQuote() } : undefined}>
              {result.maxLots ? `The most you can trade with this hedge right now is ${fmt(result.maxLots / 100)} SOL.` : PLAIN[result.reason]?.next ?? result.message}
            </Notice>
          </div>
        )}

        {shown && <Summary quote={shown} stale={!quote} />}

        <div className="app-col app-gap-1">
          {signedIn ? (
            <Button variant="primary" block icon="shield" data-testid="review" onClick={() => quote && onQuoteReview(quote)} disabled={busy || !quote}
              disabledReason={!quote ? undefined : left <= 0 ? 'Price expired. Refreshing…' : blocked ?? undefined}>
              {`Open hedged ${side} · ${fmt(Number(size) || 0)} SOL`}
            </Button>
          ) : (
            <Button variant="primary" block icon="wallet" onClick={onConnect} data-testid="connect-to-trade">Connect wallet to trade</Button>
          )}
          <div className="app-row app-between">
            <span className="hb-caption">{quote ? (left > 0 ? `Price updates automatically · held ${countdown(left)}` : 'Updating price…') : loading ? 'Getting a price…' : ''}</span>
            <Button size="sm" variant="quiet" icon="refresh" onClick={() => getQuote()} disabled={loading || invalid} data-testid="get-quote">Refresh</Button>
          </div>
        </div>
      </section>

      {quote && <Details quote={quote} serverNow={serverNow} row={row} side={side} />}
    </div>
  );
}

function Summary({ quote: q, stale }: { quote: Quote; stale: boolean }) {
  const m = outcomeModel(q), side = q.perp.side as 'long' | 'short', at = hhmm(q.market.endTs * 1000);
  const bad = m.strike - m.dir * m.entry * 0.01, good = m.entry * (1 + m.dir * 0.01);
  const liqFirst = q.warnings?.some(w => w.code === 'liquidation-before-hedge-pays');
  return (
    <div className={`app-col ${stale ? 'app-stale' : ''}`} data-testid="quote" aria-busy={stale}>
      <p className="app-lede">
        Hedge costs <strong>{fmt(m.premium)} mUSDC</strong>. It pays at least <strong>{fmt(m.payout)} mUSDC</strong> if SOL ends {side === 'long' ? 'below' : 'at or above'} <strong>{usd(m.strike)}</strong> at {at} UTC.
      </p>
      <Allocation quote={q} />
      <div className="app-cases">
        <Case tone="bad" icon={side === 'long' ? 'arrow-down' : 'arrow-up'} title={`SOL to ${usd(bad)}`} main={signedUsd(m.with(bad))} sub={`vs ${signedUsd(m.without(bad))} unhedged`} />
        <Case tone="flat" icon="clock" title={`SOL stays ${usd(m.entry)}`} main={signedUsd(m.with(m.entry))} sub="fees + hedge cost" />
        <Case tone="good" icon={side === 'long' ? 'arrow-up' : 'arrow-down'} title={`SOL to ${usd(good)}`} main={signedUsd(m.with(good))} sub={`vs ${signedUsd(m.without(good))} unhedged`} />
      </div>
      <PayoffChart quote={q} />
      {liqFirst
        ? <Notice tone="danger" title="You could be liquidated before the hedge pays">At {q.perp.leverage}x that happens around {usd(m.liq)}. Lower the leverage under More options.</Notice>
        : <p className="hb-caption app-foot"><Icon name="info" size={14} /> The hedge pays at {at} UTC only, so it can't stop a liquidation before then (around {usd(m.liq)}). The perp is a simulated paper trade.</p>}
    </div>
  );
}

// Where the money goes: perp margin + fee (paper USD) and the hedge premium (mUSDC into the prediction market).
// Treats 1 mUSDC as $1 for the split only; each leg keeps its own unit.
export function allocation(q: Quote) {
  // Round each part to cents first so the numbers on screen add up.
  const cents = (x: number) => Math.round(x * 100) / 100;
  const p = q.perp, margin = cents(p.notionalUsd / p.leverage), fee = cents(p.entryFeeUsd), hedge = cents(micro(q.hedge.premiumMicro));
  const total = cents(margin + fee + hedge);
  return { margin, fee, hedge, total, notional: p.notionalUsd as number, leverage: p.leverage as number, size: p.quantityBase as number,
    perpShare: (margin + fee) / total, hedgeShare: hedge / total };
}
const pct = (x: number) => (x > 0 && x < 0.001 ? '<0.1%' : `${fmt(x * 100, x < 0.1 ? 1 : 0)}%`);

function Allocation({ quote: q }: { quote: Quote }) {
  const a = allocation(q), outcome = q.market.outcome.toUpperCase();
  return (
    <div className="app-alloc" data-testid="allocation">
      <div className="app-row app-between">
        <span className="app-alloc-title">Where your money goes</span>
        <strong className="hb-num" data-testid="alloc-total">{usd(a.total)}</strong>
      </div>
      <div className="app-alloc-bar" role="img" aria-label={`Perp ${pct(a.perpShare)}, hedge ${pct(a.hedgeShare)}`}>
        <span className="is-perp" style={{ flexGrow: a.perpShare }} />
        <span className="is-hedge" style={{ flexGrow: a.hedgeShare }} />
      </div>
      <dl className="app-alloc-rows">
        <div><dt><i className="is-perp" />Perp <small>{usd(a.margin)} margin for {fmt(a.size)} SOL at {a.leverage}x + {usd(a.fee)} fee · paper</small></dt>
          <dd className="hb-num" data-testid="alloc-perp">{usd(a.margin + a.fee)}<small>{pct(a.perpShare)}</small></dd></div>
        <div><dt><i className="is-hedge" />Hedge <small>buys {outcome} in the prediction market</small></dt>
          <dd className="hb-num" data-testid="alloc-hedge">{fmt(a.hedge)} mUSDC<small>{pct(a.hedgeShare)}</small></dd></div>
      </dl>
    </div>
  );
}

function Case({ tone, icon, title, main, sub }: { tone: 'bad' | 'flat' | 'good'; icon: 'arrow-up' | 'arrow-down' | 'clock'; title: string; main: string; sub: string }) {
  return (
    <div className={`app-case is-${tone}`}>
      <span className="app-case-title"><Icon name={icon} size={14} />{title}</span>
      <strong className="hb-num">{main}</strong>
      <span className="hb-caption">{sub}</span>
    </div>
  );
}

function Details({ quote: q, serverNow, row, side }: { quote: Quote; serverNow: number; row?: Markets['markets'][number]; side: 'long' | 'short' }) {
  const outcome = q.market.outcome.toUpperCase(), h = q.hedge, p = q.perp;
  return (
    <details className="hb-card app-details" data-testid="details">
      <summary><strong>Details</strong><span className="hb-caption">Exact amounts, timing and market rules</span></summary>
      <div className="app-col">
        <TimeLadder now={serverNow} events={[
          { key: 'quote', label: 'Price held until', at: q.expiresAtMs },
          { key: 'entry', label: 'Last entry', at: q.market.lastEntryTs! * 1000 },
          { key: 'cutoff', label: 'Settlement', at: q.market.endTs * 1000 },
        ]} />
        <LegBreakdown legs={[
          { kind: 'perp', mode: 'paper', title: `Perp · ${p.side} SOL`, rows: [
            { label: 'Size', value: `${fmt(p.quantityBase)} SOL`, note: 'full lots' },
            { label: 'Expected fill', value: p.entryPriceUsd, unit: 'USD', kind: 'paper', decimals: 4 },
            { label: 'Taker fee', value: p.entryFeeUsd, unit: 'USD', kind: 'paper', decimals: 4 },
            { label: `Liquidation at ${p.leverage}x (estimate)`, value: p.liquidationEstimateUsd, unit: 'USD', kind: 'paper' },
            { label: `Loss if SOL settles at ${usd(p.stressPriceUsd)}`, value: p.lossAtStressUsd, unit: 'USD', kind: 'paper', note: '1% past the strike' },
          ] },
          { kind: 'hedge', mode: 'fixture', title: `Hedge · buy ${outcome}`, rows: [
            { label: 'Price', value: micro(h.premiumMicro), unit: 'mUSDC', kind: 'maximum', note: `limit ${fmt(micro(h.maxPremiumMicro))}` },
            { label: `${outcome} tokens`, value: micro(h.expectedOutputMicro), unit: outcome, kind: 'projected', decimals: 4 },
            { label: `Minimum ${outcome}`, value: micro(h.minOutputMicro), unit: outcome, kind: 'minimum', decimals: 4, note: `${h.slippageBps} bps slippage` },
            { label: 'Pool fee (in price)', value: micro(h.poolFeeMicro), unit: 'mUSDC', kind: 'projected' },
            { label: 'Coverage of that loss (minimum)', value: `${fmt(h.coverageBps / 100, 0)}%`, note: `target ${fmt(h.requestedCoverageBps / 100, 0)}%` },
          ] },
        ]} totals={[
          { label: 'mUSDC needed', value: micro(h.premiumMicro), unit: 'mUSDC', kind: 'maximum' },
          { label: 'SOL for fees (+ first-time account rent)', value: 0.000005, unit: 'SOL', kind: 'projected', decimals: 6 },
        ]} />
        <ScenarioGrid perpHead="Perp · paper USD" hedgeHead="Hedge · fixture mUSDC"
          footnote="Per leg, not added together: paper USD is simulated, mUSDC is fixture collateral."
          scenarios={q.scenarios!.map(s => ({ title: `${s.label}: ${usd(s.settlementPriceUsd)}`, note: s.perpLiquidated ? 'Perp liquidated before settlement (estimate)' : s.hedgePays ? `${outcome} pays` : `${outcome} pays nothing`,
            perp: s.paperPerpPnlUsd, hedge: s.hedgeNetAtMinimumMusdc, tone: s.perpLiquidated ? 'danger' as const : undefined }))} />
        {row && (
          <MarketCard market={{ title: marketTitle(row.terms.strikeUsd, side === 'long' ? 'yes' : 'no', row.endTs), asset: 'SOL/USD', window: `ends ${hhmm(row.endTs * 1000)} UTC`,
            rule: side === 'long' ? row.terms.yesMeans : `NO pays: ${row.terms.noMeans}`, source: 'Pyth SOL/USD (sol-usd-crossing-v1)',
            observation: utc(row.endTs * 1000), cutoff: `${utc(row.endTs * 1000)} · last entry ${utc(row.lastEntryTs * 1000)}`,
            depthOk: row.depthMicro >= 100e6, depthFor: `up to ${fmt(micro(row.depthMicro) / 2, 0)} mUSDC premium`, eligible: row.enterable,
            termsVersion: row.terms.version, resolver: row.terms.resolver }} />
        )}
      </div>
    </details>
  );
}
