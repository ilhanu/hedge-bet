// Wallet Standard discovery, connection and signing. No adapter libraries: any Solana wallet that
// implements standard:connect + solana:signTransaction for our cluster shows up.
//
// The last wallet is remembered (name only) and reconnected silently on load; wallets that support
// standard:events keep the account in sync when the user switches or disconnects inside the wallet.
import { getWallets } from '@wallet-standard/app';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import { CHAIN } from './config';

export interface Connected { wallet: Wallet; account: WalletAccount }

const LAST = 'hb.wallet';
const supportsChain = (w: Wallet) => w.chains.some((c) => c === CHAIN || c === 'solana:mainnet' || c === 'solana:devnet');
// We send v0 transactions (they fit in 1,232 bytes and every current wallet signs them).
const signsV0 = (w: Wallet) => { const v = (w.features['solana:signTransaction'] as any)?.supportedTransactionVersions; return !v || [...v].some((x: unknown) => x === 0); };
const usable = (w: Wallet) => supportsChain(w) && 'standard:connect' in w.features && 'solana:signTransaction' in w.features && signsV0(w);

export function watchWallets(cb: (ws: Wallet[]) => void): () => void {
  const api = getWallets();
  const emit = () => cb(api.get().filter(usable));
  emit();
  const off1 = api.on('register', emit), off2 = api.on('unregister', emit);
  return () => { off1(); off2(); };
}

const pickAccount = (accounts: readonly WalletAccount[]) => accounts.find((a) => a.chains.includes(CHAIN as any)) ?? accounts[0] ?? null;

export async function connect(wallet: Wallet, silent = false): Promise<Connected | null> {
  const { accounts } = await (wallet.features['standard:connect'] as any).connect(silent ? { silent: true } : undefined);
  const account = pickAccount(accounts?.length ? accounts : wallet.accounts);
  if (!account) return null;
  localStorage.setItem(LAST, wallet.name);
  return { wallet, account };
}

export async function disconnect(c: Connected) {
  localStorage.removeItem(LAST);
  try { await (c.wallet.features['standard:disconnect'] as any)?.disconnect?.(); } catch { /* wallet already gone */ }
}

export const lastWalletName = () => localStorage.getItem(LAST);

/** Reconnect the remembered wallet without a prompt. Resolves null if it is not authorised any more. */
export async function autoConnect(wallets: Wallet[]): Promise<Connected | null> {
  const name = lastWalletName();
  const w = name && wallets.find((x) => x.name === name);
  if (!w) return null;
  try { return await connect(w, true); } catch { return null; }
}

/** Follow account switches/disconnects made inside the wallet. */
export function onAccountChange(c: Connected, cb: (next: Connected | null) => void): () => void {
  const events = c.wallet.features['standard:events'] as any;
  if (!events?.on) return () => {};
  return events.on('change', (props: { accounts?: readonly WalletAccount[] }) => {
    if (!props.accounts) return;
    const a = pickAccount(props.accounts);
    cb(a ? { wallet: c.wallet, account: a } : null);
  });
}

export async function signTransaction(c: Connected, tx: Uint8Array): Promise<Uint8Array> {
  const [out] = await (c.wallet.features['solana:signTransaction'] as any).signTransaction({ account: c.account, transaction: tx, chain: CHAIN });
  return out.signedTransaction;
}

export const isRejection = (e: unknown) => (e as any)?.code === 4001 || /user rejected|rejected the request|request rejected|user denied|user cancel|declined|approval denied/i.test(String((e as any)?.message ?? e ?? ''));

/** Friendly text for wallet errors (rejections are not failures). */
export function walletError(e: unknown): string {
  const m = String((e as any)?.message ?? e ?? '');
  if (isRejection(e)) return 'Request cancelled in your wallet.';
  return m || 'The wallet returned an error.';
}
