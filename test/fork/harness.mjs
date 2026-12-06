// Mainnet-fork end-to-end check (Surfpool, --skip-signature-verification). No real funds.
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createSolanaRpc, generateKeyPairSigner, pipe, createTransactionMessage, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions, compileTransaction,
  partiallySignTransaction, getBase64EncodedWireTransaction, getSignatureFromTransaction } from '@solana/kit';
import { createPmAmm, toKit, USDC_MAINNET } from '../../app/src/lib/pmamm.ts';
import { createPhoenix } from '../../app/src/lib/phoenix.ts';
import { computeBudget } from '../../app/src/lib/tx.ts';
const require = createRequire(import.meta.url);
const web3 = require('@solana/web3.js');
const sdk = require('@pm-amm/sdk');
const spl = require('@solana/spl-token');

export const LOCAL = process.env.FORK_URL || 'http://127.0.0.1:18899';
export const rpc = createSolanaRpc(LOCAL);
export const connection = new web3.Connection(LOCAL, 'confirmed');
export const pm = createPmAmm({ sdk, web3, spl, connection });
export const phx = createPhoenix({ rpcUrl: LOCAL });

/** Start a fresh fork (time travel in one run would leave Phoenix prices stale for the next). */
export async function startFork() {
  const proc = spawn(fileURLToPath(new URL('./surfpool.sh', import.meta.url)), [], { stdio: 'ignore', detached: true });
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(LOCAL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' }); if (r.ok) return () => { try { process.kill(-proc.pid, 'SIGTERM'); } catch {} }; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('surfpool did not start (is it on PATH?)');
}

export const J = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x));

export async function cheat(method, params) {
  const r = await fetch(LOCAL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(method + ': ' + JSON.stringify(r.error));
  return r.result;
}

export async function send(ixs, payer, extra = [], cu = 1_400_000) {
  ixs = [...computeBudget(cu), ...ixs];
  const { value: bh } = await rpc.getLatestBlockhash().send();
  const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(payer.address, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m), (m) => appendTransactionMessageInstructions(ixs, m));
  const tx = await partiallySignTransaction([payer.keyPair, ...extra.map((s) => s.keyPair)], compileTransaction(msg));
  const b64 = getBase64EncodedWireTransaction(tx);
  const sim = await rpc.simulateTransaction(b64, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: false }).send();
  if (sim.value.err) return { ok: false, err: sim.value.err, logs: sim.value.logs, bytes: Buffer.from(b64, 'base64').length };
  await rpc.sendTransaction(b64, { encoding: 'base64', skipPreflight: true }).send();
  const sig = getSignatureFromTransaction(tx);
  for (let i = 0; i < 60; i++) {
    const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
    if (st && st.confirmationStatus) return st.err ? { ok: false, err: st.err, sig } : { ok: true, sig, bytes: Buffer.from(b64, 'base64').length, cu: sim.value.unitsConsumed };
    await new Promise((r) => setTimeout(r, 250));
  }
  return { ok: false, err: 'timeout', sig };
}

export async function usdcBalance(owner) {
  const ata = spl.getAssociatedTokenAddressSync(new web3.PublicKey(USDC_MAINNET), new web3.PublicKey(owner));
  const info = await connection.getAccountInfo(ata);
  return info ? Number(info.data.readBigUInt64LE(64)) / 1e6 : 0;
}

export async function fund(signer, usdc) {
  await cheat('surfnet_setAccount', [signer.address, { lamports: 10_000_000_000 }]);
  await cheat('surfnet_setTokenAccount', [signer.address, USDC_MAINNET, { amount: Math.round(usdc * 1e6) }]);
}

/** Operator: create + seed a "SOL below $K" market ending in hours. */
export async function createMarket(operator, strike, hours, liquidity, initialPriceBps) {
  const now = Number((await rpc.getBlockTime(await rpc.getSlot().send()).send()) ?? Math.floor(Date.now() / 1000));
  const endTs = now + Math.round(hours * 3600);
  const marketId = Date.now();
  const auth = new web3.PublicKey(operator.address);
  const init = await pm.client.ix.initializeMarket({ authority: auth, marketId, endTs, name: 'SOL below $' + strike, initialPriceBps });
  let r = await send([toKit(init)], operator);
  if (!r.ok) throw new Error('init ' + J(r));
  const market = pm.client.marketPda(marketId);
  const dep = await pm.client.ix.depositLiquidity({ signer: auth, market, amount: Math.round(liquidity * 1e6) });
  r = await send([toKit(dep)], operator);
  if (!r.ok) throw new Error('deposit ' + J(r));
  const [m] = await pm.fetchMarkets([market.toBase58()]);
  return { market: m, endTs, now };
}

/** Re-fetch Phoenix's SOL market from mainnet so its mark price is fresh on the fork. */
export async function refreshPhoenix() {
  await cheat('surfnet_resetAccount', ['71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2']);
}

/** Phoenix onboarding with a fake onboarder signature (fork skips sig verification). */
export async function onboard(trader) {
  const { ixs } = await phx.buildOnboarding(trader.address);
  return send(ixs, trader);
}

if (import.meta.url === 'file://' + process.argv[1]) {
  const operator = await generateKeyPairSigner();
  const trader = await generateKeyPairSigner();
  await fund(operator, 5000); await fund(trader, 1000);
  console.log('usdc', await usdcBalance(trader.address), await usdcBalance(operator.address));
  const book = await phx.book();
  const mid = (book.bids[0].price + book.asks[0].price) / 2;
  const strike = Math.round(mid * 0.97 * 100) / 100;
  const { market, endTs } = await createMarket(operator, strike, 6, 2000, 2500);
  console.log('market', market.address, market.name, 'priceYes', market.priceYes, 'end', endTs);
  console.log('onboard', J(await onboard(trader)).slice(0, 1500));
}
