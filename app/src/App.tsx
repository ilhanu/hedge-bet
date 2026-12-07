import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Wallet } from '@wallet-standard/base';
import { usd } from './format';
import { Trade } from './Trade';
import { Bitcoin } from './Bitcoin';
import type { Asset } from './lib/discover';
import { Header } from './Header';
import { Explain } from './Explain';
import { Footer } from './Footer';
import { WalletModal } from './WalletModal';
import { PriceChart } from './PriceChart';
import { PayoffChart } from './PayoffChart';
import { FundingHistory, PaperHistory, PaperOpen } from './PaperPositions';
import { OrderBook } from './OrderBook';
import { Holdings, PhoenixOpen, holdingsOf, saveLink, loadLinks } from './Positions';
import { Icon, Spinner, Toaster, toast } from './ui';
import { useFeed, useFeedLifecycle, useMarketStats } from './market';
import type { Executable, Market } from './lib/plan.ts';
import type { TraderInfo } from './lib/phoenix.ts';
import { catchUp, equityPnl, liquidate, open as openPositions, runTriggers, settleFunding, type PaperAccount } from './lib/paper.ts';
import { fetchCandles, TF_MS, type Timeframe } from './lib/feed.ts';
import { payChance } from './Trade';
import { activatePhoenix, getTestFunds, feed, loadMarkets, loadPaper, phx, pm, rpc, savePaper, sendIxs, solBalance, usdcBalance } from './chain';
import { autoConnect, connect, disconnect, isRejection, lastWalletName, onAccountChange, walletError, watchWallets, type Connected } from './wallet';
import { EXPLORER, PAPER_PERPS, SOL_FAUCET_URL } from './config';

type Balances = Record<string, { yes: number; no: number }>;

export function App() {
  useFeedLifecycle();
  const f = useFeed();
  const mark = f.mark || f.mid;
  const stats = useMarketStats();
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [guide, setGuide] = useState(() => localStorage.getItem("hb.guide.v1") !== "seen");
  const [modal, setModal] = useState(false);
  const [conn, setConn] = useState<Connected | null>(null);
  const [restoring, setRestoring] = useState(() => !!lastWalletName());
  const [markets, setMarkets] = useState<Market[]>([]);
  const [trader, setTrader] = useState<TraderInfo | null>(null);
  const [paper, setPaper] = useState<PaperAccount | null>(null);
  const [usdc, setUsdc] = useState<number | null>(null);
  const [sol, setSol] = useState<number | null>(null);
  const [balances, setBalances] = useState<Balances>({});
  const [rpcOk, setRpcOk] = useState<boolean | null>(null);
  const [plan, setPlan] = useState<Executable | null>(null);
  const [asset, setAsset] = useState<Asset>("SOL");
  const [chartTab, setChartTab] = useState<'price' | 'payoff' | 'book'>('price');
  const [posTab, setPosTab] = useState<'open' | 'history' | 'funding' | 'tokens'>('open');
  const [takerFee, setTakerFee] = useState<number | null>(null);
  const [feedDown, setFeedDown] = useState(false);
  const [faucetBusy, setFaucetBusy] = useState(false);
  const [notice, setNotice] = useState(() => localStorage.getItem('hb.notice') !== 'off');
  const [amount, setAmount] = useState('50');
  const [busy, setBusy] = useState(false);
  const owner = conn?.account.address;
  const tried = useRef(false);
  const lastOwner = useRef<string | undefined>(undefined);
  const mainRef = useRef<HTMLElement>(null);

  // The dismissible banners wrap differently on mobile. Reserve their actual height, not an
  // estimated breakpoint, so the ticket footer fits even when both banners are visible.
  useLayoutEffect(() => {
    const main = mainRef.current!;
    const header = main.parentElement!;
    const resize = () => {
      const top = main.getBoundingClientRect().top + window.scrollY + parseFloat(getComputedStyle(main).paddingTop);
      main.style.setProperty('--ticket-start', Math.ceil(top + 12) + 'px');
    };
    const observer = new ResizeObserver(resize);
    for (const el of header.querySelectorAll(':scope > .hdr, :scope > .banner')) observer.observe(el);
    window.addEventListener('resize', resize);
    resize();
    return () => { observer.disconnect(); window.removeEventListener('resize', resize); };
  }, [notice, feedDown]);

  // Wallets: discover, silently restore the last one, follow account switches inside the wallet.
  useEffect(() => watchWallets(setWallets), []);
  useEffect(() => {
    const name = lastWalletName();
    if (tried.current || !name || !wallets.some((w) => w.name === name)) return; // wait until it registers
    tried.current = true;
    autoConnect(wallets).then((c) => { if (c) setConn((cur) => cur ?? c); }).finally(() => setRestoring(false));
  }, [wallets]);
  useEffect(() => { const t = setTimeout(() => setRestoring(false), 2000); return () => clearTimeout(t); }, []);
  useEffect(() => (conn ? onAccountChange(conn, (next) => { setConn(next); if (!next) toast({ tone: 'info', title: 'Wallet disconnected' }); }) : undefined), [conn]);

  // Markets: the discovery scan is heavy, refresh every minute.
  const held = useCallback(() => {
    if (!owner) return [] as string[];
    return PAPER_PERPS ? loadPaper(owner).positions.flatMap((x) => (x.hedge ? [x.hedge.market] : [])) : Object.values(loadLinks(owner)).map((l) => l.market);
  }, [owner]);
  const refreshMarkets = useCallback(async () => {
    try { setMarkets(await loadMarkets([...new Set(held())])); setRpcOk(true); } catch { setRpcOk(false); }
  }, [held]);
  useEffect(() => { refreshMarkets(); const t = setInterval(refreshMarkets, 60_000); return () => clearInterval(t); }, [refreshMarkets]);

  // Account balances every 15s and after every action.
  const refreshAccount = useCallback(async () => {
    if (!owner) { setUsdc(null); setSol(null); setBalances({}); setPaper(null); setTrader(null); return; }
    if (lastOwner.current !== owner) { lastOwner.current = owner; setUsdc(null); setSol(null); }
    if (PAPER_PERPS) setPaper(loadPaper(owner));
    // Each read stands alone: one failing call must not blank the others. null = RPC hiccup, keep the last value.
    const [u, s, b] = await Promise.allSettled([usdcBalance(owner), solBalance(owner), pm.balances(owner, markets)]);
    if (u.status === 'fulfilled' && u.value !== null) setUsdc(u.value);
    if (s.status === 'fulfilled' && s.value !== null) setSol(s.value);
    if (b.status === 'fulfilled') setBalances(b.value);
    else console.warn('hedge token balances unavailable', b.reason);
    setRpcOk(u.status === 'fulfilled' && u.value !== null);
    if (!PAPER_PERPS) { try { setTrader(await phx.trader(owner)); } catch { setRpcOk(false); } }
  }, [owner, markets]);
  useEffect(() => { refreshAccount(); const t = setInterval(refreshAccount, 15_000); return () => clearInterval(t); }, [refreshAccount]);
  useEffect(() => { rpc.getSlot().send().then(() => setRpcOk((v) => v ?? true)).catch(() => setRpcOk(false)); }, []);

  // Paper funding: settled hourly at Phoenix's live mainnet funding rate.
  useEffect(() => {
    if (!owner || !PAPER_PERPS || !stats) return;
    const a = loadPaper(owner), s = settleFunding(a, stats.fundingPerHour, mark || stats.mark);
    if (s !== a) { savePaper(owner, s); setPaper(s); }
  }, [stats?.at, owner]);

  useEffect(() => { phx.market().then((m) => setTakerFee(m.takerFee)).catch(() => {}); }, []);

  // Paper liquidations and TP/SL follow the live mark, like Phoenix's keepers would.
  useEffect(() => {
    if (!owner || !PAPER_PERPS || !mark) return;
    let a = loadPaper(owner);
    const l = liquidate(a, mark);
    if (l !== a) { a = l; toast({ tone: 'error', title: 'Paper position liquidated', body: 'SOL crossed your liquidation price at ' + usd(mark) + '.' }); }
    const book = feed.freshBook();
    if (book && takerFee !== null) {
      const r = runTriggers(a, mark, book, takerFee);
      for (const h of r.hits) {
        const p = r.account.positions.find((x) => x.id === h.id)!;
        toast({ tone: 'success', title: (h.reason === 'tp' ? 'Take profit' : 'Stop loss') + ' hit', body: 'Closed ' + p.side + ' at ' + usd(p.exit!) + ' · ' + (p.pnl! >= 0 ? '+' : '−') + usd(Math.abs(p.pnl!)) + (p.hedge ? '. Your hedge is still in the Hedge tokens tab.' : '.') });
      }
      a = r.account;
    }
    if (a !== loadPaper(owner)) { savePaper(owner, a); setPaper(a); }
    localStorage.setItem('hb.seen.' + owner, String(Date.now()));
  }, [mark, owner, takerFee]);

  // Catch up on what happened while the app was closed: replay candles since we last watched.
  useEffect(() => {
    if (!owner || !PAPER_PERPS || takerFee === null) return;
    const a = loadPaper(owner);
    if (!openPositions(a).length) return;
    const since = Number(localStorage.getItem('hb.seen.' + owner) || 0) || Math.min(...openPositions(a).map((p) => p.openedAt));
    const gap = Date.now() - since;
    if (gap < 90_000) return;
    const tf: Timeframe = gap <= 4.5 * 3600e3 ? '1m' : gap <= 24 * 3600e3 ? '5m' : gap <= 12 * 86400e3 ? '1h' : '1d';
    fetchCandles('SOL', tf, 300).then((cs) => {
      const r = catchUp(loadPaper(owner), cs, since, takerFee, TF_MS[tf]);
      if (!r.events.length) return;
      savePaper(owner, r.account); setPaper(r.account);
      for (const e of r.events) toast({ tone: e.reason === 'tp' ? 'success' : 'error', title: (e.reason === 'liquidation' ? 'Liquidated' : e.reason === 'tp' ? 'Take profit hit' : 'Stop loss hit') + ' while you were away', body: 'SOL reached ' + usd(e.price) + ' at ' + new Date(e.at).toLocaleString('en-GB', { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' }) + '.' }, 15_000);
    }).catch(() => {});
  }, [owner, takerFee]);

  // Banner when live prices drop for more than a few seconds.
  useEffect(() => {
    if (f.status === 'live' || f.status === 'connecting') { setFeedDown(false); return; }
    const t = setTimeout(() => setFeedDown(true), 5000); return () => clearTimeout(t);
  }, [f.status]);

  async function pick(w: Wallet): Promise<string | null> {
    try {
      const c = await connect(w);
      if (!c) return 'The wallet returned no account.';
      setConn(c); setModal(false);
      toast({ tone: 'success', title: 'Connected ' + w.name });
      return null;
    } catch (e) { return walletError(e); }
  }
  async function leave() {
    if (conn) await disconnect(conn);
    setConn(null);
  }

  const done = (title: string, sig: string | null, child?: number, market?: string, outcome?: string) => {
    if (owner && child !== undefined && market && outcome) saveLink(owner, child, market, outcome as 'yes' | 'no');
    toast({ tone: 'success', title, href: sig ? EXPLORER(sig) : undefined });
    refreshAccount(); refreshMarkets();
  };
  const fail = (msg: string) => isRejection({ message: msg })
    ? toast({ tone: 'info', title: 'Cancelled', body: 'Nothing was sent. You rejected the request in your wallet.' })
    : toast({ tone: 'error', title: 'Action failed', body: /\b429\b|rate.?limit|too many requests/i.test(msg) ? 'The Solana devnet RPC is busy right now. Nothing was lost; try again in a few seconds.' : msg || 'Unknown error' });

  async function getTestUsdc() {
    if (!owner) return;
    setFaucetBusy(true);
    try {
      const r = await getTestFunds(owner, { usdc: (usdc ?? 0) < 50, sol: (sol ?? 0) < 0.02 });
      const got = [r.usdc ? usd(r.usdc, 0) + ' test USDC' : '', r.sol ? r.sol + ' devnet SOL' : ''].filter(Boolean).join(' + ');
      if (got) toast({ tone: 'success', title: 'Sent ' + got, body: r.problems.length ? r.problems.join(' ') : 'Balances update in a few seconds.', href: r.sigs[0] ? EXPLORER(r.sigs[0]) : undefined });
      else if (r.problems.length) toast({ tone: 'error', title: 'Could not get test funds', body: r.problems.join(' ') + ((sol ?? 0) < 0.006 ? ' Devnet SOL is also available at faucet.solana.com.' : ''), href: (sol ?? 0) < 0.006 ? SOL_FAUCET_URL : undefined, hrefLabel: 'Open Solana faucet' });
      else toast({ tone: 'info', title: 'You already have enough test funds' });
      setTimeout(refreshAccount, 2500); setTimeout(refreshAccount, 8000);
    } finally { setFaucetBusy(false); }
  }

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

  const usdcOk = (usdc ?? 0) >= 10, solOk = (sol ?? 1) >= 0.006;
  const needsSetup = PAPER_PERPS && usdc !== null && sol !== null && (!usdcOk || !solOk);
  const margin = PAPER_PERPS ? paper?.balance ?? 0 : trader?.collateral ?? 0;
  const openCount = PAPER_PERPS ? (paper ? openPositions(paper).length : 0) : trader?.children.filter((c) => c.size !== 0).length ?? 0;
  const holdings = holdingsOf(markets, balances);
  const tokenCount = holdings.length;
  const chance = plan?.market ? payChance(plan.market, plan.perp.side, plan.perp.avgPrice) : null;
  const overlays = plan ? { entry: plan.perp.avgPrice, liquidation: plan.perp.liquidation, strike: plan.hedge?.strike, paysBelow: plan.perp.side === 'long', strikeNote: chance !== null ? Math.round(chance * 100) + '% chance' : undefined } : {};
  const equity = paper && mark ? paper.balance + openPositions(paper).reduce((a, p) => a + p.margin + equityPnl(p, mark), 0) : null;

  return (
    <div className="shell">
      {asset === "SOL" && <a className="skip" href="#ticket">Skip to order ticket</a>}
      <Header asset={asset} onAsset={setAsset} conn={conn} onConnect={() => setModal(true)} onDisconnect={leave} balance={usdc} />
      {PAPER_PERPS && notice && (
        <div className="banner" role="note">
          <Icon name="info" size={16} />
          <span><strong>Devnet demo.</strong> Perps are paper-traded against the live Phoenix order book; hedges are real pm-AMM trades on Solana devnet with test USDC.</span>
          <button className="ui-iconbtn" aria-label="Dismiss" onClick={() => { setNotice(false); localStorage.setItem('hb.notice', 'off'); }}><Icon name="x" size={14} /></button>
        </div>
      )}
      {feedDown && (
        <div className="banner is-warn" role="alert">
          <Icon name="alert" size={16} />
          <span><strong>Live Phoenix prices interrupted.</strong> Reconnecting… Quotes fall back to the last REST snapshot; liquidations and TP/SL catch up once prices return.</span>
        </div>
      )}
      <main className={"main" + (asset === "BTC" ? " is-btc" : "")} ref={mainRef}>
        {asset === "BTC" && <Bitcoin />}
        <div className="col-main" hidden={asset !== "SOL"}>
          <section className="card chart-card" aria-label="Chart">
            <div className="card-head">
              <div className="tabs" role="tablist">
                <button role="tab" aria-selected={chartTab === 'price'} onClick={() => setChartTab('price')}>Price</button>
                <button role="tab" aria-selected={chartTab === 'payoff'} onClick={() => setChartTab('payoff')}>Payoff at expiry</button>
                <button role="tab" className="tab-only-narrow" aria-selected={chartTab === 'book'} onClick={() => setChartTab('book')}>Order book</button>
              </div>
            </div>
            <div className="chart-split">
              <div>
                {chartTab === 'price'
                  ? <PriceChart candles={f.candles} timeframe={f.timeframe} onTimeframe={(tf) => feed.setTimeframe(tf)} last={mark} overlays={overlays} />
                  : chartTab === 'book' ? <OrderBook />
                  : plan?.hedge ? <PayoffChart plan={plan} /> : <div className="chart-empty">{plan ? 'Turn protection on and pick a market to compare outcomes with and without it.' : 'Set up a trade in the ticket to see its payoff.'}</div>}
              </div>
              <div className="ob-side"><OrderBook /></div>
            </div>
          </section>

          <section className="card pos-card" aria-label="Your positions">
            <div className="card-head">
              <div className="tabs" role="tablist">
                <button role="tab" aria-selected={posTab === 'open'} onClick={() => setPosTab('open')}>Positions{openCount ? <span className="count">{openCount}</span> : null}</button>
                {PAPER_PERPS && <button role="tab" aria-selected={posTab === 'history'} onClick={() => setPosTab('history')}>History</button>}
                {PAPER_PERPS && <button role="tab" aria-selected={posTab === 'funding'} onClick={() => setPosTab('funding')}>Funding</button>}
                <button role="tab" aria-selected={posTab === 'tokens'} onClick={() => setPosTab('tokens')}>Hedge tokens{tokenCount ? <span className="count">{tokenCount}</span> : null}</button>
              </div>
              {conn && PAPER_PERPS && equity !== null && <span className="hb-caption">Paper equity <b className="num">{usd(equity)}</b></span>}
            </div>
            {conn && posTab === 'open' && <div className="pos-hedges">
              <strong>Hedge balances</strong>
              {holdings.length ? <>{holdings.slice(0, 3).map(h => <button key={h.market.address + h.outcome}
                type="button" className="hedge-balance" title={h.market.name} onClick={() => setPosTab('tokens')}>
                <span>{h.market.name}</span> <b>{(h.amount / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 })} {h.outcome.toUpperCase()}</b>
              </button>)}{holdings.length > 3 && <button className="guide-link" onClick={() => setPosTab('tokens')}>+{holdings.length - 3} more</button>}</>
              : <span className="hb-caption">{rpcOk === false ? 'Balances unavailable' : 'No tokens shown'}</span>}
            </div>}
            {!conn ? (
              <div className="empty">
                <strong>{restoring ? 'Restoring your wallet…' : 'Connect a wallet to see your positions'}</strong>
                {!restoring && <button className="btn btn-primary" onClick={() => setModal(true)}><Icon name="wallet" size={16} /> Connect wallet</button>}
              </div>
            ) : posTab === 'open' ? (
              PAPER_PERPS ? (paper && <PaperOpen conn={conn} account={paper} markets={markets} balances={balances} mark={mark} takerFee={takerFee} fundingPerHour={stats?.fundingPerHour ?? null} onDone={done} onError={fail} />)
                : <PhoenixOpen conn={conn} children={trader?.children ?? []} markets={markets} balances={balances} mark={mark} onDone={done} onError={fail} />
            ) : posTab === 'history' && paper ? <PaperHistory account={paper} />
              : posTab === 'funding' && paper ? <FundingHistory account={paper} />
              : <Holdings conn={conn} markets={markets} balances={balances} onDone={done} onError={fail} />}
          </section>
          {conn && (
            <section className="card acct-card" id="trading-account" aria-label="Account">
              {PAPER_PERPS ? (
                <>
                  <div className="stat"><span>Paper margin</span><b className="num">{paper ? usd(paper.balance) : '—'}</b></div>
                  <div className="stat"><span>Wallet USDC <small className="tag-devnet">devnet</small></span><b className="num">{usdc === null ? <Spinner /> : usd(usdc)}</b></div>
                  {needsSetup && (
                    <ol className="setup" aria-label="Get ready to trade">
                      <li className="is-done"><Icon name="check" size={14} /> Wallet connected</li>
                      <li className={usdcOk ? 'is-done' : ''}><Icon name={usdcOk ? 'check' : 'drop'} size={14} /> Test USDC for hedges <span>{usdcOk ? 'ready' : 'needed'}</span></li>
                      <li className={solOk ? 'is-done' : ''}><Icon name={solOk ? 'check' : 'drop'} size={14} /> Devnet SOL for network fees <span>{solOk ? 'ready' : 'needed'}</span></li>
                    </ol>
                  )}
                  <button className={'btn acct-faucet ' + (needsSetup ? 'btn-primary' : 'btn-sm btn-ghost')} onClick={getTestUsdc} disabled={faucetBusy}>
                    {faucetBusy ? <Spinner /> : <Icon name="drop" size={14} />} {faucetBusy ? 'Sending test funds…' : needsSetup ? 'Get free test funds' : 'Top up test funds'}
                  </button>
                  {needsSetup && <p className="fine acct-note">One click: 1,000 test USDC from the pm-AMM faucet plus a little devnet SOL for fees. Devnet only, no real value.</p>}
                </>
              ) : trader && (
                <>
                  <div className="stat"><span>Wallet USDC</span><b className="num">{usdc === null ? '—' : usd(usdc)}</b></div>
                  <div className="stat"><span>Phoenix margin</span><b className="num">{trader.registered ? usd(trader.collateral) : 'Not activated'}</b></div>
                  {!trader.registered
                    ? <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => account('activate')}>Activate Phoenix account</button>
                    : <div className="acct-move">
                        <div className="money is-sm"><span aria-hidden="true">$</span><input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="USDC amount" /></div>
                        <button className="btn btn-sm" disabled={busy} onClick={() => account('deposit')}>Deposit</button>
                        <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => account('withdraw')}>Withdraw</button>
                      </div>}
                </>
              )}
            </section>
          )}
        </div>

        <aside className="col-side" id="ticket" hidden={asset !== "SOL"}>
          <Trade markets={markets} conn={conn} margin={margin} usdc={usdc} sol={sol} onDone={done} onError={fail} onConnect={() => setModal(true)}
            onFaucet={getTestUsdc} faucetBusy={faucetBusy} onPlan={setPlan} />
        </aside>
      </main>
      <Footer rpcOk={rpcOk} onGuide={() => setGuide(true)} />
      {guide && <Explain onDismiss={() => { setGuide(false); localStorage.setItem("hb.guide.v1", "seen"); }} />}
      <WalletModal open={modal} wallets={wallets} onClose={() => setModal(false)} onPick={pick} />
      <Toaster />
    </div>
  );
}
