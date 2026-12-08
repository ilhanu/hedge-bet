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
  fundingEvents?: FundingEvent[];
  tp?: number;         // take-profit trigger (mark price)
  sl?: number;         // stop-loss trigger (mark price)
  exitReason?: 'manual' | 'tp' | 'sl' | 'liquidation';
}
export interface FundingEvent { t: number; amount: number; rate: number; mark: number } // amount > 0: you paid
export interface PaperAccount { balance: number; positions: PaperPosition[]; detachedHedges?: PaperHedge[] }

export const emptyAccount = (): PaperAccount => ({ balance: START_BALANCE, positions: [] });
export const open = (a: PaperAccount) => a.positions.filter((p) => p.closedAt === undefined);
export const oppositeSize = (a: PaperAccount, side: Side) => open(a).reduce((n, p) => n + (p.side === side ? 0 : p.size), 0);

export type PaperReduction = { size: number; price: number; fee: number };

/** Match opposite exposure oldest first. Existing outcome tokens stay in the wallet. */
export function reducePaper(a: PaperAccount, side: Side, fill: PaperReduction, now = Date.now()): PaperAccount {
  let left = fill.size, balance = a.balance;
  const history: PaperPosition[] = [];
  const positions = a.positions.map(p => {
    if (left <= 1e-10 || p.closedAt !== undefined || p.side === side) return p;
    const cut = Math.min(left, p.size);
    left -= cut;
    const f = cut / p.size;
    const portion = (fraction: number) => ({
      size: p.size * fraction, margin: p.margin * fraction, fee: p.fee * fraction,
      funding: (p.funding ?? 0) * fraction,
      fundingEvents: p.fundingEvents?.map(e => ({ ...e, amount: e.amount * fraction })),
    });
    const reduced = { ...p, ...portion(f) };
    const credit = Math.max(0, reduced.margin + equityPnl(reduced, fill.price) - fill.fee * cut / fill.size);
    balance += credit;
    const closed: PaperPosition = { ...reduced, closedAt: now, exit: fill.price,
      pnl: credit - reduced.margin - reduced.fee, exitReason: 'manual' };
    if (p.size - cut <= 1e-10) return closed;
    history.push({ ...closed, id: p.id + '-partial-' + now + '-' + a.positions.length, hedge: null });
    return { ...p, ...portion(1 - f) };
  });
  return { ...a, balance, positions: [...positions, ...history] };
}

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
    const ev: FundingEvent = { t: hourNow * HOUR_MS, amount: pay, rate: ratePerHour, mark };
    return { ...p, funding: (p.funding ?? 0) + pay, fundingAt: hourNow * HOUR_MS, fundingEvents: [...(p.fundingEvents ?? []), ev].slice(-200) };
  });
  return changed ? { ...a, positions } : a;
}

/** Funding for the next settlement at the current rate (positive = you pay). */
export const nextFunding = (p: PaperPosition, ratePerHour: number, mark: number) => sign(p) * p.size * mark * ratePerHour;

export function openPaper(a: PaperAccount, p: Omit<PaperPosition, 'id' | 'openedAt'>, now = Date.now()): PaperAccount {
  const need = p.margin + p.fee;
  if (need > a.balance + 1e-9) throw new Error('Paper balance too low: need $' + need.toFixed(2) + ', have $' + a.balance.toFixed(2) + '.');
  const pos: PaperPosition = { ...p, id: now.toString(36) + Math.random().toString(36).slice(2, 6), openedAt: now };
  return { ...a, balance: a.balance - need, positions: [...a.positions, pos] };
}

/** Close at a full taker fill against the current book. Returns null if the book is too thin. */
export function closePaper(a: PaperAccount, id: string, book: Book, takerFee: number, now = Date.now(), reason: 'manual' | 'tp' | 'sl' = 'manual'): PaperAccount | null {
  const p = a.positions.find((x) => x.id === id && x.closedAt === undefined);
  if (!p) return a;
  const fill = walkBook(book, p.side === 'long' ? 'short' : 'long', p.size, takerFee, 0);
  if (!fill) return null;
  const pnl = equityPnl(p, fill.avgPrice) - fill.fee;
  const credit = Math.max(0, p.margin + pnl);
  return { ...a, balance: a.balance + credit, positions: a.positions.map((x) => (x === p ? { ...x, closedAt: now, exit: fill.avgPrice, pnl: credit - p.margin - p.fee, exitReason: reason } : x)) };
}

/** Which TP/SL a mark price triggers (stop-loss wins if both, conservatively). */
export function triggered(p: PaperPosition, mark: number): 'tp' | 'sl' | null {
  const up = p.side === 'long';
  if (p.sl !== undefined && (up ? mark <= p.sl : mark >= p.sl)) return 'sl';
  if (p.tp !== undefined && (up ? mark >= p.tp : mark <= p.tp)) return 'tp';
  return null;
}

/** Validate TP/SL against the entry: TP must be in profit, SL in loss and before liquidation. */
export function checkTriggers(side: Side, entry: number, liquidation: number, tp?: number, sl?: number): string | null {
  const up = side === 'long';
  if (tp !== undefined && (!(tp > 0) || (up ? tp <= entry : tp >= entry))) return 'Take profit must be ' + (up ? 'above' : 'below') + ' the entry price.';
  if (sl !== undefined && (!(sl > 0) || (up ? sl >= entry : sl <= entry))) return 'Stop loss must be ' + (up ? 'below' : 'above') + ' the entry price.';
  if (sl !== undefined && (up ? sl <= liquidation : sl >= liquidation)) return 'Stop loss is past the liquidation price; it would never trigger.';
  return null;
}

/** Close every position whose TP/SL the mark has crossed, at a full taker fill. */
export function runTriggers(a: PaperAccount, mark: number, book: Book, takerFee: number, now = Date.now()): { account: PaperAccount; hits: { id: string; reason: 'tp' | 'sl' }[] } {
  let acc = a; const hits: { id: string; reason: 'tp' | 'sl' }[] = [];
  for (const p of open(a)) {
    const r = triggered(p, mark);
    if (!r) continue;
    const next = closePaper(acc, p.id, book, takerFee, now, r);
    if (next) { acc = next; hits.push({ id: p.id, reason: r }); }
  }
  return { account: acc, hits };
}

export interface CandleLike { t: number; h: number; l: number; c: number }

/**
 * Replay price candles for the time the app was closed, so a position that hit its liquidation price or
 * a TP/SL while nobody was watching is closed as it would have been on Phoenix. Within one candle,
 * liquidation and stop-loss are assumed to happen before take-profit (conservative).
 */
export function catchUp(a: PaperAccount, candles: CandleLike[], since: number, takerFee: number, candleMs = 60_000): { account: PaperAccount; events: { id: string; reason: 'liquidation' | 'tp' | 'sl'; at: number; price: number }[] } {
  const events: { id: string; reason: 'liquidation' | 'tp' | 'sl'; at: number; price: number }[] = [];
  let changed = false;
  let balance = a.balance;
  const positions = a.positions.map((p) => {
    if (p.closedAt !== undefined) return p;
    const up = p.side === 'long';
    const liq = effectiveLiquidation(p);
    for (const c of candles) {
      if (c.t + candleMs <= Math.max(since, p.openedAt)) continue; // candle ended before we stopped watching
      const worst = up ? c.l : c.h, best = up ? c.h : c.l;
      if (up ? worst <= liq : worst >= liq) {
        changed = true; events.push({ id: p.id, reason: 'liquidation', at: c.t, price: liq });
        return { ...p, closedAt: c.t, exit: liq, pnl: -p.margin - p.fee, liquidated: true, exitReason: 'liquidation' as const };
      }
      const hit = p.sl !== undefined && (up ? worst <= p.sl : worst >= p.sl) ? 'sl' : p.tp !== undefined && (up ? best >= p.tp : best <= p.tp) ? 'tp' : null;
      if (hit) {
        const px = hit === 'sl' ? p.sl! : p.tp!;
        const pnl = (px - p.entry) * p.size * sign(p) - (p.funding ?? 0) - px * p.size * takerFee;
        const credit = Math.max(0, p.margin + pnl);
        balance += credit; changed = true; events.push({ id: p.id, reason: hit, at: c.t, price: px });
        return { ...p, closedAt: c.t, exit: px, pnl: credit - p.margin - p.fee, exitReason: hit as 'tp' | 'sl' };
      }
    }
    return p;
  });
  return { account: changed ? { ...a, balance, positions } : a, events };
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
    return { ...p, closedAt: now, exit: mark, pnl: -p.margin - p.fee, liquidated: true, exitReason: 'liquidation' as const };
  });
  return changed ? { ...a, positions } : a;
}
