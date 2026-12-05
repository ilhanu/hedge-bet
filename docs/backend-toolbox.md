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
create + seed for a fixed-NO test pool. The report lists the payer,
market, vault, token debit, fee and simulated rent, plus the exact unsigned
message bytes, message hash and review digest. It requires pre/post balances
from the same finalized bank; if the head moves, rerun the read-only review.
Keep the short-lived artifact in a private `.lab` directory. The validator
independently rebuilds the one-signer legacy message from the pinned SDK,
checks canonical accounts and enforces the 10 mUSDC seed and 0.03 SOL
simulated total cap. This pool must never be added to the SOL hedge catalog.

This command cannot sign, send, authorize, or hold a blockhash open. The
review's digest is not itself operator approval. A live handoff needs
independent approval of that exact digest, a fresh devnet blockhash/height
check, and sign-only wallet verification. When the review expires, refresh,
re-simulate and review the new bytes rather than reusing the old approval.

### Private devnet swap intents

`src/devnet-swap-intent.cjs` is a local worker adapter, not an operator command or public API. It records an already-signed reviewed buy or sell and exposes a signature-scoped advance method. The caller must pass the independently approved review digest, expected wallet and exact wallet packet; the worker reconstructs the pinned instructions and verifies the signature. Keep the 0700 store private: it holds signed packets. The saved browser wallet currently only performs a signer check; the sign-only handoff and test-pool dispatch are not wired. The independent unsigned provisioning review above is available.

Status calls are read-only unless the trusted caller explicitly enables initial dispatch. Arming is durable and at most one call can send. If a timeout or crash happens around dispatch, preserve the original signature and check history; never infer rejection or send a replacement from missing status. A confirmed observation reports progress but only exact finalized proof books a component fill. Report polling-observed durations separately from market resolution and do not infer swap timing from a funding transaction or fixture.

### Test-only devnet provisioning: sign-only handoff

For the isolated fixed-NO component pool (not for the SOL catalog), generate a fresh unsigned review and store it under a private directory:

    umask 077
    dir=$(mktemp -d .lab/manual-provision.XXXXXX)
    node scripts/probe-devnet-factory.cjs --provision-review > "$dir/review.json"

Show the devnet payer, market and vault, 10 mUSDC debit, simulated SOL fee and rent, expiry, and exact review digest to the operator. The review expires within 60 seconds and may lose its blockhash sooner. Never treat the digest in the file or generic devnet permission as exact approval. Use the separately approved digest for the **same current review**:

    node scripts/sign-devnet-test-provision.cjs "$dir/review.json" '<independently approved SHA-256>' "$dir"

This uses the existing non-exportable saved signer at its private loopback origin. It checks devnet genesis, blockhash and height before and after signing; a changed packet or stale response is never saved. A successful call creates a mode-0600 signed packet (gitignored); keep it private. There is no send in this command and no live signing acceptance yet. Do not retry with a refreshed message under the old approval.

### Test-only devnet provisioning: dispatch and recover the original signature

Once the exact *current* approval and sign-only output exist, the operator
can submit that packet from the same private checkout:

    node scripts/devnet-test-provision-intent.cjs submit "$dir/review.json" '<independently approved SHA-256>' "$dir/provision-<same SHA-256>.packet"

The worker uses the pinned devnet RPC and persists the approved packet in
`.lab/devnet-provision-intents/` before arming one attempt. Do not copy the
packet into another submission tool or clear this store to retry. An expired
packet is never sent. A crash or missing/mismatched RPC acknowledgment after
arming leaves the original signature unresolved, not eligible for replacement.
Use its printed signature (not the review digest):

    node scripts/devnet-test-provision-intent.cjs status '<original transaction signature>'

The status command never sends. Only matching finalized signature status,
exact original transaction bytes, and source/vault plus payer balance
reconciliation make the result `provisioned`. The cost cap describes the
unsigned simulation and the acceptance check, not an on-chain SOL spend guard.
No backup writer, automatic retries, hosted route, or SOL catalog admission.
Do not start a buy from a simulated, confirmed-only or unverified market.

### Standalone test pool: unsigned buy and early-sell reviews

After the provisioning worker reports `finalized` and `provisioned: true`, use the **original provisioning signature** with the same private store. The review commands do not call the submit path. Keep outputs private (for example, in a mode-0700 directory under `.lab`, with `umask 077`).

```sh
node scripts/devnet-test-provision-intent.cjs buy-review PROVISION_SIGNATURE GROSS_MUSDC_RAW MIN_YES_RAW
node scripts/devnet-test-provision-intent.cjs sell-review ORIGINAL_BUY_SIGNATURE MIN_MUSDC_RAW
```

All amounts are raw six-decimal units. Gross buy input is capped at 1 mUSDC; the review shows gross input, simulated wallet debit and the fee portion retained when the wallet is also the creator. Sell reviews use the original finalized buy signature, not a caller-supplied pool or token amount. They derive the original pool and YES fill from that receipt. The current YES balance must equal that fill, NO must be zero, and account reads cannot predate the buy slot. The window must still be open and the live market must match the pinned provision, including its creation time and expiry. The test-only artifact is intentionally rejected by the SOL hedge catalog, generic wallet parser and swap dispatcher. Use the separate test-only signing and receipt path below. Do not feed a simulated provisioning signature or recreate an ambiguous prior submission.

### Standalone test pool: exact sign, submit, and recover

For each buy or sell, independently approve its **fresh exact** review after
checking the devnet payer, original verified pool and vault, token amounts and
minimum output, simulated fees/rent, and expiry. The swap approval has at most
20 seconds of wall-clock lifetime and cannot carry over to another blockhash.
Run each command with the same private checkout and original provision store:

    node scripts/sign-devnet-test-provision.cjs --swap "$dir/swap-review.json" '<independently approved SHA-256>' "$dir"
    node scripts/devnet-test-provision-intent.cjs swap-submit "$dir/swap-review.json" '<independently approved SHA-256>' "$dir/swap-<same SHA-256>.packet"
    node scripts/devnet-test-provision-intent.cjs swap-status '<original swap signature>'

The signer cannot send. The dispatcher is bound to the pinned devnet RPC,
uses a separate database under `.lab/devnet-test-swap-intents/`, and arms the
single attempt before writing to RPC. Keep the printed original signature
even if acknowledgment is missing; use the status command without resending.
Report the observed confirmed and finalized intervals separately. Finalized
attribution checks exact signed bytes, original pool/start/expiry, no
unexpected outcome balance, signed minima, and wallet/vault/DAO conservation.
The creator's retained fee makes gross and net buy input different. A
test-only receipt is not a SOL hedge, a settlement, or a paper close.

### Recover when the submit process did not display a signature

With the original review digest, query the matching private store offline:

    node scripts/devnet-test-provision-intent.cjs recover provision REVIEW_SHA256
    node scripts/devnet-test-provision-intent.cjs recover swap REVIEW_SHA256

`recorded` returns the original signature and the matching `status` or
`swap-status` command name. `attemptArmed` means the worker reserved its
one attempt; it does not prove the RPC received it. This lookup creates
nothing, sends nothing, does not return signed packet bytes, and never
substitutes for finalized status. `not-recorded` exits 1; confirm you are
in the original checkout and using the original digest. Do not treat a
missing local record as proof that a transaction did not land.

### Attended devnet round trip and timing

From a terminal on the host that has the saved devnet wallet:

    cd ~/.openclaw/workspace/hedge-bet
    bash scripts/attend-devnet-test.sh provision

Before simulating or prompting, the wrapper reads the canonical provisioning
journal without changing it. An unresolved original prints its
`provision-watch` command and exits; a verified original prints the buy
review command without provisioning again. To perform just the offline check:

    node scripts/devnet-test-provision-intent.cjs provision-preflight

`no-local-blocker` is local journal state, not evidence that no transaction
landed. The atomic dispatch fence still controls races after the check.

Buy and sell also check the private swap journal before creating a review:

    node scripts/devnet-test-provision-intent.cjs swap-preflight buy PROVISION_SIGNATURE
    node scripts/devnet-test-provision-intent.cjs swap-preflight sell ORIGINAL_BUY_SIGNATURE

The sell check uses the pool from the original verified buy. An unresolved
or already verified swap shows the original signature and `swap-watch`
command instead of asking for approval again. A verified buy also shows the
command for the separate early sell. These checks do not contact RPC or
replace simulation, exact approval, or the writer's atomic fence.

The wrapper displays the actual unsigned simulated review, including the
devnet payer, market, vault, amounts, fees/rent and deadline. Verify those
details and paste the displayed `reviewHash` to approve that one exact
message. A pipe, wrong digest or expired review cannot authorize signing.
The wrapper does not approve on your behalf, refresh a stale message, or
make a second submission attempt.

After the provisioning attempt, the wrapper watches only the original
signature. It prints the buy-review command only after it verifies the
finalized create-and-seed receipt. To resume observation after interruption,
recover the original signature using the review digest as above, then run:

    node scripts/devnet-test-provision-intent.cjs provision-watch ORIGINAL_PROVISION_SIGNATURE

A deadline leaves the result unresolved and is not grounds to submit a
replacement. The canonical private provisioning journal also blocks other
test-pool reviews once an original attempt is armed or observed. If status
is `blocked-by-original-provision`, inspect `blockingSignature` with
`provision-watch` instead of watching the unsent candidate or creating another
journal. Only exact finalized failure releases that blocker; a verified pool
is reused for this round trip. This does not coordinate separate stores or
out-of-band transactions. Use the verified provisioning signature for the buy, then the
verified original buy signature for the separately approved sell:

    bash scripts/attend-devnet-test.sh buy PROVISION_SIGNATURE 1000000 1000000
    bash scripts/attend-devnet-test.sh sell ORIGINAL_BUY_SIGNATURE MIN_MUSDC_RAW

The sell derives the exact YES amount from the recorded finalized buy. Review
the minimum mUSDC proceeds before accepting the sell. Do not retry an unresolved attempt.
After either swap's sole attempt, the wrapper retrieves the saved signature
and observes it. To resume observation:

    node scripts/devnet-test-provision-intent.cjs swap-watch ORIGINAL_SWAP_SIGNATURE

This polls every 1.5 s for up to 45 seconds (plus an in-flight status read);
it cannot send. The persisted timings are elapsed from arming to the
first **observed** acknowledgment, confirmed-or-better commitment,
finalized commitment and verified receipt. If finalized is the first
observation, it is only an upper bound on confirmation time. If the single
RPC reports finalized but has not indexed the transaction body yet, the
watcher keeps polling the original signature until exact receipt proof or
the deadline. Conflicting evidence still stops the handoff. A watch
deadline says nothing about whether the swap landed. Resume this watcher
or use `swap-status` for the same signature, never submit a replacement
based on visibility alone. This is a standalone component test.

## PostgreSQL projection and inbox qualification

From the repository root with Docker and the private original linked-validator fixture:

```bash
bash scripts/test-postgres-projection.sh <private-linked-validator-fixture-directory>
```

The runner uses a disposable PostgreSQL 16 database with a loopback-only random port and distinct test roles. Apply `db/001-linked-position-projection.sql` once as the migration owner in a fresh database. Use separate application logins in a hosted environment: both need schema usage and table select; only the private worker needs insert/update. Set connection and statement deadlines in the pool configuration. The async adapter accepts an existing pool and never handles wallet keys or creates the schema. Its reader does not open the intent database. The writer still verifies finalized signed-intent proofs through the private SQLite reference. Apply `db/002-position-inbox.sql` after the projection migration to enable the private inbox. Grant the worker (not the API login) SELECT, INSERT, UPDATE and DELETE on the inbox and USAGE on its identity sequence. `enqueue` admits up to 64 active items; `drainOne` claims one eligible row, uses the original intent proof, and commits the projection and acknowledgment together. Missing proof backs off durably and becomes a terminal record on attempt eight; terminal rows retain a digest and reason, not the evidence body. The private `queueHealth(nowMs)` method reports ready, deferred and terminal counts, the earliest retry date and up to ten recent refusal digests without returning evidence. The inbox retains the 64 newest terminal summaries by enqueue order after each terminal transition. `retryExhausted(sha, input)` requires the original normalized evidence and matching finalized intent proofs; it requeues at the tail if there is room. It cannot retry a conflict or restore a pruned digest. Apply `db/003-position-indexer-cursors.sql` after the inbox migration and grant only the private worker SELECT, INSERT and UPDATE on the cursor table. `indexerCursor({ source, genesis })` and `ingestIndexerPage(binding, page)` use the trusted version-1 page format above. A page is limited to 16 consecutive rows and 4 MiB of normalized evidence. Admissions share the inbox capacity lock; a gap, stale page, terminal blocker, full queue, or cursor write failure never commits a partial page. A duplicate already queued counts as delivered. The resulting cursor describes delivery into the inbox, not finality or even a projected fill; `drainOne` still binds original finalized intent proofs. Apply `db/004-paired-chain-cursors.sql` and grant SELECT, INSERT and UPDATE only to the private worker. `backfillPaired({ genesis, owner, id, primary, secondary, throughSlot, evidence })` is a private adapter method, not a CLI or API route. It needs an existing healthy linked position, a dedicated wallet, two independent finalized-history providers, trusted normalized position evidence, and the original signed-intent proof store. Both RPCs must agree from the saved anchor, and each new paired receipt must match the exact signed message. Network verification happens outside the write transaction; the worker locks the position, rechecks the checkpoint and commits the projection and chain watermark together. A stale concurrent result must be recomputed. The API reader cannot read either cursor. Existing local state is not migrated. Do not dual-write or replace the active SQLite worker with this slice alone.

### Private PostgreSQL worker CLI

After applying the migrations to a separate test database, configure
`PGHOST`, `PGPORT`, `PGUSER`, and `PGDATABASE` explicitly. Use a scoped
worker login and protected libpq-style password file or injected secret, not
command arguments. For a remote database use a verified TLS configuration.
The `paired-watermark` inspection needs the private worker database role but
not an intent directory. It reports the anchor signature, verified-through
slot and whether the accepted projection is ahead, or distinguishes a missing
position, an uninitialized watermark and a quarantined projection. It performs
no writes or chain calls. The private `inbox-item <sha>` check likewise needs
no intent directory. It reports only ready/deferred/terminal metadata for that
exact evidence digest, or `not-in-inbox`. Neither command returns evidence
bodies or signed packets. The remaining queue-processing commands use the
original intent directory.

For aggregate monitoring, apply `db/005-position-inbox-admission-time.sql` as
the migration owner, then run `node scripts/postgres-position-worker.cjs health-signal`
under the private worker database login. No proof directory is required. Exit 0
means no queue threshold crossed; exit 3 reports one or more signals:
`queue-full` (64 active items, including deferred retries),
`ready-receipt-overdue` (eligible for at least five minutes), or
`ready-age-unknown` (e.g. a legacy admission with no recorded time). Exit 1
with `{"state":"queue-status-unavailable"}` on stderr and no stdout means the
inspection failed. Keep the queue state unknown until a fresh check succeeds;
do not clear an alert or substitute zero counts because PostgreSQL is unavailable.
Exit 2 means invalid invocation or incomplete database configuration, not a
queue sample. The age starts at the later of admission and the saved retry deadline,
so planned backoff alone
is not an overdue receipt. Older admissions keep an unknown timestamp; imports
without source admission times should explicitly insert NULL. Output is limited
to aggregate counts and timing, with no digests, wallet identifiers or evidence.
This is a queue diagnostic, not a worker heartbeat or restart instruction.

A private monitor can consume this command's bounded child-process results
with `createQueueHealthMonitor().observe(pollId, result)` from
`src/queue-health-monitor.cjs`. Use one monitor per queue and allocate
strictly increasing poll IDs at dispatch. Failed, timed-out, or inconsistent
samples report unavailable and retain the last verified open signals.
Stale completions cannot clear or reopen an alert. Only a newer valid
sample replaces the signals. For restart recovery, opt in with
`createQueueHealthMonitor({ stateDirectory })` using an existing owner-only
directory (mode 0700), one directory per queue and one live monitor writer
per directory. The private file contains only a version and the open signal
names. Restart restores those names but reports unavailable until a fresh
sample succeeds; poll IDs are local to the new instance. A corrupt or unsafe
record refuses startup, and a write failure reports unavailable and requires
reopening the record. Don't substitute a healthy sample for either failure.
Without a directory the monitor is in-memory only. This helper does not
install or activate an alert service.

For an operator-run check, provision a separate owner-only state directory
per database queue and run `node scripts/postgres-queue-monitor.cjs <state-dir>`
with that queue's worker database credentials. This Linux command uses
`flock` to refuse overlapping checks and runs exactly one health sample
with a 12-second child timeout. It prints only `state` and `openSignals`:
exit 0 means a fresh sample is within threshold, exit 3 means fresh alerts,
and exit 1 can mean the sample is unavailable with previously verified
alerts retained. If the state directory, lock, or alert file can't be
used, exit 1 instead emits only `queue-monitor-unavailable` on stderr; no
alert conclusion can be drawn. Exit 2 means invalid invocation. Do not mix
this command and another monitor writer in the same directory, or reuse
one directory for multiple queues. No service is installed or started.
After a bounded drain, rerun the signal in a fresh process. Clearing an overdue
signal does not clear unrelated unknown-age work. Exit 0 means no threshold
is crossed, not that the queue is empty: deferred work remains visible and
its original deadline still applies. Use the private exact-digest lookup and
wallet-scoped finalized status to reconcile an individual receipt.

The worker opens the existing private intent directory read-only; it does not
create migrations, read a signing wallet, or submit chain transactions.

```bash
node scripts/postgres-position-worker.cjs paired-watermark <genesis> <owner> <position-id>
node scripts/postgres-position-worker.cjs inbox-item <sha>
node scripts/postgres-position-worker.cjs health <private-intent-dir>
node scripts/postgres-position-worker.cjs indexer-cursor <private-intent-dir> <trusted-source> <genesis>
node scripts/postgres-position-worker.cjs indexer-ingest <private-intent-dir> <trusted-source> <genesis> <private-page.json>
node scripts/postgres-position-worker.cjs drain <private-intent-dir>
```

`enqueue <private-evidence.json>` and `retry-exhausted <sha> <private-evidence.json>`
also follow the intent-directory argument. Files must be private, owned by the
worker's OS user, no larger than 4 MiB, and not symlinks. The drain performs
up to 64 attempts and emits one JSON line per result. Deferred items use the
persisted retry schedule. Terminal/refused results set a nonzero exit status;
a worker error may occur after earlier items committed. After interruption,
inspect health and the durable delivery cursor before replaying a page or
running another drain. This is a private rehearsal launcher, not a deployed
service or a cutover from SQLite.

### PostgreSQL cutover and rollback preconditions

The integration suite rehearses a frozen SQLite source and disposable
PostgreSQL target. There is no production import or worker switch command.
Do not start a hosted worker as part of the rehearsal.

- **Before staging:** Quiesce every SQLite position, inbox, and cursor writer
  and stop indexer intake at the last committed delivery offset. Take a
  consistent database backup, including any committed WAL state, and
  separately verify that the original intent proof store is readable.
  Record projection digests, finalized chain watermarks, exporter offsets,
  and pending receipt digests and retry deadlines. A file hash alone does
  not quiesce writers.
- **Before enabling processing:** Stage into an empty, migrated target.
  Compare all four stores with the frozen source, including retry state.
  A projection ahead of its verified chain watermark is not caught up.
  Reconcile it from the imported anchor using two independent finalized
  RPC histories and exact signed receipts. Do not copy the projected slot
  into the chain watermark. Check wallet-scoped status under the API role,
  resume indexer delivery from the stored offset, and verify PostgreSQL
  backup and restore before exposing the new worker.
- **Rollback:** Preserve the frozen SQLite backup and keep both writers off
  until one is selected. Before any new state commits to PostgreSQL, resume
  SQLite at its saved offsets if staging fails. After PostgreSQL commits
  new progress, the old SQLite snapshot is stale: stop intake and writes,
  preserve the PostgreSQL evidence, and reconcile from known offsets before
  switching back. The disposable rehearsal compares the accepted projection,
  independent chain watermark, complete inbox (including retries), exporter
  offsets, and queue identity sequence against the staging baseline. An
  exporter can advance its offset on a duplicate delivery without a new fill,
  and a receipt retry can change queue state without advancing either cursor.
  Either change blocks a direct rewind. Compare with all writers stopped:
  equality only means no difference was observed, not that no work ever
  committed. Sequence values can also change after an aborted allocation;
  treat sequence drift conservatively as a reason to investigate, not proof
  of a committed fill. If activation or commit history is uncertain, reconcile
  rather than restarting from the frozen source. Never run both writers or
  replace a trade based on queue state alone.

### PostgreSQL logical backup restore rehearsal

The disposable PostgreSQL test runner now takes a custom-format logical dump
of the `hedge_bet` schema after finalized chain catch-up, then restores it
into an empty database from `template0` using `pg_restore --single-transaction
--exit-on-error`. The dump is private test data. This verifies logical restore
under PostgreSQL 16, not a hosted backup policy or point-in-time recovery.

The rehearsal compares all four stores and the inbox identity sequence, then
reopens the worker and reader separately. It checks read-only grants, replays a
queued receipt without changing the existing position, resumes deferred work
at its saved deadline, and accepts a new delivery from the saved exporter
offset without advancing the independent chain watermark.

For disaster recovery to a different PostgreSQL cluster, provision the expected
roles and ownership before restoring and recheck all grants afterward. A
database dump does not include cluster roles or the separate original intent
proof store. Back up, retain, and restore that private store separately; a
status read can succeed without it, but a worker must not be enabled without
matching proofs. Keep application writers off until restored state and
authority checks pass.

Before enabling processing after restore, run this private read-only check
for each migrated paired position that must be recovered:

```bash
node scripts/postgres-position-worker.cjs verify-restored-proofs <private-intent-dir> <genesis> <owner> <position-id>
```

It requires a healthy projection and a caught-up finalized watermark,
checks that the watermark names the latest paired receipt, and verifies the
original finalized signed-intent proof for each paired fill in that position.
A missing proof store prevents worker startup; a readable but incomplete
store fails this check even when the status reader still works. Run it
under the worker login while writers are quiesced. This does not drain the
queue, check every pending receipt or prove RPC or writer availability.

The disposable rehearsal also binds a private record outside either database
to the cutover attempt and captured staging digest. Persist the
`postgres-starting` record before trying to start a target writer, and record
`postgres-active` only after independently verifying activation. Preserve the
whole record directory; do not remove or recreate markers to recover from an
interruption. Missing, invalid, partial, mismatched or started records all
require reconciliation even if the stores match. A matching staged record
only allows review of the offline preconditions with both writers stopped.
This record does not fence writers, prove that nobody operated outside the
procedure, or authorize a rollback.

If exclusive marker creation loses a race, stop that activation attempt
and inspect the original record. Do not retry by replacing the marker or
moving to a new directory. A process killed after exclusive creation may
leave an empty marker; treat it as unknown activation, not as permission
to resume SQLite. The one-winner property applies only to the same private
directory and does not replace stopping or independently checking writers.

The offline restore rehearsal combines a matching staged record with the
original paired proofs and the captured digest of all four stores plus the
inbox sequence. It checks the digest before and after the proof read, then
rereads the marker. Changed or unavailable evidence, missing proofs, or an
activation marker observed during the read all require reconciliation. These
are observations, not a lock or proof that the writers stayed stopped. Do
not use the rehearsal result to activate a writer or resume SQLite.

### Isolated PostgreSQL API and worker rehearsal

Apply the migrations with a separate migration owner. Give the API and worker
different non-owner logins and credentials. Use the reader grants in
`scripts/test-postgres-projection.sh` for the API, and the worker grants for
the receipt process. The API does not need the private signed-intent store
and must not receive the worker credential or mount that store.

With explicit `PGHOST`, `PGPORT`, `PGDATABASE`, and the reader's `PGUSER`
and protected credential configured, run:

```bash
node scripts/serve-postgres-position-status.cjs <genesis>
```

This is a loopback-only rehearsal entry point (`PORT` defaults to 43919).
It requires a successful projection read before announcing readiness, makes
database transactions read-only by default, and uses the existing wallet
authentication. The API pool allows two connections per process, waits at
most one second for a connection, and applies a 2.5-second statement timeout.
Saturation returns a generic HTTP 503 rather than leaking SQL or credentials.
The private worker CLI uses a separate pool of one. Size database and role
caps for the total number of processes, not for each pool in isolation. Keep
source SQLite active; this command neither migrates nor activates a worker.

If the API loses PostgreSQL connectivity, authenticated status reads return
a generic 503 until the database is reachable; this does not invalidate
the in-memory session. A worker disconnect returns an error, not an
acknowledgment. Once connectivity is restored, inspect the queue and
resume the existing drain. Do not manually replay a receipt or assume a
lost commit response proves rollback. The disposable rehearsal dropped
the worker connection before commit and verified the original queue item
survived without a visible position change.

For a cold restart, check the explicitly selected database and role before
retrying. The API checks every projection column its status and discovery
routes need before it binds; a partial migration is not ready. An API startup
failure is intentionally generic. Verify credentials and migration/grant
state privately with the database operator; do not make the API an owner or
run migrations from either launcher. Restart the API with the reader login
and verify an authenticated scoped read. A full API process restart requires
wallet login again, unlike reconnection in a running process.

Keep one selected worker. After restoring its own login, verify the expected
intent-proof directory and inspect the existing queue with `health`. Resume
`drain` against that same database and inspect the resulting status and
original receipts. Do not initialize a replacement queue or enqueue a new
receipt just because the prior process exited. SQLite remains the active
worker outside this rehearsal.

Before opening the proof journal or resuming a drain, check PostgreSQL
using the **worker** login and the same explicit database settings:

```bash
node scripts/postgres-position-worker.cjs preflight
```

This catalog-only command checks the four worker tables and required
columns, schema usage, the documented table-level grants, and USAGE on the
inbox identity sequence. It refuses read-only sessions and standby targets.
It reads no receipt data, opens no intent journal, and leaves the queue
and its identity sequence unchanged. A failure identifies the missing
requirement by name, or returns a sanitized connection error. A pass is
only a database preflight: verify the separate original intent proof store,
migration integrity and worker selection before any drain or cutover.

For a restored database with a known paired position, run both checks in
order with the same worker connection settings:

```bash
node scripts/postgres-position-worker.cjs preflight-restored-position <private-intent-dir> <genesis> <owner> <position-id>
```

This first inspects worker schema and grants, then opens the original
intent store read-only and verifies that position's finalized checkpoint
and paired proofs. A failed database check stops before the store is
opened. A pass is scoped to the supplied position; it is not global
readiness, does not touch the inbox, and does not authorize cutover,
rollback, or starting a second writer.

On a quiesced restored target and frozen original proof archive, run the
bounded position inventory with the same worker login:

```bash
node scripts/postgres-position-worker.cjs preflight-restored-coverage <private-intent-dir>
```

This checks all restored position rows from one read-only PostgreSQL
snapshot and prints only counts and refusal reasons. A missing proof or
non-current watermark fails the command even when every other position
passes. Empty inventories and inventories above 32 positions return
nonzero rather than implying full coverage. This check does not compare
the inventory to the frozen source, validate pending inbox proofs or
recheck live RPC history; those remain separate cutover gates.

Audit the active inbox separately on the same quiesced target and frozen
proof archive:

```bash
node scripts/postgres-position-worker.cjs preflight-restored-inbox <private-intent-dir>
```

This checks each pending receipt's stored digest, canonical evidence and
original finalized signed-intent linkage without draining or extending
any retry. It returns aggregate pending and verified counts for ready
and deferred receipts, plus refusal-reason counts. A deferred receipt
can have valid proof; a missing or mismatched proof makes either group
fail. An empty active inbox reports zero counts, excluding terminal
summaries. The audit refuses more than 64 active receipts or more than
16 MiB of evidence rather than reporting partial results. A pass does
not prove current RPC finality, projection compatibility, or source parity.

For combined coverage on a quiesced restored target and frozen proof archive,
use the same restricted worker login:

```bash
node scripts/postgres-position-worker.cjs preflight-restored-all <private-intent-dir>
```

This runs both inventories in a single repeatable-read, read-only snapshot.
It prints aggregate results for each and exits nonzero unless both pass.
It cannot see writes committed after its snapshot begins and is not a
worker fence, source parity check, or authorization to activate PostgreSQL.

Compare the restored position keys `(genesis, owner, id)` and active
receipt digests against the frozen SQLite source independently of proof
coverage, with both writers stopped. Counts alone are not parity. In the
disposable rehearsal, a missing position or a missing receipt still let
the proof audit pass for the rows that remained. A matching inventory is
only one check: still reconcile row contents, retry metadata, finalized
watermarks, exporter offsets and target queue sequence before proceeding.
Compare retry deadlines even when a deferred receipt still has valid proof.
A duplicate-only exporter delivery can advance its offset without changing
receipt or position identities; verify each exporter's exact progress
separately from receipt proof and Solana finality. Compare each scope's
finalized anchor signature, anchor slot, and scanned-through slot with the
frozen source. In the disposable rehearsal, changing only the scanned-through
slot or substituting an earlier signature from the same position each failed
the comparison with exporter progress and inbox retry state unchanged.

For the first post-restore processing check, keep other writers stopped
and use the same worker login, target database and intent-proof directory
as the preflight:

```bash
node scripts/postgres-position-worker.cjs drain-one <private-intent-dir>
```

This attempts at most one eligible receipt and returns its evidence digest
when it handles a row. A deferred result is not an acknowledgment; an
`idle` result means the call could not claim an eligible row, not that no
pending work exists. Compare the result with the restored queue and
wallet-scoped position status before using the bounded multi-item `drain`.
If the first drain is interrupted before reporting a result, confirm that
the original worker and its database transaction have exited. Inspect the
exact evidence digest with `inbox-item` and check the wallet-scoped position.
If the receipt is still ready, retry `drain-one` with the original worker
login and proof store. Leave deferred items on their saved schedule and review
terminal ones. If the digest is absent, verify the original finalized
signatures and accepted position through the scoped status view and reconcile
with the delivery checkpoint. In the archived close rehearsal the committed
drain removed the inbox item without changing the already-verified position.
Absence alone is not proof of acknowledgment: an item may never have been
admitted, or its terminal marker may have been pruned. If proof is incomplete,
stop and reconcile rather than re-enqueue on a guess. Neither a connection-cap
refusal nor an `idle` from another process proves acknowledgment.
Do not use the single-item check to replace an original receipt, select a
different writer, or authorize a cutover.

### PostgreSQL cutover acceptance checklist

**Current verdict: disposable rehearsal passed; hosted cutover is not ready.**
SQLite remains selected. Use the following gates in order; record evidence
privately for the same source, target and cutover attempt. A later pass does
not override an earlier missing or failed gate.

| Gate | Disposable evidence | Required on the actual target |
| --- | --- | --- |
| Single writer and frozen source | Four-store staging rolls back on source drift, target writes, or import failure. The external activation marker serializes competing marker writes, not workers. | Identify every receipt/offset writer and exporter, quiesce them, and verify they cannot restart or write during handoff. Capture a consistent SQLite backup with committed WAL state. Record how the standby worker is fenced and how to prove only one writer is enabled. |
| Target identity and readiness | Separate worker and API roles, explicit connection settings, bounded pools, schema/grant refusals and disconnect recovery tested on loopback. | Pin the database identity and verify credentials, migration versions, grants, authenticated transport and connection budget on the actual hosted instance. Do not copy test credentials or grant owner privileges to a launcher. |
| State and proof completeness | Projection, chain watermarks, inbox/retry state and exporter offsets match the frozen fixture. A scoped preflight verifies a known position's original signed proofs. | Inventory every migrated scope and pending receipt. Verify original proof coverage and classify missing or deferred items; one verified position is not global readiness. Catch up from the imported anchor using two independent live RPC histories. Do not advance on missing or conflicting evidence. |
| Recoverability | Disposable logical dump/restore, interrupted and ambiguous drains, and scoped status recovery tested. | Restore an actual target backup and the separate original proof archive into an isolated recovery target before enabling writes. Verify accepted positions, watermarks, inbox, offsets and grants. Define and measure recovery time and tolerated data loss. |
| Activation and monitoring | Contended and interrupted activation records fail closed. Queue monitor distinguishes unavailable from healthy across restarts. | Approve the operator window separately. Verify queue signal delivery and ownership, retain activation evidence outside the database, and confirm the selected worker independently before resuming the exporter at its saved offset. Verify authenticated status and trace the first original receipt without replaying it on an ambiguous response. |

For a PostgreSQL writer handoff, keep the replacement login disabled until
the old writer is fenced. Disabling the old login only blocks new sessions:
an existing connection can still write. Stop the old launcher and its
connection pool, disable its dedicated database login, then have the
database operator terminate only the verified old worker sessions. Confirm
their absence at the primary and reconcile the four stores and queue
sequence before enabling the replacement. Treat any unexpected committed
progress or an unverifiable session inventory as a stop condition. This
procedure does not fence shared credentials, poolers authenticating as a
different database role, prepared transactions, or the SQLite source;
verify those separately on the actual deployment.

Before activation, a staged record and matching snapshots allow an offline
review only. Any missing or ambiguous activation evidence, or any progress
on PostgreSQL (including a retry or offset change), blocks a direct rewind to
the frozen SQLite snapshot. Reconcile with both writers stopped instead.
The live pm-AMM round trip and live quote performance are separate release
gates; neither the PostgreSQL rehearsal nor the loopback benchmark closes
them.
