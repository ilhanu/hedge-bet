// Venue clients + the one send path every action uses: build -> simulate -> sign -> send -> confirm.
import * as web3 from '@solana/web3.js';
import * as spl from '@solana/spl-token';
import * as sdk from '@pm-amm/sdk';
import { compileTransaction, createSolanaRpc, getBase64EncodedWireTransaction, getTransactionEncoder, type Instruction } from '@solana/kit';
import { createPhoenix } from './lib/phoenix.ts';
import { createPmAmm } from './lib/pmamm.ts';
import { buildMessage, computeBudget, MAX_TX_BYTES } from './lib/tx.ts';
import type { CatalogEntry, Market } from './lib/plan.ts';
import { CATALOG_URL, MARKET_AUTHORITY, PRIORITY_MICROLAMPORTS, RPC_URL } from './config';
import { signTransaction, type Connected } from './wallet';

export const rpc = createSolanaRpc(RPC_URL);
export const connection = new web3.Connection(RPC_URL, 'confirmed');
export const phx = createPhoenix({ rpcUrl: RPC_URL });
export const pm = createPmAmm({ sdk, web3, spl, connection });

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));

/** Reviewed markets from the catalog, verified against chain (authority, collateral, terms). */
export async function loadMarkets(): Promise<Market[]> {
  const entries: CatalogEntry[] = await fetch(CATALOG_URL, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : []));
  const live = await pm.fetchMarkets(entries.map((e) => e.address));
  return live.flatMap((m) => {
    const e = entries.find((x) => x.address === m.address)!;
    if (MARKET_AUTHORITY && m.authority !== MARKET_AUTHORITY) return [];
    if (m.endTs !== e.endTs) return [];
    return [{ ...m, strike: e.strike }];
  });
}

export async function usdcBalance(owner: string): Promise<number> {
  try {
    const r = await rpc.getTokenAccountBalance(pm.usdcAta(owner)).send();
    return Number(r.value.amount) / 1e6;
  } catch { return 0; }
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
export async function sendIxs(c: Connected, ixs: Instruction[], units = 1_200_000, onStage?: (s: string) => void): Promise<string> {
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
  onStage?.('confirming');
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
  const owner = c.account.address;
  const { ixs } = await phx.buildOnboarding(owner);
  const { value: bh } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
  const tx = compileTransaction(buildMessage(owner, bh, ixs));
  const signed = await signTransaction(c, new Uint8Array(getTransactionEncoder().encode(tx)));
  const r: any = await phx.sendOnboarding(owner, b64(signed));
  return r.signature;
}
