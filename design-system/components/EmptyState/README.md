# EmptyState

EmptyState explains why a list is empty and gives one next step. The mark is a die cut from `hedge-deep`, the shape of the brand icon.

## Props
- `title`: names the specific case, for example "No eligible SOL hedge right now".
- `children`: the reason, and when the situation may change.
- `action`: `{ label, onClick, icon? }`.

## Rules
- Don't use an empty state when status is unavailable. Show a warn `Notice` that says the data could not be loaded. An empty portfolio and an unreachable backend are different things.
