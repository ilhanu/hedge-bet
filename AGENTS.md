# Hedge Bet: backend development handoff

Ilhan wants the agent to operate the dedicated devnet test wallet for backend iteration. Do not ask him to supply another wallet. No mainnet writes, live Phoenix orders, public deployment or frontend work in this phase. Keep keys, RPC credentials, and raw chat transcripts out of project files.

## Start here each session

1. Read the [project brief](README.md) for product decisions and the [backend toolbox](docs/backend-toolbox.md) for commands, data sources and funding receipts. Use the **solana-dev** skill for program and transaction work.
2. Run `npm test`, `node scripts/lab.cjs replay`, and `python3 scripts/devnet-wallet.py check` from this folder. Require the exact funded address, `restored: true`, and `verified: true`. Stop on a mismatch. Do **not** create, replace, export, clean or delete the signer or its browser profile.
3. For each experiment retain the config, cluster, timestamp, market identity, source slots, quote and result. Keep local observations in the private gitignored journal, not in telemetry or a public repo. Record failures as failures. No mainnet/test-money P&L aggregation.

## Verified baseline (Dec 4, 2026, Amsterdam)

- Only active test wallet: `7ZBj3RYFBpZkM1yL68ym1MbhqH9Nv2jnFzKaBDPrbVsB`. Browser-held Ed25519 signer, profile `~/.local/share/hedge-bet/devnet-wallet`, origin `http://127.0.0.1:43917`. No separate backup. Last funding check: **5 devnet SOL and 1,000 mUSDC**. The earlier smoke-test address is retired; its signer was discarded. Never fund it.
- Rechecked: **15/15 tests**, **5 replayed snapshots**, **25 diagnostic devnet buy quotes**, **1 Phoenix paper position opened and closed**. Its modeled net P&L was −$16.27, not a realized on-chain loss or performance evidence. See `.lab/events.jsonl`. No paired transaction, devnet trade, resolution or claim has been demonstrated.
- Phoenix: live mainnet L2 via Rise, paper execution only. pm-AMM: real devnet state; diagnose arbitrary pools but only size a hedge against reviewed terms, price source, strike, resolver and cutoff. Use 15-minute UTC SOL markets. The current build sequence and release gates are in [the backend plan](docs/backend-plan.md). Coverage target and max premium are separate. A binary payout at expiry cannot prevent earlier liquidation.

## Latest paired-execution milestone

Same-runtime local atomic open and reduce-only close now pass with exact position and token deltas, finalized receipts, and four landed rollback cases. See checkpoint 14 in [workbatches.md](docs/workbatches.md). No public devnet fill, settlement, claim, or paired deployment proved. Checkpoint 22 adds read-only exact finalized attribution for a reviewed devnet hedge buy (offline proof; no live buy). Checkpoint 23 exercises independent-provider recovery and conflict fences for that original component receipt with offline RPC fixtures; live second-provider acceptance and the paired submission coordinator integration are not implied. Checkpoint 24 adds offline exact sell and full-claim attribution. Checkpoint 26 qualifies sustained loopback quotes (not live/same-region); checkpoint 27 persists trusted finalized position evidence in a local read-only status view. Checkpoint 28 links both paired receipts to their original signed intents and verifies restarted HTTP status under an injected wallet-session verifier. Checkpoint 29 adds single-use wallet-message login and a local reauthentication/status recovery walkthrough. Checkpoint 30 adds paginated wallet-scoped discovery from the finalized projection. Checkpoint 31 adds atomic local worker ingestion and restart replay. Checkpoint 32 adds read-only queue health, bounded proof retries, and operator recovery of the original evidence. Checkpoint 33 adds atomic indexer delivery intake and durable cursor-based gap recovery for trusted private exports. Checkpoint 34 adds bounded dual-RPC finalized signature backfill that detects missing anchors, page gaps and provider disagreement. Checkpoint 35 adds exact finalized candidate verification and atomic local chain watermark/projection commits for scoped successful paired histories. Do not expose the HTTP adapter publicly. Current public devnet acceptance is a pm-AMM component buy and exit with Phoenix paper; it needs a reviewed aligned market, verifiable settlement terms/source, and the exact simulated transaction approval.

## Current acceptance scope (Dec 4, 16:46 Amsterdam)

Phoenix is paper execution against its public market data; pm-AMM is wallet-signed on public Solana devnet. A public Phoenix/Ember deployment and a public atomic paired fill are **not prerequisites** for this phase. Keep the existing isolated-validator atomicity proof as the engineering gate for the eventual paired product. Report simulated perp results separately from finalized mUSDC deltas and never imply cross-cluster atomicity. Mainnet decisions are deferred. Prioritize a reviewed pm-AMM market, exact simulated review and live wallet submission/receipt recovery over further public paired-deployment work.

## Remaining experiments

1. Select/seed one approved SOL threshold market. Keep the trader distinct from the resolution authority. Implement a narrowly scoped devnet transaction review path for the existing signer. Verify genesis, accounts, mint, fee payer, destinations, amounts and slippage; simulate unsigned, present the exact transaction summary and wait for approval before signing/sending. A local message signature is not a Solana transaction test.
2. Do one small devnet buy and an early sell or post-resolution claim. Collect signatures and finalized owner token deltas; compare expected/minimum vs actual output, fee, timing and residual balance. Preserve both the ledger result and the quoted scenario. Resolution is manual; claims can settle an entire supplied token-account balance.
3. Maintain the passing paired local integration gate. Extend it to more cases (including expiry and stale state) and compare bounds under realistic load. Paper Phoenix + public devnet cannot demonstrate atomicity.
4. Exercise stale/reconnected books, thin pools, expiry boundaries, duplicate keeper attempts, partial liquidation and scoped emergency perp-only exit. Default after liquidation: keep the hedge separate. Timed exit and roll are opt-in and bounded; no guaranteed fill, no automatic resolver. Do not prioritize the frontend until these results can be reproduced.

Update this baseline when a milestone is actually verified. General workspace instructions remain in the parent directory.

Goal completion also requires the devnet acceptance journey and user-product usability pass in docs/workbatches.md; unit tests alone do not close it.

## Primary product invariant
One user action opens a hedged perp position: one wallet approval, one same-cluster transaction, full requested perp lots AND a matching adverse-outcome hedge meeting minimum coverage within the user's premium and slippage limits, or neither fill commits. Never fall back to two independent transactions or open the perp unhedged. A standalone pool swap is only a component test. Require finalized per-leg account deltas and rollback evidence; refresh private inventory before selecting markets, never infer settlement terms from titles.

## Continuation rule
Continue through verified work batches without waiting for another Telegram prompt. A status message, Workboard card, scheduled job, or passing unit suite is not completion. Continue independent work around a blocked dependency; report remaining gates against docs/backend-plan.md and docs/workbatches.md. Do not claim unattended execution until a run has actual checkout and test evidence. Never bypass signing, cluster, or safety boundaries to keep moving.
