# SideToggle

SideToggle is a two-option radio group for the perp direction. It shows Long in blue with an up arrow and Short in orange with a down arrow, so the two never differ by color alone.

## Props
- `value`: `'long' | 'short'`.
- `onChange(side)`.
- `label`: the accessible name. Default: "Direction".

## Rules
- Next to the toggle, say in one line which outcome the hedge buys for this side.
- Changing the side invalidates the quote.
