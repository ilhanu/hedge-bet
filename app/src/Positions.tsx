import { useState } from 'react';
import { DS } from './ds';
import { usd, fmt, hhmm, signedFmt } from './format';
import { walkBook } from './lib/hedge.ts';
import type { Market } from './lib/plan.ts';
import type { Child } from './lib/phoenix.ts';
import { phx, pm, sendIxs } from './chain';
import type { Connected } from './wallet';

const { Button, Badge } = DS;
const SLIPPAGE_BPS = 100;

export type Links = Record<string, { market: string; outcome: 'yes' | 'no' }>;
export const loadLinks = (owner: string): Links => JSON.parse(localStorage.getItem('hb.links.' + owner) || '{}');
export const saveLink = (owner: string, child: number, market: string, outcome: 'yes' | 'no') =>
  localStorage.setItem('hb.links.' + owner, JSON.stringify({ ...loadLinks(owner), [child]: { market, outcome } }));

type Holding = { market: Market; outcome: 'yes' | 'no'; amount: number };

function status(m: Market, now: number) {
  if (m.resolved) return m.winningSide === 1 ? 'yes-won' : 'no-won';
  return m.endTs > now ? 'trading' : 'awaiting';
}

export function Positions({ conn, children, markets, balances, mid, onDone, onError }: {
  conn: Connected; children: Child[]; markets: Market[]; balances: Record<string, { yes: number; no: number }>; mid: number;
  onDone: (msg: string, sig: string) => void; onError: (msg: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const owner = conn.account.address;
  const links = loadLinks(owner);
  const now = Date.now() / 1000;
  const open = children.filter((c) => c.size !== 0);
  const holdings: Holding[] = markets.flatMap((m) => (['yes', 'no'] as const).map((o) => ({ market: m, outcome: o, amount: balances[m.address]?.[o] ?? 0 }))).filter((h) => h.amount > 0);

  async function run(key: string, fn: () => Promise<[string, string]>) {
    setBusy(key);
    try { const [msg, sig] = await fn(); onDone(msg, sig); } catch (e) { onError((e as Error).message); } finally { setBusy(null); }
  }

  const closePosition = (c: Child) => run('c' + c.index, async () => {
    const side = c.size > 0 ? 'long' : 'short';
    const size = Math.abs(c.size);
    const mk = await phx.market();
    const exit = walkBook(await phx.book(), side === 'long' ? 'short' : 'long', size, mk.takerFee, SLIPPAGE_BPS);
    if (!exit) throw new Error('Not enough Phoenix liquidity to close right now.');
    const ixs = await phx.buildClose({ owner, child: c.index, positionSide: side, size, priceLimit: exit.priceLimit });
    const link = links[c.index];
    const m = link && markets.find((x) => x.address === link.market);
    const held = m ? balances[m.address]?.[link.outcome] ?? 0 : 0;
    let sold = false;
    if (m && held > 0 && status(m, now) === 'trading') {
      const out = pm.quoteSell(m, link.outcome, held);
      ixs.push(...(await pm.buildSwap(owner, m, link.outcome === 'yes' ? 'yesToUsdc' : 'noToUsdc', held, pm.minOut(out, SLIPPAGE_BPS))));
      sold = true;
    }
    const sig = await sendIxs(conn, ixs, 1_200_000);
    return ['Closed ' + side + ' ' + fmt(size) + ' SOL' + (sold ? ' and sold the hedge' : ''), sig];
  });

  const sell = (h: Holding) => run('s' + h.market.address + h.outcome, async () => {
    const out = pm.quoteSell(h.market, h.outcome, h.amount);
    const sig = await sendIxs(conn, await pm.buildSwap(owner, h.market, h.outcome === 'yes' ? 'yesToUsdc' : 'noToUsdc', h.amount, pm.minOut(out, SLIPPAGE_BPS)), 1_000_000);
    return ['Sold hedge for about ' + usd(out / 1e6), sig];
  });

  const claim = (h: Holding) => run('w' + h.market.address, async () => {
    const sig = await sendIxs(conn, await pm.buildClaim(owner, h.market, h.amount), 400_000);
    return ['Claimed ' + usd(h.amount / 1e6), sig];
  });

  if (!open.length && !holdings.length) return null;
  return (
    <section className="app-col">
      <h2 className="app-h2">Your positions</h2>
      {open.map((c) => {
        const side = c.size > 0 ? 'long' : 'short';
        const pnl = (mid - c.entry) * c.size;
        const link = links[c.index];
        const m = link && markets.find((x) => x.address === link.market);
        return (
          <div className="app-card" key={c.index}>
            <div className="app-row app-between app-wrap">
              <strong>{side.toUpperCase()} {fmt(Math.abs(c.size))} SOL</strong>
              <Badge tone={(pnl >= 0 ? 'hedge' : 'danger') as any}>{signedFmt(pnl)} USDC</Badge>
            </div>
            <div className="hb-caption">Entry {usd(c.entry)} · mark {usd(mid)} · margin {usd(c.collateral)} · Phoenix subaccount #{c.index}</div>
            {m && <div className="hb-caption">Hedge: {(balances[m.address]?.[link.outcome] ?? 0) / 1e6} {link.outcome.toUpperCase()} on SOL below {usd(m.strike)} at {hhmm(m.endTs * 1000)} UTC</div>}
            <Button variant="secondary" disabled={!!busy} onClick={() => closePosition(c)}>{busy === 'c' + c.index ? 'Closing…' : m && status(m, now) === 'trading' ? 'Close perp + sell hedge' : 'Close perp'}</Button>
          </div>
        );
      })}
      {holdings.map((h) => {
        const st = status(h.market, now);
        const won = (st === 'yes-won' && h.outcome === 'yes') || (st === 'no-won' && h.outcome === 'no');
        return (
          <div className="app-card" key={h.market.address + h.outcome}>
            <div className="app-row app-between app-wrap">
              <strong>{fmt(h.amount / 1e6)} {h.outcome.toUpperCase()} · SOL below {usd(h.market.strike)}</strong>
              <Badge tone={(st === 'trading' ? 'neutral' : won ? 'hedge' : 'neutral') as any}>{st === 'trading' ? 'trading' : st === 'awaiting' ? 'awaiting resolution' : won ? 'won' : 'expired worthless'}</Badge>
            </div>
            <div className="hb-caption">Expiry {new Date(h.market.endTs * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC</div>
            {st === 'trading' && <Button variant="quiet" disabled={!!busy} onClick={() => sell(h)}>Sell (≈ {usd(pm.quoteSell(h.market, h.outcome, h.amount) / 1e6)})</Button>}
            {won && <Button variant="primary" disabled={!!busy} onClick={() => claim(h)}>Claim {usd(h.amount / 1e6)}</Button>}
          </div>
        );
      })}
    </section>
  );
}
