// Slim status bar, like trading terminals: live feed + RPC status, venue/devnet links, build, theme.
import { useEffect, useState } from 'react';
import { Icon, StatusDot } from './ui';
import { useFeed } from './market';
import { BUILD, CLUSTER } from './config';

export type Theme = 'night' | 'day';
export function useTheme(): [Theme, () => void] {
  const initial = (): Theme => (document.documentElement.dataset.theme as Theme) || (matchMedia('(prefers-color-scheme: light)').matches ? 'day' : 'night');
  const [t, setT] = useState<Theme>(initial);
  useEffect(() => { document.documentElement.dataset.theme = t; }, [t]);
  return [t, () => { const n = t === 'night' ? 'day' : 'night'; localStorage.setItem('hb.theme', n); setT(n); }];
}

export function Footer({ rpcOk, onGuide, theme, toggleTheme }: {
  rpcOk: boolean | null; onGuide: () => void; theme: Theme; toggleTheme: () => void;
}) {
  const f = useFeed();
  return (
    <footer className="sbar">
      <div className="sbar-in">
        <div className="sbar-status">
          <span title="Phoenix mainnet WebSocket: order book, mark price, candles"><StatusDot status={f.status} label={'Phoenix ' + (f.status === 'live' ? 'live' : f.status)} /></span>
          <span title={'Solana ' + CLUSTER + ' RPC'}><StatusDot status={rpcOk === null ? 'connecting' : rpcOk ? 'live' : 'offline'} label={'Solana ' + CLUSTER + (rpcOk === false ? ' degraded' : '')} /></span>
        </div>
        <nav className="sbar-links" aria-label="Links">
          <button className="btn btn-sm btn-ghost" onClick={onGuide}>What’s built</button>
        </nav>
        <div className="sbar-end">
          <span className="hide-sm">{CLUSTER === 'devnet' ? 'Devnet demo · no real funds' : 'Not investment advice'} · {BUILD}</span>
          <button className="ui-iconbtn" onClick={toggleTheme} aria-label={'Switch to ' + (theme === 'night' ? 'light' : 'dark') + ' theme'}><Icon name={theme === 'night' ? 'sun' : 'moon'} size={15} /></button>
        </div>
      </div>
    </footer>
  );
}
