# IntentTracker

IntentTracker follows one durable intent from wallet approval to finalized and verified, and recovers it after a reload, disconnect or timeout.

## Props
- `state`: the normal path is `awaiting-wallet` → `submitted` → `confirmed` → `finalized-verifying` → `verified`. The terminal states are `rejected`, `expired` (before sending), `failed` and `unknown` (submission unknown).
- `intentId`, `signature`, `cluster`, `explorerUrl`: the explorer link must point to the same cluster.
- `times`: backend timestamps per step key.
- `title`: the action, for example "Open hedged position" or "Sell hedge".
- `onAction`: the recovery button for terminal states.

## Rules
- Write "Finalized, verifying fill" until receipt evidence arrives, and say "Filled" only after verification.
- A timeout, browser close or RPC disagreement means **Submission unknown**. Its only action is "Check status" on the original intent. Never offer to send again.
- Persist the idempotency key before the first send. After the user logs back in, restore pending intents without asking for a signature.
