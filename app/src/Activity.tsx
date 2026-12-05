import { DS } from './ds';
import type { Intent } from './api';
import { fmt, micro, utc } from './format';

const { ActivityRow, EmptyState, Notice } = DS;
type Tone = 'neutral' | 'hedge' | 'warn' | 'danger';
const TONE: Record<string, Tone> = { finalized: 'hedge', failed: 'danger', 'needs-review': 'danger', unknown: 'warn', expired: 'neutral', rejected: 'neutral' };
const GUIDE: Record<string, string> = {
  unknown: 'Submission unknown: use Check status on this intent. Do not start a new trade.',
  expired: 'Nothing traded. Safe to request a new quote.',
  failed: 'Failed on-chain. The network fee was paid; no tokens moved.',
  'needs-review': 'Receipt mismatch. Wait for operator review.',
};

export function Activity({ intents }: { intents: Intent[] | null }) {
  if (intents === null) return <Notice tone="warn" title="Activity unavailable">Sign in to load your activity.</Notice>;
  if (!intents.length) return <EmptyState title="No activity yet">Quotes you review and transactions you approve appear here.</EmptyState>;
  return (
    <div className="hb-card app-col" data-testid="activity">
      {intents.map(it => {
        const outcome = it.quote.market.outcome.toUpperCase(), rc = it.receipt;
        const what = it.kind === 'open'
          ? `Open ${it.quote.perp?.side ?? ''} ${fmt(it.quote.perp?.quantityBase ?? 0)} SOL + buy ${outcome}`
          : it.kind === 'exit' ? `Exit: sell ${outcome} + close paper perp` : `Claim ${outcome}`;
        return (
          <ActivityRow key={it.intentId} time={utc(it.createdAtMs)} action={what} status={it.state} tone={TONE[it.state] ?? 'neutral'}
            legs={rc ? [{ mode: 'fixture', value: micro(rc.musdcDelta), unit: 'mUSDC', kind: 'observed' }, { mode: 'fixture', value: micro(rc.outcomeDelta), unit: outcome, kind: 'observed', decimals: 4 }] : []}
            signature={it.signature ?? undefined} cluster="fixture" fee={rc ? `${rc.feeLamports} lamports` : undefined} guidance={GUIDE[it.state]} />
        );
      })}
    </div>
  );
}
