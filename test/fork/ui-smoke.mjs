// Headless click-through of the app against the fork (needs ui-fixture.mjs + vite dev running).
//   TRADER=<fixture trader> APP_URL=http://localhost:5174 node test/fork/ui-smoke.mjs
import { chromium } from 'playwright-core';
const APP = process.env.APP_URL || 'http://localhost:5174/';
const TRADER = process.env.TRADER;
const OUT = process.env.SHOTS || '/tmp/hb-ui';
(await import('node:fs')).mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 1100 } });
const logs = [];
page.on('console', (m) => { if (m.type() === 'error') logs.push(m.text()); });
page.on('pageerror', (e) => logs.push('pageerror ' + e.message));
await page.addInitScript((addr) => {
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n; for (const c of addr) n = n * 58n + BigInt(A.indexOf(c));
  const pk = new Uint8Array(32); for (let i = 31; i >= 0; i--) { pk[i] = Number(n & 255n); n >>= 8n; }
  const account = { address: addr, publicKey: pk, chains: ['solana:mainnet'], features: ['solana:signTransaction'] };
  window.__signed = 0;
  const wallet = {
    version: '1.0.0', name: 'Fork Test Wallet', icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxIiBoZWlnaHQ9IjEiLz4=',
    chains: ['solana:mainnet'], accounts: [account],
    features: {
      'standard:connect': { version: '1.0.0', connect: async () => ({ accounts: [account] }) },
      'standard:disconnect': { version: '1.0.0', disconnect: async () => {} },
      'standard:events': { version: '1.0.0', on: () => () => {} },
      // The fork skips signature verification, so the "signed" transaction is the unsigned one.
      'solana:signTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy', 0], signTransaction: async (...inputs) => { window.__signed++; return inputs.map((i) => ({ signedTransaction: i.transaction })); } },
    },
  };
  const reg = () => window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: (api) => api.register(wallet) }));
  window.addEventListener('wallet-standard:app-ready', (e) => e.detail.register(wallet));
  reg();
}, TRADER);

const step = async (name, fn) => {
  try { await fn(); console.log('OK  ', name); await page.screenshot({ path: OUT + '/' + name + '.png', fullPage: true }); }
  catch (e) {
    await page.screenshot({ path: OUT + '/FAIL-' + name + '.png', fullPage: true });
    console.log('FAIL', name, e.message.split('\n')[0]);
    console.log((await page.locator('main').innerText()).slice(0, 1500));
    console.log(logs.slice(-5).join('\n'));
    await browser.close(); process.exit(1);
  }
};

await page.goto(APP);
await step('01-loaded', async () => { await page.getByText('You commit').waitFor({ timeout: 30000 }); });
await step('02-connect', async () => {
  await page.getByRole('button', { name: 'Connect wallet' }).first().click();
  await page.getByRole('button', { name: /Fork Test Wallet/ }).click();
  await page.getByText(/Wallet .* USDC/).waitFor({ timeout: 20000 });
});
await step('03-deposit', async () => {
  await page.getByLabel('USDC amount').fill('100');
  await page.getByRole('button', { name: 'Deposit' }).click();
  await page.getByText(/Deposited/).waitFor({ timeout: 60000 });
});
await step('04-open', async () => {
  await page.getByRole('button', { name: '1', exact: true }).click();
  await page.waitForTimeout(3000);
  await page.getByRole('button', { name: /Open hedged long/ }).click();
  await page.getByText(/Opened long/).waitFor({ timeout: 90000 });
});
await step('05-position', async () => { await page.getByText(/LONG 1(\.00)? SOL/).first().waitFor({ timeout: 30000 }); });
await step('06-close', async () => {
  await page.getByRole('button', { name: /Close perp/ }).first().click();
  await page.getByText(/Closed long/).waitFor({ timeout: 90000 });
});
await step('07-short-open', async () => {
  await page.getByRole('radio', { name: /short/i }).click();
  await page.waitForTimeout(4000);
  await page.getByRole('button', { name: /Open hedged short/ }).click();
  await page.getByText(/Opened short/).waitFor({ timeout: 90000 });
});
console.log('signed', await page.evaluate(() => window.__signed), 'errors', logs.length);
await browser.close();
