import { useState } from 'react';
import { DS } from './ds';
import { usd, fmt, signedFmt } from './format';
import { closePaper, open, unrealized, type PaperAccount, type PaperPosition } from './lib/paper.ts';
import type { Market } from './lib/plan.ts';
import { loadPaper, phx, pm, savePaper, sendIxs, SWAP_CU } from './chain';
import { COLLATERAL_SYMBOL } from './config';
import type { Connected } from './wallet';

const { Button, Badge } = DS;
const SLIPPAGE_BPS = 100;

/** Simulated perps (devnet). Closing sells the linked hedge first (real devnet tx), then books the perp exit. */
export function PaperPositions({ conn, account, markets, balances, mid, onDone, onError }: {
  conn: Connected; account: PaperAccount; markets: Market[]; balances: Record<string, { yes: number; no: number }>; mid: number;
  onDone: (msg: string, sig: string | null) => void; onError: (msg: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const owner = conn.account.address;
  const now = Date.now() / 1000;
  const live = open(account);
  const closed = account.positions.filter((x) => x.closedAt !== undefined).slice(-5).reverse();

  async function close(p: PaperPosition) {
    setBusy(p.id);
    try {
      let sig: string | null = null;
      const m = p.hedge && markets.find((x) => x.address === p.hedge!.market);
      const held = m ? balances[m.address]?.[p.hedge!.outcome] ?? 0 : 0;
      if (m && held > 0 && !m.resolved && m.endTs - now > 60) {
        const out = pm.quoteSell(m, p.hedge!.outcome, held);
        sig = await sendIxs(conn, await pm.buildSwap(owner, m, p.hedge!.outcome === 'yes' ? 'yesToUsdc' : 'noToUsdc', held, pm.minOut(out, SLIPPAGE_BPS)), SWAP_CU);
      }
      const mk = await phx.market();
      const next = closePaper(loadPaper(owner), p.id, await phx.book(), mk.takerFee);
      if (!next) throw new Error('Not enough Phoenix liquidity to close right now.' + (sig ? ' The hedge was already sold.' : ''));
      savePaper(owner, next);
      const done = next.positions.find((x) => x.id === p.id)!;
      onDone('Closed simulated ' + p.side + ' ' + fmt(p.size) + ' SOL at ' + usd(done.exit!) + ' (' + signedFmt(done.pnl!) + ')' + (sig ? ' and sold the hedge' : ''), sig);
    } catch (e) { onError((e as Error).message); } finally { setBusy(null); }
  }

  return (
    <section className="app-col">
      <h2 className="app-h2">Simulated perps <span className="hb-caption">paper balance {usd(account.balance)}</span></h2>
      {live.length === 0 && <p className="hb-caption">No open positions.</p>}
      {live.map((p) => {
        const pnl = mid ? unrealized(p, mid) : 0;
        const m = p.hedge && markets.find((x) => x.address === p.hedge!.market);
        return (
          <div className="app-card" key={p.id}>
            <div className="app-row app-between app-wrap">
              <strong>{p.side.toUpperCase()} {fmt(p.size)} SOL</strong>
              <Badge tone={(pnl >= 0 ? 'hedge' : 'danger') as any}>{signedFmt(pnl)} USD</Badge>
            </div>
            <div className="hb-caption">Entry {usd(p.entry)} · mark {usd(mid)} · margin {usd(p.margin)} · liquidation ≈ {usd(p.liquidation)}</div>
            {p.hedge && <div className="hb-caption">Hedge: {fmt(p.hedge.tokens)} {p.hedge.outcome.toUpperCase()} on “{p.hedge.name}” for {usd(p.hedge.premium)} {COLLATERAL_SYMBOL}</div>}
            <Button variant="secondary" disabled={!!busy} onClick={() => close(p)}>{busy === p.id ? 'Closing…' : m && !m.resolved && m.endTs > now ? 'Close perp + sell hedge' : 'Close perp'}</Button>
          </div>
        );
      })}
      {closed.length > 0 && (
        <div className="app-card">
          <strong>Recently closed</strong>
          {closed.map((p) => <div className="hb-caption" key={p.id}>{p.side} {fmt(p.size)} SOL · {usd(p.entry)} → {usd(p.exit ?? 0)} · {p.liquidated ? 'liquidated' : signedFmt(p.pnl ?? 0)}</div>)}
        </div>
      )}
    </section>
  );
}
