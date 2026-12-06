// Wallet Standard discovery and signing. No adapter libraries: any Solana wallet that implements
// standard:connect + solana:signTransaction for mainnet shows up.
import { getWallets } from '@wallet-standard/app';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import { CHAIN } from './config';

export interface Connected { wallet: Wallet; account: WalletAccount }

const usable = (w: Wallet) => w.chains.includes(CHAIN as any) && 'standard:connect' in w.features && 'solana:signTransaction' in w.features;

export function watchWallets(cb: (ws: Wallet[]) => void): () => void {
  const api = getWallets();
  const emit = () => cb(api.get().filter(usable));
  emit();
  const off1 = api.on('register', emit), off2 = api.on('unregister', emit);
  return () => { off1(); off2(); };
}

export async function connect(wallet: Wallet, silent = false): Promise<Connected | null> {
  const { accounts } = await (wallet.features['standard:connect'] as any).connect({ silent });
  const account = accounts.find((a: WalletAccount) => a.chains.includes(CHAIN as any)) ?? accounts[0];
  return account ? { wallet, account } : null;
}

export async function disconnect(c: Connected) {
  await (c.wallet.features['standard:disconnect'] as any)?.disconnect?.();
}

export async function signTransaction(c: Connected, tx: Uint8Array): Promise<Uint8Array> {
  const [out] = await (c.wallet.features['solana:signTransaction'] as any).signTransaction({ account: c.account, transaction: tx, chain: CHAIN });
  return out.signedTransaction;
}
