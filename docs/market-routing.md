# Continuous availability across SOL expiries

Proposal; does not change current market admission or authorize market creation. Public testing remains paper Phoenix and wallet-signed pm-AMM devnet.

## Recommended product: quarter-hour settlements, not a bespoke 15-minute contract per click

Offer the nearest eligible SOL/USD expiry, plus the next one if it is ready. Settle at UTC quarter hours. A market can be created and seeded before its advertised entry window; disclose the actual on-chain start separately from the app's entry window and the terms' observation time. For a strict 15-minute on-chain lifespan, pre-seeding is incompatible with the stock factory: start is the execution Clock. Keep the existing strict validator until a separate catalog/rule version is reviewed. Do not silently relax the requirement or change an already reviewed market.

Example: pre-create and seed the :15, :30, and :45 settlement markets as a rolling ladder, starting with one strike per expiry. At :14:20 with a 90-second routing buffer, a *new* quote defaults to :30 (15m40s remaining) if ready. Clearly show the shifted expiry and the actual time remaining. An existing :15 quote cannot jump to :30; once it expires the trader must request and approve a new quote. If the trader needs at least 15 minutes of coverage, skip all expiries earlier than entry time + 15 minutes (and allow the user to set a maximum). If no route meets that request, return unavailable, not a later expiry without consent. 90 seconds is a proposed routing policy, not the existing on-chain or unsigned review cutoff.

## Market operator and runtime routing

1. Persist one logical key per cluster / asset / expiry / comparator / strike / rules version. Pin the market PDA; if initialization or seeding has an unknown outcome, reconcile the original signature and account before retrying. Do not seed duplicates.
2. Keep two or three upcoming expiries ready, not 96 funded upfront. Pause on liquidity budget, unsettled inventory, unavailable feed, resolver or operator health issues. Use one reviewed strike per expiry initially; add strikes only after measuring coverage refusals and depth. Vault balance is not executable depth.
3. Catalog states: planned → created → seeded → ready → closing → awaiting resolution → resolved. Admission verifies program, collateral, authority, immutable terms, fresh account and executable depth at user size. Index subscriptions are hints; reconcile after disconnect. A market that is ready for one size need not be quotable at another.
4. Route from the approved, locally cached catalog by expiry with buffer, user's horizon, strike fit, minimum coverage and spend. Timestamp and bind every offer to market, strike, expiry, snapshot and min-out. Require new review if anything changes. Fail closed if there is no eligible market or if terms/evidence are unavailable. No auto-roll for existing positions.
5. For a scheduled paired exit, the selected hedge must still be tradable after the intended exit plus margin. A binary settlement is not liquidation protection. In the current phase show paper perp and devnet hedge outcomes separately.

## Alternatives and next proof

- **Exactly 15 minutes from each click:** a finite quarter-hour ladder cannot provide this. Per-user markets fragment liquidity and still face execution-clock drift. Alternative: a factory that accepts an explicit future start (needed for a predictable on-chain 900-second window), plus a different settlement schedule or much denser expiries for per-click precision.
- **Longer backup expiry:** useful only as an explicit user choice; cost, expected payout and time risk change.
- **Next proof:** simulate an overlapping ladder with no writes, and exercise the handoff around the cutoff, delayed creation, empty successor, bad strike/depth, stale subscription and quote locking across midnight. Separately prove authenticated settlement data and independent resolution before approving a live ladder.

## Devnet acceptance progress (Dec 4, 2026)

Ilhan approved implementing the overlapping expiry ladder for devnet. `node scripts/probe-devnet-factory.cjs --ladder` exercises two create-plus-seed simulations on live devnet with the pinned SDK (10 test mUSDC per pool); it does not persist accounts or admit them to the production quote path. The current exact-window unsigned buy review is intentionally unchanged until a separate reviewed ladder catalog binds the actual start, expiry, strike, evidence and independent resolver. A pure routing prototype now handles explicit minimum/maximum horizon and stops routing a market at the configured buffer; it is not wired into the live API yet.
