// Mainnet Phoenix positions (one isolated subaccount per hedged perp) and pm-AMM hedge tokens held in
// the wallet (sell before expiry, claim after resolution).
import { useState } from 'react';
import { usd, signedUsd, price, dateTime } from './format';
import { walkBook } from './lib/hedge.ts';
import type { Market } from './lib/plan.ts';
import type { Child } from './lib/phoenix.ts';
import { hedgeBasis } from './lib/hedge-basis.ts';
import type { PaperAccount } from './lib/paper.ts';
import { phx, trading, pm, sendIxs, SWAP_CU } from './chain';
import { Empty } from './PaperPositions';
import { Spinner } from './ui';
import type { Connected } from './wallet';

const SLIPPAGE_BPS = 100;
type Balances = Record<string, { yes: number; no: number }>;

export type Links = Record<string, { market: string; outcome: 'yes' | 'no' }>;
export const loadLinks = (owner: string): Links => JSON.parse(localStorage.getItem('hb.links.' + owner) || '{}');
export const saveLink = (owner: string, child: number, market: string, outcome: 'yes' | 'no') =>
  localStorage.setItem('hb.links.' + owner, JSON.stringify({ ...loadLinks(owner), [child]: { market, outcome } }));

type Holding = { market: Market; outcome: 'yes' | 'no'; amount: number };
function status(m: Market, now: number) {
  if (m.resolved) return m.winningSide === 1 ? 'yes-won' : 'no-won';
  return m.endTs > now ? 'trading' : 'awaiting';
}
export const holdingsOf = (markets: Market[], balances: Balances): Holding[] =>
  markets.flatMap((m) => (['yes', 'no'] as const).map((o) => ({ market: m, outcome: o, amount: balances[m.address]?.[o] ?? 0 }))).filter((h) => h.amount > 0);

function useRunner(onDone: (msg: string, sig: string) => void, onError: (msg: string) => void) {
  const [busy, setBusy] = useState<string | null>(null);
  async function run(key: string, fn: () => Promise<[string, string]>) {
    setBusy(key);
    try { const [msg, sig] = await fn(); onDone(msg, sig); } catch (e) { onError((e as Error).message); } finally { setBusy(null); }
  }
  return { busy, run };
}

export function PhoenixOpen({ conn, children, markets, balances, mark, onDone, onError }: {
  conn: Connected; children: Child[]; markets: Market[]; balances: Balances; mark: number;
  onDone: (msg: string, sig: string) => void; onError: (msg: string) => void;
}) {
  const { busy, run } = useRunner(onDone, onError);
  const owner = conn.account.address;
  const links = loadLinks(owner);
  const now = Date.now() / 1000;
  const open = children.filter((c) => c.size !== 0);

  const closePosition = (c: Child, sellHedge = false) => run('c' + c.index, async () => {
    const side = c.size > 0 ? 'long' : 'short';
    const size = Math.abs(c.size);
    const mk = await phx.market();
    const exit = walkBook(await phx.book(), side === 'long' ? 'short' : 'long', size, mk.takerFee, SLIPPAGE_BPS);
    if (!exit) throw new Error('Not enough Phoenix liquidity to close right now.');
    const ixs = await (await trading()).buildClose({ owner, child: c.index, positionSide: side, size, priceLimit: exit.priceLimit });
    const link = links[c.index];
    const m = link && markets.find((x) => x.address === link.market);
    const held = m ? balances[m.address]?.[link.outcome] ?? 0 : 0;
    if (sellHedge) {
      if (!m || held <= 0 || status(m, Date.now() / 1000) !== 'trading') throw new Error('The hedge cannot be sold right now. Use Close perp to keep it.');
      const out = pm.quoteSell(m, link.outcome, held);
      if (out <= 0) throw new Error('The hedge has no executable sell quote. Use Close perp to keep it.');
      ixs.push(...(await pm.buildSwap(owner, m, link.outcome === 'yes' ? 'yesToUsdc' : 'noToUsdc', held, pm.minOut(out, SLIPPAGE_BPS))));
    }
    const sig = await sendIxs(conn, ixs, 1_200_000);
    return ['Closed ' + side + ' ' + usd(size * (mark || c.entry)) + (sellHedge ? ' and sold the hedge' : ''), sig];
  });

  if (!open.length) return <Empty title="No open positions" body="Open a trade from the ticket. It shows up here with live PnL." />;
  return (
    <div className="ptable is-phx" role="table" aria-label="Open positions">
      <div className="prow phead" role="row"><span>Market</span><span>Size</span><span>Entry · Mark</span><span>Perp P&amp;L</span><span>Hedge</span><span>Actions</span></div>
      {open.map((c) => {
        const side = c.size > 0 ? 'long' : 'short';
        const pnl = (mark - c.entry) * c.size;
        const link = links[c.index];
        const m = link && markets.find((x) => x.address === link.market);
        const held = m ? (balances[m.address]?.[link.outcome] ?? 0) / 1e6 : 0;
        return (
          <div className="prow" role="row" key={c.index}>
            <span data-label="Market"><span className={'side-tag is-' + side}>{side === 'long' ? 'Long' : 'Short'}</span> SOL-PERP <small>#{c.index}</small></span>
            <span data-label="Size">{usd(Math.abs(c.size) * (mark || c.entry))}<small>margin {usd(c.collateral)}</small></span>
            <span data-label="Entry · Mark">{price(c.entry)}<small>{price(mark)}</small></span>
            <span data-label="Perp P&L" className={pnl >= 0 ? 'is-up' : 'is-down'}>{mark ? signedUsd(pnl) : "—"}<small>{!mark ? "Waiting for mark" : pnl > 0 ? "Profit" : pnl < 0 ? "Loss" : "Flat"}</small></span>
            <span data-label="Hedge">{m ? <>{usd(held)} payout<small>{m.name}</small></> : <span className="hb-caption">None</span>}</span>
            <span className="position-actions close-actions">
              <button className="btn btn-sm" disabled={!!busy} onClick={() => closePosition(c)}>{busy === 'c' + c.index ? <><Spinner /> Closing</> : 'Close perp'}</button>
              {m && held > 0 && status(m, now) === 'trading' && <button className="btn btn-sm btn-ghost" disabled={!!busy} onClick={() => closePosition(c, true)}>Close + sell hedge</button>}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function Holdings({ conn, markets, balances, paper, onDone, onError }: {
  conn: Connected; markets: Market[]; balances: Balances; paper: PaperAccount | null; onDone: (msg: string, sig: string) => void; onError: (msg: string) => void;
}) {
  const { busy, run } = useRunner(onDone, onError);
  const owner = conn.account.address;
  const now = Date.now() / 1000;
  const holdings = holdingsOf(markets, balances);

  const sell = (h: Holding) => run('s' + h.market.address + h.outcome, async () => {
    const out = pm.quoteSell(h.market, h.outcome, h.amount);
    const sig = await sendIxs(conn, await pm.buildSwap(owner, h.market, h.outcome === 'yes' ? 'yesToUsdc' : 'noToUsdc', h.amount, pm.minOut(out, SLIPPAGE_BPS)), SWAP_CU);
    return ['Sold hedge for about ' + usd(out / 1e6), sig];
  });
  const claim = (h: Holding) => run('w' + h.market.address, async () => {
    const sig = await sendIxs(conn, await pm.buildClaim(owner, h.market, h.amount), 400_000);
    return ['Claimed ' + usd(h.amount / 1e6), sig];
  });

  if (!holdings.length) return <Empty title="No hedge tokens" body="Outcome tokens you hold on pm-AMM appear here: sell them before expiry or claim winners after resolution." />;
  return (
    <div className="ptable is-hold" role="table" aria-label="Hedge tokens">
      <div className="prow phead" role="row"><span>Market</span><span>Payout if it wins</span><span>Est. hedge P&amp;L</span><span>Status</span><span>Actions</span></div>
      {holdings.map((h) => {
        const st = status(h.market, now);
        const won = (st === 'yes-won' && h.outcome === 'yes') || (st === 'no-won' && h.outcome === 'no');
        const sellQuote = st === 'trading' ? pm.quoteSell(h.market, h.outcome, h.amount) / 1e6 : null;
        const value = st === 'awaiting' ? null : st === 'trading' ? (sellQuote && sellQuote > 0 ? sellQuote : null) : won ? h.amount / 1e6 : 0;
        const basis = hedgeBasis(paper, h.market.address, h.outcome, h.amount / 1e6);
        const pnl = value !== null && basis !== null ? value - basis : null;
        return (
          <div className="prow" role="row" key={h.market.address + h.outcome}>
            <span data-label="Market"><b className="out-tag">{h.outcome.toUpperCase()}</b> {h.market.name}</span>
            <span data-label="Payout if it wins">{usd(h.amount / 1e6)}</span>
            <span data-label="Est. hedge P&L" className={pnl === null || !pnl ? undefined : pnl > 0 ? 'pnl-gain' : 'pnl-loss'}
              title="Estimated net sell quote or resolved payout minus the recorded hedge premium. Excludes SOL network fees.">
              {pnl !== null ? signedUsd(pnl) : '—'}<small>{basis === null ? 'Cost basis unknown' : value === null ? 'No current value' : 'Cost ' + usd(basis)}</small>
            </span>
            <span data-label="Status">{st === 'trading' ? 'Trading until ' + dateTime(h.market.endTs) : st === 'awaiting' ? 'Awaiting resolution' : won ? 'Won · claimable' : 'Expired, no payout'}</span>
            <span className="position-actions">
              {sellQuote !== null && sellQuote > 0 && <button className="btn btn-sm" disabled={!!busy} onClick={() => sell(h)}>{busy === 's' + h.market.address + h.outcome ? <Spinner /> : null} Sell ≈ {usd(sellQuote)}</button>}
              {won && <button className="btn btn-sm btn-primary" disabled={!!busy} onClick={() => claim(h)}>{busy === 'w' + h.market.address ? <Spinner /> : null} Claim {usd(h.amount / 1e6)}</button>}
            </span>
          </div>
        );
      })}
    </div>
  );
}
