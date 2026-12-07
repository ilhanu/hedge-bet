// Simulated Phoenix perps for devnet, where Phoenix does not exist. Everything follows live Phoenix
// mainnet: fills walk the real order book, fees and maintenance margin come from the market config,
// liquidation follows the mark price, and funding is settled hourly at Phoenix's current funding rate.
// Nothing is sent to Phoenix.
import { walkBook, type Book, type Outcome, type Side } from './hedge.ts';

export const START_BALANCE = 10_000;

export interface PaperHedge { market: string; name: string; outcome: Outcome; tokens: number; premium: number; sig: string }
export interface PaperPosition {
  id: string; side: Side; size: number; entry: number; margin: number; liquidation: number; fee: number; openedAt: number;
  hedge: PaperHedge | null;
  closedAt?: number; exit?: number; pnl?: number; liquidated?: boolean;
  funding?: number;    // USD paid so far (negative = received)
  fundingAt?: number;  // ms, last settled funding hour
}
export interface PaperAccount { balance: number; positions: PaperPosition[] }

export const emptyAccount = (): PaperAccount => ({ balance: START_BALANCE, positions: [] });
export const open = (a: PaperAccount) => a.positions.filter((p) => p.closedAt === undefined);

export function unrealized(p: PaperPosition, mark: number): number {
  return (mark - p.entry) * p.size * (p.side === 'long' ? 1 : -1);
}

export const HOUR_MS = 3_600_000;
const sign = (p: PaperPosition) => (p.side === 'long' ? 1 : -1);

/** Price PnL minus funding paid. */
export function equityPnl(p: PaperPosition, mark: number): number {
  return unrealized(p, mark) - (p.funding ?? 0);
}

/** Liquidation price after funding: paid funding eats margin and pulls the price closer. */
export function effectiveLiquidation(p: PaperPosition): number {
  return p.liquidation + (sign(p) * (p.funding ?? 0)) / p.size;
}

/**
 * Settle funding like Phoenix does, once per full hour: positive rates mean longs pay shorts
 * size × mark × rate per hour. ratePerHour is a fraction (Phoenix reports percent: divide by 100).
 * Hours missed while the app was closed are settled at the current rate (capped at a week).
 */
export function settleFunding(a: PaperAccount, ratePerHour: number, mark: number, now = Date.now()): PaperAccount {
  if (!Number.isFinite(ratePerHour) || !(mark > 0)) return a;
  let changed = false;
  const hourNow = Math.floor(now / HOUR_MS);
  const positions = a.positions.map((p) => {
    if (p.closedAt !== undefined) return p;
    const last = Math.floor((p.fundingAt ?? p.openedAt) / HOUR_MS);
    const hours = Math.min(hourNow - last, 24 * 7);
    if (hours <= 0) return p;
    changed = true;
    const pay = hours * sign(p) * p.size * mark * ratePerHour;
    return { ...p, funding: (p.funding ?? 0) + pay, fundingAt: hourNow * HOUR_MS };
  });
  return changed ? { ...a, positions } : a;
}

/** Funding for the next settlement at the current rate (positive = you pay). */
export const nextFunding = (p: PaperPosition, ratePerHour: number, mark: number) => sign(p) * p.size * mark * ratePerHour;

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
  const pnl = equityPnl(p, fill.avgPrice) - fill.fee;
  const credit = Math.max(0, p.margin + pnl);
  return { balance: a.balance + credit, positions: a.positions.map((x) => (x === p ? { ...x, closedAt: now, exit: fill.avgPrice, pnl: credit - p.margin - p.fee } : x)) };
}

/** Liquidate positions whose mark crossed the liquidation price: the margin is lost. */
export function liquidate(a: PaperAccount, mark: number, now = Date.now()): PaperAccount {
  let changed = false;
  const positions = a.positions.map((p) => {
    if (p.closedAt !== undefined) return p;
    const liq = effectiveLiquidation(p);
    const hit = p.side === 'long' ? mark <= liq : mark >= liq;
    if (!hit) return p;
    changed = true;
    return { ...p, closedAt: now, exit: mark, pnl: -p.margin - p.fee, liquidated: true };
  });
  return changed ? { ...a, positions } : a;
}
