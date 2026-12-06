import { generateKeyPairSigner } from '@solana/kit';
import { fund, createMarket, rpc, J } from './harness.mjs';
const op = await generateKeyPairSigner(); await fund(op, 50000);
const slot = await rpc.getSlot().send(); console.log('slot', slot, 'blockTime', await rpc.getBlockTime(slot).send().catch(e=>String(e)), 'now', Math.floor(Date.now()/1000));
for (const [bps, liq, hours] of [[5000, 1000, 6], [2500, 100, 6], [2500, 1000, 48]]) {
  try { const r = await createMarket(op, 59, hours, liq, bps); console.log('OK', bps, liq, hours, r.market.priceYes); } catch (e) { console.log('FAIL', bps, liq, hours, e.message.slice(0, 160)); }
}
