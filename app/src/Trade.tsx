import { useEffect, useState } from 'react';
import { DS } from './ds';
import { ApiError, NetworkError, call, type Markets, type Quote, type Unavailable } from './api';
import { countdown, fmt, hhmm, marketTitle, micro, usd, utc } from './format';

const { Button, Notice, MarketCard, TimeLadder, EmptyState, SideToggle, AmountField, LegBreakdown, ScenarioGrid, Badge } = DS;

const REASON_TITLE: Record<string, string> = {
  'entries-paused': 'New entries are paused',
  'successor-not-ready': 'Next quarter-hour market is not ready',
  'no-eligible-market': 'No eligible SOL hedge right now',
  'insufficient-perp-depth': 'The perp book cannot fill this size',
  'coverage-unreachable': 'Coverage target not reachable within your premium limit',
  'strike-not-adverse': 'No strike on the losing side of your entry',
};

export function Trade({ markets, serverNow, signedIn, onConnect, onQuoteReview, busy, blocked, requoteSignal, onUnauthorized }: {
  markets: Markets | null; serverNow: number; signedIn: boolean; onConnect: () => void; onQuoteReview: (q: Quote) => void;
  busy: boolean; blocked: string | null; requoteSignal: number; onUnauthorized: () => void;
}) {
  const [side, setSide] = useState<'long' | 'short'>('long');
  const [size, setSize] = useState('1.00');
  const [premium, setPremium] = useState('25');
  const [coverage, setCoverage] = useState('50');
  const [leverage, setLeverage] = useState(5);
  const [slippage, setSlippage] = useState('100');
  const [result, setResult] = useState<Quote | Unavailable | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const lots = Math.round(Number(size) * 100);
  const sizeError = !/^\d+(\.\d{1,2})?$/.test(size) || lots < 1 || lots > 5000 ? 'Size from 0.01 to 50 SOL, in 0.01 steps' : undefined;
  const premiumMicro = Math.round(Number(premium) * 1e6);
  const premiumError = !(Number(premium) > 0) || premiumMicro > 250e6 ? 'Up to 250 mUSDC' : undefined;
  const coverageBps = Math.round(Number(coverage) * 100);
  const coverageError = !(coverageBps >= 1000 && coverageBps <= 20000) ? 'From 10% to 200%' : undefined;
  const slippageBps = Number(slippage);
  const slippageError = !(Number.isInteger(slippageBps) && slippageBps >= 10 && slippageBps <= 300) ? '10 to 300 bps' : undefined;
  const invalid = sizeError || premiumError || coverageError || slippageError;

  async function getQuote(sizeLots = lots) {
    setLoading(true); setError(null);
    try {
      setResult(await call<Quote | Unavailable>('POST', '/v1/quotes', { side, sizeLots, maxPremiumMicro: premiumMicro, coverageBps, slippageBps, leverage }));
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) onUnauthorized();
      setError(e instanceof NetworkError ? 'No response from the local server.' : (e as Error).message);
    } finally { setLoading(false); }
  }
  // Inputs changed: an old quote no longer describes the ticket.
  useEffect(() => { setResult(null); }, [side, size, premium, coverage, leverage, slippage]);
  useEffect(() => { if (requoteSignal) setResult(null); }, [requoteSignal]);

  const quote = result?.state === 'quoted' ? result : null;
  const expired = quote ? serverNow >= quote.expiresAtMs : false;
  const role = side === 'long' ? 'downside' : 'upside';
  const rows = (markets?.markets ?? []).filter(m => m.role === role);

  return (
    <div className="app-trade">
      <section className="app-col" aria-label="Markets">
        <div className="app-row app-between">
          <h2 className="app-h2">Quarter-hour SOL markets</h2>
          {markets && <span className="hb-caption">SOL mark {usd(markets.markUsd)} · fixture</span>}
        </div>
        <p className="hb-caption">Hedges settle at the next reviewed quarter-hour, not 15 minutes from your click. Entries close {markets?.bufferSeconds ?? 90}s before each cutoff.</p>
        {markets?.entriesPaused && <Notice tone="warn" title="New entries are paused">Exits and claims on existing positions still work.</Notice>}
        {rows.length === 0 && <EmptyState title="No eligible SOL hedge right now">Markets load from the local fixture server.</EmptyState>}
        {rows.map(m => {
          const reason = m.state !== 'ready' ? (m.state === 'planned' ? 'Not seeded yet. Routing will not offer it until it is ready.' : 'Seeded for a later window; not open for entries yet.')
            : !m.enterable ? (markets?.entriesPaused ? 'Entries are paused.' : 'Inside the last-entry buffer. A new quote will use the next market.') : undefined;
          return (
            <MarketCard key={m.market} selected={quote?.market.market === m.market}
              market={{ title: marketTitle(m.terms.strikeUsd, side === 'long' ? 'yes' : 'no', m.endTs), asset: 'SOL/USD', window: `ends ${hhmm(m.endTs * 1000)} UTC`,
                rule: side === 'long' ? m.terms.yesMeans : `NO pays: ${m.terms.noMeans}`, source: 'Pyth SOL/USD (sol-usd-crossing-v1)',
                observation: utc(m.endTs * 1000), cutoff: `${utc(m.endTs * 1000)} · last entry ${utc(m.lastEntryTs * 1000)}`,
                depthOk: m.depthMicro >= 100e6, depthFor: `up to ${fmt(micro(m.depthMicro) / 2, 0)} mUSDC premium`, eligible: m.enterable, reason,
                termsVersion: m.terms.version, resolver: m.terms.resolver }} />
          );
        })}
      </section>

      <section className="hb-card app-col" aria-label="Order ticket">
        <h2 className="app-h2">Hedged perp</h2>
        <SideToggle value={side} onChange={setSide} />
        <div className="app-grid2">
          <AmountField label="Size" unit="SOL" value={size} onChange={e => setSize(e.target.value)} error={sizeError} hint="Full size or nothing" />
          <AmountField label="Max hedge premium" unit="mUSDC" value={premium} onChange={e => setPremium(e.target.value)} error={premiumError} />
          <AmountField label="Coverage" unit="%" value={coverage} onChange={e => setCoverage(e.target.value)} error={coverageError} hint="Min payout ÷ perp loss 1% past the strike" />
          <AmountField label="Max slippage" unit="bps" value={slippage} onChange={e => setSlippage(e.target.value)} error={slippageError} />
        </div>
        <label className="app-select">Paper leverage
          <select value={leverage} onChange={e => setLeverage(Number(e.target.value))}>{[1, 2, 3, 5, 10, 20].map(l => <option key={l} value={l}>{l}x</option>)}</select>
        </label>
        <Button variant="primary" block onClick={() => getQuote()} disabled={loading} data-testid="get-quote"
          disabledReason={invalid ? 'Fix the highlighted fields' : undefined}>{quote ? 'Refresh quote' : 'Get quote'}</Button>
        {error && <Notice tone="danger" title="Quote failed">{error}</Notice>}

        {result?.state === 'unavailable' && (
          <div data-testid="unavailable" data-reason={result.reason}>
            <Notice tone="warn" title={REASON_TITLE[result.reason] ?? 'Unavailable'}
              action={result.maxLots ? { label: `Use ${fmt(result.maxLots / 100)} SOL`, onClick: () => { setSize(fmt(result.maxLots! / 100)); } }
                : result.reason === 'successor-not-ready' || result.reason === 'no-eligible-market' ? { label: 'Check again', icon: 'refresh', onClick: () => getQuote() } : undefined}>
              {result.message}
              {result.achievableCoverageBps !== undefined && ` Best reachable now: ${fmt(result.achievableCoverageBps / 100, 0)}% (limited by ${result.limitedBy === 'hedge-depth' ? 'pool depth' : 'your premium limit'}).`}
              {result.maxLots !== undefined && ` Largest size both venues can fill: ${fmt(result.maxLots / 100)} SOL.`}
            </Notice>
          </div>
        )}

        {quote && <QuoteView quote={quote} serverNow={serverNow} />}
        {quote && (
          <Button variant="primary" block icon="shield" data-testid="review" onClick={() => onQuoteReview(quote)} disabled={busy}
            disabledReason={!signedIn ? 'Connect the fixture wallet to review' : expired ? 'Quote expired. Get a new quote.' : blocked ?? undefined}>
            Review transaction
          </Button>
        )}
        {quote && !signedIn && <Button variant="secondary" icon="wallet" onClick={onConnect}>Connect fixture wallet</Button>}
      </section>
    </div>
  );
}

function QuoteView({ quote: q, serverNow }: { quote: Quote; serverNow: number }) {
  const outcome = q.market.outcome.toUpperCase(), h = q.hedge, p = q.perp, left = q.expiresAtMs - serverNow;
  return (
    <div className="app-col" data-testid="quote">
      <div className="app-row app-between">
        <strong>{marketTitle(q.market.terms!.strikeUsd, q.market.outcome, q.market.endTs)}</strong>
        <Badge tone={left > 0 ? 'neutral' : 'warn'} icon="clock">{left > 0 ? `Quote ${countdown(left)}` : 'Quote expired'}</Badge>
      </div>
      <TimeLadder now={serverNow} events={[
        { key: 'quote', label: 'Quote expires', at: q.expiresAtMs },
        { key: 'entry', label: 'Last entry', at: q.market.lastEntryTs! * 1000 },
        { key: 'cutoff', label: 'Cutoff + observation', at: q.market.endTs * 1000 },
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
          { label: 'Premium', value: micro(h.premiumMicro), unit: 'mUSDC', kind: 'maximum', note: `limit ${fmt(micro(h.maxPremiumMicro))}` },
          { label: `${outcome} tokens`, value: micro(h.expectedOutputMicro), unit: outcome, kind: 'projected', decimals: 4 },
          { label: `Minimum ${outcome}`, value: micro(h.minOutputMicro), unit: outcome, kind: 'minimum', decimals: 4, note: `${h.slippageBps} bps slippage` },
          { label: 'Pool fee (in premium)', value: micro(h.poolFeeMicro), unit: 'mUSDC', kind: 'projected' },
          { label: 'Coverage of that loss (minimum)', value: `${fmt(h.coverageBps / 100, 0)}%`, note: `target ${fmt(h.requestedCoverageBps / 100, 0)}%` },
        ] },
      ]} totals={[
        { label: 'mUSDC needed', value: micro(h.premiumMicro), unit: 'mUSDC', kind: 'maximum' },
        { label: 'SOL for fees (+ first-time account rent)', value: 0.000005, unit: 'SOL', kind: 'projected', decimals: 6 },
      ]} />
      <ScenarioGrid perpHead="Perp · paper USD" hedgeHead="Hedge · fixture mUSDC"
        footnote="Columns are never added into one P&L: paper USD is simulated, mUSDC is fixture collateral. The hedge pays only at settlement and does not prevent liquidation."
        scenarios={q.scenarios!.map(s => ({ title: `${s.label}: ${usd(s.settlementPriceUsd)}`, note: s.perpLiquidated ? 'Perp liquidated before settlement (estimate)' : s.hedgePays ? `${outcome} pays` : `${outcome} pays nothing`,
          perp: s.paperPerpPnlUsd, hedge: s.hedgeNetAtMinimumMusdc, tone: s.perpLiquidated ? 'danger' as const : undefined }))} />
      {q.warnings!.map(w => <Notice key={w.code} tone={w.code === 'liquidation-before-hedge-pays' ? 'danger' : 'info'} title={w.code === 'liquidation-before-hedge-pays' ? 'Liquidation comes first' : w.code === 'paper-perp' ? 'Paper perp' : 'Pays at settlement only'}>{w.message}</Notice>)}
    </div>
  );
}
