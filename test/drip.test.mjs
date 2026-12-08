import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@solana/web3.js';
import { ata, createDrip, DRIP_SOL, DRIP_USDC, handleDrip } from '../app/src/lib/drip.ts';

for (const reserve of [0, 100]) {
  test('drip sends fees even when the backup USDC reserve is empty: ' + reserve, async (t) => {
    const signer = Keypair.generate();
    const wallet = Keypair.generate().publicKey.toBase58();
    const source = await ata(signer.publicKey.toBase58());
    let sent = 0;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const { id, method, params } = JSON.parse(init.body);
      let value;
      if (method === 'getBalance') value = 0;
      else if (method === 'getTokenAccountBalance') value = {
        amount: String(params[0] === source ? reserve * 1e6 : 0), decimals: 6, uiAmount: null, uiAmountString: '0',
      };
      else if (method === 'getLatestBlockhash') value = { blockhash: signer.publicKey.toBase58(), lastValidBlockHeight: 100 };
      else if (method === 'sendTransaction') { sent++; return Response.json({ jsonrpc: '2.0', id, result: '1'.repeat(64) }); }
      else assert.fail(method);
      return Response.json({ jsonrpc: '2.0', id, result: { context: { slot: 1 }, value } });
    });
    const drip = createDrip({ rpcUrls: ['http://mock.invalid'], key: signer.secretKey });
    const { status, body } = await handleDrip(drip, 'POST', JSON.stringify({ wallet, usdc: true }), 'test');
    assert.equal(status, 200);
    assert.equal(sent, 1);
    assert.equal(body.sol, DRIP_SOL);
    assert.equal(body.usdc, reserve ? DRIP_USDC : 0);
    assert.equal(Boolean(body.warning), !reserve);
  });
}
