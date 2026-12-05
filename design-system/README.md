Hedge Bet opens a SOL perp and a matching price-event hedge as one position, and keeps the two legs legible from quote to claim. This system serves that promise: every screen must make clear which leg is simulated, what the hedge costs, what event pays, when trading closes, and that liquidation is still possible before settlement.

## Content fundamentals

- **Plain, exact, unhyped.** Write short declarative sentences with real figures: "The hedge pays 1 mUSDC per YES token if SOL/USD is strictly below $212.00 at 14:15:00 UTC." Avoid exclamation marks, emoji, "insured", "protected", "guaranteed" and "risk-free".
- **Second person, sentence case.** "Your hedge is still open." Buttons start with a verb: "Review hedged position", "Approve in wallet", "Check status", "Sell hedge".
- **Name the cause and one safe next action.** For example: "Not enough pool depth for 2.5 SOL. Reduce size to 1.8 SOL." Never "Something went wrong" and never "Try again" after an unknown submission.
- **Pays if, not protects.** Describe the hedge in dollars, tokens and scenarios: what happens if the event occurs, if it doesn't, and if the perp is liquidated first.
- **Keep the vocabulary fixed.** Paper perp, devnet hedge, trading cutoff, observation, last entry, quote expires, finalized, verified, submission unknown, awaiting resolution, claimable, no payout, claimed. Use the same word for the same state on every screen.
- **Keep sign-in and transactions apart.** "Sign in with wallet" signs a message. "Approve in wallet" signs a transaction. Never use one label for both.

## Visual foundations

### Color
- The page sits on `surface`, cards on `surface-raised`, and inputs and table heads on `surface-sunken`. Separate them with `line` hairlines, not shadows. `shadow-pop` is only for the wallet approval sheet and dialogs.
- Set text in `ink`, and set labels, units and captions in `ink-muted`. Both pass 4.5:1 on all three surfaces in Night and Day.
- `hedge` is the brand leaf green, taken from the icon. Use it for the one primary action per view, the hedge leg and the finalized-and-verified state. Text on a `hedge` fill is `on-hedge`, never white by assumption.
- Direction uses `long` (blue, ↑) and `short` (orange, ↓), always next to the word. Never show direction as green and red.
- Show the source of a value with `paper` (simulated, over a diagonal `paper-line` hatch) and `devnet` (on public devnet). Each has a `-soft` background. A simulated value is never shown without the paper treatment.
- Use `warn` for pending or attention needed, and `danger` for failure or protection lost. Each always comes with an icon and a word. Use `danger-soft` and `warn-soft` behind notices.
- Night is the primary theme for trading screens, and Day is the full alternative. Every pair listed in the token notes passes contrast in both themes.

### Type
- `display` and `heading-*` are set in Bricolage Grotesque, a compact grotesque with some character, used for screen and card titles only.
- `body`, `label`, `caption` and `eyebrow` are set in Geist. Use `eyebrow` in uppercase for leg labels such as "PERP LEG · PAPER".
- `num-lg`, `num` and `num-sm` are set in Geist Mono with tabular figures. Use them for every price, amount, time, slot, address and signature, right-aligned in tables.
- Show times in UTC with seconds (`14:14:00 UTC`), and put relative time ("in 4m 10s") underneath.

### Space, radius, layout
- Use a 4px base: `space-1` to `space-7`. Cards are padded with `space-5`, with `space-4` between rows and `space-6` between sections.
- Badges use `radius-sm`, controls `radius-md`, and cards, sheets and the mode banner `radius-lg`. Chips and dots use `radius-pill`.
- Use one column on mobile. On desktop, put the ticket and the review side by side, with the review never hidden behind a tab.

### States and focus
- Keyboard focus is a 2px solid `focus` outline with a 2px offset, at least 3:1 on every surface.
- Disabled controls use `ink-disabled` on `surface-sunken` and always show a reason in `ink-muted` underneath (`Button` `disabledReason`).
- Show projected values with ≈ and a dotted underline, and bounds with ≥ or ≤. Observed values are plain `ink` and appear only after finalized evidence (`Amount` `kind`).
- No motion beyond a 120ms color and opacity fade. Countdown timers update their text and nothing else.

## Product rules the UI enforces

- **Mode is always visible.** Put `ModeBanner` at the top of every trading screen. In the mixed test, the perp is *paper* and the hedge is *devnet*. Never show paper USD and mUSDC as one total or one realized P&L.
- **Show only reviewed markets.** A `MarketCard` shows the full rule (YES is strictly below the strike, NO includes equality), the price source, the observation time, the trading cutoff and whether the pool can fill the size. Show `EmptyState` when nothing qualifies.
- **One ticket, one review.** `LegBreakdown` shows expected and minimum outputs, the worst perp fill, network fees and rent separately, and what the wallet needs per token. `ScenarioGrid` always includes the liquidation-before-settlement row. The review is tied to wallet, cluster, market, terms version, size, limits and quote expiry. If any of them changes, ask for a new review.
- **Recover the original intent.** `IntentTracker` steps through awaiting wallet, submitted, confirmed, then "Finalized, verifying fill", then verified. A lost response is **Submission unknown**, and its only action is "Check status".
- **Never show "Closed" while a leg has exposure.** `PositionCard` shows each leg's remaining exposure. A liquidation makes the position "Hedge only", not "Closed". After the cutoff, show "Awaiting resolution", then "Claimable", "No payout" or "Claimed".
- **The live paired mode stays off** until both legs fill in one wallet-approved transaction on one cluster, or neither does.

## Solana conventions

- Shorten an address or signature to its first 4 and last 4 characters (`HbFx…Demo`), and show the full value on hover and in copy actions.
- Put a cluster badge (`devnet`) next to every wallet, signature and explorer link. Explorer links carry the cluster.
- Show mUSDC with 6 decimals in review and receipt rows and with 2 elsewhere. Show SOL fees with up to 8 decimals.
- Only the wallet signs. The UI never holds keys and never decides finality: it shows the backend's confirmation and finality timestamps.

## Iconography

`Icon` is a set of 13 line glyphs on a 24px grid with a 2px stroke, round joins and `currentColor`: arrow-up, arrow-down, check, x, clock, alert, info, question, shield, external, wallet, refresh, die. They are drawn for this system. Use 12px in badges, 14px in steps and 16px inline. Don't use emoji or filled pictograms.

## Logo and imagery

The idea behind the brand is a real hedge, a clipped boxwood topiary, shaped as a die: a bet you can hedge. All imagery keeps to that one material. Leaves are always boxwood green, lit from the top left, on a plain studio ground (`surface` in Day or in Night).

- **Mark.** `assets/Logos/hedge-bet-mark.svg` is the die's five face with a leafy edge, in three greens. Use it in the app header (24–40px), in docs and in the lockup. On a single-colour background use `hedge-bet-mark-ink.svg` (Day) or `hedge-bet-mark-paper.svg` (Night). The pips are cut out, so the background shows through them.
- **Lockup and wordmark.** `hedge-bet-lockup-day.svg` and `hedge-bet-lockup-night.svg` put the mark beside "Hedge Bet" in Bricolage Grotesque Bold, converted to outlines. Use the `-day` file on `surface` in Day and the `-night` file on `surface` in Night. Keep clear space equal to one pip diameter on every side. Don't retype the wordmark in a live font for logo use.
- **App icons and favicons** (`assets/App icons/`). `favicon.svg` is the simplified die: a flat rounded square with three pips, because five pips blur below 32px. The `icon-*` and `apple-touch-icon` files use the topiary die on a Night background, with a margin that keeps it inside the safe zone of maskable icons.
- **Illustrations** (`assets/Illustrations/`). The topiary die and the four card suits as topiary (heart, spade, diamond, club) are transparent PNGs with their own ground shadow. Use them for empty states, onboarding, loading screens and the landing page. Always show the suits upright, never rotated, and keep them at the same scale within one composition.
- **Banners** (`assets/Banners/`). These are the social and presentation images built from the same topiaries. Banners carry no prices, P&L or performance claims.
- **Don't** recolour the leaves, add faces or mascots, show money or coins coming out of the hedge, or show suits in red and black. The suits stay hedge green.
- The original photo, `hedge-bet-icon.jpg`, stays the reference for the material. Use it as is, on light backgrounds only.
