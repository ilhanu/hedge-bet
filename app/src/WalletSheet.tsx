import { useEffect, useRef } from 'react';
import { DS } from './ds';
import { short } from './format';

const { Button, Badge } = DS;

/** Stand-in for a wallet's approval UI. A sign-in message and a transaction are labelled differently. */
export function WalletSheet({ title, kind, address, rows, message, onApprove, onReject }: {
  title: string; kind: 'message' | 'transaction'; address: string; rows?: { label: string; value: string }[]; message?: string;
  onApprove: () => void; onReject: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return (
    <dialog ref={ref} className="app-sheet" aria-label={title} data-testid="wallet-sheet" onCancel={e => { e.preventDefault(); onReject(); }}>
      <div className="app-col">
        <div className="app-row app-between">
          <span className="hb-eyebrow">Fixture wallet · {short(address)}</span>
          <Badge tone={kind === 'message' ? 'neutral' : 'warn'} icon={false}>{kind === 'message' ? 'Sign-in message · not a transaction' : 'Transaction approval'}</Badge>
        </div>
        <h3 className="hb-card-title">{title}</h3>
        {message && <pre className="app-message">{message}</pre>}
        {rows && <dl className="app-review">{rows.map(r => <div key={r.label}><dt>{r.label}</dt><dd className="hb-num">{r.value}</dd></div>)}</dl>}
        <p className="hb-caption">Test key generated in this browser for the fixture cluster. It holds no funds.</p>
        <div className="app-row">
          <Button variant="primary" onClick={onApprove} data-testid="wallet-approve" autoFocus>{kind === 'message' ? 'Sign message' : 'Approve'}</Button>
          <Button variant="quiet" onClick={onReject} data-testid="wallet-reject">Reject</Button>
        </div>
      </div>
    </dialog>
  );
}
