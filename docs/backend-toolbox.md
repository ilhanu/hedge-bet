# Hedge Bet backend toolbox

## What runs now

| Tool | Purpose | Writes |
| --- | --- | --- |
| Rise SDK L2 stream | Read live Phoenix quote depth and lot constraints; simulate entry and exit without a Phoenix account or signer | Local journal only |
| pm-AMM SDK + pinned IDL | Verify devnet identity, discover markets once, decode validated account snapshots, import externally signed finalized receipts | None on-chain |
| Official pm-AMM quote helper | Replay fee- and accrual-aware buy/sell quotes against stored reserve bits and Unix time | None |
| Lab runner and replay | Sweep size/coverage/slippage, record paper positions and exit attempts, replay with changed settings | Private JSONL journal |
| Separate devnet wallet and seeded test market | Next milestone: execute a real test-money swap, authority resolution, and winner claim | Wallet-signed devnet only |

Open the [Predict protocol overview](https://predict-pm-amm.dev), [builder kit](https://predict-pm-amm.dev/hackathon.md), [devnet guide](https://pm-amm-devnet.vercel.app/docs), [SDK reference](https://predict-pm-amm.dev/llms.txt), and [program API](https://github.com/sparkfun-labs/pm-amm/blob/main/doc/api-reference.md). The user-facing devnet guide describes selling before resolution; the program API is stricter: swaps stop at market expiry even if resolution is delayed. Use standalone binary pools with builder-reviewed terms, not vaults or markets selected by title. The SDK and quote helper are pinned: update together, then verify quotes/tests and field layout before replacing them. Do not copy entire upstream repos or faucet/wallet scripts into this project.

## Run it

From `hedge-bet/`, Node 22.18+:

```bash
npm ci --ignore-scripts
npm test
npm run check:venues -- SOL
npm run lab -- discover
npm run lab -- run configs/sol-paper.example.json 3
npm run lab -- summary
npm run lab -- replay
npm run lab -- sweep configs/stress.example.json
npm run lab -- receipt <finalized-devnet-signature> <public-wallet-address>
```

The example grabs a **diagnostic** seeded SOL-title pool; it is not approved to hedge a Phoenix position. For a meaningful coverage score specify an approved market and event in your local config:

- `approvedMarket`: `address`, `authority`, `name`, `tradeEndTs` (integer Unix seconds).
- `event`: `symbol`, `rule: "below"`, `strikeUsd`, `observationTs` (integer Unix seconds), and a precise `priceSource`. Operator must verify settlement terms and authority independently.
- Per-sample timestamps, source provenance, Phoenix exchange slot and received time, PM confirmed RPC context slot, reserve bits and last accrual are recorded. The two slots are different clusters and must not be compared numerically.
- For a multi-sample run the first accepted sample opens a **paper-only** position and the last attempts a paper exit on the opposite side. Default paper reserve is zero; optionally set `paperPremiumMicro` to a tested budget to simulate reserving it, not to spend it. Full paper depth or abort; an unsuccessful exit is not a close. No paired hedge is executed. `receipt` verifies a successful finalized devnet transaction invoked pm-AMM, then records wallet-level token deltas and SOL transaction fee. This generic command is diagnostic only. It never binds a market or reviewed intent; do not treat its wallet totals as realized hedge P&L. Use the exact-review path below for an eligible buy. Run one journal writer at a time.
- Journals default to gitignored `.lab/events.jsonl`, mode 0600. Set `HEDGE_LAB_JOURNAL` for separate runs; set `PM_DEVNET_RPC` through your protected environment or use the default public endpoint. Devnet genesis is checked before any account query. Never write credential-bearing URLs, wallet keys, or signer material into the journal/config. Use `replay` to reproduce original outputs without network and `sweep` to change analysis parameters without rewriting observations.

## When we use REST, WebSockets and Solana RPC

| Surface | Paper/devnet lab | Live product |
| --- | --- | --- |
| Phoenix REST | Active market metadata at startup; independent smoke check with public L2 snapshot | Exchange/trader snapshots, market calendar, historical fills/liquidations, reconnect/backfill |
| Phoenix [WebSocket](https://docs.phoenix.trade/api/websocket.md) via [Rise](https://docs.phoenix.trade/sdk/rise) | Real public L2 updates; use venue time, socket receipt time and monotone slot/index; drop duplicate/stale/empty books | Share one subscription per symbol; use SDK exchange cache and trader-state store, market stats for mark/oracle/funding. On gap/reconnect invalidate trading state and refetch before trusting quotes. See [SDK reconnect guidance](https://docs.phoenix.trade/sdk/ws-api-best-practices.md) |
| Solana RPC / Helius | pm-AMM account owner, PDA, collateral and state validation; receipts; no Phoenix transaction RPC to create paper fills. Discovery is a one-off scan; scoped market reads are sampled about every 15 seconds | Custom account checks, fresh blockhash, unsigned simulation, wallet submission/confirmation, finalize receipts and reconcile both legs. Use send infrastructure only after explicit approval and same-cluster validation |
| Helius subscriptions/backfill | Not yet a long-running indexer; captures are bounded and REST/WS reads are independent | Subscribe to linked market/trader accounts and relevant transactions; confirm account/transaction state, backfill on disconnect, deduplicate signature and instruction index. Do not use WS notification as settlement proof |

The lab rejects a book older than the configured max age *at evaluation*, not just at WebSocket reception. RPC observation time is when the read completed, not an on-chain write timestamp; idle pool accrual is normal. Require a fresh account re-read and transaction simulation at the actual signing step. A mainnet book is good for comparing realistic depth, not a promise of price, priority, fill, latency or liquidation. The paper lab assumes immediate taker fills against visible levels, models both fees and a user-supplied funding cost, and does not model queue priority, live margin, oracle divergence beyond scenario input, liquidations, or keeper scheduling. Maintain stale/failed sample counters before trusting longer captures; migrate the journal to an indexed store before multiple workers.

## What to measure before setting defaults

- **Capital, leverage, premium cap, coverage target**: reserve the budget and entry fees before sizing the perp; round to base lots. A zero-budget row is the unhedged comparison. Record marginal entry impact and valid depth; don't resize a live trade from a stale quote.
- **Premium grid, slippage tolerance, worst perp entry/exit price, time remaining**: compare min received, fee and average price as size rises or expiry approaches. The same-snapshot sell quote is an independent liquidity probe; it does not simulate the earlier buy changing the pool or the market moving. Measure actual round-trip cost from signed receipts once available.
- **Event, strike, intended exit, settlement observation**: test steady decline, sharp dip/recovery, thin or expired market, different Phoenix exit vs oracle settlement prices, and one-hour vs 15-minute windows. The coverage ratio only applies to the selected adverse scenario and only if the outcome pays. Report the lowest *tested* premium meeting the target, not a universal optimum.
- **Seed liquidity**: compare actual equally scoped pools with different real seeds, measuring output vs size at the same time-to-expiry. The dynamic curve shrinks as time runs out; written reserves alone are not usable depth. Don't equate mUSDC test liquidity with mainnet USDC liquidity.
- **Timing**: record L2 age at observation & evaluation, elapsed RPC time/slot (add endpoint block-lag monitoring before live execution), time left, resolution delay, and confirmation time. Track reconnects, expired/unfilled attempts and slippage failures separately from fills.

## Devnet and contracts next

**Replacement wallet funding:** Devnet wallet `7ZBj3RYFBpZkM1yL68ym1MbhqH9Nv2jnFzKaBDPrbVsB` was confirmed with 5 devnet SOL and 1,000 mUSDC. [Collateral faucet transaction](https://explorer.solana.com/tx/5TQe7UdW1G7ffpboayjsq8bkbcbMNXg6aKaufYtw7AwAwyYpJomJokD1nfQdJH8ciiEWHwpTP88fbzYueLaCwQkB?cluster=devnet). No trades were placed.

**Faucet smoke test, 2026-12-03:** Solana CLI generated an ephemeral devnet key in memory; no signer was retained. Public address: `Bs9jszvUjTXJzrfi3nsYm8jr1LKNzDbPnYufLU4AEFcr`. The pm-AMM [faucet transaction](https://explorer.solana.com/tx/53VnsPHgNDiU9LbhmxMJi9T88nSBwvxVkkptfBnJFjGLcF7EAdjx6AjKKmUFzyDL4xngJy11ecmKR8Cu7uVDeP4w?cluster=devnet) credited 1,000 mUSDC; the confirmed SOL balance was 0 at that check. It later received 5 devnet SOL, but the signer is gone. This verifies faucet collateral delivery only. Do not top up or use this address for trading; use a wallet-backed devnet signer for the next test.

**Replacement devnet signer:** `7ZBj3RYFBpZkM1yL68ym1MbhqH9Nv2jnFzKaBDPrbVsB`. Check the existing signer with `python3 scripts/devnet-wallet.py check`; do not reinitialize or replace it. The non-exportable Ed25519 key remains in IndexedDB in the dedicated Chrome profile `~/.local/share/hedge-bet/devnet-wallet` (0700), scoped to the fixed local loopback origin. A second browser launch recovered the same address and signed/verified a local challenge. Do not remove the profile, change the origin, or send mainnet funds. There is no recovery phrase or separate backup. This proves key persistence and signing, not Solana transaction submission: the current harness only signs the local check challenge. Already funded; next build and simulate the devnet transaction flow before signing a trade.

1. Pick a fresh approved 15-minute SOL market, a public settlement feed/convention, a test wallet and a separate builder/authority wallet. Use explicitly devnet RPC and test collateral; obtain devnet fees and mUSDC using the [official faucet flow](https://predict-pm-amm.dev/hackathon.md#get-test-funds). Keep both keypairs in the wallet, not this repo.
2. Before sending, review the market, wallet, mUSDC input and min output, simulate unsigned with the current snapshot, then request user wallet approval. End-to-end test: seed → buy a small size → optionally sell part before cutoff → authority resolves after the observation → claim remainder. For an eligible reviewed buy, use the exact-review verifier below. Do not book a sell or claim from the generic diagnostic `receipt`; those require their own market-specific receipt attribution. Compare finalized outcomes to the review, not to the paper position. Claim settles the supplied YES/NO token balances, not an arbitrary per-strategy slice. No signed devnet transaction is required for the lab commands.
3. For any Hedge Bet contract use the `solana-dev` skill’s account/authority validation and testing guidance. Use [Phoenix LiteSVM fixtures](https://docs.phoenix.trade/sdk/litesvm-testing.md) and a same-runtime pm-AMM fixture (or Surfpool) to prove both legs roll back on partial fill, slippage, timeout and wrong account. Also test duplicate keeper attempt, partial liquidation and expiry. Emit wrapper events for indexing, reconcile to confirmed state; don't rely on provider logs for fund accounting. No frontend or live contract deployment until these boundaries are proven.

### Recovering an interrupted paired entry (isolated fixture)

`npm test` exercises the private SQLite intent store; `NO_DNA=1 bash scripts/local-fixtures.sh` exercises it with a real local paired transaction and deliberately drops the confirmed entry acknowledgment. The fixture prints the private evidence path. It uses disposable loopback fixture signers only. Do not copy the database or expose it via HTTP: it contains signed packets that can be replayed until their blockhash expires.

A timeout is **submission unknown**, not a failed trade. Look up the original signature, including history, before retrying. Any eligible retry uses the exact same bytes. Once the review deadline or blockhash lifetime passes, report **expired, unresolved** until reconciliation proves the outcome; never generate a replacement automatically. A finalized status proves execution status, not per-leg amounts; verify the venue and token deltas separately. This prototype does not expose a wallet signing route or qualify the public-devnet approval flow.

### Cached preview benchmark

Run `node scripts/bench-quotes.cjs 5` from the backend directory. The script runs a loopback-only read workload with synthetic 128-level and 2-level books, 64 premium candidates and the pinned AMM helper. It asserts the expected output counts and reports compute hits/misses, HTTP latency (including scheduled-to-completion), loop lag, RSS and venue-read counts. Disconnect, adapter outage and expiry must refuse; the subsequent fresh refresh must recover. Background reads are separate from request reads. For paired-execution and other release gates see `docs/backend-plan.md`; this benchmark neither signs a transaction nor proves the 30-minute production performance target.

### Inspect a linked position offline

Run `node scripts/position-status.cjs .lab/position-evidence.json` against a private, trusted normalized evidence export. The CLI shows finalized position and token balances **as of** the evidence slot, and applies the current clock to the trading cutoff. It does not poll RPC, refresh an old export, place an order, approve a claim, or print a combined P&L. Amounts ending in `Raw` are integer base units; `remainingLots` is signed. Claimable is not claimed. A failed reconciliation exits 1 with a reason; an unreadable input exits 2.

Input contract for the indexer (the production indexer is **not** implemented yet):

- `position`: a reviewed `scope` with `genesis`, `owner`, `id`, `trader`, `perpMarket`, `hedgeMarket`, `yesAccount`, `noAccount`, `cashAccount`, and `collateralMint`; the bought `side` (`yes` or `no`), integer `tradeEndTs`, and verified `isolated: true`. Scope is repeated with every observation. An integrator must enforce account isolation; a flag in a JSON file is not proof.
- `history`: validated, successful finalized events beginning with the paired open from zero, ordered by canonical `slot`, block transaction index `txIndex`, and instruction index `ix`. Each includes `signature`, `chainTs`, `commitment: "finalized"`, `ok: true`, `kind`, full `before` and `after` balances (`lots`, `yes`, `no` as decimal strings), and `cashDelta` in raw collateral units. Include `winner` only for `resolution`. The open, close and claim each consume one receipt; do not emit separate constituent-leg entries for those transactions. Failed transactions are not position events; retain their fees separately.
- `snapshot`: same `scope`, finalized `slot`, `chainTs`, matching balances, and `winner` (`null` until resolved). Set `historyComplete: true` only after complete finalized history through this snapshot, not merely when end balances match. Keep a last accepted slot and suppress regressed provider snapshots in the indexer. A notification alone is not finality.
- The exporter must independently validate program/account identities and canonical receipt order. In particular prove a liquidation from venue evidence, not from a smaller balance; prove resolution from the pinned market and verify the winning side; prove claim from actual burns and collateral credit. A missed history page, a shared token account, an external token transfer or a position increase/reversal fails closed rather than allocating proceeds. Lost outcome tokens may still be visible as a balance; they are not claimable.

### Recover the original receipts without signing (local fixture)

For an operator with a private capture and a **copy** of its isolated ledger, start the copied validator on loopback RPC port 19799. Keep that listener private and do not send transactions. Export against the trusted genesis and market from the original capture:

```bash
umask 077
node scripts/export-local-position.cjs <verified-pair.jsonl> <market-address> <expected-genesis> > .lab/position-evidence.pending &&
  mv .lab/position-evidence.pending .lab/position-evidence.json
node scripts/position-status.cjs .lab/position-evidence.json
```

The exporter accepts only the known six-attempt SOL fixture, with the fixture's exit as the finalized snapshot slot. It checks recorded signatures, the pinned account identities, market cutoff and independent closing balances. Four failed attempts are recorded in `fixture.fees` but do not change the position. When there is one position event per slot, the export declares `snapshot.ordering: "distinct-slots"` with `txIndex: null`; it refuses same-slot events instead of inventing a transaction index. Normal indexed exports still require canonical block indices.

A restarted local validator may expose accounts and signature statuses without historical transaction bodies. The private journal from the **original** verifier is the source of finalized per-transaction deltas; the restart is an independent check of closing state, not independent historical backfill. Do not import arbitrary journals, mix runs, or use this script on a public cluster.

A tester needs only the evidence file, not a validator, wallet, or operator keys. If status cannot find the paired open, restore the original evidence export rather than replacing the trade. A complete report identifies both signatures and separates sale proceeds from total P&L. For this fixture the hedge used 1,000,000 raw collateral units and sold for 960,398 raw at six decimals; these figures exclude perp P&L and network fees.

### Review an unsigned devnet hedge buy

**Component test only.** This reviews a pm-AMM YES buy, not a paired position. It cannot reach the wallet, sign, send, close, claim, switch clusters or open a perp. No public market is pre-approved. Don't point it at a diagnostic market based on its name.

The operator keeps a private, independently reviewed catalog JSON with `schema: 1`, `cluster: "devnet"`, the exact devnet `genesis` and `collateralMint` from `src/venues.cjs`, `market`, `authority`, `name`, integer `startTs` and `endTs` (UTC quarter-hour boundaries), `strikeMicro` (positive integer string), `rule` and `feed` from `src/settlement.cjs`, and `termsEvidenceSha256` for the reviewed evidence bundle. The bundle records authority, market, strike, source, equality and outage policy, including independent review of the resolver. A digest field or JSON config alone does not authenticate settlement terms; only use the operator's trusted catalog. Do not copy a live pool's title into a fabricated review.

For an eligible window, set a **maximum of 1 mUSDC** and your own minimum YES, both in six-decimal raw units. The following example permits a 1.000000 mUSDC premium and requires at least 1.500000 YES; it is not a recommended minimum or coverage target.

```bash
umask 077
node scripts/devnet-review.cjs quote .lab/reviewed-devnet-market.json 1000000 1500000 > .lab/devnet-quote.json &&
  node scripts/devnet-review.cjs prepare .lab/reviewed-devnet-market.json .lab/devnet-quote.json > .lab/devnet-review.json
```

Check exit status before reading an output file. Quote lifetime is 30 seconds from the start of the chain read, and reviews stop 30 seconds before the market ends. The prepare step rereads the bank at or above the source slot, checks the clock, owner/mint, canonical destinations, balances, fee and potential ATA rent, then simulates the exact unsigned message with blockhash replacement disabled. It compares all three wallet token deltas with the previewed exact debit and enforceable min-YES floor. It reports freshness bounds, the exact message and hash, separate network fee and maximum ATA rent, and a review hash over the summary (including terms and message hash). Use of legacy format in this adapter matches the pinned SDK and existing receipt coordinator; the coordinator is paired-only and cannot submit the component review.

If the quote is stale, request a new quote; never roll to a different market automatically. If state changed in flight, funding is insufficient or simulation doesn't meet the limit, no review is emitted. A successful simulation is not execution or approval; it does not ensure the program hasn't upgraded or guarantee solvency, liquidity, finalization or settlement. The JSON is not a signed approval credential. A later wallet bridge must authenticate the operator catalog and exact review, revalidate message/lifetime and state, require explicit approval for that message, and reconcile finalized deltas before recording a fill.

### Review an unsigned early sell of the original hedge

Use the **original** reviewed market and the YES amount attributed to the finalized buy. The router is not used for exits. Example raw amounts below are illustrative (six decimals):

```bash
umask 077
node scripts/devnet-review.cjs sell-quote .lab/original-market.json 1950000 900000 > .lab/sell-quote.json &&
  node scripts/devnet-review.cjs sell-prepare .lab/original-market.json .lab/sell-quote.json > .lab/sell-review.json
```

This prepares a single `yesToUsdc` swap, no account creation or closure, with the exact YES debit and net minimum mUSDC credit. It requires existing canonical collateral/YES/NO accounts, rejects inadequate YES, stale or near-cutoff state, and simulates the same serialized message the receipt verifier reconstructs. The review JSON is the exact hash-bound artifact. It is not approval and does not sign, send, or advance the paper position. pm-AMM burns YES and pays net collateral during an open-market swap; settlement is needed for winner claims, not for an early buy or sell. If the pool reaches expiry with no finalized sale, keep the hedge in its own lifecycle state and do not report both legs closed.

### Probe the 15-minute factory without creating a market

`node scripts/probe-devnet-factory.cjs` uses the pinned **public devnet** endpoint, verifies genesis, and simulates initialization with no signatures and no liquidity instructions. It compares the resulting Market account with the Clock from the same simulated bank, and probes the documented minimum-duration refusal. The existing public test wallet is a simulated fee payer/authority only; the script never accesses it, emits transaction bytes, signs, or sends. This is not an approval artifact and does not create an account. Run `node scripts/inventory.cjs` separately for a point-in-time comparison with actual finalized markets.

- `initialize_market(market_id, end_ts, name, initial_price_bps)` accepts an absolute expiry, not a start. It records `start_ts = Clock.unix_timestamp` and requires `end_ts > Clock.unix_timestamp + 300`. The convenience SDK `send.createMarket` computes expiry from client wall time plus a duration; passing 900 does not ensure either exact on-chain duration or UTC alignment.
- Exact quarters have landed historically. A timed attempt can miss: use **decoded finalized state**, not local wall time, simulation or RPC block time, to qualify it. A missed window remains unavailable. Do not retry blindly, add liquidity, list or trade a misaligned market. An on-chain guard could reject an off-boundary attempt at execution, but cannot guarantee a fill or a market every quarter. Pre-initializing an earlier-start pool with a later logical window would change the current on-chain acceptance rule and would need explicit design review, including whether direct venue swaps can bypass the logical opening; it is not an automatic fallback.
- `resolve_market(winning_side)` uses the market authority and expiry, not a price account or proof. For a trusted SOL/USD listing, bind the exact market, authority, start, end, strike, comparator, feed and outage policy before trading. Retain the original authenticated price update, verify its provenance and signed feed/price/confidence/publication fields (including the previous publication time used by the crossing rule), then independently reproduce the decision before authority review. A title, a receipt selecting YES/NO, a digest alone or the parsed Hermes row used by the pure candidate comparator is not proof. If evidence is unavailable, the market remains unresolved; no substitute price or promised refund. Recheck the deployed binary on upgrades before reusing these diagnostics.

### Exercise wallet refusal without using a real wallet

Run `node --test test/wallet-review.test.cjs test/devnet-review.test.cjs`. The latter hands the actual fixture-generated pm-AMM review to a rejecting test wallet. The standalone tests use disposable keys and synthetic packets to isolate the signing checks.

`src/wallet-review.cjs` is an offline sign-only boundary probe. It checks the separately supplied trusted approval hash, devnet identity, fee payer, canonical packet, exact reviewed message and Ed25519 signature. It checks blockhash validity and non-regressing context before and after the wallet prompt. The adapter must supply a new abortable session on every disconnect, reconnection, account change or cluster change and report explicit user rejection distinctly from provider failure. A prompt that outlives its session or review deadline cannot yield an accepted result, and another prompt is refused while the old one is unresolved. A changed blockhash also requires a fresh review.

The probe returns only a verification result; it never exposes a signed packet, persists an intent, or calls send. It is not connected to the dedicated devnet signer, a browser provider, or a public route. The separate approval hash has to come from a trusted approval handler; copying a review's own hash is not user approval. A live adapter would still need authenticated approval and current state/terms validation, tests with an actual supported wallet, explicit devnet acceptance, and the separate durable submission and finalized attribution gates.

### Verify an original finalized devnet hedge component

```sh
node scripts/devnet-receipt.cjs --status <signature>
node scripts/devnet-receipt.cjs <private-unsigned-review.json> <original-approved-digest> <original-recorded-signature>
```

The first command reports the primary devnet RPC observation (processed, confirmed, finalized or unknown; execution success or error). That is not fill attribution. It does not wait on the market resolver, and absence is not proof of failure. The second command verifies exact finalized attribution. Use the approval digest and signature retained independently with the original signed intent. Do not copy the digest out of an untrusted review or use an arbitrary wallet-history transaction as its signature. The command pins the dedicated devnet wallet, rederives the exact market/ATAs and approved buy, sell or claim instructions, validates the Ed25519 signature, and checks finalized history for the same message and signature. It does not need the wallet online and cannot send a transaction. The recognition step remains valid after review expiry because it reconciles history, not a new approval.

A verified receipt shows the actual raw mUSDC debit, YES credit versus the signed minimum, unchanged NO, vault/venue fee credits, network fee and actual ATA rent separately. Expected quote output is not a guaranteed fill; rent is not the hedge premium. Pending/missing/conflicting history, a finalized transaction error, or ambiguous account metadata never credits a fill. On uncertainty, retain the original signature and check it again on a healthy independent devnet history provider; do not submit a replacement. A successful result is **hedge buy only**, not a perp fill, sell, resolution, claim, or paired position. Do not use the historical shape check as evidence that an approved buy landed.

For read-only failover, set `PM_DEVNET_RPC` and optional `PM_DEVNET_RPC_BACKUP` in the protected service environment and run the same command. Use independently operated HTTPS devnet endpoints with retained history. Identical hostnames (even with different paths or keys) are refused; distinct hostnames alone do not prove operator independence. Each endpoint verifies genesis first and reads both history methods for the original signature. Requests are bounded, do not follow redirects, and do not print transport details or URLs. The ordinary single-endpoint mode remains available when no backup is configured.

With both configured, `two-provider-agreement` means both independently supplied complete matching finalized attribution; `single-provider-finalized` means one supplied complete attribution while the other was unavailable or only had non-contradictory incomplete history. These are provider reports, not a local consensus proof. Two incomplete results never combine into proof. A wrong genesis, contradictory finalized slot, outcome or economics, or invalid exact-message evidence fails closed. Keep the original intent unresolved and never rebroadcast from this command. This policy covers component receipts only; it is not quote-source failover or integration with the paired submission coordinator. The secondary endpoint still needs a live check for same-cluster access, history depth, and operational independence.


The same read-only CLI also recognizes independently approved `action: "sell"` and `action: "claim"` artifacts. No exit review generator, wallet bridge or send path is provided by this feature. Both require existing canonical token accounts (no ATA setup), known fee and the same exact-message binding as a buy. A YES sell requires an exact YES debit, unchanged NO, net mUSDC at or above the signed floor, and reconciliation of vault debit with user proceeds and venue fees. The restricted full-account claim requires the reviewed YES and NO balances before execution, zero balances after, and a vault debit exactly equal to the winning units at par. The review binds the prior resolution slot/evidence digest and winning side; a digest or a paid claim is **not** independent verification of SOL/USD settlement evidence. All exit attribution tests are offline fixtures.

### Persist and recover linked position status locally

Use a same-user private evidence export (mode 0600) from the trusted normalizer. This is a local worker/API boundary probe, not a public upload feature. It trusts the existing normalizer to verify finalized history and account isolation; a matching checksum is not chain evidence.

```sh
umask 077
node scripts/position-status.cjs --import .lab/position-db .lab/position-evidence.json
node scripts/position-status.cjs --stored .lab/position-db <genesis> <owner> <position-id>
```

The importer records only projection fields in a separate private SQLite file, with no RPC URLs, wallet keys, signed packets or raw logs. It accepts a bounded, complete history (up to 4,096 entries and 4 MiB), keeps the latest accepted snapshot/history per cluster, wallet and position, and refuses to book the same opening signature twice on one cluster. Exact canonical repeats do not rewrite state; older snapshots are ignored. Incomplete or invalid input does not replace accepted evidence. A valid but conflicting same-or-newer observation pauses the position view persistently and records the last accepted slot, conflict slot and normalized conflict digest. Keep original input artifacts separately and review/pin finalized sources before rebuilding a conflicted local store; a newer import does not automatically clear it.

A status read opens SQLite read-only and prints the finalized snapshot slot/timestamp, not a live balance. Do not treat it as permission to trade. This legacy import does not authenticate wallets or bind normalized receipts to signed intents; never use its database as the source for user-facing HTTP reads. A finalized intent acknowledgment cannot on its own supply per-leg deltas. The hosted backend still needs authenticated reads, transactional intent linkage and evidence ingestion, PostgreSQL and verified backup/restore.


### Intent-linked status HTTP integration

The trusted worker can open `openLinkedPositionStore(statusDir, { intentDirectory })` and record a complete normalized history. For each paired open or close, the normalizer must include `messageHash`, SHA-256 of the serialized message taken from that **finalized transaction**, not copied from the original review. Each leg pair requires its own immutable approval and successful finalized intent receipt. The worker matches genesis, wallet, signature, slot, action, message hash and position scope (dedicated accounts, markets, outcome, cutoff and position ID), then verifies the exact lot change, hedge debit and minimum output. The original reviewer must still inspect the actual instructions, including the price bound, and the trusted indexer must independently validate the chain evidence. An old review without position scope, a standalone hedge buy/sell or a normalized balance change without paired provenance cannot populate this projection.

The worker writes `intent-linked-positions.sqlite`, separate from legacy trusted imports. Reopen it with `openLinkedPositionStore(statusDir, { readOnly: true })`; the reader does not open the receipt database and cannot read signed packets. Mount `positionStatusHttp({ positionStatus: reader.positionStatus, authenticate, genesis })` as the optional quote-service status handler. It exposes `GET /v1/positions/<position-id>`; also pass `listPositions: reader.listPositions` to enable `GET /v1/positions`. The injected authenticator must return a **verified** session's `{ owner }`; the route never trusts a wallet ID from URL, headers or query parameters. Cluster is pinned in service configuration. The route returns 401 without a session, 404 for absent/other-owner positions, 409 for conflicting finalized evidence, and 503 when auth or storage is unavailable. Responses are private and non-cacheable. There is no upload, send, retry or signing route.

The archived-chain integration test uses synthetic sessions; the separate wallet-login integration below uses real Ed25519 signatures from disposable test keys against linked fixture receipts. The deployed backend still needs a production authentication transport and shared session state, TLS, rate limits, PostgreSQL, a trusted indexer and backup/restore. For the archived local fixture, the optional fourth argument to `scripts/export-local-position.cjs` pins the **observed** fixture duration (900 by default). This diagnostic override is loopback-only and does not change the exact aligned-window requirement for public devnet. Run the archived receipt HTTP journey with `HEDGE_LINKED_TEST_FIXTURE=<private-dir-with-intents-and-position-evidence> node --test test/position-status-http.test.cjs`.


### Sign in and recover finalized status locally

Start the read-only adapter with `node scripts/serve-position-status.cjs <linked-status-dir> <genesis>`. The default origin is `http://127.0.0.1:43919` (override its port via `PORT`). It does not open the intent database. It only listens on IPv4 loopback; do not proxy or deploy it. The auth POSTs require the exact configured Origin and Host, JSON with a Content-Length, and no cookie-based auth. Do not copy tokens to URLs, shell history, telemetry or persistent browser storage.

1. `POST /v1/auth/challenge` with `{"owner":"<wallet base58>"}`. Inspect the returned login-only text. It includes the configured origin/genesis, the wallet, an unpredictable nonce and a two-minute expiry.
2. Use the connected wallet's **message-signing** operation on the exact UTF-8 bytes of `message`. This is not a transaction. If the wallet rejects, disconnects, changes address or takes too long, discard the request and begin again when ready.
3. `POST /v1/auth/session` with `{"challenge":"<challenge>","signature":"<standard padded base64 of 64 signature bytes>"}`. A valid challenge can issue only one credential. If the response was lost or the challenge expired, get a fresh challenge; never reuse the old proof.
4. Send `Authorization: Bearer <token>` to `GET /v1/positions`, then open `GET /v1/positions/<id>` with an ID from the list. You do not need to retain an ID between sessions. A 401 means sign in again; an empty list means no finalized linked records for this wallet and cluster (not proof that no trade is pending); 409 on a detail read means finalized evidence conflicts and requires review. None of these responses asks you to place another trade. On success use the original paired signatures and finalized position, not the current wallet balance, to verify whether anything remains open.
5. Log out with `POST /v1/auth/logout` and the bearer header. Clear the token on the client when switching wallets or disconnecting. Sessions expire after 15 minutes, do not slide, and are deliberately discarded on server restart. Reauthentication recovers the persisted position; it neither signs nor submits a trade.

Reproduce the synthetic-key HTTP recovery with `node --test test/wallet-auth.test.cjs test/position-status-http.test.cjs`. With the optional archived-chain fixture, the suite also verifies the original finalized open/close via the independent synthetic-session journey. A hosted implementation needs a vetted wallet protocol/client integration, TLS, abuse limits, and atomic shared nonce consumption/session revocation; keep this loopback adapter separate.

The list defaults to 20 entries and accepts `?limit=1` through `?limit=50`. Results are sorted by ID, not most recent trade. If `nextAfter` is set, pass it as `after` on the next request, optionally with `limit`. Pagination is not a frozen snapshot; refresh from the first page to see newly indexed positions that sort before your current cursor. Each row contains only the ID, last accepted finalized slot, and evidence state (`recorded` or `reconciliation-required`). Open the detail to see whether the position is live, closed, or waiting for settlement. The list does not load complete histories, expose another wallet's positions, or take an owner or cluster parameter.

### Private receipt worker (local only)

Enqueue a complete normalized export from a trusted indexer via
`node scripts/position-worker.cjs enqueue <status-dir> <intent-dir> <private-evidence.json>`.
Run `node scripts/position-worker.cjs drain <status-dir> <intent-dir>` to process up to
64 eligible items. Both the finalized projection and inbox acknowledgment
commit in the same SQLite transaction. When finalized intent proof is missing,
the worker backs off for 30 seconds, then doubles the delay to at most 15 minutes.
Other eligible items can proceed. The eighth missing-proof check stops automatic
retries and frees the active queue slot. The inbox caps pending items at 64;
treat `inbox-full` as backpressure and retain the original export.

Run `node scripts/position-worker.cjs health <status-dir>` for read-only
ready/deferred counts, next retry time, and recent terminal digest/reason
summaries. This opens no intent database and is intentionally not an HTTP route.
After finalized proof becomes available, an operator can run
`node scripts/position-worker.cjs retry-exhausted <status-dir> <intent-dir> <private-evidence.json> <original-digest>`.
It accepts only the exact canonical export for a retained exhausted digest with
matching finalized intent proof. It enqueues at the tail and does not apply the
projection synchronously. A normal enqueue cannot reset a retained terminal
digest, and permanent refusals are not eligible for retry. Keep original exports
outside the inbox: only the latest 64 refusal summaries (in enqueue order) are
retained and their payloads are not stored. If a summary has aged out, review
the original evidence before re-ingestion. A checksum mismatch is a storage
integrity error, not a missing-proof retry; preserve the DB and investigate.

Only the worker opens the read-only intent proof store. The status API still
opens only the projection DB read-only. No public ingestion or always-running
service is provided by these commands.

### Resume trusted indexer delivery (local only)

The worker can consume a private page of normalized exports and persist the
delivery cursor in the same transaction as the queue entries. Initialize a new
status directory with `drain` before using the read-only cursor command:

```bash
node scripts/position-worker.cjs indexer-cursor <status-dir> <trusted-source> <expected-genesis>
node scripts/position-worker.cjs indexer-ingest <status-dir> <intent-dir> <trusted-source> <expected-genesis> <private-page.json>
```

Use a stable operator-configured source ID and independently pinned genesis.
Send owner-only regular files, published by atomic rename and at most 4 MiB,
with format `{version:1, source, genesis, after, rows:[{seq,evidence}]}`.
Start at `after:0`; each page contains 1–16 entries with consecutive sequence
numbers beginning at `after+1`. The sequence is the exporter's delivery
offset, **not** a Solana slot. Every evidence entry is a complete normalized
position export following the finalized input contract above. Enumerate and
validate chain history in the exporter; neither consecutive delivery offsets
nor matching balances prove completeness.

After disconnect, restart, or a lost acknowledgment, read the persisted
cursor and replay the missing range from the trusted source. A page ahead of
the cursor reports `indexer-gap`; a stale or overlapping page reports the
committed cursor so the exporter can re-page. Neither modifies the queue.
Invalid, backpressured, or terminal-refused rows block the whole page; make
space or investigate the exact refusal before retrying. `indexed` means
durably queued (or already present), **not** applied or independently
finalized. Drain the queue and monitor terminal summaries separately;
retain the original pages for recovery. Production RPC/WebSocket backfill,
canonical chain ordering, and multi-host storage are not provided here.

### List relevant pm-AMM accounts (devnet, read-only)

- `node scripts/inventory.cjs --list-sol` — full JSON list of standalone mUSDC markets titled with the word SOL or Solana, including ended and unseeded markets.
- `node scripts/inventory.cjs --list-aligned` — SOL/Solana title candidates with an exact UTC quarter-hour window, including historical markets.
- `node scripts/inventory.cjs --list-open-900` — seeded, currently open SOL/Solana title candidates of exactly 900 seconds, with a separate quarter-alignment flag. A match is not trade authorization.
- `node scripts/inventory.cjs --list-all` — all validated standalone mUSDC accounts of the pinned 443-byte layout, regardless of title or state.

This verifies devnet genesis, program ownership, account layout and market PDA. Output includes finalized slot and bank time, window, authority and lifecycle state. A title is only a discovery heuristic; no candidate is marked reviewed or assumed liquid at the intended size. The list excludes group legs, vaults, other collateral, and unsupported layouts. Maintain a separate operator-reviewed terms catalog; a known address with an unusual title can be investigated from the full list. Run the bulk scan as an operator refresh, not per quote or per user request; for continuous discovery use program-account updates plus periodic finalized full reconciliation after gaps. The optional `PM_DEVNET_RPC` uses protected environment configuration.


### Paired chain reconciliation (private local adapter)

The linked position store's `backfillPaired` integrates trusted normalized position evidence with dual finalized RPC history. It starts from an already recorded linked position, checks every newly listed successful paired message and original signature on both providers, and commits the projection and chain watermark in one SQLite transaction. The indexer delivery offset is separate. This adapter is intentionally restricted to dedicated-wallet successful paired open/close history; unknown or unsuccessful candidates, unsupported transaction formats, or missing proof stop the watermark. The normalized exporter still owns token/perp delta and block-order decoding. It is not a public API, live production indexer, or developer shortcut for single-leg pm-AMM submission.

### Roll quotes across reviewed UTC quarters

The private `devnet-quarter-catalog-v1` document has `schema: "devnet-quarter-catalog-v1"`, the verified devnet `genesis`, and `markets` (0–16 independently reviewed schema-1 market entries as defined above). Publish the catalog and its exact file-byte SHA-256 pin through separate trusted operator configuration. The pin protects the loaded snapshot against substitution; it does not prove that the pool or the settlement feed was reviewed. Maintain one entry per exact 900-second quarter and do not infer rules from public inventory.

```sh
# PM_ROLLING_CATALOG_SHA256 must already be configured from the trusted review.
node scripts/devnet-review.cjs rolling-coverage /path/to/private-catalog.json
node scripts/devnet-review.cjs rolling-quote /path/to/private-catalog.json 1000000 1500000 > quote.json &&
  node scripts/devnet-review.cjs rolling-prepare /path/to/private-catalog.json quote.json > review.json
```

Coverage shows a catalog candidate, not on-chain availability. Only the live quote validates executable program and market state, clock, account identities and output limits; prepare separately verifies funds and simulates the exact unsigned transaction. Replacing the catalog requires a fresh quote; preparing never selects a different market. New quotes switch at the boundary, stop during the previous quarter's last 30 seconds, and return no route for empty or failed coverage. A longer-lived aligned-expiry ladder can overlap, but is a different product rule from exact 900-second pools and is not admitted by this adapter. Keep existing positions and exits tied to their original markets.

### Apply a linked paper close (local worker)

`src/paper-devnet-close-store.cjs` stores a trusted worker's original
position and sell binding in a private SQLite directory. `bind(id, position)`
requires the original wallet, signature, reviewed digest, exact YES amount and
remaining paper lots. `advance` runs the existing exact finalized sell
verification and then calls the worker's synchronous `getPaperSnapshot` to
choose a fresh Phoenix tape and wall clock **after** the RPC read. It writes the
verified receipt and a single full reduce-only simulated paper fill in the same
SQLite update that marks that paper position flat. Call `status(owner,id)` to
recover it locally. If there is no final proof, or the tape is stale/thin,
the paper position is not changed. This adapter does not sign, submit, manage
live orders, or backfill another paper ledger; an orchestrator must treat this
row as the paper position of record. Test with
`node --test test/devnet-receipt.test.cjs`.

### Simulate standalone devnet component provisioning

`node scripts/probe-devnet-factory.cjs --provision-review` simulates only
create + seed for a fixed-NO test pool. The report lists the exact unsigned
message hash, payer, market, vault, token debit, fee and simulated rent. It
requires pre/post balances from the same finalized bank; if the head moves,
rerun the read-only review. It does not expose a signing packet. This pool
must never be added to the SOL hedge catalog. A live provisioning handoff must
refresh the exact message and get explicit approval before signing; this probe
is not standing approval or a live timing measurement.
