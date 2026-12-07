// Browser regression: a hedged paper short must close even when devnet responds with 504.
// Uses a synthetic wallet and local paper position; no key, signing, or real transaction.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const owner = '11111111111111111111111111111111';
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  let devnetRequests = 0, sendAttempts = 0;
  for (const url of ['**/api/rpc', '**/api/scan?*', 'https://api.devnet.solana.com/**']) {
    await page.route(url, route => {
      devnetRequests++;
      if (route.request().postData()?.includes('"sendTransaction"')) sendAttempts++;
      return route.fulfill({ status: 504, headers: { 'access-control-allow-origin': '*' }, body: 'Gateway timeout' });
    });
  }
  await page.addInitScript(owner => {
    localStorage.setItem('hb.guide.v1', 'seen');
    localStorage.setItem('hb.wallet', 'Paper test wallet');
    localStorage.setItem('hb.paper.' + owner, JSON.stringify({
      balance: 9900, positions: [{
        id: 'short-with-hedge', side: 'short', size: 1, entry: 200, margin: 100, liquidation: 250,
        fee: 0.07, openedAt: Date.now(),
        hedge: { market: owner, name: 'SOL above $235', outcome: 'yes', tokens: 10, premium: 1, sig: 'fixture' },
      }],
    }));
    const chains = ['solana:devnet'];
    const account = { address: owner, publicKey: new Uint8Array(32), chains, features: ['solana:signTransaction'] };
    const wallet = {
      version: '1.0.0', name: 'Paper test wallet', icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>',
      chains, accounts: [account], features: {
        'standard:connect': { version: '1.0.0', connect: async () => ({ accounts: [account] }) },
        'solana:signTransaction': { version: '1.0.0', supportedTransactionVersions: [0], signTransaction: async () => {
          sessionStorage.setItem('unexpected-signature', '1');
          throw new Error('Paper close must not ask for a signature');
        } },
      },
    };
    const register = api => api.register(wallet);
    window.addEventListener('wallet-standard:app-ready', event => register(event.detail));
    window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: register }));
  }, owner);
  await page.goto(process.argv[2] || 'http://127.0.0.1:4173', { waitUntil: 'domcontentloaded' });
  await page.getByRole('region', { name: 'Your positions' }).getByText('Hedge balances', { exact: true }).waitFor();
  await page.getByRole('table', { name: 'Open positions' }).getByText(/^Profit /).waitFor();
  await page.getByRole('button', { name: 'Close perp', exact: true }).click();
  await page.getByText('No open positions', { exact: true }).waitFor({ timeout: 12_000 });
  await page.getByRole('tab', { name: 'History', exact: true }).click();
  await page.getByRole('table', { name: 'Trade history' }).getByText('Short', { exact: true }).waitFor();
  const result = await page.evaluate(owner => ({
    ...JSON.parse(localStorage.getItem('hb.paper.' + owner)),
    signed: sessionStorage.getItem('unexpected-signature'),
  }), owner);
  assert.ok(devnetRequests > 0, 'Devnet RPC failure must be exercised');
  assert.equal(sendAttempts, 0);
  assert.equal(result.signed, null);
  assert.equal(result.positions[0].exitReason, 'manual');
  assert.ok(result.positions[0].pnl > 0);
  assert.equal(result.positions[0].hedge.tokens, 10);
  console.log('Paper short closed in profit under devnet 504s; no signature or broadcast; hedge unchanged.');
} finally { await browser.close(); }
