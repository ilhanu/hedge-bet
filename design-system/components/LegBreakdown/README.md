# LegBreakdown

LegBreakdown is the review sheet's line-by-line cost of each leg, followed by what the wallet needs per token. It is the review step's core and comes before any signing button.

## Props
- `legs`: an array of `{ kind: 'perp' | 'hedge', mode: 'paper' | 'devnet' | 'fixture', title, rows }`. Each row is `{ label, value, unit, kind?, decimals?, note? }`.
- `totals`: an array of `{ label, value, unit, kind? }`, one per token, never combined.

## Rules
- Show the expected and the minimum output for the hedge, and the worst fill for the perp.
- List network fees and account rent on their own rows, never folded into the premium.
- Tie the review to the wallet, cluster, market, terms version, size, limits and quote expiry. If any of them changes, ask for a new review.
- If the wallet also created the pool, gross input and net debit can differ: add a note to the row.
