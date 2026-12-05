# Amount

Amount shows a figure in tabular monospace together with its unit and how it was obtained. Every number in the product goes through this component.

## Props
- `value`: a number, or an already formatted string.
- `unit`: `'USD' | 'mUSDC' | 'SOL' | 'YES' | 'NO' | 'lots'`, and so on.
- `kind`: one of the values below.
  - `observed` (default): taken from finalized evidence. Shown in ink.
  - `projected`: taken from a quote. Shown muted with a dotted underline, after the prefix ≈.
  - `minimum` (≥) and `maximum` (≤): bounds the transaction enforces.
  - `paper`: simulated. Shown in the paper color with a PAPER tag.
- `decimals`: Default: 2. Use 6 for raw mUSDC.
- `signed`: adds + to positive values.
- `tag`: set to `false` to hide the PAPER tag when a column header already says paper.

## Rules
- Never add paper USD to mUSDC or SOL, and never show the result as one P&L. Show the legs next to each other instead.
- Show a projected figure as `observed` only after finalized receipt evidence has arrived. A change in the wallet balance alone is not a fill.
- Use the minus sign − (U+2212), not the hyphen, which this component does for you.
