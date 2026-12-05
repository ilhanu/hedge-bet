# Notice

A notice is one inline message with a title, a short body and at most **one** safe next action. Use it to explain why a control is blocked, why a quote changed or why a state needs attention.

## Props
- `tone`: `'info' | 'warn' | 'danger' | 'hedge'`.
- `title`: one sentence that states the fact.
- `children`: why it happened and what it means for the user's money.
- `action`: `{ label, onClick, icon?, variant? }`.
- `icon`: overrides the tone's icon.

## Rules
- The action must be safe. Allowed: get a new quote, reduce the size, check status, switch the wallet to devnet. Never offer "Ignore" or "Try again" on an intent whose outcome is unknown.
- Name real figures: "Not enough pool depth for 2.5 SOL", not "Insufficient liquidity".
- Use `danger` only when protection is lost or a step failed.
