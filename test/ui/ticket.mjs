// Read-only browser smoke: run against a build preview or deployed URL. Never connects a wallet.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  for (const [width, height] of [[320, 568], [390, 844], [1024, 720], [1280, 720]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.goto(process.argv[2] || 'http://127.0.0.1:4173', {waitUntil:'domcontentloaded'});
    await page.getByRole('button', {name:'Next',exact:true}).click();
    await page.getByRole('button', {name:'Back',exact:true}).click();
    await page.getByRole('button', {name:'Next',exact:true}).click();
    await page.getByRole('button', {name:'Next',exact:true}).click();
    await page.getByRole('button', {name:'Start trading'}).click();
    await page.reload({waitUntil:'domcontentloaded'});
    const action = page.locator('.ticket-action .btn-cta');
    const initial = await action.boundingBox();
    assert.ok(initial && initial.y >= 0 && initial.y + initial.height <= height, width + ': submit starts in viewport ' + JSON.stringify(initial));
    const leverage = page.getByRole('slider', { name: 'Leverage', exact: true });
    await leverage.scrollIntoViewIfNeeded();
    const track = await leverage.boundingBox();
    const seven = await page.getByRole('button', { name: '7x', exact: true }).boundingBox();
    const x = seven.x + seven.width / 2 - track.x;
    assert.ok(Math.abs(x - (10 + (track.width - 20) * 6 / 9)) <= 1, width + ': 7x tick is aligned');
    await leverage.click({ position: { x, y: track.height / 2 } });
    assert.equal(await leverage.inputValue(), '7');
    assert.equal(await leverage.getAttribute('aria-valuetext'), '7x');
    assert.equal(await page.getByRole('button', { name: '7x', exact: true }).getAttribute('aria-pressed'), 'true');
    await leverage.press('ArrowLeft');
    assert.equal(await leverage.inputValue(), '6');
    const exits = page.getByRole('checkbox', {name:'Take profit / Stop loss'});
    await exits.check();
    assert.equal(await page.locator('.guide[open]').count(),0);
    await page.getByRole('textbox',{name:'Take profit price'}).fill('70');
    await page.getByRole('textbox',{name:'Stop loss price'}).fill('56');
    const expanded = await action.boundingBox();
    assert.ok(expanded && Math.abs(initial.y - expanded.y) <= 1, width + ': optional controls do not move submit');
    const overflow = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.col-side,.ticket,.tpsl')].map(e=> e.scrollWidth-e.clientWidth));
    assert.ok(overflow.every(x=>x<=1), width + ': overflow ' + overflow);
    await page.getByRole('button',{name:'Quick start'}).click();
    await page.getByRole('button',{name:'Skip guide'}).click();
    console.log(width+': guide, persistence, footer replay, exits and width passed');
    if (width === 1280 && process.env.LIVE_QUOTES) {
      if (process.env.EXPECT_BUILD) assert.ok((await page.locator('.sbar-end').textContent()).includes(process.env.EXPECT_BUILD), 'Unexpected deployment build');
      const ticket = page.getByRole('region', {name:'Order ticket'});
      const size = ticket.getByRole('textbox', {name:'Position size'});
      const total = ticket.locator('.kpi').filter({ hasText: 'Upfront total' }).locator('.kpi-v');
      const protection = ticket.locator('.kpi').filter({ hasText: 'Hedge payout' }).locator('.kpi-s');
      await ticket.getByRole('radio', {name:'Short', exact:true}).click();
      try { await protection.filter({ hasText: /if SOL >/ }).waitFor({ timeout: 45_000 }); }
      catch (e) { console.error(await ticket.innerText()); throw e; }
      await page.waitForFunction(() => Number(document.querySelector('.kpi-v')?.textContent?.replace(/[^0-9.]/g, '')) > 0);
      const small = Number((await total.textContent()).replace(/[^0-9.]/g, ''));
      await size.fill('250');
      await page.waitForFunction(value => Number(document.querySelector('.kpi-v')?.textContent?.replace(/[^0-9.]/g, '')) > value * 1.5, small);
      await ticket.getByText('Compare expiry scenarios').click();
      assert.equal(await ticket.getByRole('columnheader', {name:'Protected', exact:true}).isVisible(), true);
      console.log('Live SOL/USD short: a rising-price hedge and responsive trade totals verified');
    }
    await page.close();
  }
} finally { await browser.close(); }
