// Fixture wallet: an ed25519 test key generated in this browser for the fixture cluster only.
// It never holds funds and is never used on devnet or mainnet. Real wallets connect through
// Wallet Standard in the devnet build; nothing else in the app touches key material.
import { ed25519 } from '@noble/curves/ed25519.js';
import { getBase58Decoder } from '@solana/kit';

const KEY = 'hb.fixture-wallet.v1';
const hex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
const unhex = (s: string) => Uint8Array.from(s.match(/../g)!.map(x => parseInt(x, 16)));
export const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
export const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

export interface FixtureWallet { address: string; sign(message: Uint8Array): Uint8Array }

function fromSecret(secret: Uint8Array): FixtureWallet {
  const address = getBase58Decoder().decode(ed25519.getPublicKey(secret));
  return { address, sign: message => ed25519.sign(message, secret) };
}
export function loadWallet(): FixtureWallet | null {
  const s = localStorage.getItem(KEY);
  return s && /^[0-9a-f]{64}$/.test(s) ? fromSecret(unhex(s)) : null;
}
export function createWallet(): FixtureWallet {
  const secret = ed25519.utils.randomSecretKey();
  localStorage.setItem(KEY, hex(secret));
  return fromSecret(secret);
}
export function forgetWallet() { localStorage.removeItem(KEY); }

/** Legacy wire layout: shortvec(1) || signature || message bytes exactly as reviewed. */
export function signTransaction(wallet: FixtureWallet, messageB64: string): string {
  const message = unb64(messageB64);
  const signature = wallet.sign(message);
  const wire = new Uint8Array(1 + 64 + message.length);
  wire[0] = 1; wire.set(signature, 1); wire.set(message, 65);
  return b64(wire);
}
export const signText = (wallet: FixtureWallet, text: string) => b64(wallet.sign(new TextEncoder().encode(text)));
