'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync, statSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { Keypair, SystemProgram, TransactionMessage, VersionedTransaction } = require('@solana/web3.js');
const { openIntentReceipts } = require('../src/intent-receipts.cjs');

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hedge-intents-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const payer = Keypair.generate();
  const to = Keypair.generate().publicKey;
  function msg(lamports = 1) {
    return new TransactionMessage({
      payerKey: payer.publicKey, recentBlockhash: to.toBase58(),
      instructions: [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: to, lamports })],
    }).compileToLegacyMessage();
  }
  const input = {
    id: 'one', owner: payer.publicKey.toBase58(), genesis: Keypair.generate().publicKey.toBase58(),
    message: msg(), lastValidBlockHeight: 10, constraints: {
      action: 'paired-open', market: to.toBase58(), trader: to.toBase58(), lots: '1',
      priceLimitTicks: '100', hedgeInput: '1000', minHedgeOutput: '900', submitBeforeMs: 2000,
    },
  };
  function bytes(message = input.message) {
    const tx = new VersionedTransaction(message);
    tx.sign([payer]);
    return tx.serialize();
  }
  const open = () => openIntentReceipts(dir);
  const rpc = {
    getGenesisHash: async () => input.genesis,
    getSignatureStatuses: async (_, opts) => {
      assert.deepEqual(opts, { searchTransactionHistory: true });
      return { value: [null] };
    },
    getBlockHeight: async () => 10,
    isBlockhashValid: async () => ({ value: true }),
    sendRawTransaction: async () => assert.fail('unexpected submission'),
  };
  return { input, open, dir, msg, bytes, rpc };
}
const send = { rebroadcast: true, now: () => 1000 };

test('binds immutable approved message, limits and signature to one private intent', (t) => {
  const { input, open, dir, msg, bytes } = setup(t);
  usingClose(open(), (store) => {
    assert.equal(statSync(join(dir, 'intents.sqlite')).mode & 0o777, 0o600);
    const digest = store.registerReviewed(input);
    assert.equal(store.registerReviewed(input), digest);
    assert.throws(() => store.registerReviewed({ ...input, constraints: { ...input.constraints, lots: '2' } }), /conflicts/);
    assert.throws(() => store.attachSigned(input.owner, input.id, bytes(msg(2))), /does not match/);
    const forged = bytes();
    forged[1] ^= 1;
    assert.throws(() => store.attachSigned(input.owner, input.id, forged), /invalid wallet signature/);
    assert.throws(() => store.attachSigned(input.owner, input.id, Buffer.concat([bytes(), Buffer.from([0])])), /noncanonical/);
    const sig = store.attachSigned(input.owner, input.id, bytes());
    assert.equal(store.attachSigned(input.owner, input.id, bytes()), sig);
    store.registerReviewed({ ...input, id: 'duplicate' });
    assert.throws(() => store.attachSigned(input.owner, 'duplicate', bytes()), /already bound/);
  });
});

function usingClose(store, fn) { try { return fn(store); } finally { store.close(); } }

test('uncertain send survives reopening; identical retry and late finalized receipt never re-send', async (t) => {
  const { input, open, bytes, rpc } = setup(t);
  const { owner, id } = input;
  let store = open();
  store.registerReviewed(input);
  assert.deepEqual(await store.advance(owner, id, rpc, send), { state: 'awaiting-wallet' });
  const packet = bytes();
  const signature = store.attachSigned(owner, id, packet);
  let attempts = 0;
  rpc.sendRawTransaction = async (tx) => {
    assert.deepEqual(Buffer.from(tx), Buffer.from(packet));
    if (++attempts === 1) throw Error('lost acknowledgement');
    return 'wrong-signature';
  };
  assert.deepEqual(await store.advance(owner, id, rpc, send), { state: 'submission-unknown', signature });
  store.close();
  store = open();
  assert.equal((await store.advance(owner, id, rpc, { now: send.now })).state, 'submission-unknown');
  assert.equal((await store.advance(owner, id, rpc, send)).state, 'submission-unknown');
  rpc.getBlockHeight = async () => 11;
  assert.equal((await store.advance(owner, id, rpc, send)).state, 'expired-unresolved');
  rpc.getSignatureStatuses = async ([sig]) => {
    assert.equal(sig, signature);
    return { value: [{ confirmationStatus: 'finalized', slot: 44, err: null }] };
  };
  const expected = { state: 'finalized', signature, slot: 44, err: null };
  assert.deepEqual(await store.advance(owner, id, rpc, send), expected);
  store.close();
  store = open();
  assert.deepEqual(await store.advance(owner, id, {}, send), expected);
  store.close();
  assert.equal(attempts, 2);
});

test('wrong cluster, cutoff and competing workers cannot trigger a new transaction', async (t) => {
  const { input, open, bytes, rpc } = setup(t);
  const { owner, id } = input;
  const a = open(), b = open();
  t.after(() => { a.close(); b.close(); });
  a.registerReviewed(input);
  const sig = a.attachSigned(owner, id, bytes());
  await assert.rejects(a.advance(owner, id, { ...rpc, getGenesisHash: async () => 'wrong' }, send), /wrong receipt cluster/);
  assert.equal((await a.advance(owner, id, rpc, { ...send, now: () => 2000 })).state, 'expired-unresolved');
  let checks = 0;
  let unblock;
  const both = new Promise((resolve) => { unblock = resolve; });
  rpc.isBlockhashValid = async () => {
    if (++checks === 2) unblock();
    await both;
    return { value: true };
  };
  let sends = 0;
  rpc.sendRawTransaction = async () => { sends++; return sig; };
  const result = await Promise.all([a.advance(owner, id, rpc, send), b.advance(owner, id, rpc, send)]);
  assert.deepEqual(result.map((x) => x.state).sort(), ['recheck', 'submitted']);
  const err = { InstructionError: [2, { Custom: 6007 }] };
  rpc.getSignatureStatuses = async () => ({ value: [{ confirmationStatus: 'confirmed', slot: 55, err }] });
  assert.equal((await a.advance(owner, id, rpc, send)).state, 'confirmed');
  rpc.getSignatureStatuses = async () => ({ value: [{ confirmationStatus: 'finalized', slot: 55, err }] });
  assert.deepEqual(await b.advance(owner, id, rpc, send), { state: 'failed', slot: 55, err, signature: sig });
  assert.equal(sends, 1);
});

test('attempt survives a worker dying at the network boundary without closing the database', async (t) => {
  const { spawnSync } = require('node:child_process');
  const { input, open, dir, bytes, rpc } = setup(t);
  const { owner, id } = input;
  usingClose(open(), (store) => {
    store.registerReviewed(input);
    store.attachSigned(owner, id, bytes());
  });
  const result = spawnSync(process.execPath, ['-e', `
    const {openIntentReceipts} = require(${JSON.stringify(require.resolve('../src/intent-receipts.cjs'))});
    const [dir, owner, id, genesis] = process.argv.slice(1);
    openIntentReceipts(dir).advance(owner, id, {
      getGenesisHash: async () => genesis,
      getSignatureStatuses: async () => ({value: [null]}),
      getBlockHeight: async () => 10,
      isBlockhashValid: async () => ({value: true}),
      sendRawTransaction: () => process.kill(process.pid, 'SIGKILL'),
    }, {rebroadcast: true, now: () => 1000}).catch((e) => { console.error(e); process.exitCode = 1; });
  `, dir, owner, id, input.genesis], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  const recovered = open();
  try {
    assert.equal((await recovered.advance(owner, id, rpc, { now: send.now })).state, 'submission-unknown');
  } finally { recovered.close(); }
});
