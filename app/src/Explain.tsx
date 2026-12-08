import { useEffect, useRef } from 'react';
import { FAUCET_URL, PAPER_PERPS, PHOENIX_URL, PM_AMM_URL, SOL_FAUCET_URL } from './config';

export function Explain({ onDismiss }: { onDismiss: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current!; dialog.showModal(); return () => dialog.close(); }, []);
  return <dialog ref={ref} className="wm guide built-guide" aria-labelledby="guide-title" onCancel={e => { e.preventDefault(); onDismiss(); }}>
    <header className="guide-head"><h2 id="guide-title">What’s built</h2><button className="btn btn-sm" onClick={onDismiss}>Done</button></header>
    <section><h3>Perps on Phoenix prices</h3><p>{PAPER_PERPS ?
      <>SOL and BTC paper perps use live <a href={PHOENIX_URL} target="_blank" rel="noreferrer">Phoenix</a> prices and order-book depth. A connected wallet starts with simulated USDC margin; there’s no deposit. Position size is total exposure, not margin. An opposite order reduces your existing exposure before opening the excess on the other side.</> :
      <>Perps execute on <a href={PHOENIX_URL} target="_blank" rel="noreferrer">Phoenix</a> mainnet. Connect a wallet and fund your Phoenix margin account first.</>}</p></section>
    <section><h3>Optional protection</h3><p>Hedges use existing <a href={PM_AMM_URL} target="_blank" rel="noreferrer">pm-AMM</a> markets. A hedge pays based on the price at expiry, not a touch of the strike, and cannot prevent liquidation. Closing a perp alone leaves the hedge tokens in your wallet.</p></section>
    {PAPER_PERPS && <section><h3>Devnet test funds</h3><p>Real devnet hedges need pm-AMM’s test token (mUSDC) plus devnet SOL for fees. Use <strong>Get test funds</strong>, the <a href={FAUCET_URL} target="_blank" rel="noreferrer">pm-AMM faucet</a>, or the <a href={SOL_FAUCET_URL} target="_blank" rel="noreferrer">Solana faucet</a> for SOL only. If funding is unavailable, set Cover to Off to paper-trade.</p></section>}
  </dialog>;
}
