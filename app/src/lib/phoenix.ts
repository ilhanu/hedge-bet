// Phoenix perps adapter (Rise SDK). All builders return @solana/kit instructions.
//
// Each Hedge Bet perp lives in its own isolated Phoenix subaccount ("child", index >= 1), funded
// from the trader's cross-margin account (index 0). That keeps every hedged position's margin and
// liquidation independent, and gives us a clean position id: the child index.
import { createPhoenixClient, MarginType, OrderFlags, Side as PhxSide } from '@ellipsis-labs/rise';
import { AccountRole, address, type Instruction } from '@solana/kit';
import type { Book, Side } from './hedge.ts';

export const SYMBOL = 'SOL';
export const PHOENIX_API = 'https://perp-api.phoenix.trade';
const USDC = 1_000_000;

export interface Child { index: number; collateral: number; size: number; entry: number } // size: signed SOL
export interface TraderInfo {
  state: string;               // 'uninitialized' | 'active' | ... (Phoenix capability state)
  registered: boolean;
  canTrade: boolean;
  collateral: number;          // cross account USDC
  children: Child[];           // isolated subaccounts
}

export function createPhoenix({ rpcUrl, apiUrl = PHOENIX_API }: { rpcUrl: string; apiUrl?: string }) {
  const client = createPhoenixClient({ apiUrl, rpcUrl, ws: false, exchangeMetadata: { stream: false } });
  const ready = client.exchange.ready();

  async function market() {
    await ready;
    const m = client.exchange.market(SYMBOL);
    if (!m) throw new Error('Phoenix SOL market unavailable');
    return {
      takerFee: m.takerFee,
      maxLeverage: m.leverageTiers[0]?.maxLeverage ?? 1,
      maintenanceShare: m.riskFactors.maintenance / 100,
      active: m.marketStatus === 'active',
      lotSize: 10 ** -m.baseLotsDecimals,
    };
  }

  async function book(): Promise<Book> {
    const ob = await client.api.orderbook().getOrderbook(SYMBOL);
    const lv = (rows: [number, number][]) => rows.map(([price, size]) => ({ price, size }));
    return { bids: lv(ob.bids), asks: lv(ob.asks) };
  }

  async function trader(owner: string): Promise<TraderInfo> {
    const r: any = await client.api.traders().getTraderStateSnapshot(owner, { traderPdaIndex: 0 });
    const s = r.snapshot;
    const subs: any[] = s.subaccounts ?? [];
    const cross = subs.find((x) => x.subaccountIndex === 0);
    const children = subs.filter((x) => x.subaccountIndex > 0).map((x) => {
      const p = (x.positions ?? []).find((q: any) => q.symbol === SYMBOL);
      return {
        index: x.subaccountIndex,
        collateral: Number(x.collateral ?? 0),
        size: p ? Number(p.basePositionUnits ?? 0) : 0,
        entry: p ? Number(p.entryPriceUsd ?? 0) : 0,
      };
    });
    const state = s.capabilities?.state ?? 'uninitialized';
    return {
      state,
      registered: state !== 'uninitialized',
      canTrade: !!s.capabilities?.capabilities?.placeMarketOrder?.immediate,
      collateral: Number(cross?.collateral ?? 0),
      children,
    };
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
    const r = await client.ixs.buildDepositIxs({ authority: owner, amount: BigInt(Math.round(usdc * USDC)) });
    return r.instructions as Instruction[];
  }
  async function buildWithdraw(owner: string, usdc: number): Promise<Instruction[]> {
    const r: any = await (client.ixs as any).buildWithdrawIxs({ authority: owner, amount: BigInt(Math.round(usdc * USDC)) });
    return r.instructions as Instruction[];
  }

  /** Isolated perp entry: [register child] + sync + fund child + IOC that must fill completely. */
  async function buildOpen(p: { owner: string; child: number; isNew: boolean; side: Side; size: number; priceLimit: number; margin: number }): Promise<Instruction[]> {
    await ready;
    const ixs: Instruction[] = [];
    if (p.isNew) ixs.push(await client.ixs.buildRegisterTrader({ authority: p.owner, marginType: MarginType.Isolated, traderPdaIndex: 0, traderSubaccountIndex: p.child }) as Instruction);
    ixs.push(await client.ixs.buildSyncParentToChild({ traderWallet: p.owner, traderPdaIndex: 0, traderSubaccountIndex: p.child }) as Instruction);
    ixs.push(await client.ixs.buildTransferCollateral({ authority: p.owner, traderPdaIndex: 0, srcSubaccountIndex: 0, dstSubaccountIndex: p.child, amount: BigInt(Math.round(p.margin * USDC)) }) as Instruction);
    const size = p.size.toFixed(2);
    const packet = await client.orderPackets.buildMarketOrderPacket({ symbol: SYMBOL, side: p.side === 'long' ? PhxSide.Bid : PhxSide.Ask, baseUnits: size, minBaseUnitsToFill: size, priceLimitUsd: p.priceLimit.toFixed(2) });
    ixs.push(await client.ixs.buildPlaceMarketOrder({ authority: p.owner, symbol: SYMBOL, orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: p.child }) as Instruction);
    return ixs;
  }

  /** Reduce-only IOC for the whole position, then sweep the child's collateral back to cross. */
  async function buildClose(p: { owner: string; child: number; positionSide: Side; size: number; priceLimit: number }): Promise<Instruction[]> {
    await ready;
    const size = p.size.toFixed(2);
    const packet = await client.orderPackets.buildMarketOrderPacket({ symbol: SYMBOL, side: p.positionSide === 'long' ? PhxSide.Ask : PhxSide.Bid, baseUnits: size, minBaseUnitsToFill: size, priceLimitUsd: p.priceLimit.toFixed(2), orderFlags: OrderFlags.ReduceOnly });
    return [
      await client.ixs.buildPlaceMarketOrder({ authority: p.owner, symbol: SYMBOL, orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: p.child }) as Instruction,
      await client.ixs.buildTransferCollateralChildToParent({ authority: p.owner, traderPdaIndex: 0, childSubaccountIndex: p.child }) as Instruction,
    ];
  }

  return { client, market, book, trader, pickChild, buildOnboarding, sendOnboarding, buildDeposit, buildWithdraw, buildOpen, buildClose };
}

export type Phoenix = ReturnType<typeof createPhoenix>;
