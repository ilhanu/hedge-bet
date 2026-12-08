import { useCallback, useState } from 'react';
import { Avatar, Icon, Spinner, StatusDot, useCopy, useDismiss } from './ui';
import { countdown, pct, price, short, usd, usdCompact } from './format';
import { useDayStats, useFeed, useMarketStats, useNextFunding, useTickDirection } from './market';
import { EXPLORER_ADDR, PAPER_PERPS } from './config';
import type { Asset } from './lib/discover';
import type { Connected } from './wallet';

export function Header({ asset, onAsset, conn, onConnect, onDisconnect, balance, onFaucet, faucetBusy }: {
  asset: Asset; onAsset: (asset: Asset) => void; conn: Connected | null; onConnect: () => void; onDisconnect: () => void; balance: number | null;
  onFaucet: () => void; faucetBusy: boolean;
}) {
  const f = useFeed();
  const stats = useDayStats();
  const ms = useMarketStats();
  const nextFunding = useNextFunding();
  const last = f.mark || f.mid;
  const dir = useTickDirection(last);
  const ref24 = ms?.prevDayMark || stats?.open;
  const change = ref24 && last ? (last - ref24) / ref24 : null;
  const spread = f.book ? (f.book.asks[0]?.price ?? 0) - (f.book.bids[0]?.price ?? 0) : null;
  return (
    <header className="hdr">
      <div className="hdr-in">
        <a className="brand" href="/" aria-label="Hedge Bet home">
          <img src="/favicon.svg" alt="" width={26} height={26} />
          <span>Hedge Bet</span>
        </a>
        <nav className="asset-switch" aria-label="Market">
          {(['SOL', 'BTC'] as const).filter(pair => PAPER_PERPS || pair === 'SOL').map(pair => <button type="button" key={pair} aria-label={pair + '/USD'} aria-pressed={asset === pair} onClick={() => onAsset(pair)}>
            <img src={pair === 'SOL' ? '/sol.svg' : '/btc.svg'} alt="" width="17" height="17" /> {pair}
          </button>)}
        </nav>
        <div className="tick" aria-label={asset + '/USD market'}>
          <span className={'tick-px' + (dir ? ' flash-' + dir : '')} aria-live="off">{price(last)}</span>
          <span className="tick-stats">
            <span><small>24h</small><b className={change == null ? '' : change >= 0 ? 'is-up' : 'is-down'}>{change == null ? '—' : pct(change)}</b></span>
            <span className="hide-sm"><small>24h range</small><b>{stats ? price(stats.low) + ' – ' + price(stats.high) : '—'}</b></span>
            <span className="hide-sm" title="Phoenix mainnet funding, settled hourly. Positive: longs pay shorts."><small>Funding · {countdown(nextFunding)}</small><b>{ms ? pct(ms.fundingPerHour, 4) : '—'}</b></span>
            <span className="hide-md"><small>Open interest</small><b>{ms ? usdCompact(ms.openInterest * (last || ms.mark)) : '—'}</b></span>
            <span className="hide-md"><small>Spread</small><b>{spread == null ? '—' : usd(spread, 2)}</b></span>
            <span className="hide-sm"><small>Feed</small><StatusDot status={f.status} /></span>
          </span>
        </div>
        <div className="hdr-right">
          {conn ? <>
            <div className="wallet-balance">
              <span>{PAPER_PERPS ? 'Test USDC' : 'Wallet USDC'}</span>
              <b className="num" aria-label="Wallet balance">{balance === null ? '—' : usd(balance)}</b>
            </div>
            <AccountMenu conn={conn} onDisconnect={onDisconnect} onFaucet={onFaucet} faucetBusy={faucetBusy} />
          </> : (
            <button className="btn btn-primary" onClick={onConnect}><Icon name="wallet" size={16} /> Connect wallet</button>
          )}
        </div>
      </div>
    </header>
  );
}

function AccountMenu({ conn, onDisconnect, onFaucet, faucetBusy }: {
  conn: Connected; onDisconnect: () => void; onFaucet: () => void; faucetBusy: boolean;
}) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const ref = useDismiss<HTMLDivElement>(open, close);
  const [copied, copy] = useCopy();
  const addr = conn.account.address;
  return (
    <div className="acct" ref={ref}>
      <button className="acct-btn" aria-label={'Wallet ' + short(addr)} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Avatar seed={addr} />
        <span className="acct-addr">{short(addr)}</span>
        <Icon name="chevron" size={14} className={open ? 'rot' : ''} />
      </button>
      {open && (
        <div className="acct-menu" role="menu">
          <div className="acct-top">
            <Avatar seed={addr} size={36} />
            <div>
              <strong>{short(addr)}</strong>
              <span className="hb-caption"><img src={conn.wallet.icon} alt="" width={12} height={12} /> {conn.wallet.name}</span>
            </div>
          </div>
          {PAPER_PERPS && <button role="menuitem" disabled={faucetBusy} onClick={onFaucet}>{faucetBusy ? <Spinner /> : <Icon name="drop" />} {faucetBusy ? 'Requesting…' : 'Get free test funds'}</button>}
          <button role="menuitem" onClick={() => copy(addr)}><Icon name={copied ? 'check' : 'copy'} /> {copied ? 'Copied' : 'Copy address'}</button>
          <a role="menuitem" href={EXPLORER_ADDR(addr)} target="_blank" rel="noreferrer" onClick={close}><Icon name="external" /> View on Solscan</a>
          <button role="menuitem" className="is-danger" onClick={() => { close(); onDisconnect(); }}><Icon name="logout" /> Disconnect</button>
        </div>
      )}
    </div>
  );
}
