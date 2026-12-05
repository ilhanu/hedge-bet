# Real-time data: what the app shows live and where it comes from

Status: Dec 5. The browser app runs on the **fixture** venue today: every "live" number below is simulated, and no network or RPC call is made. This page maps each live field to the Solana RPC or websocket call that would feed it on public devnet. It also says which repository module already makes that call and what is still missing.

## How the app stays current

- `GET /v1/stream` is a loopback server-sent-events stream, read with `fetch` so the session token stays in the `Authorization` header and never appears in a URL.
  - It pushes a snapshot every second: markets, the mark price, and the signed-in wallet's positions and intents, stamped with the server clock and slot.
  - The session is re-checked on every tick. Signing out ends the stream with a `session-ended` event.
  - Streams are capped at 4 per wallet and 32 in total; the 5th stream for a wallet is refused with 429.
- While the stream is down, the app polls: markets every 3 s, positions and intents every 2 s. It reconnects with 1–8 s backoff.
- The chip above the ticket shows **Live / Reconnecting · polling**, the slot and the age of the data. It turns red after 5 s without an update.
- Each position shows `as of slot N · age`. Hovering lists the source of each field (`asOf.sources`).
- Display values use the newest data. Ledger values (receipts, deltas, claims) use **finalized** data only. These rules don't change in live mode.

## Field → source → call

"Today" names the module that already makes the call. A "gap" means it isn't wired to the app's stream yet.

| What the user sees | Devnet / data source | Call(s) | Commitment | Today |
|---|---|---|---|---|
| SOL mark, perp "now", perp P&L | Phoenix SOL/USDC L2 book (mainnet data, paper fills) | Rise websocket L2 stream | n/a (venue feed) | `src/phoenix-tape.cjs` (`phoenix-rise/ws-l2`). Gap: not fed into `/v1/stream`. |
| Hedge "now" (sell value before expiry) | pm-AMM pool and vault token accounts for the market | `accountSubscribe` on pool + vaults; on (re)connect `getMultipleAccounts` | confirmed for display | `src/venues.cjs` reads with `getAccountInfoAndContext` (one-shot, with slot). Gap: subscriptions, and recomputing sell proceeds on change. |
| Market list, enterable, last entry, settle time | pm-AMM market accounts, reviewed terms | `getMultipleAccounts` on a schedule; `accountSubscribe` on the current and next markets | confirmed | `src/market-routing.cjs`, `src/devnet-rolling.cjs` (planning). Gap: live admission feed. |
| Resolution / claimable | pm-AMM market account resolved state (manual resolver) | `accountSubscribe` on the market; `getAccountInfo` resync | finalized before "claimable" | Gap. |
| Wallet balances: outcome tokens, mUSDC | Owner's associated token accounts | `accountSubscribe` on each ATA; `getTokenAccountBalance` resync | confirmed for display, finalized for the ledger | `scripts/inventory.cjs` (`getTokenAccountBalance`). Gap: subscriptions. |
| Intent state: submitted → confirmed → finalized | Signature status | `signatureSubscribe` (confirmed, then finalized); backstop `getSignatureStatuses` every 2 s | confirmed / finalized | `src/intent-receipts.cjs`, `src/devnet-receipt.cjs` (`getSignatureStatuses`). Gap: `signatureSubscribe`. |
| "Unknown" → "expired" | Blockhash validity | `getBlockHeight` vs `lastValidBlockHeight` | confirmed | `src/intent-receipts.cjs`, `src/devnet-review.cjs`. |
| Receipt: exact token / mUSDC deltas, fee | Finalized transaction | `getTransaction` (finalized, versioned transactions allowed) | finalized | `src/devnet-receipt.cjs`, `src/finalized-pair-proof.cjs`. |
| Slot and freshness chip | Cluster slot | `slotSubscribe`; `getSlot` resync | processed (display only) | Gap (fixture slot clock today). |
| Cluster identity (wrong-cluster guard) | Genesis hash | `getGenesisHash` at start and on provider change | n/a | `src/venues.cjs`, `src/devnet-review.cjs`. |
| Review before signing | Exact unsigned message | `getLatestBlockhash`, `simulateTransaction` (`sigVerify: false`, `replaceRecentBlockhash: false`, observed accounts returned) | confirmed | `src/devnet-review.cjs`. |
| Catch-up after a dropped websocket | Wallet and program history | `getSignaturesForAddress` from the last seen signature, then `getTransaction` | finalized | `src/finalized-history.cjs`, `src/paired-backfill.cjs`. |

## Rules for the live version

1. Treat a websocket notification as a hint, not as truth. On every (re)connect, resync with `getMultipleAccounts`, `getSignatureStatuses` and a `getSignaturesForAddress` backfill before marking the stream "Live".
2. Run one subscription per account in the server and fan it out to browsers. Never open a subscription per tab.
3. Stamp every value with the slot it was read at. Show staleness and never fill a gap with a guess. An unknown hedge value (awaiting the resolver) is shown as "—", not 0.
4. Show confirmed values for display only. Receipts, P&L history and claims come from finalized transactions, checked against two independent providers (checkpoints 23 and 34).
5. Keep the paper perp (USD) and the devnet hedge (mUSDC) in separate units. The split treats 1 mUSDC as $1 only to draw the bar.
6. RPC URLs and keys stay out of the repository and out of the browser. The browser only ever talks to the loopback API.

## Next step to make it real

Add a `live-feed` module behind the same `snapshot()` interface. It would connect the Rise L2 stream and devnet `accountSubscribe` / `signatureSubscribe` / `slotSubscribe`, resync on reconnect, and report its own staleness. Run it in the existing fixture journeys first, then against devnet on the user's machine, where the signer and RPC credentials live.
