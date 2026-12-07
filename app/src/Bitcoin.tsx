import { useEffect, useState, useSyncExternalStore } from 'react';
import { loadBitcoinMarkets } from './chain';
import { CLUSTER, FAUCET_URL, PM_AMM_URL, EXPLORER_ADDR } from './config';
import { dateTime, price, usdCompact } from './format';
import { createFeed } from './lib/feed';
import type { Market } from './lib/discover';
import { PriceChart } from './PriceChart';
import { StatusDot } from './ui';

const blank = {};

export function Bitcoin() {
  const [feed] = useState(() => createFeed({ symbol: 'BTC' }));
  const f = useSyncExternalStore(feed.subscribe, feed.get);
  const [markets, setMarkets] = useState<Market[] | null>(null);
  const [problem, setProblem] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => { feed.start(); return () => feed.close(); }, [feed]);
  useEffect(() => {
    let alive = true;
    const load = () => loadBitcoinMarkets().then(rows => {
      if (!alive) return;
      setMarkets(rows);
      setProblem(false);
    }).catch(() => { if (alive) setProblem(true); });
    load();
    const t = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(t); };
  }, [retry]);
  const active = markets?.filter(m => m.terms && !m.resolved && m.endTs > Date.now() / 1000 && m.poolUsd > 0)
    .sort((a, b) => b.poolUsd - a.poolUsd).slice(0, 12) ?? [];
  const venue = CLUSTER === 'devnet' ? FAUCET_URL + '/markets' : PM_AMM_URL;
  return <section className="btc-panel" aria-label="Bitcoin markets">
    <div className="card">
      <div className="btc-head"><h2><img src="/btc.svg" alt="" width="24" height="24" /> BTC/USD</h2><StatusDot status={f.status} /></div>
      <PriceChart symbol="BTC" candles={f.candles} timeframe={f.timeframe} onTimeframe={tf => feed.setTimeframe(tf)} last={f.mark || f.mid} overlays={blank} />
    </div>
    <div className="card">
      <div className="btc-head"><h2>BTC prediction markets</h2><a href={venue} target="_blank" rel="noreferrer">Browse pm-AMM ↗</a></div>
      <p className="hb-caption">BTC is a market browser here. Hedge Bet order entry is SOL only.</p>
      {problem && <p role="status">BTC markets couldn’t refresh. <button className="btn btn-sm" onClick={() => setRetry(i => i + 1)}>Retry</button></p>}
      {!problem && !markets && <p role="status">Loading BTC markets…</p>}
      {!problem && markets && !active.length && <p>No funded BTC strike markets are open on {CLUSTER} right now.</p>}
      <div className="btc-markets">{active.map(m => <a className="btc-market" key={m.address} href={EXPLORER_ADDR(m.address)} target="_blank" rel="noreferrer">
        <b>{m.name}</b><span>{dateTime(m.endTs)} · {usdCompact(m.poolUsd)} pool · View account ↗</span>
      </a>)}</div>
    </div>
  </section>;
}
