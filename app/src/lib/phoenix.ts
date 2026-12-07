// Phoenix perps adapter (Rise SDK). All builders return @solana/kit instructions.
//
// Each Hedge Bet perp lives in its own isolated Phoenix subaccount ("child", index >= 1), funded
// from the trader's cross-margin account (index 0). That keeps every hedged position's margin and
// liquidation independent, and gives us a clean position id: the child index.
import { createPhoenixClient, decodeTrader, MarginType, OrderFlags, Side as PhxSide } from '@ellipsis-labs/rise';
import { AccountRole, address, createSolanaRpc, type Instruction } from '@solana/kit';
import type { Book, Side } from './hedge.ts';

export const SYMBOL = 'SOL';
export const PHOENIX_API = 'https://perp-api.phoenix.trade';
const USDC = 1_000_000;          // Phoenix quote lots per USD (and USDC atoms)
const SOL_LOTS = 100;            // SOL base lots per SOL (baseLotsDecimals = 2)
const MAX_INDEX = 16;            // subaccount indices scanned per trader

/** decodeTrader returns positions either as an array or as { entries }; normalise. */
const entriesOf = (p: any): any[] => (Array.isArray(p) ? p : p?.entries ?? []);

export interface Child { index: number; collateral: number; size: number; entry: number } // size: signed SOL
export interface TraderInfo {
  registered: boolean;         // Phoenix trader (cross account, index 0) exists
  collateral: number;          // cross account USDC
  children: Child[];           // isolated subaccounts (index >= 1)
}

export function createPhoenix({ rpcUrl, apiUrl = PHOENIX_API, symbol = SYMBOL }: { rpcUrl: string; apiUrl?: string; symbol?: "SOL" | "BTC" }) {
  const client = createPhoenixClient({ apiUrl, rpcUrl, ws: false, exchangeMetadata: { stream: false } });
  const rpc = createSolanaRpc(rpcUrl);
  const ready = client.exchange.ready();

  async function market() {
    await ready;
    const m = client.exchange.market(symbol);
    if (!m) throw new Error('Phoenix ' + symbol + ' market unavailable');
    return {
      takerFee: m.takerFee,
      maxLeverage: m.leverageTiers[0]?.maxLeverage ?? 1,
      maintenanceShare: m.riskFactors.maintenance / 100,
      active: m.marketStatus === 'active',
      lotSize: 10 ** -m.baseLotsDecimals,
    };
  }

  async function book(): Promise<Book> {
    const ob = await client.api.orderbook().getOrderbook(symbol);
    const lv = (rows: [number, number][]) => rows.map(([price, size]) => ({ price, size }));
    return { bids: lv(ob.bids), asks: lv(ob.asks) };
  }

  /** Read the trader's Phoenix accounts straight from chain (works on mainnet and on a fork). */
  async function trader(owner: string): Promise<TraderInfo> {
    const addrs = await Promise.all(Array.from({ length: MAX_INDEX }, (_, i) =>
      client.pda.getTraderAddress({ authority: owner as any, traderPdaIndex: 0, subaccountIndex: i })));
    const { value } = await rpc.getMultipleAccounts(addrs, { encoding: 'base64' }).send();
    const decoded = value.map((a: any) => (a ? decodeTrader(Uint8Array.from(atob(a.data[0]), (c) => c.charCodeAt(0))) : null));
    const children: Child[] = [];
    decoded.forEach((t: any, i: number) => {
      if (!t || i === 0) return;
      let lots = 0, quote = 0;
      for (const e of entriesOf(t.positions)) {
        const p = e.position ?? e.value ?? e;
        lots += Number(p.baseLotPosition ?? 0); quote += Number(p.virtualQuoteLotPosition ?? 0);
      }
      children.push({ index: i, collateral: Number(t.state.quoteLotCollateral) / USDC, size: lots / SOL_LOTS, entry: lots ? Math.abs(quote / USDC / (lots / SOL_LOTS)) : 0 });
    });
    return { registered: !!decoded[0], collateral: decoded[0] ? Number(decoded[0].state.quoteLotCollateral) / USDC : 0, children };
  }

  /** First reusable empty child, else the next unused index (needs registration). */
  function pickChild(t: TraderInfo): { index: number; isNew: boolean } {
    const empty = t.children.filter((c) => c.size === 0).sort((a, b) => a.index - b.index)[0];
    if (empty) return { index: empty.index, isNew: false };
    const used = new Set(t.children.map((c) => c.index));
    let i = 1; while (used.has(i)) i++;
    return { index: i, isNew: true };
  }

  /** Phoenix onboarding: Phoenix co-signs as onboarder, so the API builds and sends it. */
  async function buildOnboarding(owner: string) {
    const r = await client.api.exchange().buildRegisterIxs({ traderAuthority: owner, txFeePayer: owner });
    const ixs: Instruction[] = r.instructions.map((ix: any) => ({
      programAddress: address(ix.programId),
      accounts: ix.keys.map((k: any) => ({ address: address(k.pubkey), role: k.isSigner ? (k.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : (k.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY) })),
      data: new Uint8Array(ix.data),
    }));
    return { ixs, onboarder: r.traderOnboarder };
  }
  const sendOnboarding = (owner: string, base64Tx: string) =>
    client.api.exchange().sendRegisterIxs({ transaction: base64Tx, traderAuthority: owner, txFeePayer: owner });

  /** USDC wallet -> Phoenix cross account (Ember converts USDC to Phoenix collateral). */
  async function buildDeposit(owner: string, usdc: number): Promise<Instruction[]> {
    const r = await client.ixs.buildDepositIxs({ authority: owner as any, amount: BigInt(Math.round(usdc * USDC)) });
    return r.instructions as Instruction[];
  }
  async function buildWithdraw(owner: string, usdc: number): Promise<Instruction[]> {
    const r: any = await (client.ixs as any).buildWithdrawIxs({ authority: owner, amount: BigInt(Math.round(usdc * USDC)) });
    return r.instructions as Instruction[];
  }

  /** Isolated perp entry: [register child] + sync + fund child + IOC that must fill completely. */
  async function buildOpen(p: { owner: string; child: number; isNew: boolean; side: Side; size: number; priceLimit: number; margin: number }): Promise<Instruction[]> {
    if (symbol !== SYMBOL) throw new Error('BTC is supported for paper perps only.');
    await ready;
    const ixs: Instruction[] = [];
    if (p.isNew) ixs.push(await client.ixs.buildRegisterTrader({ authority: p.owner as any, marginType: MarginType.Isolated, traderPdaIndex: 0, traderSubaccountIndex: p.child }) as Instruction);
    ixs.push(await client.ixs.buildSyncParentToChild({ traderWallet: p.owner as any, traderPdaIndex: 0, traderSubaccountIndex: p.child }) as Instruction);
    ixs.push(await client.ixs.buildTransferCollateral({ authority: p.owner as any, traderPdaIndex: 0, srcSubaccountIndex: 0, dstSubaccountIndex: p.child, amount: BigInt(Math.round(p.margin * USDC)) }) as Instruction);
    const size = p.size.toFixed(2);
    const packet = await client.orderPackets.buildMarketOrderPacket({ symbol: SYMBOL as any, side: p.side === 'long' ? PhxSide.Bid : PhxSide.Ask, baseUnits: size, minBaseUnitsToFill: size, priceLimitUsd: p.priceLimit.toFixed(2) });
    ixs.push(await client.ixs.buildPlaceMarketOrder({ authority: p.owner as any, symbol: SYMBOL as any, orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: p.child }) as Instruction);
    return ixs;
  }

  /** Reduce-only IOC for the whole position, then sweep the child's collateral back to cross. */
  async function buildClose(p: { owner: string; child: number; positionSide: Side; size: number; priceLimit: number }): Promise<Instruction[]> {
    if (symbol !== SYMBOL) throw new Error('BTC is supported for paper perps only.');
    await ready;
    const size = p.size.toFixed(2);
    const packet = await client.orderPackets.buildMarketOrderPacket({ symbol: SYMBOL as any, side: p.positionSide === 'long' ? PhxSide.Ask : PhxSide.Bid, baseUnits: size, minBaseUnitsToFill: size, priceLimitUsd: p.priceLimit.toFixed(2), orderFlags: OrderFlags.ReduceOnly });
    return [
      await client.ixs.buildPlaceMarketOrder({ authority: p.owner as any, symbol: SYMBOL as any, orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: p.child }) as Instruction,
      await client.ixs.buildTransferCollateralChildToParent({ authority: p.owner as any, traderPdaIndex: 0, childSubaccountIndex: p.child }) as Instruction,
    ];
  }

  return { client, market, book, trader, pickChild, buildOnboarding, sendOnboarding, buildDeposit, buildWithdraw, buildOpen, buildClose };
}

export type Phoenix = ReturnType<typeof createPhoenix>;
