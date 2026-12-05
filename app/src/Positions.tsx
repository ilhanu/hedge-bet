import { useState } from 'react';
import { DS } from './ds';
import { ApiError, call, type Position, type Quote, type Unavailable } from './api';
import { countdown, fmt, marketTitle, micro, short, usd, utc } from './format';

const { PositionCard, EmptyState, Notice, Button, LegBreakdown, Badge } = DS;
type Status = Parameters<typeof PositionCard>[0]['position']['status'];

function status(p: Position): Status {
  if (p.state === 'exiting' || p.state === 'claiming') return 'closing';
  if (p.state === 'claimable' && p.resolution?.outcome !== p.outcome) return 'no-payout';
  if (p.state === 'perp-only' && p.hedge.state === 'claimed') return 'claimed';
  return p.state as Status;
}

export function Positions({ positions, loading, serverNow, onReviewQuote, onRefresh, blocked, highlight }: {
  positions: Position[] | null; loading: boolean; serverNow: number; onReviewQuote: (q: Quote) => void; onRefresh: () => void;
  blocked: string | null; highlight: string | null;
}) {
  const [exitQuotes, setExitQuotes] = useState<Record<string, Quote | Unavailable>>({});
  const [error, setError] = useState<string | null>(null);
  if (positions === null) return loading ? <p className="hb-caption">Loading positions…</p> : <Notice tone="warn" title="Positions unavailable">Sign in to load your positions. An unavailable status is not an empty portfolio.</Notice>;
  if (!positions.length) return <EmptyState title="No positions yet">Open a hedged perp from the Trade tab.</EmptyState>;

  async function exitQuote(p: Position) {
    setError(null);
    try { setExitQuotes(x => ({ ...x, [p.positionId]: undefined as never })); const q = await call<Quote | Unavailable>('POST', `/v1/positions/${p.positionId}/exit-quote`, {}); setExitQuotes(x => ({ ...x, [p.positionId]: q })); }
    catch (e) { setError((e as Error).message); }
  }
  async function closePerp(p: Position) {
    setError(null);
    try { await call('POST', `/v1/positions/${p.positionId}/close-paper-perp`, {}); onRefresh(); } catch (e) { setError(e instanceof ApiError ? e.message : 'No response'); }
  }

  return (
    <div className="app-col" data-testid="positions">
      {error && <Notice tone="danger" title="Action refused">{error}</Notice>}
      {positions.map(p => {
        const st = status(p), xq = exitQuotes[p.positionId];
        const outcome = p.outcome.toUpperCase();
        const toExpiry = p.endTs * 1000 - serverNow;
        const actions: { label: string; variant?: 'primary' | 'secondary' | 'quiet' | 'danger'; onClick?: () => void; disabledReason?: string }[] = [];
        if (st === 'open') actions.push({ label: 'Exit both legs', variant: 'secondary', onClick: () => exitQuote(p), disabledReason: blocked ?? undefined });
        if (st === 'claimable' || st === 'no-payout' || (st === 'hedge-only' && toExpiry <= 0)) actions.push({ label: st === 'no-payout' ? 'Settle (no payout)' : 'Claim', variant: 'primary', onClick: () => exitQuote(p), disabledReason: blocked ?? undefined });
        if (st === 'awaiting-resolution') actions.push({ label: 'Claim', disabledReason: `Awaiting the manual resolver · ${countdown(serverNow - p.endTs * 1000)} since observation` });
        if (p.exposure.perp && (st === 'perp-only' || st === 'claimed' || st === 'awaiting-resolution' || st === 'claimable' || st === 'no-payout'))
          actions.push({ label: 'Close paper perp', variant: 'quiet', onClick: () => closePerp(p) });
        if (st === 'closing') actions.push({ label: 'Exit in progress', disabledReason: 'Track it in the intent panel above' });
        return (
          <div key={p.positionId} className={`app-col ${highlight === p.positionId ? 'app-highlight' : ''}`} data-testid="position" data-state={p.state}>
            <PositionCard position={{
              side: p.perp.side, status: st, perpLabel: 'Perp · paper', hedgeLabel: 'Hedge · fixture', market: marketTitle(p.terms.strikeUsd, p.outcome, p.endTs),
              perp: { lots: p.exposure.perp ? Math.round(p.perp.quantityBase * 100) : 0, size: `${fmt(p.perp.quantityBase)} SOL @ ${usd(p.perp.entryPriceUsd, 4)}`, pnl: p.live.paperPerpPnlUsd },
              hedge: { tokens: !p.exposure.hedge ? 0 : Number(fmt(micro(p.hedge.tokensMicro), 4).replace(/,/g, '')), outcome: outcome as 'YES' | 'NO', payout: micro(p.hedge.tokensMicro) },
              evidenceAt: `${utc(p.openedAtMs)} · open ${short(p.openSignature)}`,
              warning: p.exposure.perp && !p.exposure.hedge ? { title: 'Perp has no hedge', body: 'The hedge is sold or settled. The paper perp is still open until you close it.' }
                : p.exposure.hedge && !p.exposure.perp ? { title: 'Hedge without perp', body: 'The paper perp is closed. The outcome tokens stay until you sell or claim them.' }
                : toExpiry > 0 && p.exposure.hedge ? { title: `Settles in ${countdown(toExpiry)}`, body: `${outcome} pays ${fmt(micro(p.hedge.tokensMicro), 2)} mUSDC if ${outcome === 'YES' ? p.terms.yesMeans : p.terms.noMeans}. It does not prevent liquidation at ~${usd(p.perp.liquidationEstimateUsd)}.` } : undefined,
              warningTone: 'warn', actions,
            }} />
            <MoneySplit p={p} serverNow={serverNow} />
            {xq?.state === 'unavailable' && <Notice tone="warn" title="Exit unavailable">{xq.message}</Notice>}
            {xq?.state === 'quoted' && (
              <div className="hb-card app-col" data-testid="exit-quote">
                <div className="app-row app-between"><strong>{xq.kind === 'exit' ? 'Exit preview: same pool, then paper perp close' : xq.hedge.expectedProceedsMicro ? 'Claim preview' : 'Settle preview: no payout'}</strong>
                  <Badge tone="neutral" icon="clock">{serverNow < xq.expiresAtMs ? `Quote ${countdown(xq.expiresAtMs - serverNow)}` : 'Expired'}</Badge></div>
                <LegBreakdown legs={[
                  { kind: 'hedge', mode: 'fixture', title: xq.kind === 'exit' ? `Sell ${outcome}` : `Claim ${outcome}`, rows: [
                    { label: 'Tokens', value: micro(xq.hedge.tokensMicro), unit: outcome, kind: 'observed', decimals: 4, note: 'the whole position balance' },
                    { label: 'Expected', value: micro(xq.hedge.expectedProceedsMicro), unit: 'mUSDC', kind: 'projected' },
                    { label: 'Minimum', value: micro(xq.hedge.minProceedsMicro), unit: 'mUSDC', kind: 'minimum' },
                  ] },
                  ...(xq.perp ? [{ kind: 'perp' as const, mode: 'paper' as const, title: 'Close perp (paper, after the sale finalizes)', rows: [
                    { label: 'Estimated close', value: xq.perp.closePriceEstimateUsd, unit: 'USD', kind: 'paper' as const, decimals: 4 } ] }] : []),
                ]} />
                <Button variant="primary" data-testid="review-exit" disabledReason={serverNow >= xq.expiresAtMs ? 'Quote expired. Ask again.' : blocked ?? undefined}
                  onClick={() => { onReviewQuote(xq); setExitQuotes(x => { const { [p.positionId]: _, ...rest } = x; return rest; }); }}>
                  {xq.kind === 'exit' ? 'Review exit' : 'Review claim'}
                </Button>
              </div>
            )}
            <Ledger p={p} />
          </div>
        );
      })}
    </div>
  );
}

const signed = (n: number, f: (x: number) => string) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${f(Math.abs(n))}`;
const NOW_LABEL: Record<string, string> = {
  mark: 'at the current price', closed: 'closed', 'not-filled': 'not filled',
  'sell-value': 'if sold now', payout: 'payout after resolution', 'awaiting-resolution': 'awaiting the resolver', sold: 'sold', claimed: 'claimed',
};

// Money in per leg, and what each leg is worth now. Units stay separate: paper USD for the perp, mUSDC for the hedge.
function MoneySplit({ p, serverNow }: { p: Position; serverNow: number }) {
  const m = p.money, hedgeIn = micro(m.hedge.inMicro), hedgeNow = m.hedge.nowMicro === null ? null : micro(m.hedge.nowMicro);
  const total = m.perp.inUsd + hedgeIn, perpShare = total ? m.perp.inUsd / total : 0, hedgeShare = total ? hedgeIn / total : 0;
  const pct = (x: number) => (x > 0 && x < 0.001 ? '<0.1%' : `${fmt(x * 100, x < 0.1 ? 1 : 0)}%`);
  const age = Math.max(0, serverNow - p.asOf.atMs);
  return (
    <div className="app-alloc app-split" data-testid="money-split">
      <div className="app-row app-between">
        <span className="app-alloc-title">Money in → worth now</span>
        <span className="hb-caption hb-num" data-testid="as-of" title={Object.entries(p.asOf.sources).map(([k, v]) => `${k}: ${v}`).join('\n')}>
          slot {p.asOf.slot.toLocaleString('en-US')} · {age < 1500 ? 'just now' : `${Math.round(age / 1000)}s ago`}
        </span>
      </div>
      <div className="app-alloc-bar" role="img" aria-label={`Money in: perp ${pct(perpShare)}, hedge ${pct(hedgeShare)}`}>
        <span className="is-perp" style={{ flexGrow: perpShare }} />
        <span className="is-hedge" style={{ flexGrow: hedgeShare }} />
      </div>
      <table className="app-split-table">
        <thead><tr><th scope="col">Leg</th><th scope="col">In</th><th scope="col">Now</th><th scope="col">Change</th></tr></thead>
        <tbody>
          <tr data-testid="split-perp">
            <th scope="row"><i className="is-perp" />Perp <small>{usd(m.perp.marginUsd)} margin + {usd(m.perp.feeUsd)} fee · paper · {pct(perpShare)}</small></th>
            <td data-label="In" className="hb-num">{usd(m.perp.inUsd)}</td>
            <td data-label="Now" className="hb-num">{usd(m.perp.nowUsd)}<small>{NOW_LABEL[m.perp.basis]}</small></td>
            <td data-label="Change" className={`hb-num ${m.perp.nowUsd - m.perp.inUsd < 0 ? 'is-down' : 'is-up'}`}>{signed(Math.round((m.perp.nowUsd - m.perp.inUsd) * 100) / 100, usd)}</td>
          </tr>
          <tr data-testid="split-hedge">
            <th scope="row"><i className="is-hedge" />Hedge <small>{p.outcome.toUpperCase()} in the prediction market · {pct(hedgeShare)}</small></th>
            <td data-label="In" className="hb-num">{fmt(hedgeIn)} mUSDC</td>
            <td data-label="Now" className="hb-num">{hedgeNow === null ? '—' : `${fmt(hedgeNow)} mUSDC`}<small>{NOW_LABEL[m.hedge.basis]}</small></td>
            <td data-label="Change" className={`hb-num ${hedgeNow !== null && hedgeNow - hedgeIn < 0 ? 'is-down' : 'is-up'}`}>{hedgeNow === null ? '—' : signed(Math.round((hedgeNow - hedgeIn) * 100) / 100, x => `${fmt(x)} mUSDC`)}</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function Ledger({ p }: { p: Position }) {
  const h = p.hedge, perp = p.perp;
  return (
    <details className="app-ledger">
      <summary>Leg evidence</summary>
      <dl className="app-review">
        <div><dt>Hedge premium paid</dt><dd className="hb-num">{fmt(micro(h.premiumMicro))} mUSDC (fixture, finalized)</dd></div>
        <div><dt>Tokens received</dt><dd className="hb-num">{fmt(micro(h.tokensMicro), 4)} {p.outcome.toUpperCase()} (min {fmt(micro(h.minOutputMicro), 4)})</dd></div>
        {h.proceedsMicro !== undefined && <div><dt>{h.state === 'claimed' ? 'Claimed' : 'Sold for'}</dt><dd className="hb-num">{fmt(micro(h.proceedsMicro))} mUSDC (fixture, finalized)</dd></div>}
        <div><dt>Perp entry (paper)</dt><dd className="hb-num">{usd(perp.entryPriceUsd, 4)} · quoted {usd(perp.quotedEntryPriceUsd, 4)}</dd></div>
        {perp.state === 'closed' && <div><dt>Perp exit (paper, {perp.closedHow})</dt><dd className="hb-num">{usd(perp.exitPriceUsd, 4)} · paper P&amp;L {usd(perp.paperPnlUsd)}</dd></div>}
        {p.resolution && <div><dt>Resolution</dt><dd className="hb-num">{p.resolution.outcome.toUpperCase()} at {usd(p.resolution.settlementPriceUsd)} ({p.resolution.evidence})</dd></div>}
      </dl>
      <p className="hb-caption">Paper USD and fixture mUSDC are listed separately and never summed.</p>
    </details>
  );
}
