// Operator helpers shared by ops scripts. Node only.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createKeyPairSignerFromBytes, createSolanaRpc, partiallySignTransaction, getBase64EncodedWireTransaction, getSignatureFromTransaction, compileTransaction } from '@solana/kit';
import { createPmAmm, toKit } from '../app/src/lib/pmamm.ts';
import { buildMessage, computeBudget } from '../app/src/lib/tx.ts';
const require = createRequire(import.meta.url);
export const web3 = require('@solana/web3.js');
const sdk = require('@pm-amm/sdk');
const spl = require('@solana/spl-token');

export const RPC_URL = process.env.RPC_URL || 'https://api.mainnet-beta.solana.com';
export const CATALOG = process.env.CATALOG_PATH || new URL('../app/public/markets.json', import.meta.url);
export const rpc = createSolanaRpc(RPC_URL);
export const connection = new web3.Connection(RPC_URL, 'confirmed');
export const pm = createPmAmm({ sdk, web3, spl, connection });
export { toKit };

/** Cluster clock (what the program compares against), falling back to wall clock. */
export async function chainNow() {
  try {
    const { value } = await rpc.getAccountInfo('SysvarC1ock11111111111111111111111111111111', { encoding: 'base64', commitment: 'confirmed' }).send();
    return Number(Buffer.from(value.data[0], 'base64').readBigInt64LE(32)); // Clock.unix_timestamp
  } catch { return Math.floor(Date.now() / 1000); }
}

export function args() {
  const out = {};
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (!a[i].startsWith('--')) continue;
    const k = a[i].slice(2);
    out[k] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true;
  }
  return out;
}

export async function operator(path = process.env.OPERATOR_KEYPAIR || homedir() + '/.config/solana/id.json') {
  return createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))));
}

export const readCatalog = () => JSON.parse(readFileSync(CATALOG, 'utf8'));
export const writeCatalog = (c) => writeFileSync(CATALOG, JSON.stringify(c, null, 2) + '\n');

/** Simulate; send only when send=true. Returns { simulated, sig?, logs }. */
export async function run(label, ixs, signer, { send = false, units = 1_400_000, priority = 20_000 } = {}) {
  const { value: bh } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
  const tx = await partiallySignTransaction([signer.keyPair], compileTransaction(buildMessage(signer.address, bh, [...computeBudget(units, priority), ...ixs])));
  const b64 = getBase64EncodedWireTransaction(tx);
  const sim = await rpc.simulateTransaction(b64, { encoding: 'base64', commitment: 'confirmed' }).send();
  if (sim.value.err) {
    console.error(label + ': simulation failed', JSON.stringify(sim.value.err, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
    console.error((sim.value.logs ?? []).slice(-12).join('\n'));
    process.exit(1);
  }
  console.log(label + ': simulation ok (' + sim.value.unitsConsumed + ' CU)');
  if (!send) return { simulated: true };
  await rpc.sendTransaction(b64, { encoding: 'base64', skipPreflight: true }).send();
  const sig = getSignatureFromTransaction(tx);
  for (let i = 0; i < 90; i++) {
    const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
    if (st?.err) { console.error(label + ': failed on chain', sig, JSON.stringify(st.err)); process.exit(1); }
    if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') { console.log(label + ': confirmed', sig); return { sig }; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.error(label + ': not confirmed in time; check', sig); process.exit(1);
}
