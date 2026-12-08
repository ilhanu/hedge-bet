// Compact live Phoenix order book (WebSocket l2Book). Sizes in USD, cumulative depth bars.
import { useMemo } from 'react';
import { useAsset, useFeed } from './market';
import { price, usdCompact } from './format';
import { StatusDot } from './ui';

const ROWS = 8;

export function OrderBook() {
  const f = useFeed();
  const asset = useAsset();
  const view = useMemo(() => {
    if (!f.book) return null;
    const take = (lv: { price: number; size: number }[]) => {
      let cum = 0;
      return lv.slice(0, ROWS).map((l, i) => { const usd = l.price * l.size; cum += usd; return { price: l.price, usd, cum, depth: i + 1 }; });
    };
    const asks = take(f.book.asks), bids = take(f.book.bids);
    const max = Math.max(asks.at(-1)?.cum ?? 0, bids.at(-1)?.cum ?? 0, 1);
    const spread = (f.book.asks[0]?.price ?? 0) - (f.book.bids[0]?.price ?? 0);
    return { asks: asks.reverse(), bids, max, spread, mid: f.mid };
  }, [f.version]);

  if (!view) return <div className="ob"><div className="ob-foot"><StatusDot status={f.status} /> Waiting for the Phoenix order book…</div></div>;
  return (
    <div className="ob" aria-label={"Phoenix " + asset + "-PERP order book"}>
      <div className="ob-head"><span>Price</span><span>Size</span><span>Total</span></div>
      {view.asks.map((r) => (
        <div className="ob-row is-ask" key={'a' + r.price} data-depth={r.depth}><i style={{ width: (r.cum / view.max) * 100 + '%' }} /><span>{r.price.toFixed(2)}</span><span>{usdCompact(r.usd)}</span><span>{usdCompact(r.cum)}</span></div>
      ))}
      <div className="ob-mid"><b>{price(view.mid)}</b><span>spread {view.spread.toFixed(2)} ({((view.spread / view.mid) * 100).toFixed(3)}%)</span></div>
      {view.bids.map((r) => (
        <div className="ob-row is-bid" key={'b' + r.price} data-depth={r.depth}><i style={{ width: (r.cum / view.max) * 100 + '%' }} /><span>{r.price.toFixed(2)}</span><span>{usdCompact(r.usd)}</span><span>{usdCompact(r.cum)}</span></div>
      ))}
      <p className="ob-foot">Phoenix · Nearest price levels</p>
    </div>
  );
}
