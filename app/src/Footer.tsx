import { useEffect, useState } from 'react';
import { Icon, StatusDot } from './ui';
import { useFeed } from './market';
import { BUILD, CLUSTER, FAUCET_URL, PHOENIX_URL, PM_AMM_URL, SOL_FAUCET_URL } from './config';

type Theme = 'night' | 'day';
function useTheme(): [Theme, () => void] {
  const initial = (): Theme => (document.documentElement.dataset.theme as Theme) || (matchMedia('(prefers-color-scheme: light)').matches ? 'day' : 'night');
  const [t, setT] = useState<Theme>(initial);
  useEffect(() => { document.documentElement.dataset.theme = t; }, [t]);
  return [t, () => { const n = t === 'night' ? 'day' : 'night'; localStorage.setItem('hb.theme', n); setT(n); }];
}

export function Footer({ rpcOk }: { rpcOk: boolean | null }) {
  const f = useFeed();
  const [theme, toggle] = useTheme();
  return (
    <footer className="ftr">
      <div className="ftr-in">
        <div className="ftr-brand">
          <div className="brand"><img src="/favicon.svg" alt="" width={22} height={22} /><span>Hedge Bet</span></div>
          <p>Trade SOL perps with a built-in price hedge. Non-custodial: every action is a transaction you approve in your wallet.</p>
        </div>
        <nav className="ftr-col" aria-label="Venues">
          <h3>Venues</h3>
          <a href={PHOENIX_URL} target="_blank" rel="noreferrer">Phoenix perps <Icon name="external" size={11} /></a>
          <a href={PM_AMM_URL} target="_blank" rel="noreferrer">pm-AMM prediction markets <Icon name="external" size={11} /></a>
        </nav>
        {CLUSTER === 'devnet' && (
          <nav className="ftr-col" aria-label="Devnet tools">
            <h3>Devnet</h3>
            <a href={FAUCET_URL} target="_blank" rel="noreferrer">Test USDC faucet <Icon name="external" size={11} /></a>
            <a href={SOL_FAUCET_URL} target="_blank" rel="noreferrer">Devnet SOL for fees <Icon name="external" size={11} /></a>
          </nav>
        )}
        <div className="ftr-col">
          <h3>Status</h3>
          <span className="ftr-stat">Phoenix price feed <StatusDot status={f.status} /></span>
          <span className="ftr-stat">Solana {CLUSTER} RPC <StatusDot status={rpcOk === null ? 'connecting' : rpcOk ? 'live' : 'offline'} label={rpcOk === null ? 'Checking' : rpcOk ? 'OK' : 'Degraded'} /></span>
        </div>
      </div>
      <div className="ftr-bar">
        <span>© 2026 Hedge Bet · {CLUSTER === 'devnet' ? 'Devnet demo: perps are paper-traded, hedges use test USDC' : 'Not investment advice'} · build {BUILD}</span>
        <button className="ui-iconbtn ftr-theme" onClick={toggle} aria-label={'Switch to ' + (theme === 'night' ? 'light' : 'dark') + ' theme'}>
          <Icon name={theme === 'night' ? 'sun' : 'moon'} size={16} />
        </button>
      </div>
    </footer>
  );
}
