# ScenarioGrid

ScenarioGrid answers "what happens to my money if…" for each leg, in that leg's own unit.

## Props
- `scenarios`: an array of `{ title, note?, perp, hedge, tone? }`. Give `perp` in paper USD. Give `hedge` in mUSDC, as a number or a range string.
- `perpHead`, `hedgeHead`, `footnote`: override the default copy.

## Rules
- Always include three rows: the event happens, it doesn't, and the perp is liquidated **before** settlement. Mark the liquidation row `danger`.
- No total column. The footnote stays: the two units are not added together.
- Say "pays if", never "protects" or "insured".
