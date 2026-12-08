// Devnet browser regression. Synthetic Wallet Standard account; no real on-chain writes.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
// Optional public key of a funded test wallet. It lets us run a real devnet
// preflight, but the synthetic wallet always declines and RPC writes are blocked.
const preflight = !!process.env.HB_PREFLIGHT_WALLET;
const owner = process.env.HB_PREFLIGHT_WALLET || '11111111111111111111111111111111';
const base = process.argv[2] || 'http://127.0.0.1:4217';
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const requestedScripts = new Set();
  page.on('request', request => {
    if (request.resourceType() === 'script') requestedScripts.add(new URL(request.url()).pathname);
  });
  let sendAttempts = 0;
  await page.route(/\/api\/rpc$|^https:\/\/api\.devnet\.solana\.com\/?$/, route => {
    if (route.request().postData()?.includes('"sendTransaction"')) {
      sendAttempts++;
      return route.abort();
    }
    return route.continue();
  });
  await page.addInitScript(({ owner, preflight }) => {
    localStorage.setItem('hb.guide.v1', 'seen');
    localStorage.setItem('hb.wallet', 'Market test wallet');
    const chains = ['solana:devnet'];
    const account = { address: owner, publicKey: new Uint8Array(32), chains, features: ['solana:signTransaction'] };
    const register = api => api.register({
      version: '1.0.0', name: 'Market test wallet', icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>',
      chains, accounts: [account], features: {
        'standard:connect': { version: '1.0.0', connect: async () => ({ accounts: [account] }) },
        'solana:signTransaction': { version: '1.0.0', supportedTransactionVersions: [0], signTransaction: async () => {
          sessionStorage.setItem('unexpected-signature', '1');
          throw new Error(preflight ? 'User rejected the request' : 'Unhedged paper orders must not ask for a signature');
        } },
      },
    });
    window.addEventListener('wallet-standard:app-ready', event => register(event.detail));
    window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: register }));
  }, { owner, preflight });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  assert.equal(await page.getByRole('navigation', { name: 'Market', exact: true }).getByRole('button').count(), 2);
  const ticket = page.getByRole('region', { name: 'Order ticket' });
  // Reproduce with a connected wallet: Max, capacity warnings and the preview
  // all change as new quotes arrive. Keep the pointer down across the debounce.
  for (const [width, height] of [[320,568],[390,844],[1024,720],[1440,900]]) {
    await page.setViewportSize({width,height});
    await ticket.getByRole('button', { name: /^Max/ }).waitFor();
    await ticket.locator('.pv:not(.is-empty):not(.is-stale)').waitFor();
    for (const [name, values] of [['Cover at strike', [0, 25, 100, 50]], ['Leverage', [1, 7, 10, 3]]]) {
      const slider = ticket.getByRole('slider', {name,exact:true});
      await slider.scrollIntoViewIfNeeded();
      const bounds = await slider.boundingBox();
      const [min, max, initial] = await slider.evaluate(el => [+el.min,+el.max,+el.value]);
      const x = value => bounds.x + 10 + (bounds.width - 20) * (value - min) / (max - min);
      const y = bounds.y + bounds.height / 2;
      await page.mouse.move(x(initial), y);
      await page.mouse.down();
      for (const value of values) {
        await page.mouse.move(x(value), y);
        assert.equal(await slider.inputValue(), String(value), width + ': drag ' + name);
        await page.waitForFunction(() => {
          const pv = document.querySelector('.ticket .pv');
          return pv && !pv.classList.contains('is-stale') && !pv.classList.contains('is-empty');
        });
        assert.ok(Math.abs((await slider.boundingBox()).y - bounds.y) <= 1, width + ': ' + name + ' moved during drag');
      }
      await page.mouse.up();
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    console.log(width + ': both sliders held position through live re-quotes');
  }
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('tab', {name:'Order book',exact:true}).click();
  await page.setViewportSize({width:1440,height:900});
  await page.waitForFunction(() => document.querySelector('.chart-card [aria-selected="true"]')?.textContent === 'Price');
  assert.equal(await page.getByRole('tab', {name:'Order book',exact:true}).count(), 0);
  // Keep the final candle hovered while the number of visible candles shrinks.
  const chart = page.getByRole('img', {name:/SOL price chart/});
  await chart.waitFor();
  await chart.evaluate(svg => {
    const candle = [...svg.querySelectorAll('.pc-up line, .pc-down line')].at(-1);
    const point = new DOMPoint(+candle.getAttribute('x1'), +candle.getAttribute('y1')).matrixTransform(svg.getScreenCTM());
    svg.dispatchEvent(new PointerEvent('pointermove', {bubbles:true, clientX:point.x, clientY:point.y}));
  });
  await chart.locator('.pc-cross').waitFor();
  await page.setViewportSize({width:390,height:844});
  const size = ticket.getByRole('textbox', { name: 'Position size' });
  await size.fill('250');
  await page.getByRole('button', { name: 'BTC/USD', exact: true }).click();
  await page.getByRole('img', { name: /BTC price chart/ }).waitFor({ timeout: 30_000 });
  await page.locator('.ticket-pair').filter({ hasText: 'BTC/USD' }).waitFor();
  assert.equal(await size.inputValue(), '100');
  assert.ok(![...requestedScripts].some(path => /\/assets\/(phoenix|wire)-.*\.js$/.test(path)),
    'Browsing and quoting in the devnet build must not fetch the execution chunks');
  const hedge = ticket.getByRole('radio', { name: /^BTC </ });
  try { await hedge.first().waitFor({ timeout: 45_000 }); }
  catch (e) { console.error(await ticket.innerText()); throw e; }
  assert.equal(await ticket.getByRole('radio', { name: /^SOL </ }).count(), 0);
  assert.equal(await page.locator('.asset-switch:visible img').evaluateAll(imgs => imgs.every(img => img.complete && img.naturalWidth)), true);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (preflight) {
    await ticket.getByRole('button', { name: /^Open hedged long/ }).click({ timeout: 30_000 });
    try { await page.getByText('Cancelled', { exact: true }).waitFor({ timeout: 30_000 }); }
    catch (e) { console.error(await page.getByRole('status').allTextContents()); throw e; }
    assert.equal(await page.evaluate(() => sessionStorage.getItem('unexpected-signature')), '1');
    assert.equal(await page.evaluate(owner => localStorage.getItem('hb.paper.BTC.' + owner), owner), null);
    await page.evaluate(() => sessionStorage.removeItem('unexpected-signature'));
    console.log('BTC hedge passed devnet simulation; wallet declined and no position was written.');
    const max = ticket.getByRole('button', { name: /^Max \$/ });
    const initialMarket = await hedge.first().locator('.hm-main b, .hm-meta').allTextContents();
    await max.click({ timeout: 20_000 });
    assert.ok(Number(await size.inputValue()) > 0, 'Max fills in estimated dollar exposure');
    await ticket.getByRole('button', { name: 'Use suggested market' }).waitFor();
    assert.deepEqual(await hedge.first().locator('.hm-main b, .hm-meta').allTextContents(), initialMarket, 'Max pins the reviewed hedge');
    await size.fill('100');
  }
  // TP/SL fields use the BTC entry price and retain independent settings.
  await ticket.getByRole('checkbox', { name: 'Take profit / Stop loss' }).check();
  await ticket.getByRole('textbox', { name: 'Take profit price' }).fill('10000000');
  await ticket.getByRole('button', { name: 'Off', exact: true }).click();
  await ticket.getByRole('button', { name: /^Open long/ }).click({ timeout: 30_000 });
  await page.getByRole('table', { name: 'Open positions' }).getByText(/BTC-PERP/).waitFor();
  const accounts = () => page.evaluate(owner => ({
    btc: JSON.parse(localStorage.getItem('hb.paper.BTC.' + owner)),
    sol: JSON.parse(localStorage.getItem('hb.paper.' + owner)),
    signed: sessionStorage.getItem('unexpected-signature'),
  }), owner);
  const opened = await accounts();
  assert.ok(opened.btc.positions[0].entry > 1000 && opened.btc.positions[0].size > 0 && opened.btc.positions[0].size < 1);
  assert.equal(opened.btc.positions[0].tp, 10_000_000);
  assert.equal(opened.sol, null);
  await page.getByRole('button', { name: 'SOL/USD', exact: true }).click();
  assert.equal(await size.inputValue(), '250');
  assert.equal(await page.getByRole('table', { name: 'Open positions' }).count(), 0);
  await page.getByRole('button', { name: 'BTC/USD', exact: true }).click();
  await page.getByRole('button', { name: 'Close perp', exact: true }).click();
  await page.getByRole('tab', { name: 'History', exact: true }).click();
  await page.getByRole('table', { name: 'Trade history' }).getByText(/BTC-PERP/).waitFor();
  const closed = await accounts();
  assert.ok(closed.btc.positions[0].exit > 1000);
  assert.equal(closed.btc.positions[0].exitReason, 'manual');
  assert.equal(closed.sol, null);
  assert.equal(closed.signed, null);
  assert.equal(sendAttempts, 0);
  assert.deepEqual(pageErrors, []);
  console.log('BTC chart, BTC-only hedge quote, TP, paper open/close, history and SOL isolation passed.');
} finally { await browser.close(); }
