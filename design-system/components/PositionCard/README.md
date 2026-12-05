# PositionCard

PositionCard shows a linked Hedge Bet position: each leg's live exposure, its status, and the actions that are valid now.

## Props
- `position` is an object with these fields:
  - `side`.
  - `status`: `open | closing | hedge-only | perp-only | awaiting-resolution | claimable | no-payout | claimed | closed`.
  - `market`.
  - `perp`: `{ lots, size, pnl }`. P&L is in paper USD.
  - `hedge`: `{ tokens, outcome, payout }`.
  - `evidenceAt`.
  - `warning`: `{ title, body }`, and `warningTone`.
  - `actions`: an array of `{ label, variant, onClick, disabledReason }`.

## Rules
- Never show "Closed" while either leg has exposure. A leg with nothing left gets a dashed border and the words "No … exposure".
- A liquidation or an outside trade changes one leg only. Show the remaining exposure and a warning, don't close the whole position.
- After the trading cutoff, block the hedge sale but keep the card. Use these statuses: "Awaiting resolution", then "Claimable", "No payout" or "Claimed". Show the payout as `observed` only after a finalized claim.
- A claim settles the whole supplied token account. Preview the exact balances it affects.
- The emergency perp-only exit is a separate `danger` action. Its review warns that the hedge is left behind.
