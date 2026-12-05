import { useState } from 'react';
import { DS } from './ds';
import type { IntentFlow } from './intents';
import type { Intent } from './api';
import { fmt, micro, short, usd, utc } from './format';
import { WalletSheet } from './WalletSheet';

const { Button, Badge, Notice, IntentTracker, LegBreakdown, Icon } = DS;
type TrackerState = Parameters<typeof IntentTracker>[0]['state'];

function trackerState(it: Intent, lost: boolean): TrackerState {
  if (lost) return 'unknown';
  switch (it.state) {
    case 'awaiting-signature': return 'awaiting-wallet';
    case 'submitting': case 'submitted': return 'submitted';
    case 'confirming': return 'confirmed';
    case 'finalized': return 'verified';
    case 'unknown': return 'unknown';
    case 'expired': return 'expired';
    case 'rejected': return 'rejected';
    default: return 'failed';
  }
}
const at = (it: Intent, state: string) => it.history.find(h => h.state === state)?.atMs;
const TITLES = { open: 'Open hedged position', exit: 'Exit both legs', claim: 'Claim hedge payout' } as const;

export function IntentPanel({ flow, wallet, onRequote, onViewPosition }: {
  flow: IntentFlow; wallet: { address: string } | null; onRequote: () => void; onViewPosition: (id: string) => void;
}) {
  const { intent: it, responseLost } = flow;
  const [sheet, setSheet] = useState(false);
  if (!it) return flow.error ? <Notice tone="danger" title="Could not continue">{flow.error.message}</Notice> : null;
  const st = trackerState(it, responseLost);
  const times: Record<string, string> = {};
  if (at(it, 'awaiting-signature')) times['awaiting-wallet'] = utc(at(it, 'awaiting-signature')!);
  if (it.submittedAtMs) times.submitted = utc(it.submittedAtMs);
  if (at(it, 'confirming')) times.confirmed = utc(at(it, 'confirming')!);
  if (it.finalizedAtMs) times.verified = utc(it.finalizedAtMs);
  const outcome = it.quote.market.outcome.toUpperCase();
  const isOpen = it.kind === 'open';
  const action = () => {
    if (st === 'unknown') return flow.check();
    if (st === 'rejected' || st === 'expired' || st === 'failed') { flow.dismiss(); onRequote(); }
  };

  return (
    <section className="hb-card app-intent" aria-label="Current intent" data-testid="intent-panel" data-state={it.state} data-lost={responseLost ? 'yes' : 'no'}>
      <IntentTracker state={st} title={TITLES[it.kind]} intentId={it.intentId.slice(0, 10)} signature={it.signature ?? undefined} cluster="fixture" onAction={action} />

      {it.state === 'awaiting-signature' && !responseLost && (
        <div className="app-col">
          <h3 className="hb-card-title">Check and approve</h3>
          <ul className="app-plain">
            {isOpen ? (<>
              <li><Icon name="arrow-up" size={14} />You pay <strong>{fmt(micro(it.fields.amountInMicro))} mUSDC</strong> for the hedge</li>
              <li><Icon name="shield" size={14} />You get at least <strong>{fmt(micro(it.fields.minOutputMicro), 4)} {outcome}</strong> tokens, each worth 1 mUSDC if it pays at {new Date(it.quote.market.endTs * 1000).toISOString().slice(11, 16)} UTC</li>
              {it.quote.market.terms && <li data-testid="equality-rule"><Icon name="info" size={14} />{it.quote.market.outcome === 'yes'
                ? <>It pays if SOL ends below {usd(it.quote.market.terms.strikeUsd)}. Exactly {usd(it.quote.market.terms.strikeUsd)} does not pay.</>
                : <>It pays if SOL ends at or above {usd(it.quote.market.terms.strikeUsd)}. Exactly {usd(it.quote.market.terms.strikeUsd)} pays.</>}</li>}
              {it.quote.perp && <li data-testid="review-perp"><Icon name="info" size={14} />Your {fmt(it.quote.perp.quantityBase)} SOL {it.quote.perp.side} uses <strong>{usd(Math.round(it.quote.perp.notionalUsd / it.quote.perp.leverage * 100) / 100)}</strong> margin at {it.quote.perp.leverage}x + {usd(it.quote.perp.entryFeeUsd)} fee. It opens as a paper trade after this confirms; this wallet approval pays only the hedge.</li>}
            </>) : (<>
              <li><Icon name="arrow-down" size={14} />You hand back <strong>{fmt(micro(it.fields.amountInMicro), 4)} {outcome}</strong> tokens</li>
              <li><Icon name="arrow-up" size={14} />You get at least <strong>{fmt(micro(it.fields.minOutputMicro))} mUSDC</strong></li>
              {it.kind === 'exit' && <li><Icon name="info" size={14} />Your paper perp closes after this confirms</li>}
            </>)}
            <li><Icon name="clock" size={14} />Network fee about 0.000005 SOL</li>
          </ul>
          <p className="app-ok" data-testid="checks"><Icon name={it.review.checks.every(c => c.ok) ? 'check' : 'x'} size={14} />
            {it.review.checks.filter(c => c.ok).length} of {it.review.checks.length} safety checks passed · simulated before you sign</p>
          <details className="app-more">
            <summary>Transaction details</summary>
            <p className="hb-caption">This exact transaction is bound to wallet {short(wallet?.address ?? '')}, the fixture cluster, market {short(it.fields.market)} and the limits you saw. Any change needs a new price and a new review.</p>
            <dl className="app-review">
              {it.review.summary.map(r => (<div key={r.label}><dt>{r.label}</dt><dd className="hb-num">{r.value}</dd></div>))}
            </dl>
            <ul className="app-checks" aria-label="Review checks">
              {it.review.checks.map(c => (<li key={c.check} className={c.ok ? 'ok' : 'bad'}><Icon name={c.ok ? 'check' : 'x'} size={14} /> {c.check.replace(/-/g, ' ')}</li>))}
            </ul>
            <p className="hb-caption">Simulated: {fmt(micro(it.simulation.simulatedOutputMicro), 6)} {isOpen ? outcome : 'mUSDC'} out, {it.simulation.unitsConsumed.toLocaleString()} compute units. Review hash {it.reviewHash.slice(0, 16)}…</p>
          </details>
          <div className="app-row">
            <Button variant="primary" icon="wallet" onClick={() => setSheet(true)} disabled={flow.busy} data-testid="approve">Approve in wallet</Button>
            <Button variant="quiet" onClick={() => flow.reject()} disabled={flow.busy}>Cancel</Button>
          </div>
        </div>
      )}

      {responseLost && (
        <p className="hb-caption" data-testid="lost-note">Your browser sent the signed transaction but did not receive a reply. The server keeps the original signature. Use <strong>Check status</strong>; do not sign again.</p>
      )}
      {it.failure?.note && <p className="hb-caption">{it.failure.note}</p>}
      {it.state === 'failed' && it.failure?.err && <p className="hb-caption hb-num">On-chain error: {it.failure.err}</p>}
      {it.state === 'needs-review' && <Notice tone="danger" title="Receipt does not match the review">The finalized balances differ from the reviewed bounds. An operator must check this before anything else happens.</Notice>}

      {it.state === 'finalized' && <Result it={it} onViewPosition={onViewPosition} onDone={() => flow.dismiss()} />}
      {flow.error && <Notice tone="danger" title="Could not continue">{flow.error.message}</Notice>}

      {sheet && wallet && it.state === 'awaiting-signature' && (
        <WalletSheet title="Approve transaction" kind="transaction" address={wallet.address}
          rows={it.review.summary.filter(r => ['Instruction', 'Pays', 'Receives at least', 'Network fee', 'Fee payer and signer'].includes(r.label))}
          onApprove={() => { setSheet(false); void flow.approve(); }}
          onReject={() => { setSheet(false); void flow.reject(); }} />
      )}
    </section>
  );
}

function Result({ it, onViewPosition, onDone }: { it: Intent; onViewPosition: (id: string) => void; onDone: () => void }) {
  const rc = it.receipt, v = it.vsQuote, outcome = it.quote.market.outcome.toUpperCase(), isOpen = it.kind === 'open';
  return (
    <div className="app-col" data-testid="result">
      <div className="app-row"><Badge tone="hedge" icon="check">Finalized and verified</Badge><span className="hb-caption">slot {it.slot} · {v.secondsToFinality}s to finality</span></div>
      <p className="app-lede">{isOpen
        ? <>Hedge bought: you paid <strong>{fmt(micro(-rc.musdcDelta))} mUSDC</strong> and got <strong>{fmt(micro(v.actualOutputMicro), 4)} {outcome}</strong>{v.actualOutputMicro >= v.expectedOutputMicro ? ', as quoted' : `, within your minimum of ${fmt(micro(v.minOutputMicro), 4)}`}.</>
        : <>You received <strong>{fmt(micro(v.actualOutputMicro))} mUSDC</strong>{it.kind === 'exit' ? ' for your hedge tokens' : ' from your claim'}.</>}</p>
      <details className="app-more"><summary>Receipt details</summary>
      <LegBreakdown legs={[{ kind: 'hedge', mode: 'fixture', title: isOpen ? `Hedge buy · ${outcome}` : it.kind === 'exit' ? 'Hedge sale' : 'Hedge claim', rows: [
        { label: isOpen ? 'Paid' : 'Tokens returned', value: isOpen ? micro(-rc.musdcDelta) : micro(-rc.outcomeDelta), unit: isOpen ? 'mUSDC' : outcome, kind: 'observed', decimals: isOpen ? 2 : 4 },
        { label: 'Received', value: micro(v.actualOutputMicro), unit: isOpen ? outcome : 'mUSDC', kind: 'observed', decimals: isOpen ? 4 : 2 },
        { label: 'Quoted', value: micro(v.expectedOutputMicro), unit: isOpen ? outcome : 'mUSDC', kind: 'projected', decimals: isOpen ? 4 : 2 },
        { label: 'Minimum', value: micro(v.minOutputMicro), unit: isOpen ? outcome : 'mUSDC', kind: 'minimum', decimals: isOpen ? 4 : 2 },
        { label: 'Network fee', value: rc.feeLamports / 1e9, unit: 'SOL', kind: 'observed', decimals: 6 },
        ...(rc.rentLamports ? [{ label: 'Token account rent', value: rc.rentLamports / 1e9, unit: 'SOL', kind: 'observed' as const, decimals: 6 }] : []),
      ] }]} />
      </details>
      <p className="hb-caption">Simulated chain (fixture), not devnet. The perp is a paper trade, shown on the position.</p>
      <div className="app-row">
        {it.positionId && <Button variant="secondary" onClick={() => onViewPosition(it.positionId!)} data-testid="view-position">View position</Button>}
        <Button variant="quiet" onClick={onDone} data-testid="done">Done</Button>
      </div>
    </div>
  );
}
