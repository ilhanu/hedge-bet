# AGENTS.md: hedge-bet

Interface over Phoenix SOL perps + EXISTING pm-AMM markets (we never create markets). Static frontend, no backend.

- **devnet (default, `VITE_CLUSTER=devnet`)**: hedge = real pm-AMM swap in devnet mUSDC; Phoenix is mainnet-only, so the perp is simulated (paper, localStorage) from the live Phoenix mainnet book and recorded only after the hedge confirms.
- **mainnet (`VITE_CLUSTER=mainnet`)**: Phoenix IOC + optional hedge in one atomic transaction.
- Markets are discovered on chain (`lib/discover.ts`) and used only when the name states a clear SOL strike (`parseTerms`).
- RPC: `VITE_RPC_URLS` ordered (primary OrbitFlare, fallback Helius), see `lib/rpc.ts`.

## Rules
- Commit as ilhanu (repo-local git config, GitHub noreply email). Vercel refuses deploys from unknown commit authors.
- Never sign or send mainnet transactions without Ilhan's explicit go-ahead. Ops scripts are dry-run unless `--send`.
- Keep open/close atomic: perp IOC with min fill = full size, swap with minOutput, both in one transaction. Any
  change to instruction order or composition needs `npm run test:fork` green.
- Keep `app/src/lib/*` free of browser-only APIs and non-erasable TS (no enums, no parameter properties):
  Node runs these files directly via type stripping in tests and ops.
- `@pm-amm/sdk` is injected (`createPmAmm({ sdk, web3, spl, connection })`). Raw Node cannot ESM-import it.
- No market creation and no catalog: `ops/markets.mjs` lists what discovery finds.
- Real devnet check: `test/devnet/hedge.devnet.mjs` (needs `CLUSTER=devnet RPC_URLS=... [TEST_KEYPAIR=...]`).

## Commands
- `npm test`: unit tests (pure maths, market selection)
- `npm run test:fork`: Surfpool mainnet fork, real programs and fake money. Spawns `test/fork/surfpool.sh` (needs `surfpool`).
  Time travel leaves Phoenix prices stale, so each suite starts its own fork.
- `npm run build`: `app/dist`
- Devnet test funds: `/api/drip` (`app/src/lib/drip.ts`, env `HB_DRIP_KEY`, devnet only). RPC health: `GET /api/rpc?health`. Paper funding: `settleFunding` in `lib/paper.ts`.
- Live prices: `app/src/lib/feed.ts` (Phoenix WS `l2Book`/`markPrice`/`candles`). UI is USD-only: size is a USD notional -> `sizeFromUsd` (0.01 SOL lots). Direction colours are long blue / short orange, never green/red; hedge is green.

## Facts
- Phoenix SOL: taker 3.5 bps, base lots 0.01 SOL, maintenance 50% of initial margin, max 25x.
- pm-AMM program `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`, swap fee 2% on the USDC leg (split includes the market creator; YES<->NO free), depositLiquidity needs >600k CU.
- Open tx ≈1,156 B / ≈850k CU; close ≈1,102 B / ≈270k CU. Including the Ember deposit would exceed 1,232 B, so deposit is its own tx.
- Old devnet/paper implementation is tagged `pre-simplify`.
