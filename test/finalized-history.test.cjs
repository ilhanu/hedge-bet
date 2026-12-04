'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { Connection } = require('@solana/web3.js');
const bs58 = require('bs58');
const { reconcileFinalizedHistory } = require('../src/finalized-history.cjs');

const genesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const address = bs58.encode(Buffer.alloc(32, 99));
const row = (n, slot, err = null) => ({ signature: bs58.encode(Buffer.alloc(64, n)),
  slot, err, confirmationStatus: 'finalized', blockTime: null, memo: null });
const anchor = row(1, 100), old = row(8, 99), failed = row(3, 104, { InstructionError: [1, 'InvalidArgument'] });
const landed = row(2, 107), sameSlot = row(4, 107), future = row(5, 111);
const normal = [future, landed, sameSlot, failed, anchor, old];
const cursor = { genesis, address, anchor: { signature: anchor.signature, slot: anchor.slot }, throughSlot: 101 };

function page(rows, { limit, before }) {
  const pos = before ? rows.findIndex((r) => r.signature === before) : -1;
  return before && pos < 0 ? [] : rows.slice(pos + 1, pos + 1 + limit);
}
function rpc(rows = normal, { identity = genesis, mutate = (result) => result } = {}) {
  const calls = [];
  return { calls, async getGenesisHash() { return identity; },
    async getSignaturesForAddress(key, options, commitment) {
      calls.push({ key: key.toString(), options, commitment });
      return mutate(page(rows, options), calls.length);
    } };
}
const reconcile = (primary, secondary, overrides) => reconcileFinalizedHistory({
  genesis, address, cursor, throughSlot: 110, pageSize: 2, primary, secondary, ...overrides,
});

test('anchored scans overlap pages, freeze a slot ceiling, and tolerate within-slot provider ordering', async () => {
  const first = rpc(), second = rpc([future, sameSlot, landed, failed, anchor, old]);
  const result = await reconcile(first, second);
  assert.equal(result.state, 'anchored-provider-agreement');
  assert.deepEqual(result.rows.map((r) => r.slot), [107, 107, 104]);
  assert.deepEqual(result.rows.map((r) => r.succeeded), [true, true, false]);
  assert.deepEqual(new Set(result.rows.map((r) => r.signature)), new Set([landed.signature, sameSlot.signature, failed.signature]));
  assert.equal(result.candidateCursor.throughSlot, 110);
  assert.equal(result.candidateCursor.anchor.signature, result.rows[0].signature);
  assert.equal(cursor.throughSlot, 101);
  assert.deepEqual(first.calls.map((c) => c.options.before), [undefined, future.signature, landed.signature, sameSlot.signature]);
  assert(first.calls.every((c) => c.key === address && c.options.minContextSlot === 110 &&
    c.options.limit === 2 && !('until' in c.options) && c.commitment === 'finalized'));
  const next = await reconcile(first, second, { cursor: result.candidateCursor, throughSlot: 111 });
  assert.equal(next.state, 'anchored-provider-agreement');
  assert.deepEqual(next.rows.map((r) => r.signature), [future.signature]);
});

test('a provider silently skipping a row or reporting a different outcome cannot advance the candidate cursor', async () => {
  const omitted = rpc(normal.filter((r) => r !== failed));
  const outcome = rpc(normal.map((r) => r === failed ? { ...r, err: null } : r));
  for (const other of [omitted, outcome]) {
    assert.deepEqual(await reconcile(rpc(), other), { state: 'provider-disagreement' });
  }
});

test('missing anchor, truncated overlap, budget exhaustion and late history remain unresolved', async () => {
  const cases = [
    [rpc(normal.filter((r) => r !== anchor)), {}, 'anchor-not-found'],
    [rpc(normal, { mutate: (rows, n) => n === 2 ? rows.slice(1) : rows }), {}, 'page-boundary-gap'],
    [rpc(), { maxPages: 1 }, 'page-budget-exhausted'],
    [rpc([...normal.slice(0, 4), row(6, 101), anchor, old]), {}, 'late-history'],
    [rpc(normal.map((r) => r === anchor ? { ...r, slot: 101 } : r)), {}, 'anchor-mismatch'],
  ];
  for (const [other, overrides, problem] of cases) {
    const result = await reconcile(rpc(), other, overrides);
    assert.equal(result.state, 'history-unresolved');
    assert.equal(result.providers[1], problem);
    assert.equal('candidateCursor' in result, false);
  }
  const mismatch = await reconcile(rpc(), rpc(normal.map((r) => r === anchor ? { ...r, slot: 99 } : r)));
  assert.equal(mismatch.providers[1], 'anchor-mismatch');
});

test('refuses mis-scoped, malformed, nonfinalized, duplicate and unavailable observations', async () => {
  const provider = rpc();
  assert.equal((await reconcile(provider, provider)).state, 'independent-providers-required');
  assert.equal((await reconcile(provider, rpc(), { cursor: { ...cursor, address: genesis } })).state, 'invalid-history-checkpoint');
  assert.deepEqual(provider.calls, []);
  const cases = [
    [rpc(normal, { identity: 'other' }), 'wrong-cluster'],
    [rpc(normal, { mutate: () => { throw Error('https://secret.invalid/rpc'); } }), 'rpc-unavailable'],
    [rpc([{ ...future, signature: '0' }, ...normal.slice(1)]), 'invalid-history-page'],
    [rpc([{ ...future, confirmationStatus: 'confirmed' }, ...normal.slice(1)]), 'invalid-history-page'],
    [rpc([future, future, ...normal.slice(1)]), 'invalid-history-order'],
    [rpc([failed, future, ...normal.slice(1)]), 'invalid-history-order'],
  ];
  for (const [other, problem] of cases) {
    assert.deepEqual(await reconcile(rpc(), other), { state: 'history-unresolved', providers: ['anchored', problem] });
  }
});

test('two actual Solana JSON-RPC clients can corroborate an empty interval only after finding the checkpoint', async (t) => {
  async function listen(rows) {
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
      const valid = method === 'getGenesisHash' || (method === 'getSignaturesForAddress' &&
        params[0] === address && params[1].commitment === 'finalized' && params[1].minContextSlot === 110);
      const payload = !valid ? { error: { code: -32602, message: 'unexpected RPC request' } } :
        { result: method === 'getGenesisHash' ? genesis : page(rows, params[1]) };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
    }).listen(0, '127.0.0.1');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    await once(server, 'listening');
    return new Connection(`http://127.0.0.1:${server.address().port}`, { disableRetryOnRateLimit: true });
  }
  const first = await listen([future, anchor, old]), second = await listen([anchor, old]);
  assert.equal((await reconcile(first, new Connection(first.rpcEndpoint))).state, 'independent-providers-required');
  const result = await reconcile(first, second);
  assert.deepEqual(result, { state: 'anchored-provider-agreement', rows: [],
    candidateCursor: { ...cursor, throughSlot: 110 } });
  const pruned = await listen([]);
  assert.deepEqual(await reconcile(first, pruned), { state: 'history-unresolved',
    providers: ['anchored', 'anchor-not-found'] });
});

const archive = process.env.HEDGE_LINKED_TEST_FIXTURE;
if (archive) test('a previously finalized paired entry anchors discovery of the archived paired close', async () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const evidence = JSON.parse(readFileSync(join(archive, 'position-evidence.json'), 'utf8'));
  const [entry, exit] = evidence.history;
  const { genesis, owner: address } = evidence.position.scope;
  const rows = [exit, entry].map(({ signature, slot }) => ({ signature, slot, confirmationStatus: 'finalized', err: null }));
  const result = await reconcileFinalizedHistory({ primary: rpc(rows, { identity: genesis }), secondary: rpc(rows, { identity: genesis }),
    genesis, address, cursor: { genesis, address, anchor: { signature: entry.signature, slot: entry.slot }, throughSlot: entry.slot },
    throughSlot: exit.slot, pageSize: 2 });
  assert.equal(result.state, 'anchored-provider-agreement');
  assert.deepEqual(result.rows, [{ signature: exit.signature, slot: exit.slot, succeeded: true }]);
});
