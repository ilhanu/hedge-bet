'use strict';
// Local receipt-store prototype. Only a trusted, cluster-pinned adapter and
// trusted review handler may call these methods. No wallet or RPC URL here.
const { createHash, createPublicKey, verify } = require('node:crypto');
const { closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, constants } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { PublicKey, VersionedTransaction } = require('@solana/web3.js');

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const MAX_PACKET = 1232;
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function signatureText(bytes) {
  let n = BigInt('0x' + Buffer.from(bytes).toString('hex'));
  let out = '';
  for (; n; n /= 58n) out = alphabet[Number(n % 58n)] + out;
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = '1' + out;
  }
  return out;
}

function address(value) {
  if (typeof value !== 'string' || value.length > 44 || new PublicKey(value).toBase58() !== value) {
    throw new Error('invalid address');
  }
  return value;
}
function integer(value) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('invalid positive integer');
  return value;
}
function amount(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value) || BigInt(value) >= 2n ** 64n) {
    throw new Error('invalid positive raw amount');
  }
  return value;
}

const positionAccounts = ['trader', 'perpMarket', 'hedgeMarket', 'yesAccount', 'noAccount', 'cashAccount', 'collateralMint'];
function positionBinding(position, owner, genesis, trader, market) {
  const { scope, side, tradeEndTs, isolated } = position;
  if (scope?.owner !== owner || scope.genesis !== genesis || scope.trader !== trader ||
      scope.hedgeMarket !== market || typeof scope.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(scope.id) ||
      !['yes', 'no'].includes(side) || isolated !== true ||
      new Set([scope.yesAccount, scope.noAccount, scope.cashAccount]).size !== 3) {
    throw new Error('position does not match intent scope');
  }
  return { scope: { genesis, owner, id: scope.id, ...Object.fromEntries(
    positionAccounts.map((key) => [key, address(scope[key])]),
  ) }, side, tradeEndTs: integer(tradeEndTs), isolated };
}

function openIntentProofReader(directory) {
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || dir.uid !== process.getuid()) {
    throw new Error('receipt directory must be private');
  }
  const path = join(directory, 'intents.sqlite');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077) !== 0 || file.nlink !== 1) {
      throw new Error('receipt database must be a private regular file');
    }
  } finally { closeSync(fd); }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=1000');
    // No packet, blockhash lifetime or submission controls in this adapter.
    const select = db.prepare('SELECT owner,id,review,receipt FROM intents WHERE genesis=? AND signature=? AND tx IS NOT NULL');
    return {
      get(genesis, signature) {
        const row = select.get(genesis, signature);
        if (!row?.receipt) return null;
        const receipt = JSON.parse(row.receipt);
        if (receipt.state !== 'finalized' || receipt.err !== null || receipt.signature !== signature) return null;
        const { position, messageHash, action, lots, hedgeInput, minHedgeOutput } = JSON.parse(row.review);
        if (!position) return null; // Legacy approvals lack the necessary scope.
        return { owner: row.owner, intentId: row.id, slot: receipt.slot, position, messageHash, action, lots,
          hedgeInput, minHedgeOutput };
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function openIntentReceipts(directory) {
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || dir.uid !== process.getuid()) {
    throw new Error('receipt directory must be private');
  }
  const path = join(directory, 'intents.sqlite');
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=DELETE;
    PRAGMA synchronous=EXTRA;
    CREATE TABLE IF NOT EXISTS intents (
      owner TEXT NOT NULL, id TEXT NOT NULL, genesis TEXT NOT NULL, review TEXT NOT NULL,
      tx BLOB, signature TEXT, attempts INTEGER NOT NULL DEFAULT 0, receipt TEXT,
      PRIMARY KEY(owner,id), UNIQUE(genesis,signature)
    ) STRICT;
  `);
  const select = db.prepare('SELECT * FROM intents WHERE owner=? AND id=?');
  function rowFor(owner, id) {
    const row = select.get(owner, id);
    if (!row) throw new Error('unknown intent');
    return row;
  }

  // The trusted reviewer must build/inspect the two bounded venue instructions,
  // simulate the exact bytes, and obtain approval BEFORE calling this method.
  // This store binds those approved values; it does not decode venue instructions.
  function registerReviewed({ id, owner, genesis, constraints, message, lastValidBlockHeight, position }) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error('invalid intent id');
    address(owner);
    // Solana genesis identifiers are base58 hashes, not necessarily public keys.
    if (typeof genesis !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{20,44}$/.test(genesis)) throw new Error('invalid genesis');
    if (message.version !== 'legacy' || message.header.numRequiredSignatures !== 1 ||
        message.staticAccountKeys[0]?.toBase58() !== owner) throw new Error('expected single wallet fee payer');
    const { action, market, trader, lots, priceLimitTicks, hedgeInput, minHedgeOutput, submitBeforeMs } = constraints;
    if (!['paired-open', 'paired-close'].includes(action)) throw new Error('expected paired intent');
    const approved = {
      action, market: address(market), trader: address(trader), lots: amount(lots),
      priceLimitTicks: amount(priceLimitTicks), hedgeInput: amount(hedgeInput), minHedgeOutput: amount(minHedgeOutput),
      submitBeforeMs: integer(submitBeforeMs), lastValidBlockHeight: integer(lastValidBlockHeight),
      blockhash: address(message.recentBlockhash), messageHash: hash(message.serialize()),
    };
    if (position !== undefined) approved.position = positionBinding(position, owner, genesis, approved.trader, approved.market);
    const review = JSON.stringify(approved);
    db.prepare('INSERT INTO intents(owner,id,genesis,review) VALUES(?,?,?,?) ON CONFLICT(owner,id) DO NOTHING')
      .run(owner, id, genesis, review);
    const row = rowFor(owner, id);
    if (row.review !== review || row.genesis !== genesis) throw new Error('intent conflicts with existing approval');
    return approved.messageHash;
  }

  function attachSigned(owner, id, input) {
    const row = rowFor(owner, id);
    if (!(input instanceof Uint8Array) || !input.length || input.length > MAX_PACKET) throw new Error('invalid packet');
    const bytes = Buffer.from(input);
    const tx = VersionedTransaction.deserialize(bytes);
    if (!bytes.equals(Buffer.from(tx.serialize()))) throw new Error('noncanonical packet');
    const msg = tx.message.serialize();
    if (hash(msg) !== JSON.parse(row.review).messageHash) throw new Error('message does not match approval');
    const walletKey = createPublicKey({
      key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), new PublicKey(owner).toBuffer()]),
      format: 'der', type: 'spki',
    });
    if (tx.signatures.length !== 1 || !verify(null, msg, walletKey, tx.signatures[0])) {
      throw new Error('invalid wallet signature');
    }
    const signature = signatureText(tx.signatures[0]);
    try {
      db.prepare('UPDATE intents SET tx=?, signature=? WHERE owner=? AND id=? AND tx IS NULL').run(bytes, signature, owner, id);
    } catch (error) {
      if (error.errcode === 2067) throw new Error('signature already bound to another intent');
      throw error;
    }
    if (!bytes.equals(Buffer.from(rowFor(owner, id).tx))) throw new Error('signed bytes conflict with existing intent');
    return signature;
  }

  // Tracking is by expected signature, never by a returned (potentially wrong)
  // signature. A timeout does not imply failure; no path here rebuilds a message.
  // Sending the same bytes more than once cannot create a second signature.
  async function advance(owner, id, rpc, { rebroadcast = false, now = Date.now } = {}) {
    const row = rowFor(owner, id);
    if (row.receipt) return JSON.parse(row.receipt);
    if (!row.signature) return { state: 'awaiting-wallet' };
    if (await rpc.getGenesisHash() !== row.genesis) throw new Error('wrong receipt cluster');
    const { signature } = row;
    const { value: [status] } = await rpc.getSignatureStatuses([signature], { searchTransactionHistory: true });
    if (status) {
      if (!Number.isSafeInteger(status.slot) || status.slot < 0 ||
          !(status.err === null || typeof status.err === 'string' ||
            (status.err && typeof status.err === 'object' && !Array.isArray(status.err)))) {
        throw new Error('invalid signature status');
      }
      if (status.confirmationStatus === 'finalized') {
        const receipt = { state: status.err === null ? 'finalized' : 'failed', signature, slot: status.slot, err: status.err };
        db.prepare('UPDATE intents SET receipt=? WHERE owner=? AND id=? AND receipt IS NULL')
          .run(JSON.stringify(receipt), owner, id);
        return JSON.parse(rowFor(owner, id).receipt);
      }
      return { state: status.confirmationStatus === 'confirmed' ? 'confirmed' : 'pending', signature };
    }
    const { blockhash, lastValidBlockHeight, submitBeforeMs } = JSON.parse(row.review);
    const height = await rpc.getBlockHeight('confirmed');
    if (!Number.isSafeInteger(height) || height < 0) throw new Error('invalid block height');
    if (height > lastValidBlockHeight || now() >= submitBeforeMs) {
      return { state: 'expired-unresolved', signature };
    }
    if (!rebroadcast) return { state: row.attempts ? 'submission-unknown' : 'signed', signature };
    if ((await rpc.isBlockhashValid(blockhash, 'confirmed')).value !== true) return { state: 'blockhash-unavailable', signature };
    if (now() >= submitBeforeMs) return { state: 'expired-unresolved', signature };
    // Persist the attempt before crossing the network boundary. Concurrent
    // attempts are fenced by CAS; retries can only ever send this same packet.
    const armed = db.prepare('UPDATE intents SET attempts=attempts+1 WHERE owner=? AND id=? AND receipt IS NULL AND attempts=?')
      .run(owner, id, row.attempts);
    if (!armed.changes) return { state: 'recheck', signature };
    let returned;
    try {
      returned = await rpc.sendRawTransaction(row.tx, { skipPreflight: false, maxRetries: 0 });
    } catch {
      return { state: 'submission-unknown', signature };
    }
    return { state: returned === signature ? 'submitted' : 'submission-unknown', signature };
  }

  return { registerReviewed, attachSigned, advance, close: () => db.close() };
}
module.exports = { openIntentReceipts, openIntentProofReader };
