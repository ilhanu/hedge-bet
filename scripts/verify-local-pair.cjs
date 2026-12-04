'use strict';
// Deterministic, disposable fixture signers only. Never accept a remote RPC URL.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const {
  Connection, PublicKey, Keypair, TransactionInstruction, TransactionMessage,
  VersionedTransaction, ComputeBudgetProgram,
} = require('@solana/web3.js');
const { getOrCreateAssociatedTokenAccount, unpackAccount, unpackMint } = require('@solana/spl-token');
const { PmAmmClient, PROTOCOL_DAO } = require('@pm-amm/sdk');
const { decodeLocalPosition } = require('./local-position-reader.cjs');
const { openIntentReceipts } = require('../src/intent-receipts.cjs');
const fixture = require('../node_modules/@ellipsis-labs/rise/test-fixtures/default-localnet.json');

const pk = (value) => new PublicKey(value);
const COMPUTE_LIMIT = 1_400_000;
const PREMIUM = 1_000_000;
const BUY_FLOOR = 1_000_000;
const SELL_FLOOR = 900_000;
const PHOENIX = pk('EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih');
const PM = pk('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y');
const COMMITMENT = 'confirmed';

async function main() {
  const r = await import('@ellipsis-labs/rise');
  const c = new Connection('http://127.0.0.1:19799', COMMITMENT);
  const genesis = await c.getGenesisHash();
  assert.ok(process.env.LOCAL_GENESIS);
  assert.equal(genesis, process.env.LOCAL_GENESIS);
  const actor = fixture.actors.find((x) => x.name === 'taker0');
  const taker = Keypair.fromSeed(createHash('sha256').update(fixture.keypairBaseSeed + '-' + actor.seed).digest());
  assert.equal(taker.publicKey.toBase58(), actor.pubkey);
  const sol = fixture.markets.find((x) => x.symbol === 'SOL');
  const global = fixture.addresses;
  const traderKey = pk(actor.traderAccount);
  const marketKey = pk(process.env.LOCAL_MARKET);
  const mint = pk(fixture.signers.find((x) => x.name === 'fakeUsdcMint').pubkey);
  const client = PmAmmClient.readOnly(c, PM, mint);
  const market = await client.fetchMarket(marketKey);
  assert.ok(market?.collateralMint.equals(mint));
  const ata = async (tokenMint, owner, offCurve = false) => (await getOrCreateAssociatedTokenAccount(
    c, taker, tokenMint, owner, offCurve, COMMITMENT, { commitment: COMMITMENT },
  )).address;
  const yes = await ata(market.yesMint, taker.publicKey);
  const no = await ata(market.noMint, taker.publicKey);
  const cash = await ata(mint, taker.publicKey);
  assert.equal(cash.toBase58(), actor.fakeUsdcTokenAccount);
  const dao = await ata(mint, PROTOCOL_DAO, true);
  const creator = await ata(mint, market.authority);
  assert.ok(!dao.equals(creator) && !creator.equals(cash));
  const orderbookKey = pk(sol.orderbook);
  const linkedPosition = {
    scope: { genesis, owner: actor.pubkey, id: 'local-taker0-sol', trader: traderKey.toBase58(),
      perpMarket: orderbookKey.toBase58(), hedgeMarket: marketKey.toBase58(), yesAccount: yes.toBase58(),
      noAccount: no.toBase58(), cashAccount: cash.toBase58(), collateralMint: mint.toBase58() },
    side: 'yes', isolated: true, tradeEndTs: market.endTs.toNumber(),
  };
  const indices = global.globalTraderIndex.map(pk);
  const buffers = global.activeTraderBuffer.map(pk);
  const positionKeys = [orderbookKey, traderKey, ...indices, ...buffers];

  const position = (read) => decodeLocalPosition(r, {
    orderbookKey, traderKey, indices, buffers, actor, read,
  });

  function perp({ side, limit, lots, floor = lots, reduceOnly = false }) {
    const ix = r.buildPlaceMarketOrderIx({
      trader: actor.pubkey, traderAccount: actor.traderAccount, perpAssetMap: global.perpAssetMap,
      orderbook: sol.orderbook, splineCollection: sol.spline, activeTraderBuffer: global.activeTraderBuffer,
      globalTraderIndex: global.globalTraderIndex,
      orderPacket: {
        side, priceInTicks: limit, numBaseLots: lots, numQuoteLots: null,
        minBaseLotsToFill: floor, minQuoteLotsToFill: 1n, selfTradeBehavior: r.SelfTradeBehavior.Abort,
        matchLimit: null, clientOrderId: 0n, lastValidSlot: null,
        orderFlags: reduceOnly ? r.OrderFlags.ReduceOnly : r.OrderFlags.None, cancelExisting: false,
      },
    });
    assert.equal(ix.programAddress, PHOENIX.toBase58());
    return new TransactionInstruction({
      programId: PHOENIX,
      keys: ix.accounts.map((x) => ({ pubkey: pk(x.address), isSigner: (x.role & 2) !== 0, isWritable: (x.role & 1) !== 0 })),
      data: Buffer.from(ix.data),
    });
  }

  async function prepare(instructions) {
    const bh = await c.getLatestBlockhash(COMMITMENT);
    const message = new TransactionMessage({
      payerKey: taker.publicKey, recentBlockhash: bh.blockhash,
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_LIMIT }), ...instructions],
    }).compileToLegacyMessage();
    assert.equal(message.header.numRequiredSignatures, 1);
    return { bh, message, tx: new VersionedTransaction(message) };
  }

  let slot;
  async function snapshot(keys) {
    const { context, value } = await c.getMultipleAccountsInfoAndContext(keys, { minContextSlot: slot, commitment: COMMITMENT });
    slot = context.slot;
    return new Map(keys.map((key, index) => [key.toBase58(), value[index]]));
  }

  const partialOrder = { side: r.Side.Bid, limit: 150_500n, lots: 10_000n };
  // Prove the exact bounded order *would* partially execute, using only unsigned
  // simulation with a relaxed fill floor; never send this diagnostic instruction.
  const baseline = await snapshot(positionKeys);
  assert.equal(position((key) => baseline.get(key.toBase58())), 0n);
  const probe = await prepare([perp({ ...partialOrder, floor: 1n })]);
  const { value: partial } = await c.simulateTransaction(probe.tx, {
    sigVerify: false, commitment: COMMITMENT, minContextSlot: slot,
    accounts: { encoding: 'base64', addresses: positionKeys.map((key) => key.toBase58()) },
  });
  assert.equal(partial.err, null, JSON.stringify(partial.err));
  const projectedLots = position((key) => {
    const a = partial.accounts[positionKeys.findIndex((k) => k.equals(key))];
    assert.equal(a.data[1], 'base64');
    return { owner: pk(a.owner), data: Buffer.from(a.data[0], 'base64') };
  });
  assert.ok(projectedLots > 0n && projectedLots < partialOrder.lots, `not partial: ${projectedLots}`);

  // web3.js confirmTransaction can reject with the program error before
  // disclosing whether a failed tx is finalized. Check commitment explicitly.
  async function waitForStatus(signature, commitment) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const { value: [status] } = await c.getSignatureStatuses([signature]);
      if (status && (status.confirmationStatus === commitment || status.confirmationStatus === 'finalized')) return status;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`No ${commitment} status for ${signature}`);
  }
  const pending = [];
  async function execute({ label, order, direction, input, minOutput, expectedError, expectedLots }) {
    const hedge = await client.ix.swap({
      signer: taker.publicKey, market: marketKey, direction, amountIn: input, minOutput,
      creatorAuthority: market.authority, collateralMint: mint,
    });
    const leg = perp(order);
    const { bh, message, tx } = await prepare([leg, hedge]);
    const writable = message.accountKeys.filter((_, i) => message.isAccountWritable(i));
    const keys = [...new Map([...writable, ...positionKeys, yes, no, cash, market.vault, dao, creator,
      market.yesMint, market.noMint].map((k) => [k.toBase58(), k])).values()];
    const before = await snapshot(keys);
    const { value: sim } = await c.simulateTransaction(tx, { sigVerify: false, commitment: COMMITMENT, minContextSlot: slot });
    assert.deepEqual(sim.err, expectedError, `unexpected simulation: ${JSON.stringify(sim.logs)}`);
    const { value: quotedFee } = await c.getFeeForMessage(message, COMMITMENT);
    assert.ok(quotedFee > 0);
    const durable = !expectedError && process.env.LOCAL_INTENT_DB;
    const owner = taker.publicKey.toBase58();
    let intent = durable ? openIntentReceipts(durable) : null;
    if (intent) intent.registerReviewed({
      id: label, owner, genesis, message, position: linkedPosition, lastValidBlockHeight: bh.lastValidBlockHeight,
      constraints: {
        action: order.reduceOnly ? 'paired-close' : 'paired-open', market: marketKey.toBase58(), trader: traderKey.toBase58(),
        lots: String(order.lots), priceLimitTicks: String(order.limit), hedgeInput: String(input),
        minHedgeOutput: String(minOutput), submitBeforeMs: Date.now() + 60_000,
      },
    });
    tx.sign([taker]);
    const bytes = tx.serialize();
    assert.ok(bytes.length <= 1_232);
    // Failed cases are intentional and were simulated above. Land on the
    // isolated validator to verify rollback, not just a preflight refusal.
    let signature;
    if (intent) {
      signature = intent.attachSigned(owner, label, bytes);
      // The isolated validator accepts and confirms; deliberately drop the
      // acknowledgment before the coordinator can record it.
      const lostAck = {
        getGenesisHash: c.getGenesisHash.bind(c),
        getSignatureStatuses: c.getSignatureStatuses.bind(c),
        getBlockHeight: c.getBlockHeight.bind(c),
        isBlockhashValid: c.isBlockhashValid.bind(c),
        async sendRawTransaction(packet, config) {
          assert.equal(await c.sendRawTransaction(packet, { ...config, minContextSlot: slot }), signature);
          await waitForStatus(signature, COMMITMENT);
          throw new Error('injected acknowledgment loss');
        },
      };
      assert.deepEqual(await intent.advance(owner, label, lostAck, { rebroadcast: true }),
        { state: 'submission-unknown', signature });
      intent.close();
      intent = openIntentReceipts(durable);
      const recovered = await intent.advance(owner, label, {
        ...lostAck, sendRawTransaction: () => assert.fail('known signature must not be sent again'),
      }, { rebroadcast: true });
      assert.ok(['confirmed', 'finalized'].includes(recovered.state), JSON.stringify(recovered));
      assert.equal(recovered.signature, signature);
      intent.close();
    } else {
      signature = await c.sendRawTransaction(bytes, { skipPreflight: true, minContextSlot: slot });
    }
    const receipt = await waitForStatus(signature, COMMITMENT);
    assert.deepEqual(receipt.err, expectedError);
    slot = Math.max(slot, receipt.slot);
    const after = await snapshot(keys);
    const access = (snap) => (key) => snap.get(key.toBase58());
    const from = access(before);
    const to = access(after);
    const posBefore = position(from);
    const posAfter = position(to);
    assert.equal(posAfter - posBefore, expectedLots);
    const tokenDelta = (key, expectedMint, owner) => {
      const a = unpackAccount(key, from(key));
      const b = unpackAccount(key, to(key));
      assert.ok(a.mint.equals(expectedMint) && a.owner.equals(owner));
      assert.ok(b.mint.equals(expectedMint) && b.owner.equals(owner));
      return b.amount - a.amount;
    };
    const yesDelta = tokenDelta(yes, market.yesMint, taker.publicKey);
    const noDelta = tokenDelta(no, market.noMint, taker.publicKey);
    const cashDelta = tokenDelta(cash, mint, taker.publicKey);
    const vaultDelta = tokenDelta(market.vault, mint, marketKey);
    const daoDelta = tokenDelta(dao, mint, PROTOCOL_DAO);
    const creatorDelta = tokenDelta(creator, mint, market.authority);
    assert.equal(cashDelta + vaultDelta + daoDelta + creatorDelta, 0n);
    assert.equal(noDelta, 0n);
    assert.equal(unpackMint(market.yesMint, to(market.yesMint)).supply - unpackMint(market.yesMint, from(market.yesMint)).supply, yesDelta);
    assert.equal(unpackMint(market.noMint, to(market.noMint)).supply, unpackMint(market.noMint, from(market.noMint)).supply);
    assert.equal(from(taker.publicKey).lamports - to(taker.publicKey).lamports, quotedFee);
    if (expectedError) {
      for (const key of writable) {
        const a = from(key);
        const b = to(key);
        if (key.equals(taker.publicKey)) assert.deepEqual({ ...b, lamports: a.lamports }, a);
        else assert.deepEqual(b, a, `rollback mismatch: ${key}`);
      }
    } else if (direction === 'usdcToYes') {
      assert.equal(cashDelta, -BigInt(input));
      assert.ok(yesDelta >= BigInt(minOutput));
    } else {
      assert.equal(yesDelta, -BigInt(input));
      assert.ok(cashDelta >= BigInt(minOutput));
    }

    pending.push({ signature, expectedError, quotedFee, durable, owner,
      approvedMessageHash: createHash('sha256').update(message.serialize()).digest('hex'), meteredTokens: [[yes, yesDelta], [no, noDelta], [cash, cashDelta],
      [market.vault, vaultDelta], [dao, daoDelta], [creator, creatorDelta]], metrics: {
      label, signature, result: receipt.err, input, minOutput, bytes: bytes.length,
      accounts: message.accountKeys.length, writable: writable.length, positionBefore: posBefore, positionAfter: posAfter,
      yesDelta, noDelta, cashDelta, vaultDelta, daoDelta, creatorDelta,
    } });
    return yesDelta;
  }

  const open = { side: r.Side.Bid, limit: 152_000n, lots: 1n };
  const buy = { direction: 'usdcToYes', input: PREMIUM };
  const perpError = { InstructionError: [1, { Custom: 24578 }] };
  const pmError = { InstructionError: [2, { Custom: 6007 }] };
  await execute({ ...buy, label: 'partial-depth-rollback', order: partialOrder, minOutput: BUY_FLOOR, expectedError: perpError, expectedLots: 0n });
  await execute({ ...buy, label: 'entry-hedge-slippage-rollback', order: open, minOutput: 999_999_999, expectedError: pmError, expectedLots: 0n });
  const held = await execute({ ...buy, label: 'paired-entry', order: open, minOutput: BUY_FLOOR, expectedError: null, expectedLots: 1n });
  assert.ok(held <= BigInt(Number.MAX_SAFE_INTEGER));
  const sell = { direction: 'yesToUsdc', input: Number(held) };
  const close = { side: r.Side.Ask, limit: 148_000n, lots: 1n, reduceOnly: true };
  await execute({ ...sell, label: 'exit-hedge-slippage-rollback', order: close, minOutput: 999_999_999, expectedError: pmError, expectedLots: 0n });
  await execute({ ...sell, label: 'exit-perp-price-rollback', order: { ...close, limit: 1_000_000n }, minOutput: SELL_FLOOR, expectedError: perpError, expectedLots: 0n });
  await execute({ ...sell, label: 'paired-exit', order: close, minOutput: SELL_FLOOR, expectedError: null, expectedLots: -1n });
  assert.equal(pending.at(-1).metrics.positionAfter, 0n);

  for (const { signature, expectedError, quotedFee, meteredTokens, metrics, durable, owner, approvedMessageHash } of pending) {
    const result = await waitForStatus(signature, 'finalized');
    assert.deepEqual(result.err, expectedError);
    if (durable) {
      const expected = { state: 'finalized', signature, slot: result.slot, err: null };
      const recovered = openIntentReceipts(durable);
      assert.deepEqual(await recovered.advance(owner, metrics.label, c), expected);
      recovered.close();
      const offline = openIntentReceipts(durable);
      assert.deepEqual(await offline.advance(owner, metrics.label, {}), expected);
      offline.close();
      metrics.recoveredAfterLostAck = true;
    }
    const finalized = await c.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
    assert.ok(finalized?.meta);
    assert.equal(finalized.transaction.signatures[0], signature);
    const messageHash = createHash('sha256').update(finalized.transaction.message.serialize()).digest('hex');
    assert.equal(messageHash, approvedMessageHash);
    assert.ok(Number.isSafeInteger(finalized.blockTime));
    assert.equal(finalized.slot, result.slot);
    assert.deepEqual(finalized.meta.err, expectedError);
    assert.equal(finalized.meta.fee, quotedFee);
    assert.equal(finalized.meta.preBalances[0] - finalized.meta.postBalances[0], quotedFee);
    for (const [address, delta] of meteredTokens) {
      const index = finalized.transaction.message.accountKeys.findIndex((key) => key.equals(address));
      assert.ok(index >= 0);
      const pre = finalized.meta.preTokenBalances?.find((balance) => balance.accountIndex === index);
      const post = finalized.meta.postTokenBalances?.find((balance) => balance.accountIndex === index);
      assert.ok(pre && post && pre.mint === post.mint, `missing finalized token evidence: ${address}`);
      assert.equal(BigInt(post.uiTokenAmount.amount) - BigInt(pre.uiTokenAmount.amount), delta);
    }
    assert.ok(finalized.meta.computeUnitsConsumed > 0 && finalized.meta.computeUnitsConsumed < COMPUTE_LIMIT);
    console.log(JSON.stringify({ cluster: 'local', genesis, market: marketKey, ...metrics,
      messageHash, slot: finalized.slot, blockTime: finalized.blockTime, feeLamports: finalized.meta.fee,
      computeUnits: finalized.meta.computeUnitsConsumed,
      ...(metrics.label === 'partial-depth-rollback' ? { partialProbeLots: projectedLots, requestedLots: partialOrder.lots } : {}),
    }, (_, value) => typeof value === 'bigint' ? value.toString() : value));
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
