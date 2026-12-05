import { useEffect, useRef, useState } from 'react';
import { DS } from './ds';
import { ApiError, NetworkError, call, type Markets, type Quote, type Unavailable } from './api';
import { countdown, fmt, hhmm, marketTitle, micro, usd, utc } from './format';
import { PayoffChart, outcomeModel, signedUsd } from './PayoffChart';

const { Button, Notice, MarketCard, TimeLadder, LegBreakdown, ScenarioGrid, Icon } = DS;

const PROTECTION = [
  { id: 'light', label: 'Light', bps: 2500, hint: 'Pays back about a quarter of a bad move' },
  { id: 'balanced', label: 'Balanced', bps: 5000, hint: 'Pays back about half of a bad move' },
  { id: 'full', label: 'Full', bps: 10000, hint: 'Pays back about all of a bad move' },
] as const;
const SIZES = ['0.5', '1', '5', '10'];
const PLAIN: Record<string, { title: string; next?: string }> = {
  'entries-paused': { title: 'New trades are paused for now', next: 'Your open positions can still be closed or claimed.' },
  'successor-not-ready': { title: 'The next round is not open yet', next: 'The current round is about to close. Try again in a minute.' },
  'no-eligible-market': { title: 'No round is open right now', next: 'Try again in a minute.' },
  'insufficient-perp-depth': { title: 'That amount is too large right now' },
  'coverage-unreachable': { title: 'That much protection is not available right now', next: 'Choose less protection, a smaller amount, or a higher price limit under More options.' },
  'strike-not-adverse': { title: 'No protection level fits your entry right now', next: 'Try again in a minute.' },
};

export function Trade({ markets, serverNow, signedIn, onConnect, onQuoteReview, busy, blocked, requoteSignal, onUnauthorized }: {
  markets: Markets | null; serverNow: number; signedIn: boolean; onConnect: () => void; onQuoteReview: (q: Quote) => void;
  busy: boolean; blocked: string | null; requoteSignal: number; onUnauthorized: () => void;
}) {
  const [side, setSide] = useState<'long' | 'short'>('long');
  const [size, setSize] = useState('1');
  const [protection, setProtection] = useState<(typeof PROTECTION)[number]['id']>('balanced');
  const [premium, setPremium] = useState('25');
  const [leverage, setLeverage] = useState(5);
  const [slippage, setSlippage] = useState('100');
  const [result, setResult] = useState<Quote | Unavailable | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);

  const lots = Math.round(Number(size) * 100);
  const sizeError = !/^\d+(\.\d{1,2})?$/.test(size) || lots < 1 || lots > 5000 ? 'From 0.01 to 50 SOL' : undefined;
  const premiumMicro = Math.round(Number(premium) * 1e6);
  const premiumError = !(Number(premium) > 0) || premiumMicro > 250e6 ? 'Up to 250 mUSDC' : undefined;
  const slippageBps = Number(slippage);
  const slippageError = !(Number.isInteger(slippageBps) && slippageBps >= 10 && slippageBps <= 300) ? '10 to 300' : undefined;
  const coverageBps = PROTECTION.find(p => p.id === protection)!.bps;
  const invalid = !!(sizeError || premiumError || slippageError);

  async function getQuote() {
    if (invalid) return;
    const n = ++seq.current;
    setLoading(true); setError(null);
    try {
      const r = await call<Quote | Unavailable>('POST', '/v1/quotes', { side, sizeLots: lots, maxPremiumMicro: premiumMicro, coverageBps, slippageBps, leverage });
      if (n === seq.current) setResult(r);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) onUnauthorized();
      if (n === seq.current) setError(e instanceof NetworkError ? 'Cannot reach the local server.' : (e as Error).message);
    } finally { if (n === seq.current) setLoading(false); }
  }
  // Price follows the ticket: requote shortly after any change.
  useEffect(() => {
    setResult(null);
    if (invalid) return;
    const t = setTimeout(getQuote, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [side, size, protection, premium, leverage, slippage, requoteSignal, invalid]);
  // Keep a fresh price while the user is deciding; pause while an intent is in progress.
  const quote = result?.state === 'quoted' ? result : null;
  const left = quote ? quote.expiresAtMs - serverNow : 0;
  useEffect(() => {
    if (!quote || blocked || busy || loading) return;
    if (left < 2500) void getQuote();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote, left < 2500, blocked, busy]);

  const row = quote ? markets?.markets.find(m => m.market === quote.market.market) : undefined;
  const nextEnd = markets?.markets.filter(m => m.enterable).sort((a, b) => a.endTs - b.endTs)[0]?.endTs;
  const sizeUsd = markets ? Number(size) * markets.markUsd : 0;

  return (
    <div className="app-ticket-wrap">
      <section className="hb-card app-col app-ticket" aria-label="Trade">
        <div className="app-col app-gap-1">
          <h2 className="app-h2">Trade SOL with protection</h2>
          <p className="hb-caption">Pick a direction, choose how much protection, approve once.{nextEnd ? ` This round settles at ${hhmm(nextEnd * 1000)} UTC (in ${countdown(nextEnd * 1000 - serverNow)}).` : ''}</p>
        </div>

        <fieldset className="app-step">
          <legend>1 · I think SOL will…</legend>
          <div className="app-choice" role="radiogroup" aria-label="Direction">
            {(['long', 'short'] as const).map(s => (
              <button key={s} type="button" role="radio" aria-checked={side === s} className={`is-${s}`} onClick={() => setSide(s)} data-testid={`side-${s}`}>
                <Icon name={s === 'long' ? 'arrow-up' : 'arrow-down'} /><span><strong>{s === 'long' ? 'Go up' : 'Go down'}</strong><small>{s === 'long' ? 'Long' : 'Short'}</small></span>
              </button>
            ))}
          </div>
        </fieldset>

        <fieldset className="app-step">
          <legend>2 · How much SOL?</legend>
          <div className="app-amount">
            <label className="app-amount-box">
              <span className="sr-only">Amount</span>
              <input aria-label="Amount" inputMode="decimal" value={size} onChange={e => setSize(e.target.value)} aria-invalid={sizeError ? 'true' : undefined} />
              <span>SOL</span>
            </label>
            <div className="app-chips">{SIZES.map(s => <button key={s} type="button" aria-pressed={size === s} onClick={() => setSize(s)}>{s}</button>)}</div>
          </div>
          <span className={`hb-caption ${sizeError ? 'app-err' : ''}`}>{sizeError ?? (sizeUsd ? `About ${usd(sizeUsd)} of SOL` : '')}</span>
        </fieldset>

        <fieldset className="app-step">
          <legend>3 · How much protection?</legend>
          <div className="app-choice app-choice-3" role="radiogroup" aria-label="Protection">
            {PROTECTION.map(p => (
              <button key={p.id} type="button" role="radio" aria-checked={protection === p.id} onClick={() => setProtection(p.id)} data-testid={`protect-${p.id}`}>
                <Icon name="shield" /><strong>{p.label}</strong>
              </button>
            ))}
          </div>
          <span className="hb-caption">{PROTECTION.find(p => p.id === protection)!.hint} if SOL moves against you by the next settlement.</span>
        </fieldset>

        <details className="app-more">
          <summary>More options</summary>
          <div className="app-grid2">
            <label className="app-select">Price limit for protection<span className="app-inline"><input value={premium} onChange={e => setPremium(e.target.value)} aria-invalid={premiumError ? 'true' : undefined} /> mUSDC</span></label>
            <label className="app-select">Slippage<span className="app-inline"><input value={slippage} onChange={e => setSlippage(e.target.value)} aria-invalid={slippageError ? 'true' : undefined} /> bps</span></label>
            <label className="app-select">Leverage (paper)
              <select value={leverage} onChange={e => setLeverage(Number(e.target.value))}>{[1, 2, 3, 5, 10, 20].map(l => <option key={l} value={l}>{l}x</option>)}</select>
            </label>
          </div>
          {(premiumError || slippageError) && <p className="hb-caption app-err">{premiumError ?? slippageError}</p>}
        </details>

        {error && <Notice tone="danger" title="No price">{error}</Notice>}
        {result?.state === 'unavailable' && (
          <div data-testid="unavailable" data-reason={result.reason}>
            <Notice tone="warn" title={PLAIN[result.reason]?.title ?? 'Unavailable right now'}
              action={result.maxLots ? { label: `Use ${fmt(result.maxLots / 100)} SOL`, onClick: () => setSize(String(result.maxLots! / 100)) }
                : ['successor-not-ready', 'no-eligible-market', 'strike-not-adverse'].includes(result.reason) ? { label: 'Check again', icon: 'refresh', onClick: () => getQuote() } : undefined}>
              {result.maxLots ? `The most you can trade with this protection right now is ${fmt(result.maxLots / 100)} SOL.` : PLAIN[result.reason]?.next ?? result.message}
            </Notice>
          </div>
        )}

        {quote && <Summary quote={quote} serverNow={serverNow} />}
        {!quote && !result && !invalid && <p className="hb-caption app-muted">{loading ? 'Getting a price…' : ''}</p>}

        <div className="app-col app-gap-1">
          {signedIn ? (
            <Button variant="primary" block icon="shield" data-testid="review" onClick={() => quote && onQuoteReview(quote)} disabled={busy || !quote}
              disabledReason={!quote ? undefined : left <= 0 ? 'Price expired. Refreshing…' : blocked ?? undefined}>
              {quote ? `Open protected ${side === 'long' ? 'long' : 'short'} · ${fmt(quote.perp.quantityBase)} SOL` : 'Open protected trade'}
            </Button>
          ) : (
            <Button variant="primary" block icon="wallet" onClick={onConnect} data-testid="connect-to-trade">Connect wallet to trade</Button>
          )}
          <div className="app-row app-between">
            <span className="hb-caption">{quote ? (left > 0 ? `Price held for ${countdown(left)} · updates automatically` : 'Updating price…') : ''}</span>
            <Button size="sm" variant="quiet" icon="refresh" onClick={() => getQuote()} disabled={loading || invalid} data-testid="get-quote">Refresh price</Button>
          </div>
        </div>
      </section>

      {quote && <Details quote={quote} serverNow={serverNow} row={row} side={side} />}
    </div>
  );
}

function Summary({ quote: q, serverNow }: { quote: Quote; serverNow: number }) {
  const m = outcomeModel(q), side = q.perp.side as 'long' | 'short', at = hhmm(q.market.endTs * 1000);
  const bad = m.strike - m.dir * m.entry * 0.01, good = m.entry * (1 + m.dir * 0.01);
  const word = side === 'long' ? 'falls' : 'rises', strikeWord = side === 'long' ? 'below' : 'at or above';
  const liqFirst = q.warnings?.some(w => w.code === 'liquidation-before-hedge-pays');
  void serverNow;
  return (
    <div className="app-col" data-testid="quote">
      <p className="app-lede">
        Protection costs <strong>{fmt(m.premium)} mUSDC</strong>. If SOL is {strikeWord} <strong>{usd(m.strike)}</strong> at <strong>{at} UTC</strong>, you get back at least <strong>{fmt(m.payout)} mUSDC</strong>.
      </p>
      <p className="hb-caption">{side === 'long' ? `Exactly ${usd(m.strike)} counts as not below, so it does not pay.` : `Exactly ${usd(m.strike)} counts as at or above, so it pays.`}</p>
      <div className="app-cases">
        <Case tone="bad" icon={side === 'long' ? 'arrow-down' : 'arrow-up'} title={`If SOL ${word} to ${usd(bad)}`}
          main={signedUsd(m.with(bad))} sub={`instead of ${signedUsd(m.without(bad))} without protection`} />
        <Case tone="flat" icon="clock" title={`If SOL stays near ${usd(m.entry)}`}
          main={signedUsd(m.with(m.entry))} sub={`trading fees ${usd(-m.without(m.entry))} + protection ${usd(m.premium)}`} />
        <Case tone="good" icon={side === 'long' ? 'arrow-up' : 'arrow-down'} title={`If SOL ${side === 'long' ? 'rises' : 'falls'} to ${usd(good)}`}
          main={signedUsd(m.with(good))} sub={`your gain after fees and ${usd(m.premium)} protection`} />
      </div>
      <PayoffChart quote={q} />
      {liqFirst
        ? <Notice tone="danger" title="Your position could close before protection pays">At {q.perp.leverage}x leverage it would be liquidated around {usd(m.liq)}. Choose lower leverage under More options.</Notice>
        : <p className="hb-caption"><Icon name="info" size={14} /> Protection pays at {at} UTC only. The perp is a simulated paper trade; the protection is a separate token. Amounts treat 1 mUSDC as $1 for illustration.</p>}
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
          { kind: 'hedge', mode: 'fixture', title: `Protection · buy ${outcome}`, rows: [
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
        <ScenarioGrid perpHead="Perp · paper USD" hedgeHead="Protection · fixture mUSDC"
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
