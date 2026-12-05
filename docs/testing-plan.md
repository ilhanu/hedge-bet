# Backend testing plan

Status: Dec 5, 2026. The agent runs this plan **every session**, from the repository root, in the order below, and reports each tier as **passed**, **failed** (with output) or **not run** (with the reason). A passing unit suite is not completion. Stop at the first safety-boundary failure. Don't work around one.

## Where things execute

| Part | Where it runs | What is real |
|---|---|---|
| **Hedge (pm-AMM outcome tokens, mUSDC)** | **Solana devnet**, a public **test network**. Genesis is verified before every read or write. | Real devnet transactions, signed by the dedicated test wallet `7ZBj3RYFBpZkM1yL68ym1MbhqH9Nv2jnFzKaBDPrbVsB` with **test collateral only** (devnet SOL, mUSDC). |
| **Perp (Phoenix)** | **Paper trading only.** Prices come from live Phoenix L2 market data via Rise. | Simulated fills. **No Phoenix order is ever placed**, on any cluster. |
| **Fixture app and API** | Loopback only (`127.0.0.1`), simulated venue | Nothing. No network, no keys, no funds. |
| **Paired atomic open/close** | Isolated local validator (same runtime) | Local only. Never claimed on devnet or across clusters. |

Never allowed in this phase:
- a mainnet transaction or mainnet RPC write;
- a live Phoenix order;
- a public deployment, or exposing the loopback HTTP adapter;
- funding the retired smoke-test address `Bs9jszvUjTXJzrfi3nsYm8jr1LKNzDbPnYufLU4AEFcr`.

Paper perp P&L (USD) and finalized devnet mUSDC deltas are always reported **separately and never summed**.

## Tier 0: session preflight (always; stop on any mismatch)

1. `git status` is clean, or the changes are explained, on the working branch.
2. `npm test` passes. The count is ≥ the last recorded count in `docs/workbatches.md` (204 at checkpoint 97).
3. `node scripts/lab.cjs replay` runs. Record the sample count. Zero samples because `.lab/` is missing counts as **not run**, not passed.
4. `python3 scripts/devnet-wallet.py check` returns the exact address above, `restored: true` and `verified: true`. Any other address or state stops all devnet tiers. Never create, replace, export, clean or delete the signer or its browser profile (`~/.local/share/hedge-bet/devnet-wallet`).

## Tier 1: offline and unit (no network)

- `npm test` covers quoting, routing, intents, receipts, attribution, recovery, wallet auth, browser API, the live stream and the stores.
- `node --test test/wallet-review.test.cjs test/devnet-review.test.cjs test/devnet-receipt.test.cjs` covers the exact review and receipt verifiers against fixtures.
- Pass: 0 failures. A skipped test needs a written reason.

## Tier 2: fixture app and API (loopback, simulated)

1. `cd app && npm ci && npm run build`. The type-check and build must be clean.
2. `npm run e2e` runs 11 browser journeys: open/exit, lost responses, double clicks and second tab, wallet reject, never-lands, unavailable states, hedge slider, live stream with polling fallback, size limits, expiry and claim.
3. Manual check: `npm run serve -- --port 43920`, open `http://127.0.0.1:43920`, and verify three things:
   - the "Practice mode" note is shown;
   - the "Where your money goes" split adds up;
   - the positions page shows "Live", a rising slot, and money in → worth now.
- **Known open issue:** journeys can fail when a run falls between about T−150 s and T−90 s before a quarter-hour close (checkpoints 96 and 97).
  - If a run fails there, rerun once outside the window **and** record the failed run as a failure.
  - Run `E2E_TRACE=1 npm run e2e` starting about 170 s before a close to capture evidence.
  - Don't hide the failure behind retries.

## Tier 3: local paired atomicity gate (isolated validator)

- `NO_DNA=1 bash scripts/local-fixtures.sh`: one same-runtime paired open, a reduce-only close, and a dropped confirmation acknowledgment, with exact per-leg deltas.
- Extend it with the remaining cases from `AGENTS.md`: expiry, stale state, duplicate keeper, partial liquidation, scoped perp-only exit.
- Pass: finalized per-leg deltas match the bounds, and every rollback case leaves no leg committed.

## Tier 4: Phoenix paper checks (live data, no orders)

- `npm run check:venues` reads a 1 SOL paper quote from live Phoenix market data and checks that the pm-AMM devnet program is executable. It places no order and signs nothing.
- Record a paper position from the live Rise L2 book: book slot and time, fill price for the full lots, taker fee, liquidation estimate, close.
- Pass: the fill uses the full requested lots from the book at that slot, or the trade is refused with the largest fillable size. Every result is labelled **paper**. Never record it as a devnet or on-chain fill.

## Tier 5: devnet hedge acceptance journey (real test-network transactions)

Prerequisites: Tier 0 is clean, and a **reviewed** quarter-hour SOL/USD market is admitted. Its reviewed terms are the price source, strike, comparator (YES strictly below; NO includes equality), cutoff and resolver, and the resolver is distinct from the trader. Never infer terms from a market title.

For each transaction (provision if needed, buy, then an early sell or a post-resolution claim):
1. Verify the devnet genesis, then refresh inventory (`node scripts/inventory.cjs --list-open-900`). A listed candidate is not authorization.
2. Quote, and build the **unsigned** message.
3. Verify the genesis, program, accounts, mint, fee payer, destinations, amounts, minimum output and slippage.
4. **Simulate** unsigned (`node scripts/devnet-review.cjs …`).
5. Present the exact transaction summary and **wait for Ilhan's explicit approval of those exact bytes**. The attended helper `bash scripts/attend-devnet-test.sh buy|sell …` refuses piped approval by design. The agent never approves on Ilhan's behalf, and a message signature is not a transaction test.
6. Sign with the dedicated browser-held signer and submit once. Journal the signature **before** sending.
7. Recover, never resend:
   - A timeout is *unknown*. Look the original signature up, including history, before anything else.
   - Rebroadcast only identical bytes, and only while the blockhash is valid. After that, report *expired, unresolved* until reconciled.
8. Reconcile from the **finalized** transaction (`node scripts/devnet-receipt.cjs …`):
   - owner mUSDC and outcome-token deltas, fee and rent;
   - expected and minimum vs actual output;
   - timing and residual balance.
9. Record the paired Phoenix leg as a **paper** fill from live L2 at the same time, kept separate.

Negative cases to exercise and record:
- insufficient balance;
- stale or expired quote;
- signature rejected in the wallet;
- ambiguous send (lost response);
- quote after the last-entry cutoff (must be refused, never rerouted silently).

Pass:
- the finalized deltas match the review within the stated minimums;
- every step has evidence (config, cluster and genesis, timestamp, market identity, source slots, quote, signature, finalized slot, deltas);
- failures are recorded as failures.

## Tier 6: real-time data (once `live-feed` exists)

Follow `docs/realtime-rpc.md`.
- Subscriptions (`accountSubscribe`, `signatureSubscribe`, `slotSubscribe`) resync with `getMultipleAccounts`, `getSignatureStatuses` and a `getSignaturesForAddress` backfill on every reconnect.
- The chip goes red after 5 s without data.
- Unknown values show "—", never 0.
- Ledger values come from finalized data only.

Until that module exists, record Tier 6 as **not run (module not built)**.

## Evidence and reporting

- Raw evidence goes to the private gitignored journal (`.lab/`), never to telemetry, the public repository, or chat transcripts:
  - per experiment: config, cluster, timestamp, market identity, source slots, quote and result;
  - per transaction: signatures and finalized slots.
- Keys, RPC credentials and signed packets never go into project files.
- Each session ends with a short report against `docs/backend-plan.md` and `docs/workbatches.md`:
  - each tier: passed / failed / not run, with the reason;
  - counts and durations;
  - devnet signatures (public);
  - paper results labelled as paper;
  - what remains blocked.
- Update the verified baseline in `AGENTS.md` only when a milestone is actually verified.
