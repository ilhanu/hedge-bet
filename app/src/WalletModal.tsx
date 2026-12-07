// Wallet picker: native <dialog> (focus trap, Escape, backdrop) listing Wallet Standard wallets.
import { useEffect, useRef, useState } from 'react';
import type { Wallet } from '@wallet-standard/base';
import { Icon, Spinner } from './ui';
import { CLUSTER } from './config';

const INSTALL = [
  { name: 'Phantom', url: 'https://phantom.com/download' },
  { name: 'Solflare', url: 'https://solflare.com/download' },
  { name: 'Backpack', url: 'https://backpack.app/download' },
];

export function WalletModal({ open, wallets, onClose, onPick }: {
  open: boolean; wallets: Wallet[]; onClose: () => void; onPick: (w: Wallet) => Promise<string | null>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [settled, setSettled] = useState(false); // Wallet Standard wallets register asynchronously
  useEffect(() => { const t = setTimeout(() => setSettled(true), 800); return () => clearTimeout(t); }, []);
  useEffect(() => {
    const d = ref.current; if (!d) return;
    if (open && !d.open) { setError(null); d.showModal(); }
    if (!open && d.open) d.close();
  }, [open]);

  async function pick(w: Wallet) {
    setPending(w.name); setError(null);
    const err = await onPick(w);
    setPending(null);
    if (err) setError(err);
  }

  return (
    <dialog ref={ref} className="wm" onClose={onClose} onClick={(e) => { if (e.target === ref.current) onClose(); }} aria-labelledby="wm-title">
      <div className="wm-head">
        <h2 id="wm-title">Connect a wallet</h2>
        <button className="ui-iconbtn" onClick={onClose} aria-label="Close"><Icon name="x" size={16} /></button>
      </div>
      {wallets.length > 0 ? (
        <ul className="wm-list">
          {wallets.map((w) => (
            <li key={w.name}>
              <button className="wm-item" onClick={() => pick(w)} disabled={!!pending} aria-busy={pending === w.name}>
                <img src={w.icon} alt="" width={32} height={32} />
                <span className="wm-name">{w.name}</span>
                {pending === w.name ? <span className="wm-tag"><Spinner /> Approve in wallet</span> : <span className="wm-tag is-ok">Detected</span>}
              </button>
            </li>
          ))}
        </ul>
      ) : !settled ? (
        <div className="wm-empty"><p><Spinner /> Looking for wallets…</p></div>
      ) : (
        <div className="wm-empty">
          <p>No Solana wallet found in this browser. Install one, then reload:</p>
          <ul className="wm-list">
            {INSTALL.map((w) => (
              <li key={w.name}><a className="wm-item" href={w.url} target="_blank" rel="noreferrer"><span className="wm-name">{w.name}</span><span className="wm-tag">Install <Icon name="external" size={12} /></span></a></li>
            ))}
          </ul>
        </div>
      )}
      {error && <p className="wm-error" role="alert"><Icon name="alert" size={14} /> {error}</p>}
      <p className="wm-foot">
        {CLUSTER === 'devnet' ? <>Hedge Bet runs on <strong>Solana devnet</strong>. Switch your wallet to devnet in its developer settings. </> : null}
        Connecting only shares your public address. {CLUSTER === 'devnet' ? 'Paper-only trades do not request a signature. On-chain hedges require your approval.' : 'On-chain trades require your approval.'}
      </p>
    </dialog>
  );
}
