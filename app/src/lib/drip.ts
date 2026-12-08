// Devnet test-funds drip for judges and new users: a small amount of devnet SOL (network fees + token
// account rent) and, as a fallback when the pm-AMM faucet is unavailable, some mUSDC. Runs server-side
// (Vercel function / Vite dev server) with a devnet-only keypair from HB_DRIP_KEY. Never used on mainnet.
import {
  AccountRole, address, appendTransactionMessageInstructions, createKeyPairSignerFromBytes,
  createTransactionMessage, getAddressEncoder, getBase64EncodedWireTransaction, getProgramDerivedAddress, pipe,
  setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners,
  getSignatureFromTransaction, type Instruction,
} from '@solana/kit';
import { createFallbackRpc } from './rpc.ts';

export const DEVNET_USDC = '3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ';
const SYSTEM = '11111111111111111111111111111111';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const DRIP_SOL = 0.05;          // ~25 hedged trades worth of fees + token-account rent
export const DRIP_USDC = 25;           // starter balance when the pm-AMM faucet is capped
export const SOL_LOW = 0.02;           // only top up wallets below this
export const USDC_LOW = 20;

const u64 = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b; };

export async function ata(owner: string, mint = DEVNET_USDC): Promise<string> {
  const enc = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({ programAddress: address(ATA), seeds: [enc.encode(address(owner)), enc.encode(address(TOKEN)), enc.encode(address(mint))] });
  return pda;
}

export function parseKey(raw: string): Uint8Array {
  const s = raw.trim();
  if (s.startsWith('[')) return Uint8Array.from(JSON.parse(s));
  throw new Error('HB_DRIP_KEY must be a JSON byte array (solana-keygen format)');
}

/** Per-key fixed window limiter (per server instance: best effort). */
export function createWindowLimiter(limit: number, windowMs: number, now = () => Date.now()) {
  const hits = new Map<string, number[]>();
  return (key: string) => {
    const t = now(), list = (hits.get(key) ?? []).filter((x) => t - x < windowMs);
    if (list.length >= limit) { hits.set(key, list); return false; }
    list.push(t); hits.set(key, list); if (hits.size > 5000) hits.clear(); return true;
  };
}

export function createDrip({ rpcUrls, key }: { rpcUrls: string[]; key: Uint8Array }) {
  const rpc = createFallbackRpc(rpcUrls);
  const signerP = createKeyPairSignerFromBytes(key);
  const perWallet = createWindowLimiter(2, 6 * 3600_000);
  const perIp = createWindowLimiter(6, 3600_000);

  return async function drip(wallet: string, wantUsdc: boolean, ip: string): Promise<{ status: number; body: any }> {
    let to: string;
    try { to = address(wallet); } catch { return { status: 400, body: { ok: false, error: 'Invalid wallet address.' } }; }
    const signer = await signerP;
    const [solBal, usdcBal] = await Promise.all([
      rpc.getBalance(address(to), { commitment: 'confirmed' }).send().then((r) => Number(r.value) / 1e9),
      rpc.getTokenAccountBalance(address(await ata(to)), { commitment: 'confirmed' }).send().then((r) => Number(r.value.amount) / 1e6).catch(() => 0),
    ]);
    const sendSol = solBal < SOL_LOW;
    const needsUsdc = wantUsdc && usdcBal < USDC_LOW;
    if (!sendSol && !needsUsdc) return { status: 200, body: { ok: true, sol: 0, usdc: 0, note: 'Wallet already has enough test funds.' } };
    if (!perWallet(to) || !perIp(ip)) return { status: 429, body: { ok: false, error: 'Test funds were already sent recently. Try again in a few hours.' } };

    const src = needsUsdc ? await ata(signer.address) : null;
    const reserve = src ? await rpc.getTokenAccountBalance(address(src), { commitment: 'confirmed' }).send()
      .then(r => Number(r.value.amount) / 1e6).catch(() => 0) : 0;
    const sendUsdc = src !== null && reserve >= DRIP_USDC;
    const warning = needsUsdc && !sendUsdc ? 'The backup test USDC reserve is unavailable.' : undefined;
    if (!sendSol && !sendUsdc) return { status: 503, body: { ok: false, error: warning } };

    const ixs: Instruction[] = [];
    if (sendSol) {
      const data = new Uint8Array(12); new DataView(data.buffer).setUint32(0, 2, true); data.set(u64(BigInt(Math.round(DRIP_SOL * 1e9))), 4);
      ixs.push({ programAddress: address(SYSTEM), accounts: [{ address: signer.address, role: AccountRole.WRITABLE_SIGNER, signer } as any, { address: address(to), role: AccountRole.WRITABLE }], data });
    }
    if (sendUsdc) {
      const dest = await ata(to);
      ixs.push({ programAddress: address(ATA), accounts: [
        { address: signer.address, role: AccountRole.WRITABLE_SIGNER, signer } as any, { address: address(dest), role: AccountRole.WRITABLE },
        { address: address(to), role: AccountRole.READONLY }, { address: address(DEVNET_USDC), role: AccountRole.READONLY },
        { address: address(SYSTEM), role: AccountRole.READONLY }, { address: address(TOKEN), role: AccountRole.READONLY },
      ], data: new Uint8Array([1]) });
      const data = new Uint8Array(10); data[0] = 12; data.set(u64(BigInt(DRIP_USDC * 1e6)), 1); data[9] = 6;
      ixs.push({ programAddress: address(TOKEN), accounts: [
        { address: address(src), role: AccountRole.WRITABLE }, { address: address(DEVNET_USDC), role: AccountRole.READONLY },
        { address: address(dest), role: AccountRole.WRITABLE }, { address: signer.address, role: AccountRole.READONLY_SIGNER, signer } as any,
      ], data });
    }
    const { value: bh } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
    const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayerSigner(signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m), (m) => appendTransactionMessageInstructions(ixs, m));
    const tx = await signTransactionMessageWithSigners(msg);
    const sig = getSignatureFromTransaction(tx);
    await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: 'base64', preflightCommitment: 'confirmed' }).send();
    return { status: 200, body: { ok: true, signature: sig, sol: sendSol ? DRIP_SOL : 0, usdc: sendUsdc ? DRIP_USDC : 0, warning } };
  };
}

/** Shared HTTP handler for Vercel and the Vite dev server. */
export async function handleDrip(drip: ReturnType<typeof createDrip> | null, method: string, raw: string, ip: string): Promise<{ status: number; body: any }> {
  if (method !== 'POST') return { status: 405, body: { ok: false, error: 'POST only' } };
  if (!drip) return { status: 503, body: { ok: false, error: 'Test funds are not configured on this deployment.' } };
  let j: any; try { j = JSON.parse(raw); } catch { return { status: 400, body: { ok: false, error: 'Bad JSON' } }; }
  try { return await drip(String(j?.wallet ?? ''), !!j?.usdc, ip); }
  catch (e) { return { status: 502, body: { ok: false, error: 'Could not send test funds right now: ' + String((e as Error).message ?? e).slice(0, 120) } }; }
}
