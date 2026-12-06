// Real devnet check of the hedge leg (no mocks): fresh keypair, devnet SOL, faucet mUSDC, discover
// markets, plan a hedged long, buy the hedge, then sell it back.
//   CLUSTER=devnet RPC_URLS=<orbitflare>,<helius> [TEST_KEYPAIR=~/.config/solana/id.json] node test/devnet/hedge.devnet.mjs
// Without TEST_KEYPAIR a fresh wallet is airdropped devnet SOL (rate limited by providers).
import { readFileSync } from 'node:fs';
import { generateKeyPairSigner, createKeyPairSignerFromBytes, compileTransaction, partiallySignTransaction, getBase64EncodedWireTransaction, getSignatureFromTransaction } from '@solana/kit';
import { discoverMarkets } from '../../app/src/lib/discover.ts';
import { makePlan } from '../../app/src/lib/plan.ts';
import { buildMessage, computeBudget } from '../../app/src/lib/tx.ts';
import { rpc, pm, phx, COLLATERAL_MINT } from '../../ops/lib.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s, v = '') => console.log('OK  ', s, v);

async function send(signer, ixs, units = 1_400_000) {
  const { value: bh } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
  const tx = await partiallySignTransaction([signer.keyPair], compileTransaction(buildMessage(signer.address, bh, [...computeBudget(units), ...ixs])));
  const b64 = getBase64EncodedWireTransaction(tx);
  const sim = await rpc.simulateTransaction(b64, { encoding: 'base64', commitment: 'confirmed' }).send();
  if (sim.value.err) throw new Error('simulation: ' + JSON.stringify(sim.value.err, (_, v) => (typeof v === 'bigint' ? v.toString() : v)) + '\n' + (sim.value.logs ?? []).slice(-6).join('\n'));
  await rpc.sendTransaction(b64, { encoding: 'base64', skipPreflight: true }).send();
  const sig = getSignatureFromTransaction(tx);
  for (let i = 0; i < 60; i++) {
    const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
    if (st?.err) throw new Error('failed ' + sig);
    if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') return sig;
    await sleep(1000);
  }
  throw new Error('timeout ' + sig);
}

const me = process.env.TEST_KEYPAIR
  ? await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.TEST_KEYPAIR, 'utf8'))))
  : await generateKeyPairSigner();
console.log('wallet', me.address);
if (!process.env.TEST_KEYPAIR) {
  await rpc.requestAirdrop(me.address, 1_000_000_000n).send();
  for (let i = 0; i < 30 && Number((await rpc.getBalance(me.address).send()).value) === 0; i++) await sleep(1000);
}
step('devnet SOL', Number((await rpc.getBalance(me.address).send()).value) / 1e9);
const have = await rpc.getTokenAccountBalance(pm.usdcAta(me.address)).send().then((b) => Number(b.value.amount) / 1e6).catch(() => 0);
if (have < 10) {
  const f = await fetch('https://pm-amm-devnet.vercel.app/api/faucet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wallet: me.address }) }).then((r) => r.json());
  if (!f.ok) throw new Error('faucet ' + JSON.stringify(f));
}
await sleep(3000);
for (let i = 0; i < 30; i++) { try { const b = await rpc.getTokenAccountBalance(pm.usdcAta(me.address)).send(); if (Number(b.value.amount) > 0) break; } catch {} await sleep(1000); }
step('faucet mUSDC', (await rpc.getTokenAccountBalance(pm.usdcAta(me.address)).send()).value.uiAmountString);

const markets = await discoverMarkets(rpc, pm, COLLATERAL_MINT);
step('discovered', markets.length + ' markets');
const plan = await makePlan(phx, pm, markets, { side: 'long', size: 2, leverage: 3, hedgePct: 50, slippageBps: 100 });
if (!plan.hedge) throw new Error('no hedge: ' + plan.note);
step('plan', JSON.stringify({ entry: plan.perp.avgPrice, market: plan.market.name, outcome: plan.hedge.outcome, premium: plan.hedge.premium, tokens: plan.hedge.tokens }));

const dir = plan.hedge.outcome === 'yes' ? 'usdcToYes' : 'usdcToNo';
const buy = await send(me, await pm.buildSwap(me.address, plan.market, dir, plan.amountIn, plan.minOut));
const bal = (await pm.balances(me.address, [plan.market]))[plan.market.address][plan.hedge.outcome];
if (bal < plan.minOut) throw new Error('got ' + bal + ' < minOut ' + plan.minOut);
step('bought hedge', bal / 1e6 + ' ' + plan.hedge.outcome.toUpperCase() + ' tx ' + buy);

const [fresh] = await pm.fetchMarkets([plan.market.address]);
const out = pm.quoteSell(fresh, plan.hedge.outcome, bal);
const sell = await send(me, await pm.buildSwap(me.address, fresh, plan.hedge.outcome === 'yes' ? 'yesToUsdc' : 'noToUsdc', bal, pm.minOut(out, 100)));
const after = (await pm.balances(me.address, [plan.market]))[plan.market.address][plan.hedge.outcome];
step('sold hedge back', 'remaining ' + after + ', got ~' + (out / 1e6).toFixed(4) + ' mUSDC tx ' + sell);
console.log('ALL OK');
process.exit(0);
