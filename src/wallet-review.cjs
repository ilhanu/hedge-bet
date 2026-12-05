'use strict';
// Offline signing-boundary proof. No wallet discovery, network, durable side
// effects or packet output. The caller must supply a trusted review/approval
// and a sign-only adapter; a review JSON or its self-hash is not approval.
const { createHash, createPublicKey, verify } = require('node:crypto');
const { Message, VersionedTransaction } = require('@solana/web3.js');
const { DEVNET_GENESIS } = require('./venues.cjs');

const digest = value => createHash('sha256').update(value).digest('hex');
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const uint = value => Number.isSafeInteger(value) && value >= 0;
const PACKET_MAX = 1232, SIGNATURE_OVERHEAD = 65, REVIEW_MAX_MS = 20_000;
const advice = {
  'approval-required': 'Review and explicitly approve the exact current transaction before requesting a wallet signature.',
  'review-mismatch': 'Discard this review and prepare a fresh one from the trusted catalog.',
  'review-expired': 'Get a fresh quote and review. Do not retry the old signing request.',
  'wallet-disconnected': 'Reconnect and review again. Nothing was submitted by Hedge Bet.',
  'wallet-changed': 'Select the original devnet account and review again.',
  'wallet-busy': 'Finish or dismiss the existing wallet prompt first.',
  'wallet-rejected': 'Nothing was submitted by Hedge Bet. Start a new review if you still want to trade.',
  'wallet-unavailable': 'Check the wallet connection. Review again before signing.',
  'message-substituted': 'Do not use the wallet response: it does not match the reviewed transaction.',
  'invalid-wallet-response': 'Discard the wallet response and check wallet compatibility.',
  'lifetime-unverified': 'Check the devnet connection and prepare a fresh review.',
};
class WalletReviewRefused extends Error {
  constructor(code) { super(advice[code]); this.code = code; }
}
const refuse = code => { throw new WalletReviewRefused(code); };
function parseComponentReview(artifact, approvedHash, status) {
  if (!isHash(approvedHash)) refuse('approval-required');
  const { reviewHash, messageBase64, ...review } = artifact ?? {};
  if (approvedHash !== reviewHash) refuse('approval-required');
  if (review.status !== status || review.approvalGranted !== false ||
      review.componentOnly !== true || review.perpLeg !== false || review.terms?.cluster !== 'devnet' ||
      review.terms.genesis !== DEVNET_GENESIS || digest(JSON.stringify(review)) !== approvedHash ||
      !uint(review.reviewExpiresAtMs) || !uint(review.lastValidBlockHeight) || !uint(review.simulationSlot) ||
      typeof messageBase64 !== 'string' || messageBase64.length > 4*Math.ceil((PACKET_MAX-SIGNATURE_OVERHEAD)/3))
    refuse('review-mismatch');
  const bytes = Buffer.from(messageBase64,'base64');
  if (!bytes.length || bytes.length+SIGNATURE_OVERHEAD > PACKET_MAX ||
      bytes.toString('base64') !== messageBase64 || digest(bytes) !== review.messageHash)
    refuse('review-mismatch');
  let message;
  try {
    message = Message.from(bytes);
    if (!bytes.equals(Buffer.from(message.serialize()))) throw Error();
  } catch { refuse('review-mismatch'); }
  if (message.header.numRequiredSignatures !== 1 || message.header.numReadonlySignedAccounts !== 0 ||
      message.staticAccountKeys[0]?.toBase58() !== review.feePayer || message.recentBlockhash !== review.blockhash)
    refuse('review-mismatch');
  return { review, bytes, message };
}
const parseReview = (artifact, approvedHash) => parseComponentReview(artifact, approvedHash, 'unsigned-review');
const parseTestSwapReview = (artifact, approvedHash) =>
  parseComponentReview(artifact, approvedHash, 'unsigned-devnet-test-only-swap-review');
function verifyMessageSignature(bytes, message, signature) {
  if (!(signature instanceof Uint8Array) || signature.length !== 64) return false;
  const signer = createPublicKey({ format:'der',type:'spki',key:Buffer.concat([
    Buffer.from('302a300506032b6570032100','hex'),message.staticAccountKeys[0].toBuffer(),
  ]) });
  return verify(null,bytes,signer,signature);
}
function inspectResponse(response, bytes, message) {
  if (!(response instanceof Uint8Array) || !response.length || response.length > PACKET_MAX)
    refuse('invalid-wallet-response');
  const packet = Buffer.from(response);
  let tx;
  try {
    tx = VersionedTransaction.deserialize(packet);
    if (!packet.equals(Buffer.from(tx.serialize()))) throw Error();
  } catch { refuse('invalid-wallet-response'); }
  if (tx.version !== 'legacy' || !bytes.equals(Buffer.from(tx.message.serialize()))) refuse('message-substituted');
  if (tx.signatures.length !== 1 || !verifyMessageSignature(bytes,message,tx.signatures[0])) refuse('invalid-wallet-response');
  return packet;
}

// wallet.session() returns { account, chain: 'solana:devnet', signal } or null.
// Use a unique AbortSignal per session and abort it on disconnect/account/chain
// changes, including reconnect to the same address. signTransaction takes and
// returns serialized bytes (never signAndSend). The trusted adapter maps a
// user rejection to USER_REJECTED (or numeric 4001).
// readLifetime is read-only and returns { genesis, slot, blockHeight, valid } for
// the SAME observed context and exact blockhash; no raw RPC object is accepted.
function makeReviewedSigningBoundary({ wallet, readLifetime, clock = Date.now }, parse, maxMs, result) {
  let active = false;
  return async function probe(artifact, approvedHash) {
    if (active) refuse('wallet-busy');
    const { review, bytes, message } = await parse(artifact,approvedHash,clock());
    if (active) refuse('wallet-busy');
    const started = clock();
    const remaining = review.reviewExpiresAtMs-started;
    if (!uint(started) || remaining <= 0 || remaining > maxMs) refuse('review-expired');
    const first = wallet.session(), signal = first?.signal;
    if (!(signal instanceof AbortSignal) || signal.aborted) refuse('wallet-disconnected');
    let cancellation, minSlot = review.simulationSlot, minHeight = 0;
    const check = () => {
      if (cancellation) refuse(cancellation);
      const current = wallet.session(), now = clock();
      if (!current || signal.aborted) refuse('wallet-disconnected');
      if (current.signal !== signal || current.chain !== 'solana:devnet' || current.account !== review.feePayer)
        refuse('wallet-changed');
      if (!uint(now) || now < started || now >= review.reviewExpiresAtMs) refuse('review-expired');
    };
    check();
    const checkLifetime = async () => {
      let state;
      try {
        state = await readLifetime({ blockhash:review.blockhash,minContextSlot:minSlot });
      } catch {
        check();
        refuse('lifetime-unverified');
      }
      check();
      if (state?.genesis !== DEVNET_GENESIS || !uint(state.slot) || state.slot < minSlot ||
          !uint(state.blockHeight) || state.blockHeight < minHeight || typeof state.valid !== 'boolean') refuse('lifetime-unverified');
      if (!state.valid || state.blockHeight > review.lastValidBlockHeight) refuse('review-expired');
      minSlot = state.slot;
      minHeight = state.blockHeight;
    };

    active = true;
    let timer, onAbort, signingOutstanding = false, finished = false;
    try {
      const cancelled = new Promise((_,reject) => {
        const cancel = code => { cancellation = code; reject(new WalletReviewRefused(code)); };
        onAbort = () => cancel('wallet-disconnected');
        signal.addEventListener('abort',onAbort,{ once:true });
        timer = setTimeout(() => cancel('review-expired'),remaining);
      });
      const work = async () => {
        await checkLifetime();
        let reply;
        signingOutstanding = true;
        try {
          reply = await wallet.signTransaction(new VersionedTransaction(message).serialize(),{
            chain:'solana:devnet',account:review.feePayer,signal,
          });
        } catch (error) {
          check();
          refuse(error?.code === 'USER_REJECTED' || error?.code === 4001 ? 'wallet-rejected' : 'wallet-unavailable');
        } finally {
          signingOutstanding = false;
          if (finished) active = false;
        }
        check();
        const packet = inspectResponse(reply,bytes,message);
        await checkLifetime();
        return result(review,packet);
      };
      return await Promise.race([cancelled,work()]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort',onAbort);
      finished = true;
      // If the adapter ignores disconnect/timeout, don't open another prompt
      // until the original one returns. A late reply cannot escape this probe.
      if (!signingOutstanding) active = false;
    }
  };
}
function makeWalletReviewProbe(options) {
  return makeReviewedSigningBoundary(options,parseReview,REVIEW_MAX_MS,review =>
    ({status:'wallet-signature-verified',submitted:false,componentOnly:true,messageHash:review.messageHash}));
}
module.exports = { makeReviewedSigningBoundary, makeWalletReviewProbe, WalletReviewRefused, parseReview, parseTestSwapReview, verifyMessageSignature };
