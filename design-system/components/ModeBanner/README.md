# ModeBanner

ModeBanner tells the user, on every trading screen, which leg is simulated and which one is on-chain. Put it at the top of Markets, Review, Positions and Activity.

## Props
- `mode`: one of the values below.
  - `mixed` (default): Paper perp + devnet hedge.
  - `fixture`: deterministic local data. Nothing is sent.
  - `paired`: the future atomic mode, shown as off.
- `perpNote`, `hedgeNote`: replace the caption of each half.

## Rules
- The mixed banner always has two halves, paper on the left and devnet on the right. Don't merge them into one "test mode" label.
- Show `paired` only to say that the mode is off. No screen may enable a paired action until the backend proves atomic open and close on one cluster.
