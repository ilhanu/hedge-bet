# AGENTS.md: hedge-bet

Mainnet app: Phoenix SOL perp + pm-AMM hedge in one atomic transaction. Static frontend, no backend.

## Rules
- Never sign or send mainnet transactions without Ilhan's explicit go-ahead. Ops scripts are dry-run unless `--send`.
- Keep open/close atomic: perp IOC with min fill = full size, swap with minOutput, both in one transaction. Any
  change to instruction order or composition needs `npm run test:fork` green.
- Keep `app/src/lib/*` free of browser-only APIs and non-erasable TS (no enums, no parameter properties):
  Node runs these files directly via type stripping in tests and ops.
- `@pm-amm/sdk` is injected (`createPmAmm({ sdk, web3, spl, connection })`). Raw Node cannot ESM-import it.
- Market catalog = `app/public/markets.json`, written by `ops/create-market.mjs`. The app re-checks authority and endTs on chain.

## Commands
- `npm test`: unit tests (pure maths, market selection)
- `npm run test:fork`: Surfpool mainnet fork, real programs and fake money. Spawns `test/fork/surfpool.sh` (needs `surfpool`).
  Time travel leaves Phoenix prices stale, so each suite starts its own fork.
- `npm run build`: `app/dist`

## Facts
- Phoenix SOL: taker 3.5 bps, base lots 0.01 SOL, maintenance 50% of initial margin, max 25x.
- pm-AMM program `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`, swap fee 2% on the USDC leg (split includes the market creator; YES<->NO free), depositLiquidity needs >600k CU.
- Open tx ≈1,156 B / ≈850k CU; close ≈1,102 B / ≈270k CU. Including the Ember deposit would exceed 1,232 B, so deposit is its own tx.
- Old devnet/paper implementation is tagged `pre-simplify`.
