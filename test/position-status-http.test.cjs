'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync, readFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { Keypair, TransactionMessage, VersionedTransaction } = require('@solana/web3.js');
const { openIntentReceipts } = require('../src/intent-receipts.cjs');
const { openLinkedPositionStore, openPositionStore } = require('../src/position-store.cjs');
const { positionStatusHttp } = require('../src/position-status-http.cjs');
const { request } = require('node:http');
const { ed25519 } = require('@noble/curves/ed25519');
const { localStatusService } = require('../src/local-status-service.cjs');
const { quoteService } = require('../src/quote-service.cjs');

const key = () => Keypair.generate().publicKey.toBase58();
const flat = { lots: '0', yes: '0', no: '0' };
const held = { lots: '1', yes: '150', no: '0' };
function setup(t, overrides = {}) {
  const dir = overrides.dir ?? mkdtempSync(join(tmpdir(), 'hedge-bet-linked-'));
  const positionDir = join(dir, 'status');
  const intentDir = join(dir, 'intents');
  if (!overrides.dir) t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wallet = overrides.wallet ?? Keypair.generate();
  const scope = {
    genesis: overrides.genesis ?? key(), owner: wallet.publicKey.toBase58(), id: overrides.id ?? 'SOL-15m-1',
    trader: key(), perpMarket: key(), hedgeMarket: key(),
    yesAccount: key(), noAccount: key(), cashAccount: key(), collateralMint: key(),
  };
  const position = { scope, side: 'yes', isolated: true, tradeEndTs: 1800 };
  const approvedIds = new Map(), packets = new Map();
  async function revealFinality(receipt) {
    const store = openIntentReceipts(intentDir);
    try {
      await store.advance(scope.owner, approvedIds.get(receipt.signature), {
        getGenesisHash: async () => scope.genesis,
        getSignatureStatuses: async () => ({ value: [{ confirmationStatus: 'finalized', slot: receipt.slot, err: null }] }),
      });
    } finally { store.close(); }
  }
  async function approve(kind, { state = 'finalized', slot = kind === 'paired-open' ? 80 : 85,
    legacy = false } = {}) {
    const store = openIntentReceipts(intentDir);
    try {
      const message = new TransactionMessage({ payerKey: wallet.publicKey, recentBlockhash: key(), instructions: [] })
        .compileToLegacyMessage();
      const id = key();
      const messageHash = store.registerReviewed({ id, owner: scope.owner, genesis: scope.genesis,
        constraints: { action: kind, market: scope.hedgeMarket, trader: scope.trader, lots: '1',
          priceLimitTicks: '100', hedgeInput: kind === 'paired-open' ? '100' : '150',
          minHedgeOutput: kind === 'paired-open' ? '120' : '90', submitBeforeMs: 1800000 },
        message, lastValidBlockHeight: 100, position: legacy ? undefined : position,
      });
      const tx = new VersionedTransaction(message);
      tx.sign([wallet]);
      const signature = store.attachSigned(scope.owner, id, tx.serialize());
      approvedIds.set(signature, id);
      packets.set(signature, tx);
      if (state !== 'signed') await store.advance(scope.owner, id, {
        getGenesisHash: async () => scope.genesis,
        getSignatureStatuses: async () => ({ value: [{ confirmationStatus: state === 'failed' ? 'finalized' : state,
          slot, err: state === 'failed' ? { InstructionError: [1, 'Custom'] } : null }] }),
      });
      return { signature, messageHash, slot, kind, scope, ok: true, commitment: 'finalized', txIndex: 0, ix: 1,
        chainTs: 1700 + slot, before: kind === 'paired-open' ? flat : held,
        after: kind === 'paired-open' ? held : flat, cashDelta: kind === 'paired-open' ? '-100' : '95' };
    } finally { store.close(); }
  }
  function evidence(entry, exit) {
    const last = exit || entry;
    return structuredClone({ position, history: exit ? [entry, exit] : [entry],
      snapshot: { scope, slot: last.slot + 1, chainTs: last.chainTs + 1, commitment: 'finalized',
        historyComplete: true, winner: null, ...last.after } });
  }
  const writer = () => openLinkedPositionStore(positionDir, { intentDirectory: intentDir });
  return { scope, wallet, approve, evidence, writer, dir, intentDir, positionDir, revealFinality, packets };
}

test('finalized open and close independently bind to their signed review and persist without packets', async (t) => {
  const { scope, approve, evidence, writer, positionDir } = setup(t);
  const a = await approve('paired-open'), b = await approve('paired-close');
  const store = writer();
  try {
    assert.equal(store.record(evidence(a)).state, 'recorded');
    assert.equal(store.record(evidence(a, b)).state, 'recorded');
    assert.equal(store.record(evidence(a, b)).state, 'unchanged');
  } finally { store.close(); }
  const reader = openLinkedPositionStore(positionDir, { readOnly: true, intentDirectory: '/does-not-exist' });
  try {
    const result = reader.positionStatus(scope);
    assert.equal(result.state, 'paired-closed');
    assert.deepEqual(result.pairedReceipts.close, { signature: b.signature, slot: b.slot });
    assert.equal(result.premiumRaw, '100');
    assert.equal(result.saleProceedsRaw, '95');
    assert.deepEqual(result.actions, []);
    assert.throws(() => reader.record(evidence(a, b)), /read-only/);
    const db = readFileSync(join(positionDir, 'intent-linked-positions.sqlite'));
    assert.equal(db.includes('lastValidBlockHeight'), false);
  } finally { reader.close(); }
});

test('rejects missing review, unsigned finality, chain failures and legacy review', async (t) => {
  const { approve, evidence, writer } = setup(t);
  const good = await approve('paired-open');
  const store = writer();
  t.after(() => store.close());
  for (const opts of [{ state: 'signed' }, { state: 'confirmed' }, { state: 'failed' }, { legacy: true }]) {
    const bad = await approve('paired-close', opts);
    assert.equal(store.record(evidence(good, bad)).reason, 'missing-finalized-intent');
  }
  const close = await approve('paired-close');
  assert.equal(store.record(evidence(good, { ...close, signature: key() })).reason, 'missing-finalized-intent');
  assert.equal(store.record(evidence(good, { ...close, messageHash: undefined })).reason, 'missing-paired-message-hash');
});

test('refuses substituted proof, scope, slot or economics, including duplicate hash substitution', async (t) => {
  const { approve, evidence, writer } = setup(t);
  const a = await approve('paired-open'), b = await approve('paired-close');
  const store = writer();
  t.after(() => store.close());
  const cases = [
    [evidence(a, { ...b, messageHash: a.messageHash }), 'paired-intent-mismatch'],
    [evidence(a, { ...b, slot: b.slot + 1 }), 'paired-intent-mismatch'],
    [evidence(a, { ...b, signature: a.signature }), 'conflicting-receipt'],
    [evidence(a, { ...b, cashDelta: '89' }), 'paired-fill-outside-intent'],
    [evidence({ ...a, cashDelta: '-101' }), 'paired-fill-outside-intent'],
    [evidence({ ...a, after: { ...held, lots: '2' } }), 'paired-fill-outside-intent'],
    [evidence({ ...a, after: { ...held, yes: '119' } }), 'paired-fill-outside-intent'],
  ];
  const altered = evidence(a, b);
  for (const scoped of [altered.position, ...altered.history, altered.snapshot]) scoped.scope.perpMarket = key();
  // Set a consistently different scope throughout the export.
  for (const scoped of [...altered.history, altered.snapshot]) scoped.scope = altered.position.scope;
  cases.push([altered, 'paired-intent-mismatch']);
  const duplicate = evidence(a, b);
  duplicate.history.push({ ...duplicate.history[0], messageHash: b.messageHash });
  cases.push([duplicate, 'paired-intent-mismatch']);
  for (const [input, reason] of cases) assert.equal(store.record(input).reason, reason);
});

test('legacy rows cannot populate the linked API projection', async (t) => {
  const { scope, approve, evidence, writer, positionDir } = setup(t);
  const a = await approve('paired-open');
  const legacy = openPositionStore(positionDir);
  assert.equal(legacy.record(evidence(a)).state, 'recorded');
  legacy.close();
  assert.throws(() => openLinkedPositionStore(positionDir, { readOnly: true }));
  const bound = writer();
  assert.equal(bound.positionStatus(scope).state, 'not-found');
  bound.close();
  assert.equal(existsSync(join(positionDir, 'intent-linked-positions.sqlite')), true);
});

async function httpJourney(t, { scope, view, listPositions, expected = 'paired-closed', code = 200 }) {
  const other = key();
  // Synthetic pre-authenticated sessions. This is not a wallet login system.
  const sessionByCredential = new Map([['Bearer local-test', { owner: scope.owner }], ['Bearer other-test', { owner: other }]]);
  const handler = positionStatusHttp({ positionStatus: view, listPositions, genesis: scope.genesis, authenticate: (req) => {
    if (req.headers.authorization === 'Bearer unavailable') throw new Error('private-auth-error');
    return sessionByCredential.get(req.headers.authorization);
  } });
  const { server } = quoteService({ maxPmAgeMs: 1000, approvedMarket: { address: 'market', name: 'reviewed', authority: 'resolver',
    tradeEndTs: 1800 } }, {}, { positionStatusHandler: handler });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${server.address().port}/v1/positions/${scope.id}`;
    const get = (auth, extras = {}) => fetch(extras.url || url, { method: extras.method || 'GET',
      headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...extras.headers } });
    assert.equal((await get(null, { headers: { 'x-wallet': scope.owner } })).status, 401);
    assert.equal((await get('other-test')).status, 404);
    assert.equal((await get('other-test', { url: `${url}?owner=${scope.owner}` })).status, 404);
    assert.equal((await get('local-test', { method: 'POST' })).status, 404);
    const unavailable = await get('unavailable');
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { state: 'status-unavailable' });
    if (listPositions) {
      const collection = url.slice(0, url.lastIndexOf('/'));
      const mine = await get('local-test', { url: collection + '?limit=1' });
      assert.equal(mine.status, 200);
      assert.equal(mine.headers.get('cache-control'), 'private, no-store');
      const listing = await mine.json();
      assert.equal(listing.positions[0].id, scope.id);
      assert.equal(listing.nextAfter, null);
      assert.deepEqual(await (await get('other-test', { url: collection })).json(),
        { positions: [], nextAfter: null });
    }
    const good = await get('local-test');
    assert.equal(good.status, code);
    assert.equal(good.headers.get('cache-control'), 'private, no-store');
    const body = await good.json();
    assert.equal(body.state, expected);
    assert.deepEqual(body.actions, []);
    return body;
  } finally { await new Promise((resolve) => server.close(resolve)); }
}

test('HTTP GET uses verified owner and exposes a finalized view or a safe conflict after restart', async (t) => {
  const { scope, approve, evidence, writer, positionDir } = setup(t);
  const a = await approve('paired-open'), b = await approve('paired-close');
  const store = writer();
  store.record(evidence(a, b));
  store.close();
  const read = openLinkedPositionStore(positionDir, { readOnly: true });
  const result = await httpJourney(t, { scope, view: read.positionStatus });
  assert.equal(result.remainingLots, '0');
  assert.equal(result.heldOutcomeRaw, '0');
  read.close();
  const newWriter = writer();
  assert.equal(newWriter.record(evidence(a, { ...b, cashDelta: '94' })).reason, 'finalized-evidence-conflict');
  newWriter.close();
  const conflictReader = openLinkedPositionStore(positionDir, { readOnly: true });
  try {
    const conflict = await httpJourney(t, { scope, view: conflictReader.positionStatus,
      expected: 'reconciliation-required', code: 409 });
    assert.equal(conflict.reason, 'finalized-evidence-conflict');
    assert.equal(conflict.pairedReceipts, undefined);
  } finally { conflictReader.close(); }
});

function historyProvider(data, packets, mutate = tx => tx) {
  const {genesis} = data.position.scope;
  const rows = [...data.history].reverse().map(({ signature, slot }) =>
    ({signature,slot,err:null,confirmationStatus:'finalized'}));
  return {
    getGenesisHash: async () => genesis,
    getSignaturesForAddress: async (_address,{before,limit}) =>
      rows.slice(before ? rows.findIndex(row => row.signature === before) + 1 : 0).slice(0,limit),
    async getTransaction(signature,options) {
      assert.deepEqual(options,{commitment:'finalized',maxSupportedTransactionVersion:1});
      const {slot,chainTs} = data.history.find(e => e.signature === signature);
      const {message} = packets.get(signature);
      return mutate({slot,blockTime:chainTs,version:message.version,meta:{err:null},
        transaction:{message,signatures:[signature]}});
    },
  };
}

test('chain cursor and paired projection commit together only after both exact receipts are proven', async t => {
  const {scope,approve,evidence,writer,positionDir,packets} = setup(t);
  const a = await approve('paired-open'), b = await approve('paired-close');
  const data = evidence(a,b);
  const store = writer();
  const ledger = new DatabaseSync(join(positionDir,'intent-linked-positions.sqlite'));
  const opts = {...scope,throughSlot:data.snapshot.slot,evidence:data,primary:historyProvider(data,packets)};
  try {
    assert.equal(store.record(evidence(a)).state,'recorded');
    for (const [mutate,reason] of [
      [() => null,'receipt-unavailable'],
      [tx => ({...tx,slot:tx.slot+1}),'receipt-mismatch'],
      [tx => ({...tx,meta:{err:{InstructionError:[0,'Custom']}}}),'receipt-mismatch'],
      [tx => ({...tx,transaction:{...tx.transaction,message:packets.get(a.signature).message}}),'receipt-mismatch'],
    ]) {
      assert.equal((await store.backfillPaired({...opts,secondary:historyProvider(data,packets,mutate)})).reason,reason);
    }
    const extra = structuredClone(data);
    extra.history.push({...b,signature:a.signature.slice(0,-1)+(a.signature.endsWith('1')?'2':'1'),slot:b.slot});
    assert.equal((await store.backfillPaired({...opts,secondary:historyProvider(extra,packets)})).state,'provider-disagreement');
    assert.equal((await store.backfillPaired({...opts,primary:historyProvider(extra,packets),
      secondary:historyProvider(extra,packets)})).reason,'unattributed-history');
    assert.equal(ledger.prepare('SELECT count(*) AS n FROM paired_chain_cursors').get().n,0);
    const run = () => store.backfillPaired({...opts,secondary:historyProvider(data,packets)});
    ledger.exec("CREATE TRIGGER stop_cursor BEFORE INSERT ON paired_chain_cursors BEGIN SELECT RAISE(FAIL,'cursor write failed'); END;");
    await assert.rejects(run,/cursor write failed/);
    assert.equal(store.positionStatus(scope).pairedReceipts.close,undefined);
    assert.equal(ledger.prepare('SELECT count(*) AS n FROM paired_chain_cursors').get().n,0);
    ledger.exec("DROP TRIGGER stop_cursor");
    assert.deepEqual((await Promise.all([run(),run()])).map(r => r.state).sort(),
      ['paired-history-committed','stale-paired-checkpoint']);
  } finally { ledger.close(); store.close(); }
  const fresh = writer();
  try {
    assert.equal(fresh.positionStatus(scope).state,'paired-closed');
    const next = structuredClone(data);
    next.snapshot.slot++;
    assert.deepEqual(await fresh.backfillPaired({...opts,throughSlot:next.snapshot.slot,evidence:next,
      secondary:historyProvider(data,packets)}),
      {state:'paired-history-committed',throughSlot:next.snapshot.slot,verifiedReceipts:0});
  } finally { fresh.close(); }
});

const fixtureDir = process.env.HEDGE_LINKED_TEST_FIXTURE;
if (fixtureDir) test('backfill matches the archived close against the original signed packet and linked evidence', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hedge-bet-paired-backfill-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const archive = join(fixtureDir,'intents');
  const data = JSON.parse(readFileSync(join(fixtureDir,'position-evidence.json'),'utf8'));
  const [entry, exit] = data.history;
  const packets = new Map();
  const raw = new DatabaseSync(join(archive,'intents.sqlite'),{readOnly:true});
  try {
    packets.set(exit.signature,VersionedTransaction.deserialize(raw.prepare('SELECT tx FROM intents WHERE signature=?').get(exit.signature).tx));
  } finally { raw.close(); }
  const store = openLinkedPositionStore(dir,{intentDirectory:archive});
  try {
    const initial = {...data,history:[entry],snapshot:{...data.snapshot,...entry.after,slot:entry.slot,chainTs:entry.chainTs}};
    assert.equal(store.record(initial).state,'recorded');
    assert.deepEqual(await store.backfillPaired({...data.position.scope,throughSlot:data.snapshot.slot,evidence:data,
      primary:historyProvider(data,packets),secondary:historyProvider(data,packets)}),
      {state:'paired-history-committed',throughSlot:data.snapshot.slot,verifiedReceipts:1});
    assert.equal(store.positionStatus(data.position.scope).remainingLots,'0');
    assert.equal(store.positionStatus(data.position.scope).heldOutcomeRaw,'0');
  } finally { store.close(); }
});

if (fixtureDir) test('original isolated validator receipts through restarted position status HTTP API', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hedge-bet-linked-validator-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = JSON.parse(readFileSync(join(fixtureDir, 'position-evidence.json'), 'utf8'));
  const store = openLinkedPositionStore(dir, { intentDirectory: join(fixtureDir, 'intents') });
  const binding = { source: 'original-archive', genesis: data.position.scope.genesis };
  const page = indexerPage(binding, 0, data);
  try { assert.equal(store.ingestIndexerPage(binding, page).state, 'indexed'); } finally { store.close(); }
  const reopened = openLinkedPositionStore(dir, { intentDirectory: join(fixtureDir, 'intents') });
  try {
    assert.deepEqual(reopened.ingestIndexerPage(binding, page), { state: 'stale-indexer-page', after: 1 });
    assert.equal(reopened.enqueue(data).state, 'already-queued');
    assert.equal(reopened.drainOne().state, 'recorded');
    assert.equal(reopened.enqueue(data).state, 'queued');
    assert.equal(reopened.drainOne().state, 'unchanged');
    assert.equal(reopened.drainOne().state, 'idle');
  } finally { reopened.close(); }
  const read = openLinkedPositionStore(dir, { readOnly: true });
  try {
    const result = await httpJourney(t, { scope: data.position.scope, view: read.positionStatus, listPositions: read.listPositions });
    assert.equal(result.remainingLots, '0');
    assert.equal(result.heldOutcomeRaw, '0');
    assert.equal(result.pairedReceipts.open.signature, data.history[0].signature);
    assert.equal(result.pairedReceipts.close.signature, data.history[1].signature);
  } finally { read.close(); }
});

test('wallet login, competing proofs, logout and re-login recover finalized status after restart', async (t) => {
  const { scope, wallet, approve, evidence, writer, positionDir } = setup(t);
  const open = await approve('paired-open'), close = await approve('paired-close');
  const write = writer();
  try { assert.equal(write.record(evidence(open, close)).state, 'recorded'); } finally { write.close(); }

  const origin = 'http://127.0.0.1:43919';
  const positionPath = `/v1/positions/${scope.id}`;
  let ms = 1_796_390_000_000;
  async function launch() {
    const read = openLinkedPositionStore(positionDir, { readOnly: true });
    const server = localStatusService({ origin, genesis: scope.genesis, positionStatus: read.positionStatus, listPositions: read.listPositions,
      wall: () => ms, mono: () => ms });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    function call(path, { data, post = data !== undefined, token, site = origin, host = new URL(origin).host } = {}) {
      const body = data === undefined ? undefined : JSON.stringify(data);
      return new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: server.address().port, path, method: post ? 'POST' : 'GET',
          headers: { host, origin: site, ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }) },
        }, res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => resolve({ code: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(chunks)) }));
        });
        req.on('error', reject);
        req.end(body);
      });
    }
    return { call, stop: async () => { await new Promise(resolve => server.close(resolve)); read.close(); } };
  }
  async function proof(s, signer) {
    const challenge = await s.call('/v1/auth/challenge', { data: { owner: signer.publicKey.toBase58() } });
    assert.equal(challenge.code, 200);
    assert.equal(challenge.headers['cache-control'], 'private, no-store');
    return { challenge: challenge.body.challenge, signature: Buffer.from(ed25519.sign(
      Buffer.from(challenge.body.message), signer.secretKey.slice(0, 32))).toString('base64') };
  }
  const login = async (s, signer) => (await s.call('/v1/auth/session', { data: await proof(s, signer) })).body.token;

  let api = await launch();
  try {
    assert.equal((await api.call('/v1/auth/challenge', { data: { owner: scope.owner }, site: 'https://other.invalid' })).code, 403);
    assert.equal((await api.call('/v1/auth/challenge', { data: { owner: scope.owner }, host: 'other.invalid' })).code, 403);
    assert.equal((await api.call('/v1/auth/challenge', { data: { owner: 'A'.repeat(2048) } })).code, 400);
    assert.equal((await api.call(positionPath)).code, 401);
    const originalProof = await proof(api, wallet);
    const two = await Promise.all([0, 1].map(() => api.call('/v1/auth/session', { data: originalProof })));
    assert.deepEqual(two.map(r => r.code).sort(), [200, 401]);
    const oldToken = two.find(r => r.code === 200).body.token;
    const other = await login(api, Keypair.generate());
    assert.equal((await api.call(positionPath, { token: other })).code, 404);
    assert.deepEqual((await api.call('/v1/positions', { token: other })).body, { positions: [], nextAfter: null });
    assert.equal((await api.call('/v1/positions')).code, 401);
    for (const q of ['limit=0', 'limit=51', 'limit=01', 'limit=1&limit=2', 'after=%53OL',
      'after=', 'after=' + 'X'.repeat(101), 'owner=' + scope.owner, 'genesis=' + scope.genesis]) {
      assert.equal((await api.call('/v1/positions?' + q, { token: other })).code, 400, q);
    }
    assert.equal((await api.call(positionPath, { token: oldToken })).body.state, 'paired-closed');
    await api.stop();
    api = await launch();
    assert.equal((await api.call('/v1/auth/session', { data: originalProof })).code, 401);
    assert.equal((await api.call(positionPath, { token: oldToken })).code, 401);
    const token = await login(api, wallet);
    const found = await api.call('/v1/positions?limit=1', { token });
    assert.equal(found.code, 200);
    assert.equal(found.headers['cache-control'], 'private, no-store');
    assert.deepEqual(found.body, { positions: [{ id: scope.id, lastAcceptedSlot: close.slot + 1,
      state: 'recorded' }], nextAfter: null });
    const recovered = await api.call('/v1/positions/' + found.body.positions[0].id, { token });
    assert.equal(recovered.code, 200);
    assert.equal(recovered.body.pairedReceipts.open.signature, open.signature);
    assert.equal(recovered.body.pairedReceipts.close.signature, close.signature);
    assert.equal(recovered.body.remainingLots, '0');
    assert.equal(recovered.body.heldOutcomeRaw, '0');
    assert.equal((await api.call('/v1/auth/logout', { post: true, token })).code, 200);
    assert.equal((await api.call(positionPath, { token })).code, 401);
    const expiring = await login(api, wallet);
    ms += 900_000;
    assert.equal((await api.call(positionPath, { token: expiring })).code, 401);
    assert.equal((await api.call(positionPath, { token: await login(api, wallet) })).body.state, 'paired-closed');
  } finally { await api.stop(); }
});

test('position discovery pages immutable IDs without exposing other owners, clusters or conflicted evidence', async (t) => {
  const a = setup(t, { id: 'B' });
  const shared = { dir: a.dir, wallet: a.wallet, genesis: a.scope.genesis };
  const b = setup(t, { ...shared, id: 'A' });
  const c = setup(t, { ...shared, id: 'C' });
  const otherOwner = setup(t, { ...shared, id: 'BB', wallet: Keypair.generate() });
  const otherGenesis = setup(t, { ...shared, id: 'BC', genesis: key() });
  const pending = setup(t, { ...shared, id: 'D' });
  const verified = [];
  for (const f of [a, b, c, otherOwner, otherGenesis]) {
    verified.push(f.evidence(await f.approve('paired-open')));
  }
  const unfinalized = pending.evidence(await pending.approve('paired-open', { state: 'signed' }));
  const d = setup(t, { ...shared, id: 'Z' });
  const dEntry = await d.approve('paired-open'), dClose = await d.approve('paired-close');
  const store = a.writer();
  try {
    for (const input of verified) assert.equal(store.record(input).state, 'recorded');
    assert.equal(store.record(unfinalized).reason, 'missing-finalized-intent');
    assert.equal(store.record(d.evidence(dEntry, dClose)).state, 'recorded');
    assert.equal(store.record(d.evidence(dEntry, { ...dClose, cashDelta: '94' })).reason, 'finalized-evidence-conflict');
  } finally { store.close(); }
  const reader = openLinkedPositionStore(a.positionDir, { readOnly: true });
  try {
    const { genesis, owner } = a.scope;
    const first = reader.listPositions({ genesis, owner, limit: 2 });
    assert.deepEqual(first, { positions: [
      { id: 'A', lastAcceptedSlot: 81, state: 'recorded' },
      { id: 'B', lastAcceptedSlot: 81, state: 'recorded' },
    ], nextAfter: 'B' });
    assert.deepEqual(reader.listPositions({ genesis, owner, limit: 2, after: first.nextAfter }), { positions: [
      { id: 'C', lastAcceptedSlot: 81, state: 'recorded' },
      { id: 'Z', lastAcceptedSlot: 86, state: 'reconciliation-required' },
    ], nextAfter: null });
    assert.deepEqual(reader.listPositions({ genesis, owner, after: 'ZZ' }), { positions: [], nextAfter: null });
    assert.equal(reader.positionStatus({ genesis, owner, id: 'Z' }).reason, 'finalized-evidence-conflict');
    assert.throws(() => reader.listPositions({ genesis, owner, limit: 51 }), /invalid position page/);
  } finally { reader.close(); }
});

test('worker rolls back projection if acknowledgment fails and resumes from disk', async (t) => {
  const { scope, approve, evidence, writer, positionDir } = setup(t);
  const data = evidence(await approve('paired-open'), await approve('paired-close'));
  const first = writer();
  try { assert.equal(first.enqueue(data).state, 'queued'); } finally { first.close(); }
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(join(positionDir, 'intent-linked-positions.sqlite'));
  const second = writer();
  try {
    db.exec(`CREATE TRIGGER fail_ack BEFORE DELETE ON position_inbox
      BEGIN SELECT RAISE(ABORT,'interrupted acknowledgment'); END;`);
    assert.throws(() => second.drainOne(), /interrupted acknowledgment/);
    assert.equal(second.positionStatus(scope).state, 'not-found');
    db.exec('DROP TRIGGER fail_ack');
  } finally { second.close(); db.close(); }
  const third = writer(), competitor = writer();
  try {
    assert.equal(competitor.drainOne().state, 'recorded');
    assert.equal(third.drainOne().state, 'idle');
    assert.equal(third.positionStatus(scope).state, 'paired-closed');
  } finally { third.close(); competitor.close(); }
});

test('worker defers missing signed proof without blocking ready evidence', async (t) => {
  const { scope, approve, evidence, writer } = setup(t);
  const a = await approve('paired-open'), b = await approve('paired-close', { state: 'signed' });
  const first = writer();
  try {
    assert.equal(first.enqueue(evidence(a, b)).state, 'queued');
    assert.equal(first.enqueue(evidence(a)).state, 'queued');
    assert.equal(first.drainOne(1000).state, 'deferred');
  } finally { first.close(); }
  const second = writer();
  try {
    assert.equal(second.drainOne(1000).state, 'recorded');
    assert.equal(second.positionStatus(scope).pairedReceipts.close, undefined);
    assert.equal(second.drainOne(30_999).state, 'idle');
    assert.equal(second.drainOne(31_000).state, 'deferred');
  } finally { second.close(); }
});

test('worker bounds missing-proof retries across restarts and only retries the exact artifact once proven', async (t) => {
  const { scope, approve, evidence, writer, positionDir, revealFinality } = setup(t);
  const a = await approve('paired-open'), b = await approve('paired-close', { state: 'signed' });
  const exact = evidence(a, b), first = writer();
  let sha;
  try {
    ({ sha } = first.enqueue(exact));
    assert.equal(first.queueHealth(0).ready, 1);
    assert.deepEqual(first.drainOne(0), {
      state: 'deferred', sha, reason: 'missing-finalized-intent', attempts: 1, retryAtMs: 30_000,
    });
  } finally { first.close(); }
  const healthCli = () => JSON.parse(execFileSync(process.execPath, [
    join(__dirname, '../scripts/position-worker.cjs'), 'health', positionDir,
  ], { encoding: 'utf8' }));
  const second = writer();
  try {
    assert.equal(second.queueHealth(29_999).deferred, 1);
    assert.equal(second.queueHealth(29_999).nextRetryAtMs, 30_000);
    assert.equal(second.queueHealth(30_000).ready, 1);
    assert.equal(second.drainOne(29_999).state, 'idle');
    let due = 30_000;
    for (const [i, delay] of [60_000, 120_000, 240_000, 480_000, 900_000, 900_000].entries()) {
      const result = second.drainOne(due);
      assert.equal(result.state, 'deferred');
      assert.equal(result.attempts, i + 2);
      assert.equal(result.retryAtMs, due + delay);
      due += delay;
    }
    assert.deepEqual(second.drainOne(due), {
      state: 'terminal', sha, reason: 'finalized-proof-retry-exhausted', attempts: 8,
    });
    const health = healthCli();
    assert.deepEqual(health, { capacity: 64, ready: 0, deferred: 0, terminal: 1,
      exhausted: 1, nextRetryAtMs: null, recentTerminal: [
        { sha, reason: 'finalized-proof-retry-exhausted', attempts: 8 },
      ], full: false });
    assert.equal(second.drainOne(due).state, 'idle');
    assert.equal(second.enqueue(exact).state, 'terminal');
    assert.equal(second.retryExhausted(sha, exact).reason, 'missing-finalized-intent');
    assert.equal(second.retryExhausted(sha, evidence(a)).reason, 'inbox-digest-mismatch');
    assert.equal(second.positionStatus(scope).state, 'not-found');
    await revealFinality(b);
    assert.equal(second.retryExhausted(sha, exact).state, 'queued');
    assert.equal(second.retryExhausted(sha, exact).reason, 'inbox-retry-not-eligible');
    assert.equal(second.drainOne(due).state, 'recorded');
    assert.equal(second.positionStatus(scope).state, 'paired-closed');
    assert.equal(second.drainOne(due).state, 'idle');
    assert.equal(second.queueHealth(due).terminal, 0);
  } finally { second.close(); }
});

test('worker upgrades old inbox in place and never retries a permanent intent refusal', async (t) => {
  const { scope, approve, evidence, writer, positionDir } = setup(t);
  const a = await approve('paired-open'), b = await approve('paired-close');
  const altered = evidence(a, { ...b, messageHash: a.messageHash });
  const first = writer();
  let sha;
  try { ({ sha } = first.enqueue(altered)); } finally { first.close(); }
  // Start with the checkpoint-31 table shape and an existing deferred row.
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(join(positionDir, 'intent-linked-positions.sqlite'));
  try { db.exec('ALTER TABLE position_inbox DROP COLUMN attempts; UPDATE position_inbox SET retry_at=100;'); }
  finally { db.close(); }
  const migrated = writer();
  try {
    assert.equal(migrated.queueHealth(99).deferred, 1);
    assert.equal(migrated.drainOne(99).state, 'idle');
    assert.equal(migrated.drainOne(100).reason, 'paired-intent-mismatch');
    assert.equal(migrated.retryExhausted(sha, altered).reason, 'inbox-retry-not-eligible');
    assert.equal(migrated.positionStatus(scope).state, 'not-found');
    assert.equal(migrated.queueHealth(100).exhausted, 0);
    assert.equal(migrated.queueHealth(100).terminal, 1);
  } finally { migrated.close(); }
});

test('worker health shows backpressure without evicting any of the waiting items', async (t) => {
  const { approve, evidence, writer } = setup(t);
  const opened = await approve('paired-open', { state: 'signed' });
  const store = writer(), input = evidence(opened);
  try {
    for (let i = 0; i < 64; i++) {
      const candidate = structuredClone(input);
      candidate.snapshot.slot += i;
      assert.equal(store.enqueue(candidate).state, 'queued');
    }
    assert.equal(store.drainOne(10).state, 'deferred');
    const health = store.queueHealth(10);
    assert.equal(health.ready, 63);
    assert.equal(health.deferred, 1);
    assert.equal(health.full, true);
    const overflow = structuredClone(input);
    overflow.snapshot.slot += 64;
    assert.equal(store.enqueue(overflow).state, 'inbox-full');
    assert.equal(store.enqueue(input).state, 'already-queued');
  } finally { store.close(); }
});

function indexerPage(binding, after, ...exports) {
  return { version: 1, ...binding, after, rows: exports.map((evidence, i) => ({ seq: after + i + 1, evidence })) };
}

test('indexer detects a missed delivery, backfills from the committed cursor, and recovers both receipts after restart', async (t) => {
  const { scope, approve, evidence, writer, positionDir } = setup(t);
  const a = await approve('paired-open'), b = await approve('paired-close');
  const binding = { source: 'local-indexer', genesis: scope.genesis };
  const entry = indexerPage(binding, 0, evidence(a));
  const exit = indexerPage(binding, 1, evidence(a, b));
  let store = writer();
  try {
    assert.deepEqual(store.ingestIndexerPage(binding, exit), { state: 'indexer-gap', after: 0 });
    for (const page of [
      { ...entry, rows: [{ ...entry.rows[0], seq: 2 }] },
      { ...entry, rows: [...entry.rows, ...entry.rows] },
      { ...entry, rows: [] },
      { ...entry, genesis: key() },
      { ...entry, source: 'another-indexer' },
      { ...entry, rows: [{ seq: 1, evidence: { ...evidence(a), position: { scope: { genesis: key() } } } }] },
    ]) {
      assert.equal(store.ingestIndexerPage(binding, page).state, 'reconciliation-required');
    }
    assert.equal(store.queueHealth().ready, 0);
    assert.deepEqual(store.ingestIndexerPage(binding, entry), { state: 'indexed', after: 1, queued: 1, duplicates: 0 });
    assert.equal(store.positionStatus(scope).state, 'not-found'); // durable intake isn't projection
  } finally { store.close(); }
  store = writer();
  try {
    assert.equal(store.indexerCursor(binding).after, 1);
    assert.equal(store.indexerCursor({ ...binding, genesis: key() }).reason, 'indexer-cluster-mismatch');
    assert.deepEqual(store.ingestIndexerPage(binding, entry), { state: 'stale-indexer-page', after: 1 });
    assert.equal(store.drainOne().state, 'recorded');
    // Simulate an interrupted delivery of the exit that was separately queued.
    assert.equal(store.enqueue(evidence(a, b)).state, 'queued');
    assert.deepEqual(store.ingestIndexerPage(binding, exit), { state: 'indexed', after: 2, queued: 0, duplicates: 1 });
    assert.equal(store.drainOne().state, 'recorded');
    assert.equal(store.drainOne().state, 'idle');
  } finally { store.close(); }
  const reader = openLinkedPositionStore(positionDir, { readOnly: true });
  try {
    const status = reader.positionStatus(scope);
    assert.equal(reader.indexerCursor(binding).after, 2);
    assert.equal(status.state, 'paired-closed');
    assert.equal(status.premiumRaw, '100');
    assert.equal(status.saleProceedsRaw, '95');
    assert.equal(status.pairedReceipts.close.signature, b.signature);
  } finally { reader.close(); }
});

test('indexer page rolls back every new row on queue saturation or a cursor write error', async (t) => {
  const { scope, approve, evidence, writer, positionDir } = setup(t);
  const { DatabaseSync } = require('node:sqlite');
  const a = await approve('paired-open');
  const binding = { source: 'local-indexer', genesis: scope.genesis };
  const snapshotAt = (offset) => {
    const data = evidence(a);
    data.snapshot.slot += offset;
    return data;
  };
  const store = writer();
  const raw = new DatabaseSync(join(positionDir, 'intent-linked-positions.sqlite'));
  try {
    const page = indexerPage(binding, 0, snapshotAt(63), snapshotAt(64));
    // Only one row of this two-row page initially fits.
    for (let i = 0; i < 63; i++) assert.equal(store.enqueue(snapshotAt(i)).state, 'queued');
    assert.equal(store.ingestIndexerPage(binding, page).state, 'inbox-full');
    assert.equal(store.indexerCursor(binding).after, 0);
    assert.equal(store.queueHealth().ready, 63);
    assert.equal(store.drainOne().state, 'recorded');
    raw.exec(`CREATE TRIGGER reject_cursor BEFORE INSERT ON position_indexer_cursors
      BEGIN SELECT RAISE(ABORT, 'interrupted cursor write'); END;`);
    assert.throws(() => store.ingestIndexerPage(binding, page), /interrupted cursor write/);
    assert.equal(store.indexerCursor(binding).after, 0);
    assert.equal(store.queueHealth().ready, 62);
    raw.exec('DROP TRIGGER reject_cursor');
    assert.equal(store.ingestIndexerPage(binding, page).after, 2);
    assert.equal(store.queueHealth().ready, 64);
  } finally { try { raw.close(); } finally { store.close(); } }
});
