import { useCallback, useEffect, useState } from 'react';
import type { Wallet } from '@wallet-standard/base';
import { DS } from './ds';
import { usd, short } from './format';
import { Trade } from './Trade';
import { Positions, saveLink, loadLinks } from './Positions';
import { PaperPositions } from './PaperPositions';
import type { Market } from './lib/plan.ts';
import type { TraderInfo } from './lib/phoenix.ts';
import { liquidate, type PaperAccount } from './lib/paper.ts';
import { activatePhoenix, faucet, loadMarkets, loadPaper, phx, pm, savePaper, sendIxs, usdcBalance } from './chain';
import { connect, disconnect, watchWallets, type Connected } from './wallet';
import { CLUSTER, COLLATERAL_SYMBOL, EXPLORER, PAPER_PERPS, SOL_FAUCET_URL } from './config';

const { Button, Notice } = DS;
type Toast = { tone: 'info' | 'danger' | 'hedge'; title: string; sig?: string | null };

export function App() {
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [picker, setPicker] = useState(false);
  const [conn, setConn] = useState<Connected | null>(null);
  const [markets, setMarkets] = useState<Market[]>([]);
  const [trader, setTrader] = useState<TraderInfo | null>(null);
  const [paper, setPaper] = useState<PaperAccount | null>(null);
  const [usdc, setUsdc] = useState(0);
  const [sol, setSol] = useState(0);
  const [balances, setBalances] = useState<Record<string, { yes: number; no: number }>>({});
  const [mid, setMid] = useState(0);
  const [toast, setToast] = useState<Toast | null>(null);
  const [amount, setAmount] = useState('50');
  const [busy, setBusy] = useState(false);

  useEffect(() => watchWallets(setWallets), []);
  const owner = conn?.account.address;

  const refresh = useCallback(async () => {
    const book = await phx.book().catch(() => null);
    const m = book ? (book.bids[0].price + book.asks[0].price) / 2 : 0;
    if (m) setMid(m);
    let held: string[] = [];
    if (owner) {
      if (PAPER_PERPS) {
        let a = loadPaper(owner);
        if (m) { const l = liquidate(a, m); if (l !== a) { savePaper(owner, l); a = l; } }
        setPaper(a);
        held = a.positions.flatMap((x) => (x.hedge ? [x.hedge.market] : []));
      } else {
        held = Object.values(loadLinks(owner)).map((l) => l.market);
      }
    }
    const ms = await loadMarkets([...new Set(held)]).catch(() => [] as Market[]);
    setMarkets(ms);
    if (!owner) return;
    const [u, bal, lamports] = await Promise.all([usdcBalance(owner), pm.balances(owner, ms), pm.client.provider?.connection?.getBalance?.(new (await import('@solana/web3.js')).PublicKey(owner)).catch(() => 0) ?? 0]);
    setUsdc(u); setBalances(bal); setSol(Number(lamports) / 1e9);
    if (!PAPER_PERPS) setTrader(await phx.trader(owner));
  }, [owner]);
  useEffect(() => { refresh(); const t = setInterval(refresh, 15_000); return () => clearInterval(t); }, [refresh]);

  async function pick(w: Wallet) {
    setPicker(false);
    try { setConn(await connect(w)); } catch (e) { setToast({ tone: 'danger', title: (e as Error).message }); }
  }
  const done = (title: string, sig: string | null, child?: number, market?: string, outcome?: string) => {
    if (owner && child !== undefined && market && outcome) saveLink(owner, child, market, outcome as 'yes' | 'no');
    setToast({ tone: 'hedge', title, sig }); refresh();
  };
  const fail = (title: string) => setToast({ tone: 'danger', title });

  async function account(kind: 'activate' | 'deposit' | 'withdraw' | 'faucet') {
    if (!conn) return;
    setBusy(true);
    try {
      const n = Number(amount);
      if ((kind === 'deposit' || kind === 'withdraw') && !(n > 0)) throw new Error('Enter an amount.');
      const sig = kind === 'faucet' ? await faucet(conn.account.address)
        : kind === 'activate' ? await activatePhoenix(conn)
        : await sendIxs(conn, kind === 'deposit' ? await phx.buildDeposit(conn.account.address, n) : await phx.buildWithdraw(conn.account.address, n), 400_000);
      done(kind === 'faucet' ? 'Faucet sent 1,000 mUSDC' : kind === 'activate' ? 'Phoenix account activated' : (kind === 'deposit' ? 'Deposited ' : 'Withdrew ') + usd(n), sig);
    } catch (e) { fail((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <div className="app">
      <header className="app-header">
        <div className="app-brand"><img src="/favicon.svg" alt="" width={22} height={22} /> Hedge Bet <span className="hb-caption">{CLUSTER}</span></div>
        <div className="app-row">
          {mid > 0 && <span className="hb-caption">SOL {usd(mid)}</span>}
          {conn
            ? <Button variant="quiet" onClick={() => { disconnect(conn); setConn(null); setTrader(null); setPaper(null); }}>{short(conn.account.address)} · disconnect</Button>
            : <Button variant="primary" onClick={() => setPicker(true)}>Connect wallet</Button>}
        </div>
      </header>
      <main className="app-main">
        {PAPER_PERPS && (
          <Notice tone="info" title="Devnet demo">
            Hedges are real pm-AMM trades on Solana devnet with test mUSDC. Phoenix runs only on mainnet, so perps here are simulated from its live order book with a 10,000 USD paper balance.
          </Notice>
        )}
        {picker && (
          <div className="app-card">
            <strong>Choose a wallet{PAPER_PERPS ? ' (switch it to devnet)' : ''}</strong>
            {wallets.length === 0 && <p className="hb-caption">No Solana wallet found. Install Phantom, Solflare or Backpack.</p>}
            <div className="app-row app-wrap">{wallets.map((w) => <Button key={w.name} variant="secondary" onClick={() => pick(w)}><img src={w.icon} alt="" width={18} height={18} /> {w.name}</Button>)}</div>
          </div>
        )}
        {toast && (
          <Notice tone={toast.tone} title={toast.title}>
            {toast.sig && <a href={EXPLORER(toast.sig)} target="_blank" rel="noreferrer">View transaction</a>} <button className="app-link" onClick={() => setToast(null)}>Dismiss</button>
          </Notice>
        )}
        {conn && PAPER_PERPS && paper && (
          <div className="app-card app-row app-between app-wrap">
            <span>Wallet <strong>{usd(usdc)}</strong> {COLLATERAL_SYMBOL} · <strong>{sol.toFixed(3)}</strong> SOL · paper balance <strong>{usd(paper.balance)}</strong></span>
            <span className="app-row">
              <Button variant="secondary" disabled={busy} onClick={() => account('faucet')}>Get 1,000 mUSDC</Button>
              {sol < 0.01 && <a className="app-link" href={SOL_FAUCET_URL} target="_blank" rel="noreferrer">Need devnet SOL for fees</a>}
            </span>
          </div>
        )}
        {conn && !PAPER_PERPS && trader && (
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
        <Trade markets={markets} conn={conn} margin={PAPER_PERPS ? paper?.balance ?? 0 : trader?.collateral ?? 0} usdc={usdc} onDone={done} onError={fail} onConnect={() => setPicker(true)} />
        {conn && PAPER_PERPS && paper && <PaperPositions conn={conn} account={paper} markets={markets} balances={balances} mid={mid} onDone={done} onError={fail} />}
        {conn && (PAPER_PERPS || trader) && <Positions conn={conn} children={PAPER_PERPS ? [] : trader!.children} markets={markets} balances={balances} mid={mid} onDone={done} onError={fail} />}
        <footer className="app-foot hb-caption">
          Perps on <a href="https://phoenix.trade" target="_blank" rel="noreferrer">Phoenix</a> · hedges on <a href="https://predict-pm-amm.dev" target="_blank" rel="noreferrer">pm-AMM</a> · non-custodial: every action is a transaction you sign. Hedge markets are third-party markets resolved by their creators; Hedge Bet only lists those with clear SOL price terms.
        </footer>
      </main>
    </div>
  );
}
