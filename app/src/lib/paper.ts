// Simulated Phoenix perps for devnet, where Phoenix does not exist. Fills, fees and liquidation
// use the live Phoenix mainnet order book and market parameters; nothing is sent to Phoenix.
import { walkBook, type Book, type Outcome, type Side } from './hedge.ts';

export const START_BALANCE = 10_000;

export interface PaperHedge { market: string; name: string; outcome: Outcome; tokens: number; premium: number; sig: string }
export interface PaperPosition {
  id: string; side: Side; size: number; entry: number; margin: number; liquidation: number; fee: number; openedAt: number;
  hedge: PaperHedge | null;
  closedAt?: number; exit?: number; pnl?: number; liquidated?: boolean;
}
export interface PaperAccount { balance: number; positions: PaperPosition[] }

export const emptyAccount = (): PaperAccount => ({ balance: START_BALANCE, positions: [] });
export const open = (a: PaperAccount) => a.positions.filter((p) => p.closedAt === undefined);

export function unrealized(p: PaperPosition, mark: number): number {
  return (mark - p.entry) * p.size * (p.side === 'long' ? 1 : -1);
}

export function openPaper(a: PaperAccount, p: Omit<PaperPosition, 'id' | 'openedAt'>, now = Date.now()): PaperAccount {
  const need = p.margin + p.fee;
  if (need > a.balance + 1e-9) throw new Error('Paper balance too low: need $' + need.toFixed(2) + ', have $' + a.balance.toFixed(2) + '.');
  const pos: PaperPosition = { ...p, id: now.toString(36) + Math.random().toString(36).slice(2, 6), openedAt: now };
  return { balance: a.balance - need, positions: [...a.positions, pos] };
}

/** Close at a full taker fill against the current book. Returns null if the book is too thin. */
export function closePaper(a: PaperAccount, id: string, book: Book, takerFee: number, now = Date.now()): PaperAccount | null {
  const p = a.positions.find((x) => x.id === id && x.closedAt === undefined);
  if (!p) return a;
  const fill = walkBook(book, p.side === 'long' ? 'short' : 'long', p.size, takerFee, 0);
  if (!fill) return null;
  const pnl = unrealized(p, fill.avgPrice) - fill.fee;
  const credit = Math.max(0, p.margin + pnl);
  return { balance: a.balance + credit, positions: a.positions.map((x) => (x === p ? { ...x, closedAt: now, exit: fill.avgPrice, pnl: credit - p.margin - p.fee } : x)) };
}

/** Liquidate positions whose mark crossed the liquidation price: the margin is lost. */
export function liquidate(a: PaperAccount, mark: number, now = Date.now()): PaperAccount {
  let changed = false;
  const positions = a.positions.map((p) => {
    if (p.closedAt !== undefined) return p;
    const hit = p.side === 'long' ? mark <= p.liquidation : mark >= p.liquidation;
    if (!hit) return p;
    changed = true;
    return { ...p, closedAt: now, exit: mark, pnl: -p.margin - p.fee, liquidated: true };
  });
  return changed ? { ...a, positions } : a;
}
