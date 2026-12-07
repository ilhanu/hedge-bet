// Read-only: BTC discovery and chart, pair isolation, local icons and SOL ticket restore.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.addInitScript(() => localStorage.setItem('hb.guide.v1', 'seen'));
  await page.goto(process.argv[2] || 'http://127.0.0.1:4217', { waitUntil: 'domcontentloaded' });
  assert.equal(await page.getByRole('navigation', { name: 'Market', exact: true }).getByRole('button').count(), 2);
  await page.getByRole('textbox', { name: 'Position size' }).fill('250');
  await page.getByRole('button', { name: 'BTC/USD', exact: true }).click();
  assert.equal(await page.getByRole('region', { name: 'Order ticket' }).isVisible(), false);
  await page.getByRole('img', { name: /BTC price chart/ }).waitFor({ timeout: 30_000 });
  const first = page.locator('.btc-market').first();
  await first.waitFor({ timeout: 45_000 });
  const href = await first.getAttribute('href');
  assert.match(href, /^https:\/\/solscan\.io\/account\/[1-9A-HJ-NP-Za-km-z]{32,44}\?cluster=devnet$/);
  assert.equal(await page.locator('.asset-switch img').evaluateAll(imgs => imgs.every(img => img.complete && img.naturalWidth)), true);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('button', { name: 'SOL/USD', exact: true }).click();
  assert.equal(await page.getByRole('textbox', { name: 'Position size' }).inputValue(), '250');
  console.log('BTC chart, live market cards, icons, and isolated SOL order ticket passed.');
  console.log('First BTC market:', href);
} finally { await browser.close(); }
