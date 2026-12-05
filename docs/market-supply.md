# Market supply and settlement: the promise

Status, Dec 5 2026: proposed policy. The browser API's fixture mode enforces the parts marked **enforced**. Anything marked **DECISION** needs Ilhan's sign-off before a market is seeded on devnet, and again before any real-money market. This record does not create or seed any market.

## The promise to the trader

**"Hedge to the next reviewed quarter-hour SOL/USD settlement."** We do not promise "15 minutes from your click". The quarter-hour ladder in [market routing](market-routing.md) is the product.

- **Enforced.** Routing picks the nearest market that is `ready`, reviewed, fresh and fillable at the requested size, where `ready` means more than 90 s remain before its trading cutoff. We use `routeMarket` from `src/market-routing.cjs`. The quote shows the expiry it chose and the actual time left.
- **Enforced.** If no market qualifies, the API returns `unavailable` and says why, for example `successor-not-ready`. It never offers a later or different market without a fresh quote the user has seen.
- **Enforced.** A quote is bound to one market, strike, terms version, size and set of limits, and it expires after 15 s. An expired quote cannot be signed. A quote is never moved to a different market. The user asks for a new quote instead.
- **Enforced.** A position is never rolled to another market automatically.

## Terms published with every market (catalog entry, immutable once seeded)

| Field | Value |
|---|---|
| Underlying | SOL/USD |
| Price source | Pyth SOL/USD, feed id `ef0d8b6f…80b56d` (`SOL_USD` in `src/settlement.cjs`) |
| Observation time T | A UTC quarter hour (`T % 900 == 0`) |
| Trading cutoff | The pm-AMM `end_ts`, which is T. No buys or sells at or after the cutoff. |
| Last entry (app) | T − 90 s, the routing buffer |
| Comparator | YES if the price is **strictly below** the strike. NO if it is at or above the strike, so equality counts as NO. |
| Strike | Set when the market is created, in micro-USD. It is never changed after seeding. |
| Qualifying price | The first Pyth update with `publish_time` in [T, T+5 s] whose previous update was in [T−10 s, T). Confidence must be ≤ 0.25% of the price. (Rule `sol-usd-crossing-v1`, implemented in `settlement()`.) |
| Resolver | A named resolver key, separate from both the trader key and the liquidity key |
| Collateral | Devnet: mUSDC. Mainnet: USDC, gated by the launch section below. |

## Missing data, late resolution, disputes

- **Enforced.** If no update qualifies, `settlement()` returns `unresolved` with a reason (`no-timely-crossing`, `low-confidence` or `invalid-price`). The code never falls back to the next convenient price.
- **DECISION: what happens when no price qualifies.** The stock pm-AMM has no void or refund instruction. The options are:
  - (a) Keep the market unresolved and the funds locked until a reviewed fallback is approved. This is honest, but traders wait.
  - (b) Publish a fallback before trading opens, such as "the first update with confidence ≤ 0.25% within 60 s after T". This is predictable, but it is a different rule.
  - (c) Don't list markets that need a fallback until a protocol void path exists.

  **Recommendation:** (b) for devnet, with the fallback written into the terms version. Real money waits for legal review of whichever option we pick.
- **Overdue resolution.** Raise an alert if a market is not resolved within 10 minutes after T. The position screen shows "Awaiting resolution" with the time since T.
- **Disputes.** Archive the price evidence for every resolution: the Pyth update, the previous update, the resolver's transaction and its finalized slot. A dispute is checked against that archive, never against a live price.

## Liquidity supply

- **DECISION: who seeds.** Recommendation: a dedicated liquidity wallet, never the trader's wallet and never the resolver's.
- **DECISION: capital at risk.** Proposal for devnet: at most 3 markets ready at once, each seeded with 50 mUSDC, and new markets paused once 300 mUSDC sits in unsettled pools. Real money needs a separate budget, built on measured fills.
- **Enforced.** A quote is sized by *executable* depth on both venues: the paper Phoenix book walk, and the pm-AMM output at the requested premium. Vault balance is not depth. If either venue can't fill the full size, the quote is refused and the refusal states the largest size that would fill.
- **Enforced (fixture).** Coverage means the slippage-bound minimum hedge payout, net of premium, as a share of the paper perp loss if SOL settles 1% of entry past the strike. The quote solves for the smallest premium that meets the target. It does not raise the premium past the user's limit or lower the coverage to make a quote pass.
- The next market is seeded before the current one reaches its last entry. If it isn't ready by then, routing returns `unavailable`. The app does not create a market on demand.

## Operator controls

- **Enforced (fixture).** The `entriesPaused` switch refuses new open quotes with `entries-paused`. Exit quotes and claims keep working.
- To add: pause per market, alerts for stale feeds, unknown submissions, balance mismatches and overdue resolutions, and a liquidity runway alert.

## Before real money (not covered here)

Jurisdiction-specific legal advice on who may use the product, required disclosures and restrictions. An independent review of transactions and authorities. A support playbook for stuck trades, disputed settlements and recovery.
