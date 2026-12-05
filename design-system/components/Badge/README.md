# Badge

A badge holds one to three words of state or classification next to the thing it describes. Each tone has a meaning, so never use a tone for decoration.

## Props
- `tone`: one of the values below.
  - `hedge`: verified or eligible.
  - `long`, `short`: direction.
  - `paper`: simulated, shown over a hatch.
  - `devnet`: on public devnet.
  - `warn`: pending or attention needed.
  - `danger`: failed or protection lost.
  - `neutral`: no special meaning.
- `icon`: an `Icon` name, or `false`. Every tone except `neutral`, `paper` and `devnet` has a default icon.
- `children`: the words.

## Rules
- Use the `paper` tone for every simulated Phoenix value. Its hatch shows the difference without relying on color.
- Show the cluster as a `devnet` badge next to every signature and wallet.
- For outcomes, write the rule rather than just YES or NO: "YES · below strike".
