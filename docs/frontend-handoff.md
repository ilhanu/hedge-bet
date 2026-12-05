# Hedge Bet frontend handoff

## What is ready to build against

The local backend can preview a SOL perp plus a pm-AMM hedge, reconcile finalized receipts, and recover wallet-scoped position status after a restart. Private integration fixtures are not part of the checkout; use safe fixtures for frontend development. Never include `.lab`, wallet profiles, keys, RPC secrets, or signed packets in shared source. Start with [local setup](backend-toolbox.md), [backend acceptance gates](backend-plan.md), and [execution checkpoints](workbatches.md).

Keep three environments distinct:

- **Local fixture:** deterministic wallet/market/receipt scenarios. Atomic paired open and close, including rollback, are verified on the isolated validator. Use fixtures to build and test UX even when no public market qualifies.
- **Public devnet:** Phoenix perp is **paper only**; pm-AMM uses **devnet mUSDC**. Report each leg independently. Live pm-AMM buy/early sell on reviewed SOL terms, confirmation timing, and settlement/claim are not verified end to end. A standalone test-pool swap does not prove a linked SOL hedge.
- **Future live paired mode:** enable only when both legs can execute in one wallet-approved transaction on the same cluster, with full perp lots and bounded hedge output or neither leg fills. Never quietly split a paired trade into two orders. Keep this mode disabled until verified.

## User journey

### 1. Discover a market and select exposure

- Let the user browse before connecting. Show only reviewed markets as eligible; show a useful empty state such as “No eligible SOL hedge right now.” Do not choose a pool by title or vault balance.
- Show side, selected expiry, time remaining, trading cutoff, strike and outcome rule, price source/observation time, and whether the pool can fill the intended size. For the reviewed below-strike rule, YES is strictly below and NO includes equality. Distinguish the quote expiration, last entry time, trading cutoff, and observation/resolution time.
- Default to the nearest **eligible** expiry. A quarter-hour boundary is not a guaranteed 15 minutes of coverage from the click. Tell the user when a new quote defaults to a later expiry; never move an existing quote or position to another pool. Offer a new quote explicitly if the old one expires.
- In the order ticket, connect direction, size, maximum hedge premium, coverage target, and intended exit time. Use executable depth. Do not silently resize the trade or lower coverage to make a quote pass.

### 2. Preview and review before opening

- Use one ticket and one review screen, with a breakdown by leg. Show expected perp fill and size, hedge outcome and token quantity, expected and minimum outputs, price impact/slippage, premium and maximum spend, network fees and account rent separately, and total amount needed in each token. If the wallet is also the pool creator, gross input and net debit may differ.
- Explain the hedge in dollars/tokens and scenarios, not only a percentage: downside if the specified event occurs, downside if it does not, and what happens if the perp is liquidated **before** settlement. A binary payout is conditional; it is not liquidation protection or a guaranteed exit.
- Pin the review to wallet, cluster, market, terms version, size, limits and quote expiry. A changed wallet, expired quote, changed transaction or higher cost requires a new review. Disable the signing action for unreviewed/stale data, insufficient depth or funds, mismatched network, or a request that cannot meet the coverage floor. Say why and give one safe next action.
- Connect and sign in only when needed. Label a sign-in message separately from a transaction approval; neither the frontend nor backend should hold trader private keys. Show “Paper perp + devnet hedge” during the mixed-mode test; never show paper dollars plus on-chain mUSDC as a single realized P&L.

### 3. Track the original transaction and recover

- After confirmation in the wallet, show progress from the same durable intent: awaiting wallet → signed/submitted → confirmed → finalized and verified. Include explicit rejected, failed, expired-before-send, and **submission unknown** states. If finalized status arrives before receipt evidence, use “Finalized, verifying fill” rather than “Filled.”
- Persist an idempotency key before the first send and return the original signature when known. A timeout, browser close, disconnect, or RPC disagreement is not a failure or permission to create another trade. “Check status” on the original intent is the recovery action, not “Try again.” Restore pending and finalized activity after wallet re-login without requiring the user to remember a signature.
- Use confirmation/finality timestamps from the backend, link to the correct cluster’s explorer, and distinguish observed fill amounts from previews. Never infer a fill from a wallet balance change alone.

### 4. Monitor, exit, and claim

- **Positions:** show live exposure (remaining perp lots and outcome tokens), evidence timestamp, original market, conditional payout, and any reconciliation warning. Contrast paper results with actual hedge token flows and fees. A liquidation or external trade can change one leg; surface the remaining exposure instead of marking the whole position closed.
- **Early close:** while the original pool is open and liquid, preview a reduce-only perp exit and hedge sale to that same pool. Selling an open-market position does **not** wait for settlement. In devnet mixed mode, show the finalized pm-AMM sell and subsequent Phoenix paper close as separate steps; do not mark the paper leg closed while proof or a fresh book is missing. In future paired mode, require the atomic close. If both cannot close, explain why. Any emergency perp-only exit is a separate, explicit action with a warning that the hedge is left behind.
- **At cutoff:** disable the hedge sale, not the position view. Show “Awaiting resolution”; the perp does not expire with the hedge. After resolution distinguish “Claimable,” “No payout,” and “Claimed.” Show actual payout only after finalized proof. A claim can consume the whole supplied outcome-token account; preview the exact affected balances and block or explain any shared-account ambiguity. Do not offer automatic rolls, guaranteed refunds, or automatic settlement unless a verified backend policy supports them.
- **Activity:** a chronological, wallet-scoped record of quote/action attempts and finalized evidence, with original explorer links, fees, token amounts, and recovery guidance. Include independent venue/cluster labels and last-verified timestamps; do not treat unavailable status as an empty portfolio.

## Fixture build (Dec 5, 2026)

`app/` is a Vite + React app on the design system, served with the browser intent API by `node scripts/serve-fixture-app.cjs` on 127.0.0.1 after `npm install && npm run build` in `app/`. It covers steps 1–4 above against the deterministic fixture venue, with a test key that the browser generates. Browser journeys live in `app/e2e/journey.e2e.cjs`. Routes:

- `GET /v1/markets`
- `POST /v1/quotes`
- `POST /v1/intents`
- `GET /v1/intents`, `/v1/intents/pending`, `/v1/intents/by-client/:clientIntentId` and `/v1/intents/:id`
- `POST /v1/intents/:id/signed` and `/v1/intents/:id/reject`
- `GET /v1/positions` and `/v1/positions/:id`
- `POST /v1/positions/:id/exit-quote` and `/v1/positions/:id/close-paper-perp`
- `/v1/auth/*` as before
- `/fixture/control`, fixture builds only

The devnet build swaps the fixture venue for the reviewed pm-AMM market and a Wallet Standard wallet. The contract stays the same.

## Wiring: existing adapters vs. the browser API still to build

| Surface | Available locally | Frontend integration to build |
|---|---|---|
| Markets and quotes | Reviewed catalog/routing logic and read-only loopback `GET /quote` for one configured preview; returns `executable:false`. | Versioned market discovery and size-specific quote API. Return terms, market identity, source times, quote ID/expiry, costs, bounds, and structured refusal reasons. Start with bounded polling; add streaming with resnapshot on gaps only if needed. |
| Wallet and positions | Loopback `POST /v1/auth/challenge`, `/v1/auth/session`, `/v1/auth/logout`; authenticated `GET /v1/positions` and `GET /v1/positions/:id`, scoped by wallet and cluster. | Same-origin dev shell/proxy that respects the adapter’s origin checks, then a hardened hosted session boundary (HTTPS, wallet/domain/cluster binding, expiry, logout/account switching, body and rate limits). Add pending-intent discovery; current position reads are a finalized projection, not a complete pending activity feed. |
| Open, sell, claim | Exact unsigned review, wallet signing/dispatch tooling and receipt verification are CLI/library slices; coverage differs by action. Test-pool tooling is isolated from SOL catalog/position execution. | Wallet-facing intent API: create/resume intent, return simulated unsigned transaction for review, accept exact signed bytes, track original signature and serve status. Bind every action to wallet, mode, cluster, market and reviewed bytes. Complete sell, claim and linked paper lifecycle wiring before enabling those buttons. Do not proxy the operator CLI as a public write endpoint. |
| Durability and operations | SQLite is the active worker path; PostgreSQL status/inbox/cutover passed disposable rehearsals. Dual-RPC verification has fixture coverage. | Host a non-custodial API and private worker, with operator-only market/settlement/queue controls. Qualify hosted PostgreSQL cutover and live RPC failover separately; the browser never talks to the DB, holds provider secrets, or decides finality. |

Suggested implementation order: fixture-backed trade ticket and position screens → connect local auth/status and cached quote → durable browser intent flow with a mock wallet and lost-response tests → real devnet buy/early sell and linked paper close → expiry/resolution/claim → hosted acceptance and only then any live paired rollout. Treat endpoint names beyond the existing adapters as a proposed contract, not implemented routes.

## Frontend acceptance checklist

- A first-time tester can explain which leg is simulated, what the hedge costs, what event pays, when trading closes, and why early liquidation is still possible.
- At rollover, stale feed, low depth, insufficient funds, rejected signature and wrong wallet/cluster, the app provides a concrete next action without enabling an unsafe trade.
- Double-click, concurrent tabs, lost acknowledgment, page reload, session expiry, and RPC disagreement recover the original action without a duplicate send or cross-wallet data exposure.
- The test covers open, full early exit, one-leg failure, partial liquidation, cutoff, delayed resolution, losing outcome, and claim with actual versus projected balances. The UI never shows “Closed” while either leg still has exposure.
- Devnet acceptance records exact buy/sell signatures, confirmation and finality separately, finalized mUSDC/YES deltas, and a once-only linked paper close for the reviewed SOL journey. A new developer can reproduce the local build from the released source and a safe fixture without operator keys.
