import { useCallback, useEffect, useState } from 'react';
import type { Wallet } from '@wallet-standard/base';
import { DS } from './ds';
import { usd, short } from './format';
import { Trade } from './Trade';
import { Positions, saveLink } from './Positions';
import type { Market } from './lib/plan.ts';
import type { TraderInfo } from './lib/phoenix.ts';
import { activatePhoenix, loadMarkets, phx, pm, sendIxs, usdcBalance } from './chain';
import { connect, disconnect, watchWallets, type Connected } from './wallet';
import { EXPLORER } from './config';

const { Button, Notice } = DS;
type Toast = { tone: 'info' | 'danger' | 'hedge'; title: string; sig?: string };

export function App() {
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [picker, setPicker] = useState(false);
  const [conn, setConn] = useState<Connected | null>(null);
  const [markets, setMarkets] = useState<Market[]>([]);
  const [trader, setTrader] = useState<TraderInfo | null>(null);
  const [usdc, setUsdc] = useState(0);
  const [balances, setBalances] = useState<Record<string, { yes: number; no: number }>>({});
  const [mid, setMid] = useState(0);
  const [toast, setToast] = useState<Toast | null>(null);
  const [amount, setAmount] = useState('50');
  const [busy, setBusy] = useState(false);

  useEffect(() => watchWallets(setWallets), []);
  const owner = conn?.account.address;

  const refresh = useCallback(async () => {
    const ms = await loadMarkets().catch(() => [] as Market[]);
    setMarkets(ms);
    phx.book().then((b) => setMid((b.bids[0].price + b.asks[0].price) / 2)).catch(() => {});
    if (!owner) return;
    const [t, u, bal] = await Promise.all([phx.trader(owner), usdcBalance(owner), pm.balances(owner, ms)]);
    setTrader(t); setUsdc(u); setBalances(bal);
  }, [owner]);
  useEffect(() => { refresh(); const t = setInterval(refresh, 15_000); return () => clearInterval(t); }, [refresh]);

  async function pick(w: Wallet) {
    setPicker(false);
    try { setConn(await connect(w)); } catch (e) { setToast({ tone: 'danger', title: (e as Error).message }); }
  }
  const done = (title: string, sig: string, child?: number, market?: string, outcome?: string) => {
    if (owner && child !== undefined && market && outcome) saveLink(owner, child, market, outcome as 'yes' | 'no');
    setToast({ tone: 'hedge', title, sig }); refresh();
  };
  const fail = (title: string) => setToast({ tone: 'danger', title });

  async function account(kind: 'activate' | 'deposit' | 'withdraw') {
    if (!conn) return;
    setBusy(true);
    try {
      const n = Number(amount);
      if (kind !== 'activate' && !(n > 0)) throw new Error('Enter an amount.');
      const sig = kind === 'activate' ? await activatePhoenix(conn)
        : await sendIxs(conn, kind === 'deposit' ? await phx.buildDeposit(conn.account.address, n) : await phx.buildWithdraw(conn.account.address, n), 400_000);
      done(kind === 'activate' ? 'Phoenix account activated' : (kind === 'deposit' ? 'Deposited ' : 'Withdrew ') + usd(n), sig);
    } catch (e) { fail((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <div className="app">
      <header className="app-header">
        <div className="app-brand"><img src="/favicon.svg" alt="" width={22} height={22} /> Hedge Bet <span className="hb-caption">mainnet</span></div>
        <div className="app-row">
          {mid > 0 && <span className="hb-caption">SOL {usd(mid)}</span>}
          {conn
            ? <Button variant="quiet" onClick={() => { disconnect(conn); setConn(null); setTrader(null); }}>{short(conn.account.address)} · disconnect</Button>
            : <Button variant="primary" onClick={() => setPicker(true)}>Connect wallet</Button>}
        </div>
      </header>
      <main className="app-main">
        {picker && (
          <div className="app-card">
            <strong>Choose a wallet</strong>
            {wallets.length === 0 && <p className="hb-caption">No Solana wallet found. Install Phantom, Solflare or Backpack.</p>}
            <div className="app-row app-wrap">{wallets.map((w) => <Button key={w.name} variant="secondary" onClick={() => pick(w)}><img src={w.icon} alt="" width={18} height={18} /> {w.name}</Button>)}</div>
          </div>
        )}
        {toast && (
          <Notice tone={toast.tone} title={toast.title}>
            {toast.sig && <a href={EXPLORER(toast.sig)} target="_blank" rel="noreferrer">View transaction</a>} <button className="app-link" onClick={() => setToast(null)}>Dismiss</button>
          </Notice>
        )}
        {conn && trader && (
          <div className="app-card app-row app-between app-wrap">
            <span>Wallet <strong>{usd(usdc)}</strong> USDC · Phoenix <strong>{trader.registered ? usd(trader.collateral) : 'not activated'}</strong></span>
            {!trader.registered
              ? <Button variant="primary" disabled={busy} onClick={() => account('activate')}>Activate Phoenix account</Button>
              : <span className="app-row">
                  <input className="app-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="USDC amount" />
                  <Button variant="secondary" disabled={busy} onClick={() => account('deposit')}>Deposit</Button>
                  <Button variant="quiet" disabled={busy} onClick={() => account('withdraw')}>Withdraw</Button>
                </span>}
          </div>
        )}
        <Trade markets={markets} conn={conn} collateral={trader?.collateral ?? 0} usdc={usdc} onDone={done} onError={fail} onConnect={() => setPicker(true)} />
        {conn && trader && <Positions conn={conn} children={trader.children} markets={markets} balances={balances} mid={mid} onDone={done} onError={fail} />}
        <footer className="app-foot hb-caption">
          Perps on <a href="https://phoenix.trade" target="_blank" rel="noreferrer">Phoenix</a> · hedges on <a href="https://predict-pm-amm.dev" target="_blank" rel="noreferrer">pm-AMM</a> · non-custodial: every action is a transaction you sign. Hedge markets resolve on the Pyth SOL/USD price at expiry.
        </footer>
      </main>
    </div>
  );
}
