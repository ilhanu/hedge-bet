# MarketCard

MarketCard shows one hedge market's settlement terms so that the user can judge it without relying on its title.

## Props
- `market` is an object with these fields:
  - `title`
  - `rule`: the full YES rule, including the comparison and the equality case.
  - `source`: the price source.
  - `observation`, `cutoff`: UTC strings.
  - `depthOk`, `depthFor`: whether the pool can fill the intended size.
  - `eligible` and `reason`: whether the market is reviewed, and why not if it isn't.
  - `termsVersion`, `resolver`.
  - `asset` and `window` (optional): the eyebrow text. Defaults: "SOL/USD" and "15-minute".
- `selected`: shows the hedge outline and sets `aria-current`.
- `onSelect`: makes the action button appear.

## Rules
- List only reviewed markets as eligible. If a market is shown but not eligible, give the reason. Never choose a pool by its title or vault balance.
- Always show both the trading cutoff and the observation time. They are different moments.
- Write the rule in full: YES is *strictly* below, and NO includes equality.
- Default to the nearest **eligible** expiry, and say so when a new quote rolls to a later one.
