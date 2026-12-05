import { useCallback, useEffect, useState } from 'react';
import { DS } from './ds';
import { ApiError, call, setToken, type Intent, type Markets, type Position, type Quote } from './api';
import { useIntentFlow } from './intents';
import { IntentPanel } from './IntentPanel';
import { Trade } from './Trade';
import { Positions } from './Positions';
import { Activity } from './Activity';
import { DevPanel } from './DevPanel';
import { WalletSheet } from './WalletSheet';
import { createWallet, loadWallet, signText, type FixtureWallet } from './wallet';

const { WalletChip, Button, Notice } = DS;
const CLUSTER = 'fixture' as 'localnet'; // the chip prints the cluster name as given
type Tab = 'trade' | 'positions' | 'activity';
interface Session { token: string; owner: string; expiresAtMs: number }
const SESSION = 'hb.session.v1';

export function App() {
  const [tab, setTab] = useState<Tab>('trade');
  const [wallet, setWallet] = useState<FixtureWallet | null>(() => loadWallet());
  const [session, setSession] = useState<Session | null>(() => {
    try { const s = JSON.parse(localStorage.getItem(SESSION) ?? 'null'); return s && s.expiresAtMs > Date.now() ? s : null; } catch { return null; }
  });
  const [expired, setExpired] = useState(false);
  const [login, setLogin] = useState<{ challenge: string; message: string } | null>(null);
  const [markets, setMarkets] = useState<Markets | null>(null);
  const [skew, setSkew] = useState(0);
  const [tick, setTick] = useState(Date.now());
  const [positions, setPositions] = useState<Position[] | null>(null);
  const [activity, setActivity] = useState<Intent[] | null>(null);
  const [requote, setRequote] = useState(0);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme ?? 'night');

  const owner = session && wallet && session.owner === wallet.address ? session.owner : null;
  setToken(owner ? session!.token : null);
  const unauthorized = useCallback(() => { localStorage.removeItem(SESSION); setSession(null); setExpired(true); }, []);
  const flow = useIntentFlow(owner, wallet, unauthorized);
  const serverNow = tick + skew;

  useEffect(() => { const t = setInterval(() => setTick(Date.now()), 250); return () => clearInterval(t); }, []);
  // Other tabs: follow sign-in and sign-out.
  useEffect(() => {
    const on = (e: StorageEvent) => {
      if (e.key === SESSION) setSession(e.newValue ? JSON.parse(e.newValue) : null);
      if (e.key === 'hb.fixture-wallet.v1') setWallet(loadWallet());
    };
    window.addEventListener('storage', on);
    return () => window.removeEventListener('storage', on);
  }, []);

  const loadMarkets = useCallback(async () => {
    try { const m = await call<Markets>('GET', '/v1/markets'); setMarkets(m); setSkew(m.atMs - Date.now()); } catch { /* keep the last view; banner shows staleness */ }
  }, []);
  const loadMine = useCallback(async () => {
    if (!owner) { setPositions(null); setActivity(null); return; }
    try {
      const [p, a] = await Promise.all([call<{ positions: Position[] }>('GET', '/v1/positions'), call<{ intents: Intent[] }>('GET', '/v1/intents')]);
      setPositions(p.positions); setActivity(a.intents);
    } catch (e) { if (e instanceof ApiError && e.status === 401) unauthorized(); }
  }, [owner, unauthorized]);
  useEffect(() => { loadMarkets(); const t = setInterval(loadMarkets, 3000); return () => clearInterval(t); }, [loadMarkets]);
  useEffect(() => { loadMine(); const t = setInterval(loadMine, 2000); return () => clearInterval(t); }, [loadMine, flow.intent?.state]);

  async function connect() {
    const w = wallet ?? createWallet();
    setWallet(w);
    const ch = await call<{ challenge: string; message: string }>('POST', '/v1/auth/challenge', { wallet: w.address });
    setLogin(ch);
  }
  async function finishLogin() {
    if (!login || !wallet) return;
    const s = await call<{ token: string; expiresAtMs: number }>('POST', '/v1/auth/session', { challenge: login.challenge, signature: signText(wallet, login.message) });
    const next = { token: s.token, owner: wallet.address, expiresAtMs: s.expiresAtMs };
    localStorage.setItem(SESSION, JSON.stringify(next));
    setSession(next); setExpired(false); setLogin(null);
  }
  async function logout() {
    try { await call('POST', '/v1/auth/logout', {}); } catch { /* local sign-out regardless */ }
    localStorage.removeItem(SESSION); setSession(null);
  }
  const review = (q: Quote) => { void flow.begin(q); window.scrollTo({ top: 0, behavior: 'smooth' }); };
  const blocked = flow.responseLost || (flow.intent && !flow.intent.terminal) ? 'Finish or check the current intent first' : null;

  return (
    <div className="app">
      <header className="app-header">
        <div className="app-brand"><img src="/hedge-bet-mark.svg" alt="" width={32} height={32} /><strong>Hedge Bet</strong></div>
        <nav className="app-tabs" aria-label="Sections">
          {(['trade', 'positions', 'activity'] as Tab[]).map(t => (
            <button key={t} type="button" aria-current={tab === t ? 'page' : undefined} onClick={() => setTab(t)}>{t[0].toUpperCase() + t.slice(1)}</button>
          ))}
        </nav>
        <div className="app-row">
          <button type="button" className="app-theme" aria-label="Toggle theme" onClick={() => { const n = theme === 'day' ? 'night' : 'day'; document.documentElement.dataset.theme = n; localStorage.setItem('hb.theme', n); setTheme(n); }}>{theme === 'day' ? 'Night' : 'Day'}</button>
          {owner ? (
            <><WalletChip address={owner} cluster={CLUSTER} session="signed-in" /><Button size="sm" variant="quiet" onClick={logout}>Sign out</Button></>
          ) : wallet ? (
            <><WalletChip address={wallet.address} cluster={CLUSTER} session={expired ? 'expired' : 'signed-out'} /><Button size="sm" variant="primary" onClick={connect} data-testid="sign-in">Sign in</Button></>
          ) : (
            <WalletChip onConnect={connect} />
          )}
        </div>
      </header>
      <main className="app-main">
        <div className="hb-mode" role="note" aria-label="Paper perp plus fixture hedge">
          <div className="hb-mode-half hb-mode-paper"><span className="hb-eyebrow">Perp leg · Phoenix</span><strong>Paper</strong><span className="hb-caption">Fixture order book, simulated fill. No order is placed.</span></div>
          <div className="hb-mode-half hb-mode-fixture"><span className="hb-eyebrow">Hedge leg · pm-AMM</span><strong>Local fixture</strong><span className="hb-caption">A browser test key signs; the chain and receipts are simulated. No devnet, no funds.</span></div>
        </div>
        <p className="app-fixture" role="note">Each leg is reported separately. Paired atomic execution is not claimed in this mode.</p>
        {expired && !owner && <Notice tone="warn" title="Session expired" action={{ label: 'Sign in again', onClick: connect }}>Your pending and finalized activity is restored after you sign in.</Notice>}
        <IntentPanel flow={flow} wallet={wallet} onRequote={() => { setTab('trade'); setRequote(x => x + 1); }}
          onViewPosition={id => { flow.dismiss(); setHighlight(id); setTab('positions'); }} />
        {tab === 'trade' && <Trade markets={markets} serverNow={serverNow} signedIn={!!owner} onConnect={connect} onQuoteReview={review}
          busy={flow.busy} blocked={blocked} requoteSignal={requote} onUnauthorized={unauthorized} />}
        {tab === 'positions' && <Positions positions={positions} loading={!!owner} serverNow={serverNow} onReviewQuote={review} onRefresh={loadMine} blocked={blocked} highlight={highlight} />}
        {tab === 'activity' && <Activity intents={activity} />}
      </main>
      <DevPanel serverNow={serverNow} onChange={() => { loadMarkets(); loadMine(); }} />
      {login && wallet && (
        <WalletSheet title="Sign in to Hedge Bet" kind="message" address={wallet.address} message={login.message}
          onApprove={() => void finishLogin()} onReject={() => setLogin(null)} />
      )}
    </div>
  );
}
