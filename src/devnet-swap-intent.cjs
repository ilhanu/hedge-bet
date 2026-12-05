'use strict';
// Trusted local worker only. Takes an independently approved review and an
// already signed packet. No key access, public route, fallback send or rebuild.
const { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const bs58 = require('bs58');
const { VersionedTransaction } = require('@solana/web3.js');
const { DEVNET_REVIEW_CUTOFF_MS, ReviewRefused, reviewDevnetTestSwap, WALLET } = require('./devnet-review.cjs');
const {
  ReceiptRefused, readDevnetSignatureStatus, validateReceiptIntent, testOnlyReceipts,
  verifyDevnetBuyReceipt, verifyDevnetSellReceipt, reconcileDevnetBuyReceipt, reconcileDevnetSellReceipt,
} = require('./devnet-receipt.cjs');

const { TEST_SWAP_BLOCKING, finalizedTestBuyReceipt } = require('./devnet-test-recovery.cjs');

const uint = x => Number.isSafeInteger(x) && x >= 0;
const delay = (started, observed) => started !== null && observed !== null && observed >= started
  ? observed - started : null;
const visibility = new Set(['awaiting-finality', 'receipt-unavailable']);

function openSwapIntents(directory, clock, testReceipts, provisionStore) {
  const testOnly=Boolean(testReceipts);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) throw Error('private swap directory required');
  const path = join(directory, testOnly?'devnet-test-swaps.sqlite':'devnet-swaps.sqlite');
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077) || file.nlink !== 1)
      throw Error('private swap database required');
  } finally { closeSync(fd); }
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=DELETE;
      PRAGMA synchronous=EXTRA;
      CREATE TABLE IF NOT EXISTS swaps (
        signature TEXT PRIMARY KEY, owner TEXT NOT NULL, action TEXT NOT NULL,
        approved_hash TEXT NOT NULL UNIQUE, artifact TEXT NOT NULL, packet BLOB NOT NULL,
        armed_ms INTEGER, ack_ms INTEGER, seen INTEGER NOT NULL DEFAULT 0,
        confirmed_ms INTEGER, finalized_ms INTEGER, proof_ms INTEGER, terminal TEXT
      ) STRICT;
    `);
  } catch (e) { db.close(); throw e; }
  const bySignature = db.prepare('SELECT * FROM swaps WHERE owner=? AND signature=?');
  // Only the standalone test store limits each verified pool to one buy and
  // one sell. Read the validated provision identity from existing rows so
  // reviews saved before this fence participate without a migration.
  const otherBlocking = `FROM swaps AS prior
    WHERE prior.owner=swaps.owner AND prior.action=swaps.action AND prior.signature<>swaps.signature
    AND json_extract(prior.artifact,'$.terms.provisionSignature')=json_extract(swaps.artifact,'$.terms.provisionSignature')
    AND ${TEST_SWAP_BLOCKING}`;
  const blocker = testOnly && db.prepare(`SELECT (SELECT prior.signature ${otherBlocking}
    ORDER BY prior.signature LIMIT 1) AS signature FROM swaps WHERE owner=? AND signature=?`);
  const arm = db.prepare(`UPDATE swaps SET armed_ms=? WHERE signature=?
    AND armed_ms IS NULL AND terminal IS NULL AND seen=0
    ${testOnly?`AND NOT EXISTS (SELECT 1 ${otherBlocking})`:''}`);

  function rowFor(owner, signature) {
    const row = bySignature.get(owner, signature);
    if (!row) throw Error('unknown devnet swap intent');
    return row;
  }
  function time() {
    const ms = clock();
    if (!uint(ms)) throw Error('invalid clock');
    return ms;
  }
  function view(owner, signature, state, details = {}) {
    const r = rowFor(owner, signature);
    return { signature, action:r.action, cluster:'devnet', componentOnly:true, perpLeg:false, ...(testOnly?{testOnly:true}:{}),
      ...(r.terminal ? JSON.parse(r.terminal) : { state, attributedFill:false, ...details }),
      observedTimingMs:{
        rpcAcknowledgment:delay(r.armed_ms,r.ack_ms),
        confirmedOrBetter:delay(r.armed_ms,r.confirmed_ms),
        finalizedStatus:delay(r.armed_ms,r.finalized_ms),
        exactFinalizedProof:delay(r.armed_ms,r.proof_ms),
      },
    };
  }
  function blocked(owner, signature) {
    const original = blocker && blocker.get(owner,signature)?.signature;
    return original && view(owner,signature,'blocked-by-original-test-swap',{
      blockingSignature:original,nextAction:'swap-watch',
    });
  }
  async function recordSigned({ artifact, approvedHash, expectedWallet, action, packet }) {
    if (!['buy','sell'].includes(action) || !(packet instanceof Uint8Array) || !packet.length || packet.length > 1232)
      throw Error('expected a signed component buy or sell packet');
    const bytes = Buffer.from(packet);
    const saved = structuredClone(artifact);
    const tx = VersionedTransaction.deserialize(bytes);
    if (tx.version !== 'legacy' || tx.signatures.length !== 1 || !bytes.equals(Buffer.from(tx.serialize())))
      throw Error('invalid signed swap packet');
    const signature = bs58.encode(tx.signatures[0]);
    const intent = await (testReceipts?.validate ?? validateReceiptIntent)({ artifact:saved, approvedHash, expectedWallet, originalSignature:signature }, action);
    if (!intent.parsed.bytes.equals(Buffer.from(tx.message.serialize()))) throw Error('signed bytes differ from approved swap');
    db.prepare(`INSERT INTO swaps(signature,owner,action,approved_hash,artifact,packet)
      VALUES(?,?,?,?,?,?) ON CONFLICT(signature) DO NOTHING`)
      .run(signature,expectedWallet,action,approvedHash,JSON.stringify(saved),bytes);
    const r = rowFor(expectedWallet,signature);
    if (r.approved_hash !== approvedHash || r.action !== action || !bytes.equals(Buffer.from(r.packet)))
      throw Error('conflicting swap approval');
    return signature;
  }

  async function advance({ owner, signature, primary, backup, submit = false }) {
    if (!primary || primary === backup) throw Error('independent RPC adapters required');
    const r = rowFor(owner,signature);
    if (r.terminal) return view(owner,signature);
    const artifact = JSON.parse(r.artifact);
    let status;
    try { status = await readDevnetSignatureStatus(primary,signature); }
    catch (e) {
      // Only a transport outage allows fallback. Do not ignore wrong genesis
      // or malformed history, and never write via the backup.
      if (!(e instanceof ReceiptRefused) || e.code !== 'receipt-unavailable') throw e;
      if (!backup) return view(owner,signature,'status-unavailable');
    }
    let observed = status;
    if (backup && !status?.commitment) {
      try {
        const secondary = await readDevnetSignatureStatus(backup,signature);
        if (secondary.commitment) observed = secondary;
        else if (submit && secondary.contextSlot < artifact.simulationSlot) status = undefined;
      } catch (e) {
        if (!(e instanceof ReceiptRefused) || e.code !== 'receipt-unavailable') throw e;
        status = undefined; // no fresh initial send while configured backup is down
      }
    }
    if (observed?.commitment && observed.transactionSlot < artifact.simulationSlot)
      throw Error('signature status predates simulation');
    if (observed?.commitment) {
      const confirmed = observed.commitment === 'processed' ? null : time();
      const finalized = observed.commitment === 'finalized' ? confirmed : null;
      db.prepare(`UPDATE swaps SET seen=1, confirmed_ms=coalesce(confirmed_ms,?),
        finalized_ms=coalesce(finalized_ms,?) WHERE signature=?`).run(confirmed,finalized,signature);
    }
    // Probe the backup only on recovery (never as a reason to submit).
    // Lack of visibility is not evidence that an earlier send failed.
    if (observed?.commitment === 'finalized' || (backup && (r.armed_ms !== null || r.seen || observed?.commitment))) {
      const input = { artifact, approvedHash:r.approved_hash, originalSignature:signature, expectedWallet:owner };
      let terminal;
      try {
        const receipt = testReceipts
          ? (backup ? await testReceipts.reconcile({primary,backup},input,r.action)
            : await testReceipts.verify(primary,input,r.action))
          : backup
          ? await (r.action === 'buy' ? reconcileDevnetBuyReceipt : reconcileDevnetSellReceipt)({primary,backup},input)
          : await (r.action === 'buy' ? verifyDevnetBuyReceipt : verifyDevnetSellReceipt)(primary,input);
        terminal = { state:'finalized', attributedFill:true, receipt };
      } catch (e) {
        if (!(e instanceof ReceiptRefused)) throw e;
        if (e.code === 'finalized-failed') terminal = { state:'finalized-failed', attributedFill:false };
        else if (!visibility.has(e.code)) {
          db.prepare('UPDATE swaps SET seen=1 WHERE signature=?').run(signature);
          return view(owner,signature,'needs-review',{ reason:e.code });
        }
      }
      if (terminal) {
        db.prepare('UPDATE swaps SET proof_ms=?, terminal=? WHERE signature=? AND terminal IS NULL')
          .run(time(),JSON.stringify(terminal),signature);
        return view(owner,signature);
      }
    }
    if (observed?.commitment) return view(owner,signature,'awaiting-proof',{
      commitment:observed.commitment, execution:observed.execution,
    });
    const current = rowFor(owner,signature);
    if (current.armed_ms !== null || current.seen) return view(owner,signature,'submission-unresolved');
    if (!status || !submit) return view(owner,signature,status ? 'signed' : 'status-unavailable');
    const prior = blocked(owner,signature);
    if (prior) return prior;

    // Ensure an initial send is still admitted by the original simulated
    // context, blockhash and exact review deadline. Never refresh the message.
    const expiry = Math.min(artifact.reviewExpiresAtMs,artifact.terms.endTs*1000-DEVNET_REVIEW_CUTOFF_MS);
    const beforeLifetime = time();
    if (beforeLifetime >= expiry) return view(owner,signature,'expired-unsent');
    if (beforeLifetime < artifact.terms.startTs*1000 || expiry-beforeLifetime > 20_000)
      return view(owner,signature,'lifetime-unverified');
    const minContextSlot = artifact.simulationSlot;
    if (status.contextSlot < minContextSlot) return view(owner,signature,'lifetime-unverified');
    const config = { commitment:'confirmed', minContextSlot };
    let height, validity;
    try {
      [height, validity] = await Promise.all([
        primary.getBlockHeight(config), primary.isBlockhashValid(artifact.blockhash,config),
      ]);
    } catch { return view(owner,signature,'lifetime-unverified'); }
    if (!uint(height) || !uint(validity?.context?.slot) || validity.context.slot < minContextSlot || validity.value !== true)
      return view(owner,signature,'lifetime-unverified');
    const armed = time();
    if (height > artifact.lastValidBlockHeight || armed >= expiry) return view(owner,signature,'expired-unsent');
    if (armed < beforeLifetime) return view(owner,signature,'lifetime-unverified');

    // One dispatch at most. A crash even before calling RPC leaves this
    // unresolved until the signature can be reconciled or reviewed manually.
    if (!arm.run(armed,signature).changes)
      return blocked(owner,signature) || view(owner,signature,'submission-unresolved');
    const beforeRpc = time();
    if (beforeRpc < armed || beforeRpc >= expiry)
      return view(owner,signature,'submission-unresolved',{ reason:'dispatch-deadline-unverified' });
    let acknowledged;
    try {
      acknowledged = await primary.sendRawTransaction(r.packet,{
        skipPreflight:false, preflightCommitment:'confirmed', minContextSlot, maxRetries:0,
      }) === signature;
    } catch { /* RPC may already have accepted the packet */ }
    if (acknowledged) db.prepare('UPDATE swaps SET ack_ms=? WHERE signature=?').run(time(),signature);
    return view(owner,signature,acknowledged ? 'submitted' : 'submission-unresolved');
  }
  async function reviewSellFromBuy({signature, rpc, minCashRaw}) {
    // Read the original verified receipt, not a balance-derived guess or a
    // pending intent. Only the test-only runner can use this handoff.
    const buy = bySignature.get(WALLET,signature);
    const receipt = finalizedTestBuyReceipt(buy,signature);
    const requireProof = ok => { if (!ok) throw new ReviewRefused('verified-test-buy-required'); };
    requireProof(receipt);
    const scope = provisionStore.finalizedSwapScope(receipt.provisionSignature);
    const boughtRaw = Number(receipt.yes.afterRaw);
    requireProof(String(boughtRaw) === receipt.yes.afterRaw && receipt.yes.deltaRaw === receipt.yes.afterRaw &&
      uint(boughtRaw) && boughtRaw > 0 && uint(receipt.slot) && receipt.slot >= scope.provisionSlot &&
      receipt.market === scope.market && receipt.genesis === scope.genesis &&
      receipt.provisionSignature === scope.provisionSignature);
    return reviewDevnetTestSwap(rpc,scope,{wallet:WALLET,action:'sell',side:'yes',sellYesRaw:boughtRaw,minCashRaw},
      clock,{minSourceSlot:receipt.slot});
  }

  return { recordSigned, advance, ...(testOnly?{reviewSellFromBuy}:{}), close:()=>db.close() };
}
function openDevnetSwapIntents(directory,{clock=Date.now}={}) {
  return openSwapIntents(directory,clock);
}
function openDevnetTestSwapIntents(directory,{clock=Date.now,provisionStore}={}) {
  return openSwapIntents(directory,clock,testOnlyReceipts(provisionStore),provisionStore);
}
module.exports = { openDevnetSwapIntents, openDevnetTestSwapIntents };
