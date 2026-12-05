'use strict';
// Dedicated component fixture, deliberately separate from SOL hedge admission.
// This module builds and verifies unsigned review bytes; it cannot sign or send.
const { createHash } = require('node:crypto');
const { getAssociatedTokenAddressSync } = require('@solana/spl-token');
const { PmAmmClient, deriveMarketPda, deriveMarketVault, deriveYesMint, deriveNoMint } = require('@pm-amm/sdk');
const { ComputeBudgetProgram, PublicKey, TransactionMessage } = require('@solana/web3.js');
const { DEVNET_GENESIS, PM_PROGRAM, M_USDC } = require('./venues.cjs');
const { WALLET } = require('./devnet-review.cjs');

const KIND = 'unsigned-devnet-test-only-provision-review';
const NAME = 'TEST ONLY - fixed NO, no SOL settlement';
const TERMS = 'Fixed NO if resolved; no SOL settlement; never admit to hedge catalog';
const SEED_RAW = 10_000_000n;
const REVIEW_MAX_MS = 60_000;
const TOTAL_LAMPORTS_CAP = 30_000_000;
const program = new PublicKey(PM_PROGRAM), cash = new PublicKey(M_USDC), authority = new PublicKey(WALLET);
const digest = value => createHash('sha256').update(value).digest('hex');
const uint = n => Number.isSafeInteger(n) && n >= 0;
const check = (ok, reason) => { if (!ok) throw Error(reason); };

async function buildTestProvision({ marketId, endTs, blockhash }) {
  check(typeof marketId === 'string' && /^[1-9][0-9]{0,14}$/.test(marketId) &&
    BigInt(marketId) < (1n << 48n), 'invalid test market ID');
  check(uint(endTs) && endTs % 900 === 0, 'invalid test expiry');
  check(typeof blockhash === 'string' && new PublicKey(blockhash).toBase58() === blockhash &&
    blockhash !== PublicKey.default.toBase58(), 'invalid test blockhash');
  const id = BigInt(marketId);
  const market = deriveMarketPda(program,id);
  const vault = deriveMarketVault(program,market), yes = deriveYesMint(program,market), no = deriveNoMint(program,market);
  const traderCash = getAssociatedTokenAddressSync(cash,authority);
  const client = PmAmmClient.readOnly({},program,cash);
  const initialize = await client.ix.initializeMarket({
    authority,marketId:id,endTs,name:NAME,initialPriceBps:5000,collateralMint:cash,
  });
  const seed = await client.ix.depositLiquidity({ signer:authority,market,amount:SEED_RAW,collateralMint:cash });
  const message = new TransactionMessage({ payerKey:authority,recentBlockhash:blockhash,
    instructions:[ComputeBudgetProgram.setComputeUnitLimit({ units:1_000_000 }),initialize,seed] }).compileToLegacyMessage();
  return { message, market, vault, yes, no, traderCash };
}

async function parseTestProvisionReview(artifact, approvedHash, now = Date.now()) {
  const { reviewHash, messageBase64, ...review } = artifact ?? {};
  check(typeof approvedHash === 'string' && /^[a-f0-9]{64}$/.test(approvedHash) &&
    approvedHash === reviewHash && digest(JSON.stringify(review)) === approvedHash, 'exact provision review approval required');
  check(review.kind === KIND && review.cluster === 'devnet' && review.genesis === DEVNET_GENESIS &&
    review.testTerms === TERMS && review.payer === WALLET && review.authority === WALLET &&
    review.program === PM_PROGRAM && review.collateralMint === M_USDC &&
    review.signed === false && review.persisted === false && review.listed === false &&
    review.cashDebitRaw === String(SEED_RAW) && review.vaultAfterRaw === String(SEED_RAW), 'invalid test-only provision scope');
  check([now,review.reviewedAtMs,review.reviewExpiresAtMs,review.simulationSlot,review.lastValidBlockHeight,
    review.simulatedStartTs,review.endTs,review.feeLamports,review.simulatedRentLamports,
    review.simulatedTotalLamports,review.unitsConsumed].every(uint) &&
    review.reviewExpiresAtMs === review.reviewedAtMs + REVIEW_MAX_MS && now >= review.reviewedAtMs &&
    now < review.reviewExpiresAtMs && review.lastValidBlockHeight > 0 && review.simulationSlot > 0 &&
    review.unitsConsumed > 0 && review.unitsConsumed <= 1_000_000 &&
    review.endTs - review.simulatedStartTs >= 900 && review.endTs - review.simulatedStartTs <= 1800 &&
    review.feeLamports > 0 && review.simulatedTotalLamports === review.feeLamports + review.simulatedRentLamports &&
    review.simulatedTotalLamports <= TOTAL_LAMPORTS_CAP, 'stale or out-of-bounds test provision review');
  const built = await buildTestProvision(review);
  check(['market','vault'].every(k => review[k] === built[k].toBase58()) &&
    review.sourceCash === built.traderCash.toBase58() && review.yesMint === built.yes.toBase58() &&
    review.noMint === built.no.toBase58(), 'noncanonical provision account');
  const bytes = Buffer.from(built.message.serialize());
  check(bytes.length + 65 <= 1232 && bytes.toString('base64') === messageBase64 &&
    digest(bytes) === review.messageSha256, 'provision message differs from canonical create and seed');
  return built;
}

module.exports = { KIND, NAME, TERMS, SEED_RAW, REVIEW_MAX_MS, buildTestProvision, parseTestProvisionReview, digest };
