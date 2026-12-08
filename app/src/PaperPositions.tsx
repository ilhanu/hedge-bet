// Paper perps (devnet). A close only needs Phoenix prices. A hedge is an independent devnet asset
// and can be sold or claimed from Hedge tokens.
import { useRef, useState } from 'react';
import { usd, signedUsd, price, until, pct, dateTime } from './format';
import { closePaper, effectiveLiquidation, equityPnl, nextFunding, open, type PaperAccount, type PaperPosition } from './lib/paper.ts';
import type { Market } from './lib/plan.ts';
import { loadPaper, pm, rpc, savePaper, sendIxs, SWAP_CU } from './chain';
import { useAsset, useVenue } from './market';
import { EXPLORER } from './config';
import { paysLabel } from './Trade';
import { dismiss, Spinner, toast } from './ui';
import { isRejection, type Connected } from './wallet';

type Balances = Record<string, { yes: number; no: number }>;

async function beforeDeadline<T>(work: Promise<T>, message: string): Promise<T> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error(message)), 8000);
      }),
    ]);
  } finally { clearTimeout(deadline); }
}

export function PaperOpen({ conn, account, markets, balances, mark, takerFee, fundingPerHour, onDone, onError }: {
  conn: Connected; account: PaperAccount; markets: Market[]; balances: Balances; mark: number; takerFee: number | null; fundingPerHour: number | null;
  onDone: (msg: string, sig: string | null) => void; onError: (msg: string) => void;
}) {
  const asset = useAsset();
  const { phx } = useVenue();
  const [busy, setBusy] = useState<string | null>(null);
  const locked = useRef(false);
  const owner = conn.account.address;
  const now = Date.now() / 1000;
  const live = open(account).slice().reverse();

  async function close(p: PaperPosition, sell?: Market) {
    if (locked.current) return;
    locked.current = true;
    setBusy(p.id);
    let booked = false, notification: number | undefined, broadcast: string | undefined;
    try {
      const [book, fee] = await beforeDeadline(
        Promise.all([phx.book(), takerFee === null ? phx.market().then((m) => m.takerFee) : Promise.resolve(takerFee)]),
        'Phoenix did not return a close quote. Your paper position is still open; try again.',
      );
      const current = loadPaper(owner, asset);
      const next = closePaper(current, p.id, book, fee);
      if (!next) throw new Error('Not enough Phoenix liquidity to close right now.');
      if (next === current) return; // A trigger or another tab already closed it.
      savePaper(owner, next, asset);
      booked = true;
      const done = next.positions.find((x) => x.id === p.id)!;
      onDone('Closed ' + p.side + ' ' + usd(p.size * p.entry) + ' at ' + price(done.exit!) + ' · ' + signedUsd(done.pnl!) + (p.hedge && !sell ? ' · Hedge kept' : ''), null);
      if (!sell || !p.hedge) return;
      const progress = (title: string, sig?: string) => {
        if (notification !== undefined) dismiss(notification);
        notification = toast({ tone: 'info', title, href: sig ? EXPLORER(sig) : undefined }, 0);
      };
      progress('Paper perp closed · preparing hedge sale');
      if (sell.resolved || sell.endTs <= Date.now() / 1000) throw new Error('The hedge market has stopped trading.');
      const outcome = p.hedge.outcome;
      const held = await beforeDeadline(rpc.getTokenAccountBalance(pm.outcomeAta(owner, sell, outcome)).send(), 'Could not verify the hedge balance in time.');
      const amount = Math.min(Number(held.value.amount), Math.round(p.hedge.tokens * 1e6));
      if (!(amount > 0)) throw new Error('No sellable hedge balance.');
      const minOut = pm.minOut(pm.quoteSell(sell, outcome, amount), 100);
      if (!(minOut > 0)) throw new Error('No executable hedge sale at this quote.');
      const ixs = await beforeDeadline(pm.buildSwap(owner, sell, outcome === 'yes' ? 'yesToUsdc' : 'noToUsdc', amount, minOut), 'Could not prepare the hedge sale in time.');
      const sig = await sendIxs(conn, ixs, SWAP_CU, (stage, sig) => {
        if (sig) broadcast = sig;
        if (stage === 'signing') progress('Paper perp closed · approve hedge sale in wallet');
        if (stage === 'confirming') progress('Paper perp closed · confirming hedge sale', sig);
      });
      onDone('Hedge sold', sig);
    } catch (e) {
      if (!booked) onError((e as Error).message);
      else if (broadcast) toast({ tone: 'error', title: 'Perp closed · check hedge sale status before retrying', href: EXPLORER(broadcast) });
      else toast({ tone: 'info', title: isRejection(e) ? 'Perp closed · hedge sale cancelled' : 'Perp closed · hedge sale not confirmed', body: 'Check Hedge tokens and wallet activity before retrying.' });
    } finally {
      if (notification !== undefined) dismiss(notification);
      locked.current = false;
      setBusy(null);
    }
  }

  if (!live.length) return <Empty title="No open positions" body="Open a trade from the ticket. It shows up here with live PnL." />;
  const exposure = live.reduce((size, p) => size + (p.side === 'long' ? p.size : -p.size), 0);
  return (
    <>
    <p className="paper-exposure"><strong>{asset} net exposure:</strong> {Math.abs(exposure) < 1e-10 ? 'Flat' :
      (exposure > 0 ? 'Long ' : 'Short ') + Math.abs(exposure).toLocaleString('en-US', { maximumFractionDigits: 8 }) + ' ' + asset}
      {live.length > 1 ? ' · ' + live.length + ' lots' : ''}</p>
    <div className="ptable" role="table" aria-label="Open positions">
      <div className="prow phead" role="row">
        <span role="columnheader">Market</span><span role="columnheader">Size</span><span role="columnheader">Entry · Mark</span>
        <span role="columnheader">Liq. price</span><span role="columnheader">Perp P&amp;L</span><span role="columnheader">Hedge</span><span role="columnheader" className="r">Action</span>
      </div>
      {live.map((p) => {
        const pnl = mark ? equityPnl(p, mark) : 0;
        const fundNext = fundingPerHour !== null && mark ? nextFunding(p, fundingPerHour, mark) : null;
        const m = p.hedge ? markets.find((x) => x.address === p.hedge!.market) : undefined;
        const held = m && p.hedge ? Math.min(balances[m.address]?.[p.hedge.outcome] ?? 0, Math.round(p.hedge.tokens * 1e6)) : 0;
        const value = m && held && !m.resolved && m.endTs > now ? pm.quoteSell(m, p.hedge!.outcome, held) / 1e6 : null;
        const strike = m?.terms?.strike;
        return (
          <div className="prow" role="row" key={p.id}>
            <span role="cell" data-label="Market"><span className={'side-tag is-' + p.side}>{p.side === 'long' ? 'Long' : 'Short'}</span> {asset}-PERP <small>{Math.round((p.size * p.entry) / p.margin)}x</small></span>
            <span role="cell" data-label="Size">{usd(p.size * p.entry)}<small>margin {usd(p.margin)}</small></span>
            <span role="cell" data-label="Entry · Mark">{price(p.entry)}<small>{price(mark)}</small></span>
            <span role="cell" data-label="Liq. price" className="is-liq">{price(effectiveLiquidation(p))}</span>
            <span role="cell" data-label="Perp P&L" className={pnl >= 0 ? 'is-up' : 'is-down'}>{mark ? signedUsd(pnl) : "—"}<small>{mark ? (pnl > 0 ? "Profit " : pnl < 0 ? "Loss " : "Flat ") + pct(pnl / p.margin, 1) : "Waiting for mark"}{p.funding ? ' · funding ' + signedUsd(-p.funding) : ''}{fundNext !== null ? ' · next ' + signedUsd(-fundNext, 3) : ''}</small></span>
            <span role="cell" data-label="Hedge">{p.hedge ? <>{usd(p.hedge.tokens)} if {strike ? paysLabel(p.side, strike, asset) : p.hedge.outcome.toUpperCase()}<small>{m ? (m.resolved ? 'resolved' : until(m.endTs)) : ''}{value !== null ? ' · worth ' + usd(value) : ''}</small></> : <span className="hb-caption">None</span>}</span>
            <span role="cell" className="r close-actions">
              <button className="btn btn-sm" disabled={!!busy} onClick={() => close(p)}>{busy === p.id ? <><Spinner /> Quoting exit…</> : 'Close perp'}</button>
              {m && value !== null && value > 0 && <button className="btn btn-sm btn-ghost" disabled={!!busy} title="Closes the paper perp first, then asks your wallet to approve the hedge sale." onClick={() => close(p, m)}>Close + sell hedge</button>}
              {p.hedge && value === null && <small>Hedge stays in wallet</small>}
            </span>
          </div>
        );
      })}
    </div>
    </>
  );
}

export function PaperHistory({ account }: { account: PaperAccount }) {
  const asset = useAsset();
  const closed = account.positions.filter((x) => x.closedAt !== undefined).slice(-25).reverse();
  if (!closed.length) return <Empty title="No closed trades yet" body="Closed and liquidated paper positions are listed here." />;
  return (
    <div className="ptable is-hist" role="table" aria-label="Trade history">
      <div className="prow phead" role="row"><span>Market</span><span>Size</span><span>Entry → Exit</span><span>Result</span><span>Closed</span></div>
      {closed.map((p) => (
        <div className="prow" role="row" key={p.id}>
          <span data-label="Market"><span className={'side-tag is-' + p.side}>{p.side === 'long' ? 'Long' : 'Short'}</span> {asset}-PERP</span>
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
  const asset = useAsset();
  const rows = account.positions.flatMap((p) => (p.fundingEvents ?? []).map((e) => ({ ...e, side: p.side, id: p.id, notional: p.size * e.mark })))
    .sort((a, b) => b.t - a.t).slice(0, 50);
  if (!rows.length) return <Empty title="No funding payments yet" body="Funding settles every hour at the live Phoenix mainnet rate on open positions: longs pay shorts when the rate is positive." />;
  const total = rows.reduce((s, r) => s + r.amount, 0);
  return (
    <div className="ptable is-hist" role="table" aria-label="Funding payments">
      <div className="prow phead" role="row"><span>Market</span><span>Position</span><span>Rate (1h)</span><span>Payment</span><span>Time</span></div>
      {rows.map((r) => (
        <div className="prow" role="row" key={r.id + r.t}>
          <span data-label="Market"><span className={'side-tag is-' + r.side}>{r.side === 'long' ? 'Long' : 'Short'}</span> {asset}-PERP</span>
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
