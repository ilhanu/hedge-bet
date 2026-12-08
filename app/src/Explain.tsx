import { useEffect, useRef, useState } from 'react';
import { PAPER_PERPS } from './config';

const steps = [
  ['Set up your wallet', PAPER_PERPS ? 'Connect a Solana wallet. Paper perps start with simulated margin; no deposit needed. To hedge, use Get free test funds for pm-AMM test USDC (mUSDC) and devnet SOL for fees.' : 'Connect a mainnet wallet and fund your Phoenix margin account. Mainnet trades use real funds.'],
  ['Choose your exposure', (PAPER_PERPS ? 'Select SOL/USD or BTC/USD. ' : '') + 'Pick Long or Short and enter the total position size, not the margin. Leverage determines the margin needed.'],
  ['Review your protection', (PAPER_PERPS ? 'The perp is paper; the hedge is a signed devnet trade. ' : 'The perp and hedge execute together. ') + 'Check the strike, expiry and premium. The hedge pays on the expiry result, not on a price touch. It cannot prevent liquidation.'],
];

export function Explain({ onDismiss }: { onDismiss: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [i, setI] = useState(0);
  useEffect(() => { const dialog = ref.current!; dialog.showModal(); return () => dialog.close(); }, []);
  return <dialog ref={ref} className="wm guide" aria-labelledby="guide-title" onCancel={e => { e.preventDefault(); onDismiss(); }}>
    <div className="guide-head"><span>QUICK START · {i + 1} / 3</span><button className="btn btn-ghost btn-sm" onClick={onDismiss}>Skip guide</button></div>
    <div aria-live="polite"><h2 id="guide-title">{steps[i][0]}</h2><p>{steps[i][1]}</p></div>
    <div className="guide-actions">{i > 0 && <button className="btn btn-sm" onClick={() => setI(i - 1)}>Back</button>}
      <button className="btn btn-primary btn-sm" onClick={() => i === 2 ? onDismiss() : setI(i + 1)}>{i === 2 ? 'Start trading' : 'Next'}</button></div>
  </dialog>;
}
