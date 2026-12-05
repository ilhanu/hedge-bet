# ActivityRow

ActivityRow is one line of the wallet-scoped activity record: an attempt or an action, with its legs, evidence and recovery guidance.

## Props
- `time`: UTC HH:MM:SS.
- `action`, `status`, `tone`.
- `legs`: an array of `{ mode, value, unit, kind?, decimals? }`, one entry per token flow.
- `signature`, `cluster`, `explorerUrl`, `fee`, `guidance`.

## Rules
- Show the actual finalized token deltas, never the preview.
- List paper and devnet flows next to each other, each with its own badge.
- Keep rejected and unknown attempts in the list. They are part of the record.
- If the activity feed can't be loaded, show a notice. Never show an empty list in that case.
