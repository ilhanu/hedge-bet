// Paper perps (devnet). Closing sells the linked hedge first (a real devnet tx), then books the perp
// exit at the live Phoenix price.
import { useState } from 'react';
import { usd, signedUsd, price, until, pct, dateTime } from './format';
import { closePaper, effectiveLiquidation, equityPnl, nextFunding, open, type PaperAccount, type PaperPosition } from './lib/paper.ts';
import type { Market } from './lib/plan.ts';
import { loadPaper, phx, pm, savePaper, sendIxs, SWAP_CU } from './chain';
import { paysLabel } from './Trade';
import { Spinner } from './ui';
import type { Connected } from './wallet';

const SLIPPAGE_BPS = 100;
type Balances = Record<string, { yes: number; no: number }>;

export function PaperOpen({ conn, account, markets, balances, mark, fundingPerHour, onDone, onError }: {
  conn: Connected; account: PaperAccount; markets: Market[]; balances: Balances; mark: number; fundingPerHour: number | null;
  onDone: (msg: string, sig: string | null) => void; onError: (msg: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const owner = conn.account.address;
  const now = Date.now() / 1000;
  const live = open(account).slice().reverse();

  async function close(p: PaperPosition) {
    setBusy(p.id);
    try {
      let sig: string | null = null;
      const m = p.hedge && markets.find((x) => x.address === p.hedge!.market);
      // Read the hedge balance fresh for this one market: the shared balance map may be stale or unavailable.
      const held = m ? ((await pm.balances(owner, [m]).catch(() => balances))[m.address]?.[p.hedge!.outcome] ?? 0) : 0;
      if (m && held > 0 && !m.resolved && m.endTs - now > 60) {
        const out = pm.quoteSell(m, p.hedge!.outcome, held);
        sig = await sendIxs(conn, await pm.buildSwap(owner, m, p.hedge!.outcome === 'yes' ? 'yesToUsdc' : 'noToUsdc', held, pm.minOut(out, SLIPPAGE_BPS)), SWAP_CU);
      }
      const mk = await phx.market();
      const next = closePaper(loadPaper(owner), p.id, await phx.book(), mk.takerFee);
      if (!next) throw new Error('Not enough Phoenix liquidity to close right now.' + (sig ? ' The hedge was already sold.' : ''));
      savePaper(owner, next);
      const done = next.positions.find((x) => x.id === p.id)!;
      onDone('Closed ' + p.side + ' ' + usd(p.size * p.entry) + ' at ' + price(done.exit!) + ' · ' + signedUsd(done.pnl!) + (sig ? ', hedge sold' : ''), sig);
    } catch (e) { onError((e as Error).message); } finally { setBusy(null); }
  }

  if (!live.length) return <Empty title="No open positions" body="Open a trade from the ticket. It shows up here with live PnL." />;
  return (
    <div className="ptable" role="table" aria-label="Open positions">
      <div className="prow phead" role="row">
        <span role="columnheader">Market</span><span role="columnheader">Size</span><span role="columnheader">Entry · Mark</span>
        <span role="columnheader">Liq. price</span><span role="columnheader">PnL</span><span role="columnheader">Hedge</span><span role="columnheader" className="r">Action</span>
      </div>
      {live.map((p) => {
        const pnl = mark ? equityPnl(p, mark) : 0;
        const fundNext = fundingPerHour !== null && mark ? nextFunding(p, fundingPerHour, mark) : null;
        const m = p.hedge ? markets.find((x) => x.address === p.hedge!.market) : undefined;
        const held = m && p.hedge ? balances[m.address]?.[p.hedge.outcome] ?? 0 : 0;
        const value = m && held && !m.resolved && m.endTs > now ? pm.quoteSell(m, p.hedge!.outcome, held) / 1e6 : null;
        const strike = m?.terms?.strike;
        return (
          <div className="prow" role="row" key={p.id}>
            <span role="cell" data-label="Market"><span className={'side-tag is-' + p.side}>{p.side === 'long' ? 'Long' : 'Short'}</span> SOL-PERP <small>{Math.round((p.size * p.entry) / p.margin)}x</small></span>
            <span role="cell" data-label="Size">{usd(p.size * p.entry)}<small>margin {usd(p.margin)}</small></span>
            <span role="cell" data-label="Entry · Mark">{price(p.entry)}<small>{price(mark)}</small></span>
            <span role="cell" data-label="Liq. price" className="is-liq">{price(effectiveLiquidation(p))}</span>
            <span role="cell" data-label="PnL" className={pnl >= 0 ? 'is-up' : 'is-down'}>{signedUsd(pnl)}<small>{pct(pnl / p.margin, 1)}{p.funding ? ' · funding ' + signedUsd(-p.funding) : ''}{fundNext !== null ? ' · next ' + signedUsd(-fundNext, 3) : ''}</small></span>
            <span role="cell" data-label="Hedge">{p.hedge ? <>{usd(p.hedge.tokens)} if {strike ? paysLabel(p.side, strike) : p.hedge.outcome.toUpperCase()}<small>{m ? (m.resolved ? 'resolved' : until(m.endTs)) : ''}{value !== null ? ' · worth ' + usd(value) : ''}</small></> : <span className="hb-caption">None</span>}</span>
            <span role="cell" className="r">
              <button className="btn btn-sm" disabled={!!busy} onClick={() => close(p)}>{busy === p.id ? <><Spinner /> Closing</> : value !== null ? 'Close + sell hedge' : 'Close'}</button>
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function PaperHistory({ account }: { account: PaperAccount }) {
  const closed = account.positions.filter((x) => x.closedAt !== undefined).slice(-25).reverse();
  if (!closed.length) return <Empty title="No closed trades yet" body="Closed and liquidated paper positions are listed here." />;
  return (
    <div className="ptable is-hist" role="table" aria-label="Trade history">
      <div className="prow phead" role="row"><span>Market</span><span>Size</span><span>Entry → Exit</span><span>Result</span><span>Closed</span></div>
      {closed.map((p) => (
        <div className="prow" role="row" key={p.id}>
          <span data-label="Market"><span className={'side-tag is-' + p.side}>{p.side === 'long' ? 'Long' : 'Short'}</span> SOL-PERP</span>
          <span data-label="Size">{usd(p.size * p.entry)}</span>
          <span data-label="Entry → Exit">{price(p.entry)} → {price(p.exit ?? 0)}</span>
          <span data-label="Result" className={p.liquidated ? 'is-down' : (p.pnl ?? 0) >= 0 ? 'is-up' : 'is-down'}>{p.liquidated ? 'Liquidated' : signedUsd(p.pnl ?? 0)}<small>{p.exitReason === 'tp' ? 'take profit' : p.exitReason === 'sl' ? 'stop loss' : p.liquidated ? 'margin lost' : 'closed'}{p.funding ? ' · funding ' + signedUsd(-p.funding) : ''}</small></span>
          <span data-label="Closed" className="hb-caption">{dateTime((p.closedAt ?? 0) / 1000)}</span>
        </div>
      ))}
    </div>
  );
}

export function Empty({ title, body }: { title: string; body?: string }) {
  return <div className="empty"><strong>{title}</strong>{body && <span>{body}</span>}</div>;
}

export function FundingHistory({ account }: { account: PaperAccount }) {
  const rows = account.positions.flatMap((p) => (p.fundingEvents ?? []).map((e) => ({ ...e, side: p.side, id: p.id, notional: p.size * e.mark })))
    .sort((a, b) => b.t - a.t).slice(0, 50);
  if (!rows.length) return <Empty title="No funding payments yet" body="Funding settles every hour at the live Phoenix mainnet rate on open positions: longs pay shorts when the rate is positive." />;
  const total = rows.reduce((s, r) => s + r.amount, 0);
  return (
    <div className="ptable is-hist" role="table" aria-label="Funding payments">
      <div className="prow phead" role="row"><span>Market</span><span>Position</span><span>Rate (1h)</span><span>Payment</span><span>Time</span></div>
      {rows.map((r) => (
        <div className="prow" role="row" key={r.id + r.t}>
          <span data-label="Market"><span className={'side-tag is-' + r.side}>{r.side === 'long' ? 'Long' : 'Short'}</span> SOL-PERP</span>
          <span data-label="Position">{usd(r.notional)}</span>
          <span data-label="Rate (1h)">{pct(r.rate, 4)}</span>
          <span data-label="Payment" className={r.amount <= 0 ? 'is-up' : 'is-down'}>{signedUsd(-r.amount, 3)}</span>
          <span data-label="Time" className="hb-caption">{dateTime(r.t / 1000)}</span>
        </div>
      ))}
      <p className="fine" style={{ padding: '10px 4px 0' }}>Net funding over these payments: {signedUsd(-total, 3)}</p>
    </div>
  );
}
