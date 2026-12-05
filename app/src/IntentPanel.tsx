import { useState } from 'react';
import { DS } from './ds';
import type { IntentFlow } from './intents';
import type { Intent } from './api';
import { fmt, micro, short, utc } from './format';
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
          <h3 className="hb-card-title">Review transaction</h3>
          <Notice tone="info" title="Pinned review">
            This exact transaction is bound to wallet {short(wallet?.address ?? '')}, the fixture cluster, market {short(it.fields.market)}, and the limits you quoted.
            Any change needs a new quote and a new review.
          </Notice>
          <dl className="app-review">
            {it.review.summary.map(r => (<div key={r.label}><dt>{r.label}</dt><dd className="hb-num">{r.value}</dd></div>))}
          </dl>
          <ul className="app-checks" aria-label="Review checks">
            {it.review.checks.map(c => (<li key={c.check} className={c.ok ? 'ok' : 'bad'}><Icon name={c.ok ? 'check' : 'x'} size={14} /> {c.check.replace(/-/g, ' ')}</li>))}
          </ul>
          <p className="hb-caption">Simulated unsigned: {fmt(micro(it.simulation.simulatedOutputMicro), 6)} {isOpen ? outcome : 'mUSDC'} out, {it.simulation.unitsConsumed.toLocaleString()} compute units. Review hash {it.reviewHash.slice(0, 16)}…</p>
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
      <LegBreakdown legs={[{ kind: 'hedge', mode: 'fixture', title: isOpen ? `Hedge buy · ${outcome}` : it.kind === 'exit' ? 'Hedge sale' : 'Hedge claim', rows: [
        { label: isOpen ? 'Paid' : 'Tokens returned', value: isOpen ? micro(-rc.musdcDelta) : micro(-rc.outcomeDelta), unit: isOpen ? 'mUSDC' : outcome, kind: 'observed', decimals: isOpen ? 2 : 4 },
        { label: 'Received', value: micro(v.actualOutputMicro), unit: isOpen ? outcome : 'mUSDC', kind: 'observed', decimals: isOpen ? 4 : 2 },
        { label: 'Quoted', value: micro(v.expectedOutputMicro), unit: isOpen ? outcome : 'mUSDC', kind: 'projected', decimals: isOpen ? 4 : 2 },
        { label: 'Minimum', value: micro(v.minOutputMicro), unit: isOpen ? outcome : 'mUSDC', kind: 'minimum', decimals: isOpen ? 4 : 2 },
        { label: 'Network fee', value: rc.feeLamports / 1e9, unit: 'SOL', kind: 'observed', decimals: 6 },
        ...(rc.rentLamports ? [{ label: 'Token account rent', value: rc.rentLamports / 1e9, unit: 'SOL', kind: 'observed' as const, decimals: 6 }] : []),
      ] }]} />
      <p className="hb-caption">Fixture receipt: simulated chain, not devnet. The perp leg is a paper fill reported on the position, separately from these balances.</p>
      <div className="app-row">
        {it.positionId && <Button variant="secondary" onClick={() => onViewPosition(it.positionId!)} data-testid="view-position">View position</Button>}
        <Button variant="quiet" onClick={onDone} data-testid="done">Done</Button>
      </div>
    </div>
  );
}
