// Operator scripts against a fresh mainnet fork: create + seed, list, refuse early resolution, resolve.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createKeyPairSignerFromBytes } from '@solana/kit';
import { startFork, fund, cheat } from './harness.mjs';

let stop = () => {};
before(async () => { if (!process.env.FORK_URL) stop = await startFork(); });
after(() => stop());

test('ops: create-market (dry run, send), markets, resolve', async () => {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const bytes = [...new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey)).slice(16), ...new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))];
  writeFileSync('/tmp/hb-op.json', JSON.stringify(bytes));
  await fund(await createKeyPairSignerFromBytes(Uint8Array.from(bytes)), 2000);
  writeFileSync('/tmp/hb-catalog.json', '[]\n');
  const env = { ...process.env, RPC_URL: 'http://127.0.0.1:18899', OPERATOR_KEYPAIR: '/tmp/hb-op.json', CATALOG_PATH: '/tmp/hb-catalog.json' };
  const sh = (args) => { try { return execFileSync('node', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return 'EXIT ' + e.status + '\n' + e.stdout + e.stderr; } };
  const end = new Date(Date.now() + 2 * 3600e3).toISOString();

  assert.match(sh(['ops/create-market.mjs', '--strike', '58', '--end', end, '--liquidity', '300']), /dry run/);
  assert.equal(JSON.parse(readFileSync('/tmp/hb-catalog.json', 'utf8')).length, 0, 'dry run must not touch the catalog');
  assert.match(sh(['ops/create-market.mjs', '--strike', '58', '--end', end, '--liquidity', '300', '--send']), /deposit liquidity: confirmed/);
  const [entry] = JSON.parse(readFileSync('/tmp/hb-catalog.json', 'utf8'));
  assert.equal(entry.strike, 58);
  assert.match(sh(['ops/markets.mjs']), /trading/);
  assert.match(sh(['ops/resolve.mjs', '--market', entry.address]), /not due/);

  await cheat('surfnet_timeTravel', [{ absoluteTimestamp: (entry.endTs + 30) * 1000 }]);
  assert.match(sh(['ops/markets.mjs']), /DUE FOR RESOLUTION/);
  assert.match(sh(['ops/resolve.mjs', '--market', entry.address, '--price', '57.5', '--send']), /needs --source/);
  assert.match(sh(['ops/resolve.mjs', '--market', entry.address, '--price', '57.5', '--source', 'fork-test', '--send']), /confirmed/);
  assert.match(sh(['ops/markets.mjs']), /resolved YES/);
});
