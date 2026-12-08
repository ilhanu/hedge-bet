// Venue clients + the one send path every action uses: build -> simulate -> sign -> send -> confirm.
import { Connection, PublicKey } from '@solana/web3.js';
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { PmAmmClient, decodeName } from '@pm-amm/sdk';
import type { Instruction } from '@solana/kit';
import type { Phoenix } from './lib/phoenix.ts';
import { paperBook, paperMarket } from './lib/phoenix-reads';
import { createPmAmm } from './lib/pmamm.ts';
import { openInstructions, type Executable } from './lib/plan.ts';
import { discoverMarkets, parseTerms, type Market, type Asset } from './lib/discover.ts';
import { createFallbackFetch, createFallbackRpc } from './lib/rpc.ts';
import { createFeed } from './lib/feed.ts';
import { emptyAccount, openPaper, oppositeSize, reducePaper, type PaperAccount } from './lib/paper.ts';
import { COLLATERAL_MINT, FAUCET_URL, PAPER_PERPS, PHOENIX_RPC_URL, PRIORITY_MICROLAMPORTS, RPC_URLS } from './config';
import { signTransaction, type Connected } from './wallet';

/** pm-AMM swaps run the pm-AMM math on chain and can use well over 600k CU. */
export const SWAP_CU = 1_400_000;

export const rpc = createFallbackRpc(RPC_URLS);
export const connection = new Connection(RPC_URLS[0], { commitment: 'confirmed', fetch: createFallbackFetch(RPC_URLS) as any });
function marketVenue(symbol: Asset) {
  const feed = createFeed({ symbol });
  let sdk: Promise<Phoenix> | undefined;
  const trading = () => sdk ??= import('./lib/phoenix').then(({ createPhoenix }) =>
    createPhoenix({ rpcUrl: PHOENIX_RPC_URL, symbol })).catch(e => { sdk = undefined; throw e; });
  const phx = {
    market: async () => PAPER_PERPS ? paperMarket(symbol) : (await trading()).market(),
    book: async () => feed.freshBook() ?? (PAPER_PERPS ? paperBook(symbol) : (await trading()).book()),
  };
  return { feed, phx, trading };
}
const solVenue = marketVenue('SOL');
let btcVenue: ReturnType<typeof marketVenue> | undefined;
export const venueFor = (asset: Asset) => asset === 'SOL' ? solVenue : (btcVenue ??= marketVenue('BTC'));
export const { phx, trading } = solVenue;
export const pm = createPmAmm({ sdk: { PmAmmClient, decodeName }, web3: { PublicKey },
  spl: { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID }, connection, collateralMint: COLLATERAL_MINT });

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));

/** Shared, CDN-cached scan (GET /api/scan); null -> the caller scans the chain directly. */
const scanViaApi = async (prefix: string) => {
  const r = await fetch('/api/scan?prefix=' + encodeURIComponent(prefix) + '&mint=' + COLLATERAL_MINT);
  if (!r.ok) throw new Error('scan ' + r.status);
  const j = await r.json();
  if (!Array.isArray(j.rows)) throw new Error('scan: bad response');
  return j.rows;
};

/** Open markets for the asset, plus previously traded markets (e.g. expired ones to claim). */
export async function loadMarkets(extra: string[] = [], asset: Asset = "SOL"): Promise<Market[]> {
  const found = await discoverMarkets(rpc, pm, COLLATERAL_MINT, scanViaApi, asset);
  const missing = extra.filter((a) => !found.some((m) => m.address === a));
  const more = missing.length ? await pm.fetchMarkets(missing) : [];
  return [...found, ...more.map((m) => ({ ...m, terms: parseTerms(m.name, asset), poolUsd: 0 }))];
}

/** Wallet mUSDC. 0 when the token account does not exist yet; null when the RPC failed (unknown, not zero). */
export async function usdcBalance(owner: string): Promise<number | null> {
  const ata = pm.usdcAta(owner);
  try {
    const r = await rpc.getTokenAccountBalance(ata).send();
    return Number(r.value.amount) / 1e6;
  } catch {
    try { const { value } = await rpc.getAccountInfo(ata, { encoding: 'base64' }).send(); return value ? null : 0; } catch { return null; }
  }
}

export async function solBalance(owner: string): Promise<number | null> {
  try { return Number((await rpc.getBalance(owner as any, { commitment: 'confirmed' }).send()).value) / 1e9; } catch { return null; }
}

/** Human-readable reason from simulation logs. */
export function explain(logs: readonly string[] | null | undefined, err: unknown): string {
  const text = (logs ?? []).join('\n');
  if (/SlippageExceeded|slippage/i.test(text)) return 'Price moved past your slippage limit. Nothing was executed; try again.';
  if (/OracleMarkPriceUnavailable|stale/i.test(text)) return 'Phoenix price feed is stale right now. Nothing was executed; try again shortly.';
  if (/insufficient funds|InsufficientFunds|0x1\b/i.test(text)) return 'Not enough USDC or SOL for this transaction.';
  if (/Trading.*closed|MarketClosed|cutoff/i.test(text)) return 'This hedge market has stopped trading.';
  if (/min.*fill|did not fill|IOC/i.test(text)) return 'The perp order could not fill completely at your price limit. Nothing was executed.';
  return 'Simulation failed: ' + JSON.stringify(err, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
}

export class TxError extends Error {
  logs: readonly string[];
  constructor(message: string, logs: readonly string[] = []) { super(message); this.logs = logs; }
}

/** Simulate, sign with the wallet, send, wait for confirmation. Returns the signature. */
export async function sendIxs(c: Connected, ixs: Instruction[], units = 1_200_000, onStage?: (s: string, sig?: string) => void): Promise<string> {
  const { buildMessage, computeBudget, MAX_TX_BYTES, compileTransaction, getBase64EncodedWireTransaction, getTransactionEncoder } = await import('./wire');
  const owner = c.account.address;
  const { value: bh } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
  const tx = compileTransaction(buildMessage(owner, bh, [...computeBudget(units, PRIORITY_MICROLAMPORTS), ...ixs]));
  const wire = new Uint8Array(getTransactionEncoder().encode(tx));
  if (wire.length > MAX_TX_BYTES) throw new TxError('Transaction too large (' + wire.length + ' bytes).');
  onStage?.('simulating');
  const sim = await rpc.simulateTransaction(getBase64EncodedWireTransaction(tx), { encoding: 'base64', sigVerify: false, commitment: 'confirmed' }).send();
  if (sim.value.err) throw new TxError(explain(sim.value.logs, sim.value.err), sim.value.logs ?? []);
  onStage?.('signing');
  const signed = await signTransaction(c, wire);
  onStage?.('sending');
  const sig = await rpc.sendTransaction(b64(signed) as any, { encoding: 'base64', skipPreflight: true, maxRetries: 0n }).send();
  onStage?.('confirming', sig);
  for (;;) {
    const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
    if (st?.err) throw new TxError('Transaction failed on chain: ' + JSON.stringify(st.err));
    if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') return sig;
    const height = await rpc.getBlockHeight({ commitment: 'confirmed' }).send();
    if (height > bh.lastValidBlockHeight) throw new TxError('Transaction expired before landing. Nothing was executed; try again.');
    await rpc.sendTransaction(b64(signed) as any, { encoding: 'base64', skipPreflight: true, maxRetries: 0n }).send().catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
  }
}

/** Phoenix onboarding: the wallet signs, Phoenix co-signs as onboarder and submits. */
export async function activatePhoenix(c: Connected): Promise<string> {
  const { buildMessage, compileTransaction, getTransactionEncoder } = await import('./wire');
  const owner = c.account.address;
  const { ixs } = await (await trading()).buildOnboarding(owner);
  const { value: bh } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
  const tx = compileTransaction(buildMessage(owner, bh, ixs));
  const signed = await signTransaction(c, new Uint8Array(getTransactionEncoder().encode(tx)));
  const r: any = await (await trading()).sendOnboarding(owner, b64(signed));
  return r.signature;
}

export interface TestFunds { usdc: number; sol: number; sigs: string[]; problems: string[] }

/**
 * Devnet onboarding in one click: 1,000 mUSDC from the pm-AMM faucet, then our /api/drip for devnet SOL
 * (fees + token accounts; the pm-AMM faucet has no SOL) and mUSDC if the faucet refused.
 */
export async function getTestFunds(owner: string, need: { usdc: boolean; sol: boolean }): Promise<TestFunds> {
  const out: TestFunds = { usdc: 0, sol: 0, sigs: [], problems: [] };
  let faucetProblem: string | null = null;
  if (need.usdc) {
    try { const sig = await faucet(owner); out.usdc += 1000; if (sig) out.sigs.push(sig); }
    catch (e) { faucetProblem = String((e as Error).message).replace(/^Faucet failed: /, 'pm-AMM faucet: '); }
  }
  if (need.sol || faucetProblem) {
    try {
      const r = await fetch('/api/drip', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wallet: owner, usdc: !!faucetProblem }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.ok) {
        out.sol += j.sol ?? 0; out.usdc += j.usdc ?? 0;
        if (j.signature) out.sigs.push(j.signature);
        if (j.warning) out.problems.push(j.warning);
      }
      else out.problems.push(j.error ?? 'Test funds unavailable (' + r.status + ').');
    } catch { out.problems.push('Test funds service unreachable.'); }
  }
  if (faucetProblem && !out.usdc) out.problems.unshift(faucetProblem);
  return out;
}

/** Devnet faucet: 1,000 mUSDC to the wallet. */
export async function faucet(owner: string): Promise<string> {
  const r = await fetch(FAUCET_URL + '/api/faucet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wallet: owner }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error('Faucet failed: ' + (j.error || r.status));
  return j.signature;
}

const paperKey = (owner: string, asset: Asset) => asset === 'SOL' ? 'hb.paper.' + owner : 'hb.paper.BTC.' + owner;
export const loadPaper = (owner: string, asset: Asset = "SOL"): PaperAccount => JSON.parse(localStorage.getItem(paperKey(owner, asset)) || 'null') ?? emptyAccount();
export const savePaper = (owner: string, a: PaperAccount, asset: Asset = "SOL") => localStorage.setItem(paperKey(owner, asset), JSON.stringify(a));

/**
 * Open a planned trade. Mainnet: one atomic transaction (Phoenix IOC + optional hedge).
 * Devnet: the hedge is a real devnet swap; the perp is simulated and only recorded after the
 * swap confirms, so a failed hedge never leaves a dangling perp.
 */
export async function executeOpen(c: Connected, plan: Executable, onStage?: (s: string, sig?: string) => void, triggers: { tp?: number; sl?: number } = {}, asset: Asset = "SOL"): Promise<{ sig: string | null; child?: number; hedgeOnly?: boolean }> {
  const owner = c.account.address;
  if (!PAPER_PERPS) {
    if (asset !== "SOL") throw new Error("BTC is only enabled in the devnet demo.");
    const { ixs, child } = await openInstructions(await trading(), pm, owner, plan);
    return { sig: await sendIxs(c, ixs, 1_200_000, onStage), child };
  }
  const before = loadPaper(owner, asset);
  const { side, size, avgPrice: entry, margin, liquidation, fee } = plan.perp;
  const totalSize = size + (plan.reduction?.size ?? 0);
  if (Math.abs(Math.min(totalSize, oppositeSize(before, side)) - (plan.reduction?.size ?? 0)) > 1e-9)
    throw new Error('Your paper position changed. Review the refreshed order before trading.');
  const reduce = (a: PaperAccount) => plan.reduction ? reducePaper(a, side, plan.reduction) : a;
  const position = { side, size, entry, margin, liquidation, fee, hedge: null, ...triggers };
  if (size > 0) openPaper(reduce(before), position); // verify balance before sending the hedge
  if (!plan.hedge || !plan.market) {
    const reduced = reduce(before);
    savePaper(owner, size > 0 ? openPaper(reduced, position) : reduced, asset);
    return { sig: null };
  }
  let sig: string | null = null;
  if (plan.hedge && plan.market) {
    const dir = plan.hedge.outcome === 'yes' ? 'usdcToYes' : 'usdcToNo';
    sig = await sendIxs(c, await pm.buildSwap(owner, plan.market, dir, plan.amountIn, plan.minOut), SWAP_CU, onStage);
  }
  const hedge = plan.hedge && plan.market && sig ? { market: plan.market.address, name: plan.market.name, outcome: plan.hedge.outcome, tokens: plan.hedge.tokens, premium: plan.hedge.premium, sig } : null;
  const current = loadPaper(owner, asset);
  const reduced = reduce(current);
  // A TP/SL, liquidation or another tab can change the paper account while a wallet prompt is open.
  // Keep the confirmed token purchase but never book a paper trade against an obsolete position.
  if (hedge && (Math.abs(Math.min(totalSize, oppositeSize(current, side)) - (plan.reduction?.size ?? 0)) > 1e-9 ||
    reduced.balance + 1e-9 < margin + fee)) {
    savePaper(owner, { ...current, detachedHedges: [...(current.detachedHedges ?? []), hedge] }, asset);
    return { sig, hedgeOnly: true };
  }
  savePaper(owner, openPaper(reduced, { ...position, hedge }), asset);
  return { sig };
}
