'use strict';
// Browser journeys against the built app and the fixture server:
//   npm run build && node --test e2e/journey.e2e.cjs   (from app/)
// Set SHOTS=/some/dir to save screenshots of the main steps.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');

const PORT = Number(process.env.E2E_PORT ?? 43931);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.SHOTS;
let server, browser;

async function control(patch) {
  const res = await fetch(`${ORIGIN}/fixture/control`, { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN }, body: JSON.stringify(patch) });
  return res.json();
}
const RESET = { scenario: 'normal', entriesPaused: false, successorMissing: false, thinPools: false, dropNextSubmitResponse: false, clockOffsetMs: 0 };
async function shot(page, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }); }

test.before(async () => {
  server = spawn(process.execPath, [path.join(__dirname, '../../scripts/serve-fixture-app.cjs'), '--port', String(PORT)], { stdio: 'pipe' });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${ORIGIN}/v1/health`)).ok) break; } catch { /* starting */ }
    await new Promise(r => setTimeout(r, 100));
  }
  browser = await chromium.launch();
});
test.after(async () => { await browser?.close(); server?.kill(); });
test.beforeEach(() => control(RESET));

async function freshPage() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: 'dark' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  if (process.env.E2E_TRACE) { // E2E_TRACE=1: log API traffic with wall-clock times, to debug time-of-day failures
    const log = (...a) => console.log('[trace]', new Date().toISOString().slice(11, 23), ...a);
    page.on('response', async r => { if (/\/v1\/(quotes|intents)/.test(r.url())) { let j = {}; try { j = await r.json(); } catch { /* streamed or truncated */ } log(r.request().method(), new URL(r.url()).pathname, r.status(), j.state ?? '', j.reason ?? j.code ?? ''); } });
    page.on('request', r => { if (r.method() === 'POST' && /\/v1\/quotes/.test(r.url())) log('REQ', new URL(r.url()).pathname, r.postData()); });
    page.on('requestfailed', r => log('FAILED', new URL(r.url()).pathname, r.failure()?.errorText));
    page.on('console', m => log('console', m.type(), m.text().slice(0, 200)));
    page.on('pageerror', e => log('pageerror', String(e)));
  }
  await page.goto(ORIGIN);
  return { context, page, errors };
}
async function signIn(page) {
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).click();
  const sheet = page.getByTestId('wallet-sheet');
  await assert.doesNotReject(sheet.getByText('Sign-in message · not a transaction').waitFor());
  await sheet.getByTestId('wallet-approve').click();
  await page.getByText('Signed in').waitFor();
}
async function quoteAndReview(page) {
  await page.getByTestId('get-quote').click();
  await page.getByTestId('quote').waitFor();
  await page.getByTestId('review').click();
  await page.locator('[data-testid="intent-panel"][data-state="awaiting-signature"]').waitFor();
}
async function approve(page) {
  await page.getByTestId('approve').click();
  await page.getByTestId('wallet-sheet').getByText('Transaction approval').waitFor();
  await page.getByTestId('wallet-sheet').getByTestId('wallet-approve').click();
}
const panelState = page => page.getByTestId('intent-panel').getAttribute('data-state');
async function waitState(page, state, timeout = 15000) {
  await page.locator(`[data-testid="intent-panel"][data-state="${state}"]`).waitFor({ timeout });
}
async function myIntents(page) {
  return page.evaluate(async () => {
    const s = JSON.parse(localStorage.getItem('hb.session.v1'));
    const r = await fetch('/v1/intents', { headers: { authorization: `Bearer ${s.token}` } });
    return (await r.json()).intents;
  });
}

test('open, verify, then exit both legs; never "closed" while a leg has exposure', async () => {
  const { context, page, errors } = await freshPage();
  await shot(page, '01-markets');
  await signIn(page);
  await page.getByTestId('get-quote').click();
  await page.getByTestId('quote').waitFor();
  await shot(page, '02-quote');
  assert.match(await page.getByTestId('quote').innerText(), /Hedge costs .* mUSDC\. It pays at least .* mUSDC if SOL ends below \$/);
  assert.equal(await page.getByTestId('hedge-slider').inputValue(), '50'); // default
  const num = async id => Number((await page.getByTestId(id).innerText()).split('\n')[0].replace(/[^\d.]/g, ''));
  const [perpIn, hedgeIn, totalIn] = [await num('alloc-perp'), await num('alloc-hedge'), await num('alloc-total')];
  assert.ok(perpIn > 0 && hedgeIn > 0, 'both legs get money');
  assert.ok(Math.abs(perpIn + hedgeIn - totalIn) < 0.005, `split ${perpIn} + ${hedgeIn} = ${totalIn}`);
  const [, mg, fe] = (await page.getByTestId('allocation').innerText()).match(/\$([\d,.]+) margin .* \+ \$([\d,.]+) fee/);
  assert.ok(Math.abs(Number(mg.replace(/,/g, '')) + Number(fe) - perpIn) < 0.005, `perp ${mg} + ${fe} = ${perpIn}`);
  assert.match(await page.getByTestId('quote').innerText(), new RegExp(`Hedge costs ${hedgeIn.toFixed(2).replace('.', '\\.')} mUSDC`));
  await page.getByTestId('details').locator('summary').click();
  assert.match(await page.getByTestId('details').innerText(), /Exactly at the strike \(equality is NO\)/);
  await page.getByTestId('review').click();
  await waitState(page, 'awaiting-signature');
  assert.match(await page.getByTestId('equality-rule').innerText(), /Exactly \$[\d,.]+ does not pay/);
  assert.match(await page.getByTestId('review-perp').innerText(), /margin at 3x \+ \$[\d.]+ fee/);
  await shot(page, '03-review');
  await page.getByTestId('approve').click();
  await page.getByTestId('wallet-sheet').waitFor();
  await shot(page, '04-wallet');
  await page.getByTestId('wallet-sheet').getByTestId('wallet-approve').click();
  await waitState(page, 'finalized');
  await page.getByTestId('result').waitFor();
  await shot(page, '05-verified');
  await page.getByTestId('view-position').click();
  const pos = page.getByTestId('position').first();
  await pos.waitFor();
  assert.equal(await pos.getAttribute('data-state'), 'open');
  // Same split as the ticket, now with what each leg is worth.
  const split = pos.getByTestId('money-split');
  const perpCells = (await split.getByTestId('split-perp').innerText()).split(/\s+/).filter(x => /^\$[\d,.]+$/.test(x));
  const [margin, fee, perpInNow] = perpCells.map(x => Number(x.replace(/[$,]/g, '')));
  assert.ok(Math.abs(margin + fee - perpInNow) < 0.005, `position perp in ${margin} + ${fee} = ${perpInNow}`);
  assert.ok(Math.abs(perpInNow - perpIn) <= 0.05, `perp in ${perpInNow} close to the quoted ${perpIn} (fill can move)`);
  assert.match(await split.getByTestId('split-hedge').innerText(), new RegExp(`${hedgeIn.toFixed(2).replace('.', '\\.')} mUSDC[\\s\\S]*if sold now`));
  assert.match(await split.getByTestId('as-of').innerText(), /^slot [\d,]+ · /);
  assert.equal(await page.getByTestId('freshness').getAttribute('data-live'), 'yes');
  await pos.getByRole('button', { name: 'Exit both legs' }).click();
  await page.getByTestId('exit-quote').waitFor();
  await shot(page, '06-exit-preview');
  await page.getByTestId('review-exit').click();
  await waitState(page, 'awaiting-signature');
  await approve(page);
  await page.waitForFunction(() => document.querySelector('[data-testid="position"]')?.dataset.state === 'exiting' ||
    document.querySelector('[data-testid="intent-panel"]')?.dataset.state === 'finalized');
  await waitState(page, 'finalized');
  await page.locator('[data-testid="position"][data-state="closed"]').waitFor({ timeout: 5000 });
  await page.getByTestId('done').click();
  await shot(page, '07-closed');
  const intents = await myIntents(page);
  assert.deepEqual(intents.map(i => [i.kind, i.state]), [['exit', 'finalized'], ['open', 'finalized']]);
  assert.deepEqual(errors, []);
  await context.close();
});

test('lost browser response: check status recovers the original signature, no second send', async () => {
  const { context, page } = await freshPage();
  await signIn(page);
  await control({ dropNextSubmitResponse: true });
  await quoteAndReview(page);
  await approve(page);
  await page.locator('[data-testid="intent-panel"][data-lost="yes"]').waitFor();
  assert.match(await page.getByTestId('intent-panel').innerText(), /Submission unknown/);
  await shot(page, '08-unknown');
  await page.getByRole('button', { name: 'Check status' }).click();
  await waitState(page, 'finalized');
  const intents = await myIntents(page);
  assert.equal(intents.length, 1);
  assert.ok(intents[0].signature);
  await context.close();
});

test('lost RPC response, then reload: the same intent resumes and finalizes', async () => {
  const { context, page } = await freshPage();
  await signIn(page);
  await control({ scenario: 'lost-response' });
  await quoteAndReview(page);
  await approve(page);
  await waitState(page, 'unknown');
  const before = (await myIntents(page))[0];
  await page.reload(); // resuming the stored client intent id is itself the status check
  await waitState(page, 'finalized');
  const after = await myIntents(page);
  assert.equal(after.length, 1);
  assert.equal(after[0].signature, before.signature);
  await context.close();
});

test('double clicks and a second tab never create a second intent or send', async () => {
  const { context, page } = await freshPage();
  await signIn(page);
  await page.getByTestId('get-quote').click();
  await page.getByTestId('quote').waitFor();
  await page.getByTestId('review').dblclick();
  await waitState(page, 'awaiting-signature');
  const other = await context.newPage();
  await other.goto(ORIGIN);
  await waitState(other, 'awaiting-signature');
  await page.getByTestId('approve').click();
  await page.getByTestId('wallet-sheet').getByTestId('wallet-approve').dblclick();
  await waitState(page, 'finalized');
  await waitState(other, 'finalized');
  const intents = await myIntents(page);
  assert.equal(intents.length, 1);
  assert.equal(intents[0].history.filter(h => h.state === 'submitting').length, 1);
  await context.close();
});

test('wallet reject leaves nothing sent and offers a fresh quote', async () => {
  const { context, page } = await freshPage();
  await signIn(page);
  await quoteAndReview(page);
  await page.getByTestId('approve').click();
  await page.getByTestId('wallet-sheet').getByTestId('wallet-reject').click();
  await waitState(page, 'rejected');
  assert.match(await page.getByTestId('intent-panel').innerText(), /Nothing was sent/);
  await page.getByRole('button', { name: 'Review again' }).click();
  await page.getByTestId('intent-panel').waitFor({ state: 'detached' });
  await page.getByTestId('quote').waitFor(); // back to the ticket with a fresh price; the rejected quote is single-use on the server
  await context.close();
});

test('never lands: unknown until the blockhash expires, then nothing traded', async () => {
  const { context, page } = await freshPage();
  await signIn(page);
  await control({ scenario: 'never-lands' });
  await quoteAndReview(page);
  await approve(page);
  await waitState(page, 'unknown');
  await control({ clockOffsetMs: 70_000 });
  await page.getByRole('button', { name: 'Check status' }).click();
  await waitState(page, 'expired');
  assert.match(await page.getByTestId('intent-panel').innerText(), /Nothing was traded/);
  await context.close();
});

test('unavailable: paused entries and a missing successor; never rerouted silently', async () => {
  const { context, page } = await freshPage();
  await signIn(page);
  await control({ entriesPaused: true });
  await page.getByTestId('get-quote').click();
  await page.locator('[data-testid="unavailable"][data-reason="entries-paused"]').waitFor();
  await control({ entriesPaused: false, successorMissing: true });
  const now = Date.now(), next = Math.ceil((now / 1000 + 1) / 900) * 900 * 1000;
  await control({ clockOffsetMs: next - 60_000 - now });
  await page.getByTestId('get-quote').click();
  await page.locator('[data-testid="unavailable"][data-reason="successor-not-ready"]').waitFor();
  await shot(page, '09-successor-not-ready');
  await control({ thinPools: false, successorMissing: false });
  await page.getByRole('button', { name: 'Check again' }).click();
  await page.getByTestId('quote').waitFor();
  assert.match(await page.getByTestId('quote').innerText(), new RegExp(new Date(next + 900_000).toISOString().slice(11, 16)));
  await context.close();
});

test('hedge slider: more hedge costs more and pays more; keyboard works', async () => {
  const { context, page, errors } = await freshPage();
  const read = async () => {
    const t = await page.getByTestId('quote').innerText();
    const [, cost, pays] = t.match(/Hedge costs ([\d,.]+) mUSDC\. It pays at least ([\d,.]+) mUSDC/);
    return [Number(cost.replace(/,/g, '')), Number(pays.replace(/,/g, ''))];
  };
  const settle = async v => {
    await page.waitForFunction(v => document.querySelector('[data-testid="quote"]')?.getAttribute('aria-busy') === 'false' &&
      document.querySelector('[data-testid="hedge-slider"]')?.value === v, v);
    await page.waitForTimeout(500); // debounce + response
    await page.locator('[data-testid="quote"][aria-busy="false"]').waitFor();
  };
  await page.getByTestId('quote').waitFor();
  await settle('50');
  const half = await read();
  const slider = page.getByTestId('hedge-slider');
  await slider.fill('100');
  await settle('100');
  const full = await read();
  assert.ok(full[0] > half[0] && full[1] > half[1], `full ${full} vs half ${half}`);
  await slider.focus();
  for (let i = 0; i < 16; i++) await page.keyboard.press('ArrowLeft');
  await settle('20');
  const light = await read();
  assert.ok(light[0] < half[0] && light[1] < half[1], `light ${light} vs half ${half}`);
  assert.match(await slider.getAttribute('aria-valuetext'), /^20% hedge/);
  await shot(page, '02b-light-hedge');
  assert.deepEqual(errors, []);
  await context.close();
});

test('live stream: blocked stream falls back to polling, then reconnects; positions keep updating', async () => {
  const { context, page, errors } = await freshPage();
  await signIn(page);
  await quoteAndReview(page);
  await approve(page);
  await waitState(page, 'finalized');
  await page.getByTestId('view-position').click();
  await page.locator('[data-testid="freshness"][data-live="yes"]').waitFor();
  const slotOf = async () => Number((await page.getByTestId('as-of').innerText()).match(/slot ([\d,]+)/)[1].replace(/,/g, ''));
  const s0 = await slotOf();
  await page.waitForFunction(s0 => Number(document.querySelector('[data-testid="as-of"]').innerText.match(/slot ([\d,]+)/)[1].replace(/,/g, '')) > s0, s0, { timeout: 5000 });

  await context.route('**/v1/stream', r => r.abort());
  await page.reload();
  await page.getByRole('button', { name: 'Positions' }).click();
  await page.locator('[data-testid="freshness"][data-live="no"]').waitFor();
  assert.match(await page.getByTestId('freshness').innerText(), /Reconnecting · polling/);
  const p0 = await slotOf();
  await page.waitForFunction(s0 => Number(document.querySelector('[data-testid="as-of"]').innerText.match(/slot ([\d,]+)/)[1].replace(/,/g, '')) > s0, p0, { timeout: 6000 });

  await context.unroute('**/v1/stream');
  await page.locator('[data-testid="freshness"][data-live="yes"]').waitFor({ timeout: 12000 });
  await shot(page, '12-live-positions');
  assert.deepEqual(errors, []);
  await context.close();
});

test('size beyond the book is refused with the largest fillable size', async () => {
  const { context, page } = await freshPage();
  await signIn(page);
  await page.getByLabel('Amount').fill('45');
  await page.getByTestId('get-quote').click();
  await page.locator('[data-testid="unavailable"][data-reason="insufficient-perp-depth"]').waitFor();
  await page.getByRole('button', { name: /^Use .* SOL$/ }).click();
  await page.getByTestId('get-quote').click();
  await page.getByTestId('quote').waitFor();
  await context.close();
});

test('after expiry: awaiting resolution, claim or settle, then close the paper perp separately', async () => {
  const { context, page, errors } = await freshPage();
  await signIn(page);
  await quoteAndReview(page);
  await approve(page);
  await waitState(page, 'finalized');
  await page.getByTestId('view-position').click();
  const pos = page.getByTestId('position').first();
  // Use the position's own settle time: inside the last 90 s the trade routes to the following round.
  const endMs = await page.evaluate(async () => {
    const s = JSON.parse(localStorage.getItem('hb.session.v1'));
    const r = await fetch('/v1/positions', { headers: { authorization: `Bearer ${s.token}` } });
    return (await r.json()).positions[0].endTs * 1000;
  });
  const now = Date.now(), next = endMs;
  await control({ clockOffsetMs: next + 5_000 - now }); // after T, before the resolver (T+30 s)
  await page.locator('[data-testid="position"][data-state="awaiting-resolution"]').waitFor();
  assert.match(await pos.innerText(), /Awaiting the manual resolver/);
  await shot(page, '10-awaiting-resolution');
  await control({ clockOffsetMs: next + 45_000 - now });
  await page.locator('[data-testid="position"][data-state="claimable"]').waitFor();
  await pos.getByRole('button', { name: /^(Claim|Settle \(no payout\))$/ }).click();
  await page.getByTestId('exit-quote').waitFor();
  await page.getByTestId('review-exit').click();
  await waitState(page, 'awaiting-signature');
  await approve(page);
  await waitState(page, 'finalized');
  await page.getByTestId('done').click();
  await page.locator('[data-testid="position"][data-state="perp-only"]').waitFor();
  assert.match(await pos.innerText(), /Perp has no hedge/);
  await pos.getByRole('button', { name: 'Close paper perp' }).click();
  await page.locator('[data-testid="position"][data-state="closed"]').waitFor();
  await shot(page, '11-claimed-closed');
  assert.deepEqual(errors, []);
  await context.close();
});
