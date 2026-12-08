import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Wallet } from '@wallet-standard/base';
import { usd } from './format';
import { Trade } from './Trade';
import { TradePreview } from './TradePreview';
import type { Asset } from './lib/discover';
import { Header } from './Header';
import { Explain } from './Explain';
import { Footer, useTheme, type Theme } from './Footer';
import { WalletModal } from './WalletModal';
import { PriceChart } from './PriceChart';
import { PayoffChart } from './PayoffChart';
import { FundingHistory, PaperHistory, PaperOpen } from './PaperPositions';
import { OrderBook } from './OrderBook';
import { Holdings, PhoenixOpen, holdingsOf, saveLink, loadLinks } from './Positions';
import { Icon, Spinner, Toaster, toast } from './ui';
import { AssetContext, useFeed, useFeedLifecycle, useMarketStats, useVenue } from './market';
import type { Executable, Market } from './lib/plan.ts';
import type { TraderInfo } from './lib/phoenix.ts';
import { catchUp, equityPnl, liquidate, open as openPositions, runTriggers, settleFunding, type PaperAccount } from './lib/paper.ts';
import { fetchCandles, TF_MS, type Timeframe } from './lib/feed.ts';
import { payChance } from './Trade';
import { activatePhoenix, getTestFunds, loadMarkets, loadPaper, pm, rpc, savePaper, sendIxs, solBalance, usdcBalance } from './chain';
import { autoConnect, connect, disconnect, isRejection, lastWalletName, onAccountChange, walletError, watchWallets, type Connected } from './wallet';
import { EXPLORER, PAPER_PERPS, SOL_FAUCET_URL } from './config';

type Balances = Record<string, { yes: number; no: number }>;

export function App() {
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [guide, setGuide] = useState(() => localStorage.getItem("hb.guide.v1") !== "seen");
  const [modal, setModal] = useState(false);
  const [conn, setConn] = useState<Connected | null>(null);
  const [restoring, setRestoring] = useState(() => !!lastWalletName());
  const [notice, setNotice] = useState(() => localStorage.getItem('hb.notice') !== 'off');
  const [asset, setAsset] = useState<Asset>('SOL');
  const [btcVisited, visitBtc] = useState(false);
  const [theme, toggleTheme] = useTheme();
  const tried = useRef(false);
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

  const changeAsset = (value: Asset) => {
    if (value === 'BTC') {
      if (!PAPER_PERPS) return;
      visitBtc(true);
    }
    setAsset(value);
  };
  const shared = {
    conn, restoring, notice, theme, toggleTheme, onAsset: changeAsset, onConnect: () => setModal(true), onDisconnect: leave,
    onGuide: () => setGuide(true), onDismissNotice: () => { setNotice(false); localStorage.setItem('hb.notice', 'off'); },
  };
  const needsBitcoinMonitor = PAPER_PERPS && conn && openPositions(loadPaper(conn.account.address, 'BTC')).length > 0;
  return <>
    <AssetContext.Provider value="SOL"><Terminal {...shared} asset="SOL" active={asset === 'SOL'} /></AssetContext.Provider>
    {PAPER_PERPS && (needsBitcoinMonitor || btcVisited) && <AssetContext.Provider value="BTC"><Terminal {...shared} asset="BTC" active={asset === 'BTC'} /></AssetContext.Provider>}
    {guide && <Explain onDismiss={() => { setGuide(false); localStorage.setItem('hb.guide.v1', 'seen'); }} />}
    <WalletModal open={modal} wallets={wallets} onClose={() => setModal(false)} onPick={pick} />
    <Toaster />
  </>;
}

function Terminal({ asset, active, conn, restoring, notice, theme, toggleTheme, onAsset, onConnect, onDisconnect, onGuide, onDismissNotice }: {
  asset: Asset; active: boolean; conn: Connected | null; restoring: boolean; notice: boolean;
  theme: Theme; toggleTheme: () => void;
  onAsset: (asset: Asset) => void; onConnect: () => void; onDisconnect: () => void; onGuide: () => void; onDismissNotice: () => void;
}) {
  const { feed, phx, trading } = useVenue();
  useFeedLifecycle();
  const f = useFeed();
  const mark = f.mark || f.mid;
  const stats = useMarketStats();
  const [markets, setMarkets] = useState<Market[]>([]);
  const [trader, setTrader] = useState<TraderInfo | null>(null);
  const [paper, setPaper] = useState<PaperAccount | null>(null);
  const [usdc, setUsdc] = useState<number | null>(null);
  const [sol, setSol] = useState<number | null>(null);
  const [balances, setBalances] = useState<Balances>({});
  const [rpcOk, setRpcOk] = useState<boolean | null>(null);
  const [quote, setQuote] = useState<{ plan: Executable | null; stale: boolean }>({ plan: null, stale: false });
  const { plan, stale } = quote;
  const setPlan = useCallback((p: Executable | null, s: boolean) => setQuote({ plan: p, stale: s }), []);
  const [desktop, setDesktop] = useState(() => matchMedia('(min-width: 901px) and (min-height: 620px)').matches);
  const [chartTab, setChartTab] = useState<'price' | 'payoff' | 'book'>('price');
  useEffect(() => {
    const wide = matchMedia('(min-width: 1101px)');
    const workspace = matchMedia('(min-width: 901px) and (min-height: 620px)');
    const sync = () => { if (wide.matches) setChartTab(tab => tab === 'book' ? 'price' : tab); };
    const syncWorkspace = () => setDesktop(workspace.matches);
    wide.addEventListener('change', sync);
    workspace.addEventListener('change', syncWorkspace);
    return () => { wide.removeEventListener('change', sync); workspace.removeEventListener('change', syncWorkspace); };
  }, []);

  const [posTab, setPosTab] = useState<'open' | 'history' | 'funding' | 'tokens'>('open');
  const [lotSize, setLotSize] = useState<number | null>(null);
  const [takerFee, setTakerFee] = useState<number | null>(null);
  const [feedDown, setFeedDown] = useState(false);
  const [faucetBusy, setFaucetBusy] = useState(false);
  const [amount, setAmount] = useState('50');
  const [busy, setBusy] = useState(false);
  const owner = conn?.account.address;
  const lastOwner = useRef<string | undefined>(undefined);
  const accountRead = useRef(0);
  const mainRef = useRef<HTMLElement>(null);
  const seenKey = 'hb.seen.' + (asset === 'SOL' ? '' : asset + '.') + owner;
  const seenAtStart = useRef(0);

  useLayoutEffect(() => {
    lastOwner.current = owner;
    ++accountRead.current;
    seenAtStart.current = owner ? Number(localStorage.getItem(seenKey) || 0) : 0;
    setUsdc(null); setSol(null); setBalances({}); setTrader(null);
    setPaper(owner && PAPER_PERPS ? loadPaper(owner, asset) : null);
  }, [owner, asset, seenKey]);

  // The dismissible banners wrap differently on mobile. Reserve their actual height, not an
  // estimated breakpoint, so the ticket footer fits even when both banners are visible.
  useLayoutEffect(() => {
    if (!active) return;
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
  }, [notice, feedDown, active]);

  // Markets: the discovery scan is heavy, refresh every minute.
  const held = useCallback(() => {
    if (!owner) return [] as string[];
    if (!PAPER_PERPS) return Object.values(loadLinks(owner)).map((l) => l.market);
    const a = loadPaper(owner, asset);
    return [...a.positions.flatMap(x => x.hedge ? [x.hedge.market] : []), ...(a.detachedHedges ?? []).map(h => h.market)];
  }, [owner]);
  const refreshMarkets = useCallback(async () => {
    try { setMarkets(await loadMarkets([...new Set(held())], asset)); setRpcOk(true); } catch { setRpcOk(false); }
  }, [held]);
  useEffect(() => { if (!active) return; refreshMarkets(); const t = setInterval(refreshMarkets, 60_000); return () => clearInterval(t); }, [refreshMarkets, active]);

  // Account balances every 15s and after every action.
  const refreshAccount = useCallback(async () => {
    if (!owner || lastOwner.current !== owner) return;
    const request = ++accountRead.current;
    if (PAPER_PERPS) setPaper(loadPaper(owner, asset));
    // Each read stands alone: one failing call must not blank the others. null = RPC hiccup, keep the last value.
    const [u, s, b] = await Promise.allSettled([usdcBalance(owner), solBalance(owner), pm.balances(owner, markets)]);
    if (request !== accountRead.current) return;
    if (u.status === 'fulfilled' && u.value !== null) setUsdc(u.value);
    if (s.status === 'fulfilled' && s.value !== null) setSol(s.value);
    if (b.status === 'fulfilled') setBalances(b.value);
    else console.warn('hedge token balances unavailable', b.reason);
    setRpcOk(u.status === 'fulfilled' && u.value !== null);
    if (!PAPER_PERPS) {
      try { const t = await (await trading()).trader(owner); if (request === accountRead.current) setTrader(t); }
      catch { if (request === accountRead.current) setRpcOk(false); }
    }
  }, [owner, markets]);
  useEffect(() => { if (!active) return; refreshAccount(); const t = setInterval(refreshAccount, 15_000); return () => clearInterval(t); }, [refreshAccount, active]);
  useEffect(() => { rpc.getSlot().send().then(() => setRpcOk((v) => v ?? true)).catch(() => setRpcOk(false)); }, []);

  // Paper funding: settled hourly at Phoenix's live mainnet funding rate.
  useEffect(() => {
    if (!owner || !PAPER_PERPS || !stats) return;
    const a = loadPaper(owner, asset), s = settleFunding(a, stats.fundingPerHour, mark || stats.mark);
    if (s !== a) { savePaper(owner, s, asset); setPaper(s); }
  }, [stats?.at, owner]);

  useEffect(() => {
    let alive = true;
    const load = () => phx.market().then(m => {
      if (alive) { setTakerFee(m.takerFee); setLotSize(m.lotSize); }
    }).catch(() => {});
    load();
    const t = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(t); };
  }, [phx]);

  // Paper liquidations and TP/SL follow the live mark, like Phoenix's keepers would.
  useEffect(() => {
    if (!owner || !PAPER_PERPS || !mark || f.status !== 'live') return;
    const previous = loadPaper(owner, asset);
    let a = previous;
    const l = liquidate(a, mark);
    if (l !== a) { a = l; toast({ tone: 'error', title: 'Paper position liquidated', body: asset + ' crossed your liquidation price at ' + usd(mark) + '.' }); }
    const book = feed.freshBook();
    if (book && takerFee !== null) {
      const r = runTriggers(a, mark, book, takerFee);
      for (const h of r.hits) {
        const p = r.account.positions.find((x) => x.id === h.id)!;
        toast({ tone: 'success', title: (h.reason === 'tp' ? 'Take profit' : 'Stop loss') + ' hit', body: 'Closed ' + p.side + ' at ' + usd(p.exit!) + ' · ' + (p.pnl! >= 0 ? '+' : '−') + usd(Math.abs(p.pnl!)) + (p.hedge ? '. Your hedge is still in the Hedge tokens tab.' : '.') });
      }
      a = r.account;
    }
    if (a !== previous) { savePaper(owner, a, asset); setPaper(a); }
    localStorage.setItem(seenKey, String(Date.now()));
  }, [mark, owner, takerFee, f.status, seenKey]);

  // Catch up on what happened while the app was closed: replay candles since we last watched.
  useEffect(() => {
    if (!owner || !PAPER_PERPS || takerFee === null) return;
    const a = loadPaper(owner, asset);
    if (!openPositions(a).length) return;
    const since = seenAtStart.current || Math.min(...openPositions(a).map((p) => p.openedAt));
    const gap = Date.now() - since;
    if (gap < 90_000) return;
    const tf: Timeframe = gap <= 4.5 * 3600e3 ? '1m' : gap <= 24 * 3600e3 ? '5m' : gap <= 12 * 86400e3 ? '1h' : '1d';
    let active = true;
    fetchCandles(asset, tf, 300).then((cs) => {
      if (!active) return;
      const r = catchUp(loadPaper(owner, asset), cs, since, takerFee, TF_MS[tf]);
      if (!r.events.length) return;
      savePaper(owner, r.account, asset); setPaper(r.account);
      for (const e of r.events) toast({ tone: e.reason === 'tp' ? 'success' : 'error', title: (e.reason === 'liquidation' ? 'Liquidated' : e.reason === 'tp' ? 'Take profit hit' : 'Stop loss hit') + ' while you were away', body: asset + ' reached ' + usd(e.price) + ' at ' + new Date(e.at).toLocaleString('en-GB', { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' }) + '.' }, 15_000);
    }).catch(() => {});
    return () => { active = false; };
  }, [owner, takerFee]);

  // Banner when live prices drop for more than a few seconds.
  useEffect(() => {
    if (f.status === 'live' || f.status === 'connecting') { setFeedDown(false); return; }
    const t = setTimeout(() => setFeedDown(true), 5000); return () => clearTimeout(t);
  }, [f.status]);

  const done = (title: string, sig: string | null, child?: number, market?: string, outcome?: string) => {
    if (owner && child !== undefined && market && outcome) saveLink(owner, child, market, outcome as 'yes' | 'no');
    toast({ tone: 'success', title, href: sig ? EXPLORER(sig) : undefined });
    if (PAPER_PERPS && owner && !sig) { setPaper(loadPaper(owner, asset)); return; }
    refreshAccount(); refreshMarkets();
  };
  const fail = (msg: string) => isRejection({ message: msg })
    ? toast({ tone: 'info', title: 'Cancelled', body: 'Nothing was sent. You rejected the request in your wallet.' })
    : toast({ tone: 'error', title: 'Action failed', body: /\b429\b|rate.?limit|too many requests/i.test(msg) ? 'The Solana devnet RPC is busy right now. Nothing was lost; try again in a few seconds.' : msg || 'Unknown error' });

  async function getTestUsdc(requestUsdc = false) {
    if (!owner || faucetBusy) return;
    setFaucetBusy(true);
    try {
      const needSol = (sol ?? 0) < 0.02;
      const r = await getTestFunds(owner, { usdc: requestUsdc || (usdc ?? 0) < 50, sol: needSol });
      const got = [r.usdc ? usd(r.usdc, 0) + ' test USDC' : '', r.sol ? r.sol + ' devnet SOL' : ''].filter(Boolean).join(' + ');
      const solFallback = needSol && (sol ?? 0) < 0.006 && !r.sol && r.problems.length > 0;
      if (got || r.problems.length) toast({
        tone: got ? 'success' : 'error', title: got ? 'Sent ' + got : 'Could not get test funds',
        body: solFallback ? (!r.usdc && r.problems[0]?.startsWith('pm-AMM') ? r.problems[0] + ' ' : '') +
          'Automatic funding for fees is unavailable. You can get devnet SOL from the Solana faucet or turn cover Off to paper-trade.'
          : r.problems.join(' ') || 'Balances update in a few seconds.',
        href: solFallback ? SOL_FAUCET_URL : r.sigs[0] ? EXPLORER(r.sigs[0]) : undefined,
        hrefLabel: solFallback ? 'Open Solana faucet' : undefined,
      });
      else toast({ tone: 'info', title: 'No test funds sent', body: 'Check your wallet balance or try a smaller hedge.' });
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
        : await sendIxs(conn, kind === 'deposit' ? await (await trading()).buildDeposit(conn.account.address, n) : await (await trading()).buildWithdraw(conn.account.address, n), 400_000);
      done(kind === 'activate' ? 'Phoenix account activated' : (kind === 'deposit' ? 'Deposited ' : 'Withdrew ') + usd(n), sig);
    } catch (e) { fail((e as Error).message); } finally { setBusy(false); }
  }

  const lowUsdc = usdc !== null && usdc < 10;
  const lowSol = sol !== null && sol < 0.006;
  const needsSetup = PAPER_PERPS && conn && (lowUsdc || lowSol);
  const margin = PAPER_PERPS ? paper?.balance ?? 0 : trader?.collateral ?? 0;
  const openCount = PAPER_PERPS ? (paper ? openPositions(paper).length : 0) : trader?.children.filter((c) => c.size !== 0).length ?? 0;
  const holdings = holdingsOf(markets, balances);
  const tokenCount = holdings.length;
  const chance = plan?.market ? payChance(plan.market, plan.perp.side, plan.perp.avgPrice) : null;
  const overlays = plan?.perp.size ? { entry: plan.perp.avgPrice, liquidation: plan.perp.liquidation, strike: plan.hedge?.strike, paysBelow: plan.perp.side === 'long', strikeNote: chance !== null ? Math.round(chance * 100) + '% chance' : undefined } : {};
  const equity = paper && mark ? paper.balance + openPositions(paper).reduce((a, p) => a + p.margin + equityPnl(p, mark), 0) : null;

  return (
    <div hidden={!active}><div className="shell">
      <a className="skip" href={"#ticket-" + asset}>Skip to order ticket</a>
      <Header asset={asset} onAsset={onAsset} conn={conn} onConnect={onConnect} onDisconnect={onDisconnect} balance={usdc}
        onFaucet={() => getTestUsdc(true)} faucetBusy={faucetBusy} />
      {PAPER_PERPS && notice && (
        <div className="banner" role="note">
          <Icon name="info" size={16} />
          <span><strong>Paper perps, on-chain hedges.</strong> Hedges use free test USDC on Solana devnet. No real funds.</span>
          <button className="ui-iconbtn" aria-label="Dismiss" onClick={onDismissNotice}><Icon name="x" size={14} /></button>
        </div>
      )}
      {feedDown && (
        <div className="banner is-warn" role="alert">
          <Icon name="alert" size={16} />
          <span><strong>Live Phoenix prices interrupted.</strong> Reconnecting… Quotes fall back to the last REST snapshot; liquidations and TP/SL catch up once prices return.</span>
        </div>
      )}
      <main className="main" ref={mainRef}>
        <div className="col-main">
          <section className="card chart-card" aria-label="Chart">
            <div className="card-head">
              <div className="tabs" role="tablist">
                <button role="tab" aria-selected={chartTab === 'price'} onClick={() => setChartTab('price')}>Price</button>
                <button role="tab" aria-selected={chartTab === 'payoff'} onClick={() => setChartTab('payoff')}>Payoff at expiry</button>
                <button role="tab" className="tab-only-narrow" aria-selected={chartTab === 'book'} onClick={() => setChartTab('book')}>Order book</button>
              </div>
            </div>
            <div className="chart-split">
              <div className="chart-view" data-tab={chartTab}>
                {chartTab === 'price'
                  ? <PriceChart symbol={asset} candles={f.candles} timeframe={f.timeframe} onTimeframe={(tf) => feed.setTimeframe(tf)} last={mark} overlays={overlays} />
                  : chartTab === 'book' ? <OrderBook />
                  : plan?.hedge ? <PayoffChart plan={plan} /> : <div className="chart-empty">{plan ? 'Turn protection on and pick a market to compare outcomes with and without it.' : 'Set up a trade in the ticket to see its payoff.'}</div>}
              </div>
              {chartTab !== 'book' && <div className="ob-side"><OrderBook /></div>}
            </div>
          </section>

          {desktop && <section className="quote-panel" aria-label="Order preview"><TradePreview plan={plan} stale={stale} /></section>}

          {needsSetup && (
            <section className="card test-funds" aria-label="Test funds">
              <p className="fine">
                {lowUsdc && lowSol ? 'Hedges need test USDC (mUSDC) and devnet SOL. ' : lowUsdc ? 'Hedges use free test USDC (mUSDC). ' : 'Hedges need devnet SOL for fees. '}
                {lowSol && <a href={SOL_FAUCET_URL} target="_blank" rel="noreferrer">SOL faucet</a>}
              </p>
              <button className="btn btn-sm btn-primary acct-faucet" onClick={() => getTestUsdc()} disabled={faucetBusy}>
                {faucetBusy ? <Spinner /> : <Icon name="drop" size={14} />} {faucetBusy ? 'Requesting…' : 'Get free test funds'}
              </button>
            </section>
          )}

          <section className="card pos-card" aria-label="Your positions">
            <div className="card-head">
              <div className="tabs" role="tablist">
                <button role="tab" aria-selected={posTab === 'open'} onClick={() => setPosTab('open')}>Positions{openCount ? <span className="count">{openCount}</span> : null}</button>
                {PAPER_PERPS && <button role="tab" aria-selected={posTab === 'history'} onClick={() => setPosTab('history')}>History</button>}
                {PAPER_PERPS && <button role="tab" aria-selected={posTab === 'funding'} onClick={() => setPosTab('funding')}>Funding</button>}
                <button role="tab" aria-selected={posTab === 'tokens'} onClick={() => setPosTab('tokens')}>Hedge tokens{tokenCount ? <span className="count">{tokenCount}</span> : null}</button>
              </div>
              {conn && PAPER_PERPS && equity !== null && <span className="hb-caption">{asset} paper equity <b className="num">{usd(equity)}</b></span>}
            </div>
            <div className="pos-body">
              {conn && posTab === 'open' && holdings.length > 0 && <div className="pos-hedges">
                <strong>Hedge balances</strong>
                {holdings.slice(0, 3).map(h => <button key={h.market.address + h.outcome}
                  type="button" className="hedge-balance" title={h.market.name} onClick={() => setPosTab('tokens')}>
                  <span>{h.market.name}</span> <b>{(h.amount / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 })} {h.outcome.toUpperCase()}</b>
                </button>)}{holdings.length > 3 && <button className="guide-link" onClick={() => setPosTab('tokens')}>+{holdings.length - 3} more</button>}
              </div>}
              {!conn ? (
                <div className="empty">
                  <strong>{restoring ? 'Restoring your wallet…' : 'Connect a wallet to see your positions'}</strong>
                  {!restoring && <button className="btn btn-primary" onClick={onConnect}><Icon name="wallet" size={16} /> Connect wallet</button>}
                </div>
              ) : posTab === 'open' ? (
                PAPER_PERPS ? (paper && <PaperOpen conn={conn} account={paper} markets={markets} balances={balances} mark={mark} takerFee={takerFee} fundingPerHour={stats?.fundingPerHour ?? null} onDone={done} onError={fail} />)
                  : <PhoenixOpen conn={conn} children={trader?.children ?? []} markets={markets} balances={balances} mark={mark} onDone={done} onError={fail} />
              ) : posTab === 'history' && paper ? <PaperHistory account={paper} />
                : posTab === 'funding' && paper ? <FundingHistory account={paper} />
                : <Holdings conn={conn} markets={markets} balances={balances} paper={paper} onDone={done} onError={fail} />}
            </div>
          </section>
          {conn && !PAPER_PERPS && trader && (
            <section className="card acct-card" id={"trading-account-" + asset} aria-label="Account">
              <div className="stat"><span>Phoenix margin</span><b className="num">{trader.registered ? usd(trader.collateral) : 'Not activated'}</b></div>
              {!trader.registered
                ? <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => account('activate')}>Activate Phoenix account</button>
                : <div className="acct-move">
                    <div className="money is-sm"><span aria-hidden="true">$</span><input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="USDC amount" /></div>
                    <button className="btn btn-sm" disabled={busy} onClick={() => account('deposit')}>Deposit</button>
                    <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => account('withdraw')}>Withdraw</button>
                  </div>}
            </section>
          )}
        </div>

        <aside className="col-side" id={"ticket-" + asset}>
          <Trade active={active} lotSize={lotSize} markets={markets} conn={conn} paper={paper} margin={margin} usdc={usdc} sol={sol} onDone={done} onError={fail} onConnect={onConnect}
            onFaucet={getTestUsdc} faucetBusy={faucetBusy} onPlan={setPlan} inlinePreview={!desktop} />
        </aside>
      </main>
      <Footer rpcOk={rpcOk} onGuide={onGuide} theme={theme} toggleTheme={toggleTheme} />
    </div></div>
  );
}
