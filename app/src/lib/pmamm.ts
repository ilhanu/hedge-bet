// pm-AMM adapter. The SDK is injected so the same code runs in the browser (ESM import via Vite)
// and in Node scripts/tests (createRequire: the SDK's ESM build cannot be imported by raw Node).
// Everything returned is a @solana/kit instruction; web3.js types stay inside this file.
import { AccountRole, address, type Address, type Instruction } from '@solana/kit';
import { quoteSwap, minOutput, marketState } from './vendor/pm-amm-helpers.ts';

export const PM_AMM_PROGRAM = 'GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y';
export const USDC_MAINNET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

/** Convert a web3.js TransactionInstruction into a kit Instruction. */
export function toKit(ix: any): Instruction {
  return {
    programAddress: address(ix.programId.toBase58()),
    accounts: ix.keys.map((k: any) => ({
      address: address(k.pubkey.toBase58()),
      role: k.isSigner ? (k.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : (k.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY),
    })),
    data: new Uint8Array(ix.data),
  };
}

export interface HedgeMarket {
  address: string;
  name: string;
  authority: string;
  yesMint: string;
  noMint: string;
  endTs: number;          // trading cutoff (unix seconds)
  resolved: boolean;
  winningSide: 0 | 1 | 2; // 0 unresolved, 1 YES, 2 NO
  priceYes: number;       // current YES probability (0..1), accrual-aware
  raw: any;               // decoded MarketAccount, for exact quotes
}

export interface Deps {
  sdk: any;               // the @pm-amm/sdk module
  web3: any;              // the @solana/web3.js module (same copy the SDK uses)
  spl: any;               // the @solana/spl-token module
  connection: any;        // web3.js Connection
  collateralMint?: string;
}

export function createPmAmm({ sdk, web3, spl, connection, collateralMint = USDC_MAINNET }: Deps) {
  const programId = new web3.PublicKey(PM_AMM_PROGRAM);
  const mint = new web3.PublicKey(collateralMint);
  const client = sdk.PmAmmClient.readOnly(connection, programId, mint);
  const pk = (s: string) => new web3.PublicKey(s);

  function decode(addr: string, a: any, now = Date.now() / 1000): HedgeMarket {
    const end = a.endTs.toNumber();
    let priceYes = NaN;
    try { priceYes = marketState(a, Math.min(now, end - 1)).price; } catch { /* empty pool */ }
    return {
      address: addr, name: sdk.decodeName(a.name), authority: a.authority.toBase58(),
      yesMint: a.yesMint.toBase58(), noMint: a.noMint.toBase58(), endTs: end,
      resolved: a.resolved, winningSide: a.winningSide, priceYes, raw: a,
    };
  }

  return {
    client,
    /** Fetch markets in one RPC call; missing or foreign accounts are dropped. */
    async fetchMarkets(addresses: string[]): Promise<HedgeMarket[]> {
      if (!addresses.length) return [];
      const infos: any[] = [];
      for (let i = 0; i < addresses.length; i += 100) infos.push(...(await connection.getMultipleAccountsInfo(addresses.slice(i, i + 100).map(pk))));
      const out: HedgeMarket[] = [];
      infos.forEach((info: any, i: number) => {
        if (!info || info.owner.toBase58() !== PM_AMM_PROGRAM) return;
        try {
          const a = client.program.coder.accounts.decode('market', info.data);
          if (a.collateralMint.toBase58() !== collateralMint) return;
          out.push(decode(addresses[i], a));
        } catch { /* not a market */ }
      });
      return out;
    },

    /** Decode raw market accounts (e.g. from getProgramAccounts). */
    decodeRaw(rows: { address: string; data: Uint8Array }[]): HedgeMarket[] {
      const out: HedgeMarket[] = [];
      for (const r of rows) {
        try {
          const a = client.program.coder.accounts.decode('market', Buffer.from(r.data));
          if (a.collateralMint.toBase58() === collateralMint) out.push(decode(r.address, a));
        } catch { /* not a market */ }
      }
      return out;
    },

    /** USDC (raw) held in each market's vault, i.e. the pool size. */
    async vaultBalances(markets: HedgeMarket[]): Promise<number[]> {
      const vaults = markets.map((m) => m.raw.vault);
      const infos: any[] = [];
      for (let i = 0; i < vaults.length; i += 100) infos.push(...(await connection.getMultipleAccountsInfo(vaults.slice(i, i + 100))));
      return infos.map((info) => (info && info.data.length >= 72 ? Number(Buffer.from(info.data).readBigUInt64LE(64)) : 0));
    },

    /** Exact quote (2% fee included) for a USDC -> outcome buy, raw 6dp units. */
    quoteBuy(m: HedgeMarket, outcome: 'yes' | 'no', amountIn: number): number {
      return amountIn > 0 ? quoteSwap(m.raw, outcome === 'yes' ? 'usdcToYes' : 'usdcToNo', amountIn).out : 0;
    },
    /** Exact quote for selling outcome tokens back to USDC, raw 6dp units. */
    quoteSell(m: HedgeMarket, outcome: 'yes' | 'no', tokensIn: number): number {
      return tokensIn > 0 ? quoteSwap(m.raw, outcome === 'yes' ? 'yesToUsdc' : 'noToUsdc', tokensIn).out : 0;
    },
    minOut: (out: number, slippageBps: number) => minOutput({ out, fee: 0 } as any, slippageBps),

    /** ATA create-idempotent for both outcome mints (swap requires both) + the swap itself. */
    async buildSwap(owner: string, m: HedgeMarket, direction: string, amountIn: number, minOut: number): Promise<Instruction[]> {
      const o = pk(owner);
      const atas = [m.yesMint, m.noMint].map((x) => {
        const mintPk = pk(x);
        return toKit(spl.createAssociatedTokenAccountIdempotentInstruction(o, spl.getAssociatedTokenAddressSync(mintPk, o), o, mintPk));
      });
      const swap = await client.ix.swap({ signer: o, market: pk(m.address), direction, amountIn, minOutput: minOut, creatorAuthority: pk(m.authority) });
      return [...atas, toKit(swap)];
    },

    async buildClaim(owner: string, m: HedgeMarket, amount: number): Promise<Instruction[]> {
      return [toKit(await client.ix.claimWinnings({ signer: pk(owner), market: pk(m.address), amount }))];
    },

    /** Owner balances of YES / NO tokens (raw), keyed by market address. */
    async balances(owner: string, markets: HedgeMarket[]): Promise<Record<string, { yes: number; no: number }>> {
      const out: Record<string, { yes: number; no: number }> = {};
      // Preferred: one getTokenAccountsByOwner call. Some RPCs abort it for wallets with many token
      // accounts, so fall back to probing the two ATAs per market in chunks of 100.
      try {
        const { value } = await connection.getTokenAccountsByOwner(pk(owner), { programId: spl.TOKEN_PROGRAM_ID });
        const held = new Map<string, number>();
        for (const { account } of value) {
          const d = Buffer.from(account.data);
          if (d.length < 72) continue;
          const mintKey = new web3.PublicKey(d.subarray(0, 32)).toBase58();
          held.set(mintKey, (held.get(mintKey) ?? 0) + Number(d.readBigUInt64LE(64)));
        }
        for (const m of markets) out[m.address] = { yes: held.get(String(m.yesMint)) ?? 0, no: held.get(String(m.noMint)) ?? 0 };
        return out;
      } catch { /* fall back below */ }
      const o = pk(owner);
      const atas = markets.flatMap((m) => [m.yesMint, m.noMint].map((x) => spl.getAssociatedTokenAddressSync(pk(x), o)));
      const infos: any[] = [];
      for (let i = 0; i < atas.length; i += 100) infos.push(...(await connection.getMultipleAccountsInfo(atas.slice(i, i + 100))));
      const amt = (info: any) => (info && info.data.length >= 72 ? Number(Buffer.from(info.data).readBigUInt64LE(64)) : 0);
      markets.forEach((m, i) => { out[m.address] = { yes: amt(infos[2 * i]), no: amt(infos[2 * i + 1]) }; });
      return out;
    },

    usdcAta: (owner: string): Address => address(spl.getAssociatedTokenAddressSync(mint, pk(owner)).toBase58()),
    outcomeAta: (owner: string, m: HedgeMarket, outcome: 'yes' | 'no'): Address =>
      address(spl.getAssociatedTokenAddressSync(pk(outcome === 'yes' ? m.yesMint : m.noMint), pk(owner)).toBase58()),
  };
}

export type PmAmm = ReturnType<typeof createPmAmm>;
export { ATA_PROGRAM, TOKEN_PROGRAM };
