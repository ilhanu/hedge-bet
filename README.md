# Hedge Bet

Trade SOL/USD perps with optional protection from existing
[pm-AMM](https://predict-pm-amm.dev) outcome markets.

- **Devnet demo (default):** perps are simulated against the live [Phoenix](https://phoenix.trade) mainnet
  order book. Hedges are signed devnet swaps using test USDC (mUSDC). The paper perp is recorded after the hedge confirms.
- **Mainnet build:** a Phoenix IOC perp and the optional pm-AMM hedge execute in one atomic Solana transaction.

- **Long** SOL perp + **YES** on "SOL below $K at T" (K under entry)
- **Short** SOL perp + **NO** on "SOL below $K at T" (K over entry)

The hedge pays 1 USDC per token if SOL finishes past the strike at expiry, offsetting the perp loss.
On mainnet, either both legs execute or neither does: the Phoenix order is an IOC whose minimum fill is the full
size, and the pm-AMM swap carries a minimum output. If either check fails, the whole transaction reverts.

The devnet demo supports **SOL/USD** and **BTC/USD** with the same trading terminal. Changing the market
changes the Phoenix book, candles, lot size, and funding, and selects only pm-AMM hedges for that asset.
The two paper accounts have independent margin, positions, TP/SL, and history; the connected devnet
wallet and test-USDC balance are shared. Mainnet order entry remains SOL-only.
Open positions show signed **Perp P&L** separately from the available hedge token balances.
**Position size** is USD exposure, not margin; the ticket shows estimated filled exposure after
lot rounding. **Max** estimates the size supported by available margin and order-book depth, plus
the selected hedge's quoted capacity and wallet USDC when cover is on.

## Architecture

The browser runs the paper engine and builds wallet-signed trades. Serverless endpoints proxy RPC, cache market scans
and optionally provide devnet test funds. No database or custody of user funds.

```
app/                 Vite + React static app
  src/lib/hedge.ts   pure maths: book walk, hedge side, coverage, payoff
  src/lib/plan.ts    inputs + live venue state -> executable plan; atomic open instructions
  src/lib/phoenix.ts Phoenix (Rise SDK): isolated subaccount per position, IOC open/close, deposit, onboarding
  src/lib/pmamm.ts   pm-AMM (SDK injected): markets, exact quotes, swap/claim instructions
  src/lib/tx.ts      compute budget, v0 message, size check
  src/lib/feed.ts    live Phoenix WebSocket feed: L2 book, mark price, candles (reconnect + REST history)
  src/lib/paper.ts   devnet paper perps at live Phoenix prices
  src/chain.ts       simulate -> sign (Wallet Standard) -> send -> confirm; phx.book() prefers the live WS book
  src/lib/discover.ts discovers existing markets on-chain and parses SOL strikes
  api/               RPC proxy, cached market scan, devnet test funds
ops/                 operator scripts: create/seed, list, resolve markets
test/                unit tests; test/fork = Surfpool mainnet-fork end-to-end
```

**Positions.** Each hedged perp lives in its own isolated Phoenix subaccount (index ≥ 1), funded from the
trader's cross account. Margin and liquidation are independent per position. Hedge tokens are plain SPL tokens in the wallet.

**Open transaction** (≈1,156 bytes, ≈850k CU, no lookup table needed):
`[register child if new] + sync + move margin to child + IOC (min fill = size) + YES/NO ATAs + pm-AMM buy`

**Close transaction:** reduce-only IOC for the full size + sweep child collateral back + sell the hedge (while the market trades).
After expiry the hedge is claimed separately.

## Run

```bash
npm install && npm --prefix app install
npm test                     # unit tests
npm run test:fork            # mainnet-fork e2e (needs surfpool on PATH)
npm run dev                  # default devnet demo
npm run build                # static site in app/dist
```

| env | meaning |
|---|---|
| `VITE_PRIORITY_MICROLAMPORTS` | priority fee, default 20,000 |

## Deploy (Vercel)

Root Directory `app`, preset Vite (keep "include files outside the Root Directory" on: the build reads `design-system/`).

Environment variables. RPC keys are **server-side only**: the browser calls `/api/rpc` (`app/api/rpc.ts`), which
forwards an allowlist of JSON-RPC methods to the providers in order and falls back on failure. Never put a key in a `VITE_` variable;
those are compiled into the public bundle.

| variable | where | meaning |
|---|---|---|
| `ORBITFLARE_RPC_URL` | server | primary RPC, e.g. `https://devnet.rpc.orbitflare.com/?api_key=<license key>` |
| `HELIUS_RPC_URL` | server | fallback RPC, e.g. `https://devnet.helius-rpc.com/?api-key=<key>` |
| `VITE_CLUSTER` | client | `devnet` (default: real pm-AMM hedges, simulated perps) or `mainnet` |
| `HB_DRIP_KEY` | server | devnet only: keypair (JSON byte array) that funds `/api/drip` (devnet SOL for fees, mUSDC fallback) |

`ORBITFLARE_RPC_URL` must use the RPC **license key** (`ORBIT-…`), not the Customer API key: the latter returns
`invalid API key`. Check a deployment with `GET /api/rpc?health` (lists each upstream host and whether it answers; never
prints keys). On devnet the keyless public RPC is always the last fallback (server and browser), so a bad key degrades
instead of breaking (`RPC_PUBLIC_FALLBACK=0` disables it).

Local dev: `ORBITFLARE_RPC_URL=… HELIUS_RPC_URL=… npm run dev` serves the same `/api/rpc` from the Vite dev server.

## Live prices

`wss://perp-api.phoenix.trade/v1/ws` streams the SOL L2 book, mark price and candles (`l2Book`, `markPrice`,
`candles` subscriptions). The header ticker, the candle chart and the order ticket all follow it; plans are re-quoted
from the live book every 2.5 s and once more before signing. History comes from `GET /v1/candles/SOL`. If the socket
drops, the client reconnects with backoff and quotes fall back to the REST book.

**Paper perps follow Phoenix mainnet** (devnet mode): entries and exits walk the live order book, taker fee, max leverage
and maintenance margin come from the Phoenix market config, liquidation follows the live mark price, and funding is
settled every hour at Phoenix's current funding rate (`/v1/markets/stats/latest`), which also moves the liquidation price.

Everything in the UI is priced in USD: the position size is a USD notional, converted to SOL perp lots (0.01 SOL)
at the live price.

## User flow

1. Connect any Wallet Standard wallet (Phantom, Solflare, Backpack, …). The last wallet reconnects silently on reload.
   The test USDC balance sits next to the wallet. On devnet, **Get test funds** requests mUSDC from the pm-AMM
   faucet and 0.05 devnet SOL from `/api/drip` if needed. When pm-AMM is unavailable, the drip can send 25 mUSDC
   from its reserve. The drip requires a funded, devnet-only `HB_DRIP_KEY` on the deployment. If SOL funding
   fails, use the Solana faucet in the footer. Circle test USDC is not the hedge collateral mint.
2. The demo starts with paper margin; no Phoenix deposit is required. On the mainnet build, activate and fund your Phoenix account first.
3. Pick side, USD size, leverage and cover. Review margin, liquidation, hedge premium, strike and expiry.
   The suggested market balances pool depth, strike, implied chance and expiry, and must quote the requested cover.
   It isn't necessarily the cheapest. Choose another market or turn cover off if you prefer.
   In paper mode, an opposite order reduces existing exposure oldest first. Only the excess opens a new lot and can
   buy a new hedge. Existing hedges remain in the wallet. Same-side lots retain their own entry and triggers.
4. The app re-quotes the reviewed market without substituting a different contract, then simulates before signing.
5. **Close perp** leaves the hedge in your wallet. **Close + sell hedge** is available for a tradable
   hedge: on devnet it records the paper exit first, then asks your wallet to approve the hedge sale.
   Cancelling the sale does not reopen the paper perp. On mainnet the combined action is atomic.
   Use **Hedge tokens** to sell a retained hedge or claim after settlement. **What’s built** explains the venues,
   how to fund hedges, and what protection can and can’t do.
   Hedge P&L estimates the net sale or resolved payout minus the recorded purchase cost. Missing or ambiguous cost
   basis (for example, imported tokens) is shown as unknown rather than assuming zero.

Run the read-only browser smoke against the demo or a local preview with
`CHROME_BIN=/path/to/chromium node test/ui/ticket.mjs https://hedge-bet.vercel.app`.
Set `LIVE_QUOTES=1` to also check live short quotes and resize the trade preview, without connecting a wallet.

## Operating markets

Markets are pm-AMM binary markets in mainnet USDC: *"SOL below $K"*, resolving YES if the Pyth SOL/USD
price at the end time is below K. The operator is the market authority; swaps pay a 2% fee on the USDC leg, part of which goes to the market creator's USDC account.

```bash
export RPC_URL=<mainnet rpc> OPERATOR_KEYPAIR=~/.config/solana/hedge-bet-operator.json
node ops/create-market.mjs --strike 58 --end 2026-12-08T20:00:00Z --liquidity 500          # simulate
node ops/create-market.mjs --strike 58 --end 2026-12-08T20:00:00Z --liquidity 500 --send   # create + seed + add to catalog
node ops/markets.mjs                                                                         # status of catalog markets
node ops/resolve.mjs --send                                                                  # resolve everything due
```

`ops/resolve.mjs` reads Pyth's sponsored SOL/USD account (`7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`)
and only accepts a price published within 5 minutes after expiry with confidence under 0.5%. Run it every
minute (cron/systemd). If it misses the window it refuses to guess; resolve manually with
`--price <usd> --source <evidence>`.

## Risks to understand

- The perp can be liquidated before expiry. The hedge only pays at expiry.
- Hedge payout is binary at the strike. Losses past the strike beyond the cover are not hedged.
- Markets are resolved by the operator key from Pyth. That is a trust assumption, shown in the app.
- pm-AMM liquidity is finite: large hedges move the price, and the app refuses cover the pool cannot provide.
