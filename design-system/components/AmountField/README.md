# AmountField

AmountField is a numeric input with its unit on the right, a label above and a hint or error below. The order ticket is built from these fields: perp size, max hedge premium, coverage target and intended exit.

## Props
- `label`, `unit`, `value`, `onChange`, `placeholder`.
- `hint`: what the number means or allows.
- `error`: replaces the hint and gives a concrete fix.

## Rules
- Keep coverage target and max premium as separate fields. Never resize the trade or lower coverage to make a quote pass. Explain what blocks the quote and suggest an action instead.
- Write mUSDC amounts with 6 decimals only in review and receipt rows. The ticket can round to 2.
