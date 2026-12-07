// Read-only browser smoke: run against a build preview or deployed URL. Never connects a wallet.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const width of [320, 390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    await page.goto(process.argv[2] || 'http://127.0.0.1:4173', {waitUntil:'domcontentloaded'});
    await page.getByRole('button', {name:'Next',exact:true}).click();
    await page.getByRole('button', {name:'Back',exact:true}).click();
    await page.getByRole('button', {name:'Next',exact:true}).click();
    await page.getByRole('button', {name:'Next',exact:true}).click();
    await page.getByRole('button', {name:'Start trading'}).click();
    await page.reload({waitUntil:'domcontentloaded'});
    const exits = page.getByRole('checkbox', {name:'Take profit / Stop loss'});
    await exits.check();
    assert.equal(await page.locator('.guide[open]').count(),0);
    await page.getByRole('textbox',{name:'Take profit price'}).fill('70');
    await page.getByRole('textbox',{name:'Stop loss price'}).fill('56');
    const overflow = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.col-side,.ticket,.tpsl')].map(e=> e.scrollWidth-e.clientWidth));
    assert.ok(overflow.every(x=>x<=1), width + ': overflow ' + overflow);
    await page.getByRole('button',{name:'Quick start'}).click();
    await page.getByRole('button',{name:'Skip guide'}).click();
    console.log(width+': guide, persistence, footer replay, exits and width passed');
    await page.close();
  }
} finally { await browser.close(); }
