'use strict';
// Local test-only worker. The saved browser signs separately; this adapter
// never signs or refreshes an approved packet, and status is read-only by default.
const { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const bs58 = require('bs58');
const { VersionedTransaction } = require('@solana/web3.js');
const { TOKEN_PROGRAM_ID } = require('@solana/spl-token');
const { WALLET, reviewDevnetTestSwap } = require('./devnet-review.cjs');
const { DEVNET_GENESIS, M_USDC } = require('./venues.cjs');
const { ReceiptRefused, readDevnetSignatureStatus } = require('./devnet-receipt.cjs');
const { parseTestProvisionReview, SEED_RAW, NAME, TERMS } = require('./devnet-test-provision.cjs');
const walletReview = require('./wallet-review.cjs');
const { PROVISION_BLOCKING } = require('./devnet-test-recovery.cjs');

const uint = n => Number.isSafeInteger(n) && n >= 0;
const check = (ok, message) => { if (!ok) throw Error(message); };

function verifyReceipt(tx, status, r, a) {
  check(tx.slot === status.transactionSlot && tx.slot >= a.simulationSlot &&
    tx.version === 'legacy' && tx.transaction?.message?.version === 'legacy' &&
    tx.transaction.signatures?.length === 1 && tx.transaction.signatures[0] === r.signature &&
    Buffer.from(tx.transaction.message.serialize()).equals(Buffer.from(a.messageBase64,'base64')),
  'original provisioning transaction mismatch');
  const { meta } = tx;
  check(meta && Object.hasOwn(meta,'err') &&
    (meta.err === null ? status.execution === 'success' : status.execution === 'error' &&
      ((typeof meta.err === 'string' && meta.err.length) ||
        (typeof meta.err === 'object' && !Array.isArray(meta.err) && Object.keys(meta.err).length === 1))),
  'inconsistent finalized provisioning status');
  if (meta.err !== null) return {state:'finalized-failed',provisioned:false,slot:tx.slot};
  const keys = tx.transaction.message.staticAccountKeys.map(k=>k.toBase58());
  const source = keys.indexOf(a.sourceCash), vault = keys.indexOf(a.vault), market = keys.indexOf(a.market);
  const {preBalances,postBalances} = meta;
  check(source > 0 && vault > 0 && market > 0 &&
    uint(tx.blockTime) && tx.blockTime < a.endTs && a.endTs-tx.blockTime >= 300 &&
    [preBalances,postBalances].every(b=>Array.isArray(b) && b.length===keys.length && Array.from(b).every(uint)) &&
    preBalances[vault]===0 && preBalances[market]===0 && postBalances[vault]>0 && postBalances[market]>0 &&
    preBalances[source]>0 && postBalances[source]===preBalances[source] && meta.fee===a.feeLamports,
  'incomplete finalized provisioning balances');
  function amount(rows, index, owner, required) {
    check(Array.isArray(rows),'missing token balances');
    const matches = rows.filter(row=>row?.accountIndex===index);
    if (!matches.length && !required) return 0n;
    const row = matches[0], raw = row?.uiTokenAmount?.amount;
    check(matches.length===1 && row.owner===owner && row.mint===M_USDC &&
      row.programId===TOKEN_PROGRAM_ID.toBase58() && row.uiTokenAmount.decimals===6 &&
      typeof raw==='string' && /^(0|[1-9][0-9]{0,19})$/.test(raw) && BigInt(raw)<=0xffffffffffffffffn,
    'unexpected provisioning token account');
    return BigInt(raw);
  }
  check(!meta.preTokenBalances?.some(row=>row?.accountIndex===vault) &&
    amount(meta.preTokenBalances,source,WALLET,true)-amount(meta.postTokenBalances,source,WALLET,true)===SEED_RAW &&
    amount(meta.postTokenBalances,vault,a.market,true)===SEED_RAW,
  'unexpected finalized provisioning token deltas');
  const spend = preBalances[0]-postBalances[0];
  const rent = postBalances.reduce((sum,n,i)=>sum+(i!==0 && preBalances[i]===0 ? n : 0),0);
  check(uint(rent) && spend===meta.fee+rent && spend<=a.simulatedTotalLamports &&
    postBalances.every((n,i)=>i===0 || preBalances[i]===0 || n===preBalances[i]),
  'unexpected finalized provisioning lamport deltas');
  return {state:'finalized',provisioned:true,slot:tx.slot,seedRaw:String(SEED_RAW),networkFeeLamports:meta.fee,
    rentLamports:rent,executedAt:tx.blockTime};
}

function openDevnetProvisionIntents(directory, {clock=Date.now}={}) {
  mkdirSync(directory,{mode:0o700,recursive:true});
  const dir=lstatSync(directory);
  check(dir.isDirectory() && dir.uid===process.getuid() && !(dir.mode&0o077),'private provision directory required');
  const path=join(directory,'devnet-provisions.sqlite');
  const fd=openSync(path,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW|constants.O_NONBLOCK,0o600);
  try {
    const file=fstatSync(fd);
    check(file.isFile() && file.uid===process.getuid() && !(file.mode&0o077) && file.nlink===1,
      'private provision database required');
  } finally { closeSync(fd); }
  const db=new DatabaseSync(path);
  try { db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=DELETE;
    PRAGMA synchronous=EXTRA;
    CREATE TABLE IF NOT EXISTS provisions (
      signature TEXT PRIMARY KEY, market TEXT NOT NULL UNIQUE,
      approval TEXT NOT NULL UNIQUE, artifact TEXT NOT NULL, packet BLOB NOT NULL,
      armed_ms INTEGER, ack_ms INTEGER, seen INTEGER NOT NULL DEFAULT 0, terminal TEXT
    ) STRICT;
  `); } catch(e) { db.close(); throw e; }
  const get=db.prepare('SELECT * FROM provisions WHERE signature=?');
  // The canonical local journal is for one test pool. Neither an expired
  // review nor missing RPC history resolves a prior recorded send attempt.
  const otherBlocking=`FROM provisions WHERE signature<>? AND ${PROVISION_BLOCKING}`;
  const getBlocker=db.prepare(`SELECT signature ${otherBlocking} ORDER BY signature LIMIT 1`);
  const arm=db.prepare(`UPDATE provisions SET armed_ms=? WHERE signature=?
    AND armed_ms IS NULL AND seen=0 AND terminal IS NULL
    AND NOT EXISTS (SELECT 1 ${otherBlocking})`);

  function row(signature) {
    const r=get.get(signature);
    check(r,'unknown test provision signature');
    return r;
  }
  function time() {
    const ms=clock();
    check(uint(ms),'invalid clock');
    return ms;
  }
  function view(signature,state,details={}) {
    const r=row(signature);
    return {cluster:'devnet',testOnly:true,listed:false,market:r.market,signature,
      attempted:r.armed_ms!==null,acknowledged:r.ack_ms!==null,
      ...(r.terminal ? JSON.parse(r.terminal) : {state,provisioned:false,...details})};
  }

  function blocked(signature) {
    const prior=getBlocker.get(signature);
    return prior && view(signature,'blocked-by-original-provision',{blockingSignature:prior.signature});
  }

  async function recordSigned({artifact,approvedHash,packet}) {
    check(packet instanceof Uint8Array && packet.length>0 && packet.length<=1232,'invalid provision packet');
    const bytes=Buffer.from(packet), a=structuredClone(artifact), tx=VersionedTransaction.deserialize(bytes);
    // Expired reviews may be enrolled for lookup only. The original signed
    // bytes and independent approval still have to match; send rechecks expiry.
    const {message}=await parseTestProvisionReview(a,approvedHash,a?.reviewedAtMs);
    const msg=Buffer.from(message.serialize());
    check(tx.version==='legacy' && bytes.equals(Buffer.from(tx.serialize())) &&
      msg.equals(Buffer.from(tx.message.serialize())) && tx.signatures.length===1 &&
      walletReview.verifyMessageSignature(msg,message,tx.signatures[0]),'invalid or substituted signed provision');
    const signature=bs58.encode(tx.signatures[0]);
    db.prepare(`INSERT INTO provisions(signature,market,approval,artifact,packet)
      VALUES(?,?,?,?,?) ON CONFLICT(signature) DO NOTHING`).run(signature,a.market,approvedHash,JSON.stringify(a),bytes);
    const r=row(signature);
    check(r.approval===approvedHash && bytes.equals(Buffer.from(r.packet)),'conflicting signed provision');
    return signature;
  }

  async function advance({signature,rpc,submit=false}) {
    const r=row(signature), a=JSON.parse(r.artifact);
    if (r.terminal) return view(signature);
    let status;
    try { status=await readDevnetSignatureStatus(rpc,signature); }
    catch (e) {
      if (!(e instanceof ReceiptRefused) || e.code!=='receipt-unavailable') throw e;
      return view(signature,'status-unavailable');
    }
    if (status.commitment) {
      db.prepare('UPDATE provisions SET seen=1 WHERE signature=?').run(signature);
      if (status.transactionSlot<a.simulationSlot) return view(signature,'needs-review',{reason:'status-predates-simulation'});
      if (status.commitment!=='finalized')
        return view(signature,'awaiting-finality',{commitment:status.commitment,execution:status.execution});
      let tx;
      try { tx=await rpc.getTransaction(signature,{commitment:'finalized',maxSupportedTransactionVersion:1}); }
      catch { return view(signature,'awaiting-proof'); }
      if (!tx) return view(signature,'awaiting-proof');
      let terminal;
      try { terminal=verifyReceipt(tx,status,r,a); }
      catch { return view(signature,'needs-review',{reason:'receipt-mismatch'}); }
      db.prepare('UPDATE provisions SET terminal=? WHERE signature=? AND terminal IS NULL')
        .run(JSON.stringify(terminal),signature);
      return view(signature);
    }
    const current=row(signature);
    if (current.armed_ms!==null || current.seen) return view(signature,'submission-unresolved');
    const prior=blocked(signature);
    if (prior) return prior;
    if (submit!==true) return view(signature,'signed');
    const before=time(), expiry=a.reviewExpiresAtMs;
    if (before>=expiry) return view(signature,'expired-unsent');
    if (before<a.reviewedAtMs || status.contextSlot<a.simulationSlot) return view(signature,'lifetime-unverified');
    const config={commitment:'confirmed',minContextSlot:a.simulationSlot};
    let validity,height;
    try {
      validity=await rpc.isBlockhashValid(a.blockhash,config);
      if (!uint(validity?.context?.slot) || validity.context.slot<a.simulationSlot || typeof validity.value!=='boolean')
        return view(signature,'lifetime-unverified');
      height=await rpc.getBlockHeight({...config,minContextSlot:validity.context.slot});
    } catch { return view(signature,'lifetime-unverified'); }
    const armed=time();
    if (!uint(height) || armed<before) return view(signature,'lifetime-unverified');
    if (!validity.value || height>a.lastValidBlockHeight || armed>=expiry) return view(signature,'expired-unsent');
    // Atomically fence both the identical packet and competing reviews across
    // connections. The earlier lookup is for status, not concurrency control.
    if (!arm.run(armed,signature,signature).changes)
      return blocked(signature) ?? view(signature,'submission-unresolved');
    const dispatch=time();
    if (dispatch<armed || dispatch>=expiry) return view(signature,'submission-unresolved',{reason:'dispatch-deadline-unverified'});
    let ack;
    try {
      ack=await rpc.sendRawTransaction(r.packet,{skipPreflight:false,preflightCommitment:'confirmed',
        minContextSlot:validity.context.slot,maxRetries:0});
    } catch { /* the original packet may already have landed */ }
    if (ack!==signature) return view(signature,'submission-unresolved');
    db.prepare('UPDATE provisions SET ack_ms=? WHERE signature=?').run(time(),signature);
    return view(signature,'submitted');
  }
  function finalizedSwapScope(signature) {
    const r=row(signature), terminal=r.terminal && JSON.parse(r.terminal);
    check(terminal?.state==='finalized' && terminal.provisioned===true && terminal.seedRaw===String(SEED_RAW),
      'verified finalized provisioning required');
    const a=JSON.parse(r.artifact);
    return {testOnly:true,listed:false,cluster:'devnet',genesis:DEVNET_GENESIS,
      collateralMint:M_USDC,market:r.market,authority:WALLET,name:NAME,testTerms:TERMS,
      provisionSignature:r.signature,provisionApprovalHash:r.approval,provisionSlot:terminal.slot,
      startTs:terminal.executedAt,endTs:a.endTs};
  }
  function reviewSwap({signature,rpc,input}) {
    return reviewDevnetTestSwap(rpc,finalizedSwapScope(signature),input,clock);
  }

  return {recordSigned,advance,reviewSwap,finalizedSwapScope,close:()=>db.close()};
}

module.exports={openDevnetProvisionIntents};
