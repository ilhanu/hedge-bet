# Hedge Bet

Trade SOL perps on [Phoenix](https://phoenix.trade) with built-in downside protection from a
[pm-AMM](https://predict-pm-amm.dev) outcome market, in **one atomic Solana transaction**.

- **Long** SOL perp + **YES** on "SOL below $K at T" (K under entry)
- **Short** SOL perp + **NO** on "SOL below $K at T" (K over entry)

The hedge pays 1 USDC per token if SOL finishes past the strike at expiry, offsetting the perp loss.
Either both legs execute or neither does: the Phoenix order is an IOC whose minimum fill is the full
size, and the pm-AMM swap carries a minimum output. If either check fails, the whole transaction reverts.

## Architecture

No backend, no database, no custody. Everything runs in the browser and every action is a transaction the user signs.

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
  public/markets.json reviewed market catalog (checked against chain at load)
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
VITE_MARKET_AUTHORITY=<operator pubkey> VITE_RPC_URL=<mainnet rpc> npm run dev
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
   On devnet a checklist appears until the wallet is ready; **Get free test funds** gets 1,000 mUSDC from the pm-AMM
   faucet and 0.05 devnet SOL from `/api/drip` (the pm-AMM faucet currently sends no SOL). If the faucet refuses, the
   drip sends 250 mUSDC instead.
2. **Activate Phoenix account** once. Phoenix co-signs onboarding through its API.
3. **Deposit** USDC to Phoenix for perp margin. The hedge premium is paid from wallet USDC.
4. Pick side, size, leverage and hedge %. The app chooses the nearest-expiry market whose strike protects
   the trade, quotes both legs, re-quotes right before signing, simulates, then asks for one signature.
5. Close any time (perp + hedge sale in one transaction), or hold the hedge to expiry and claim.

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
