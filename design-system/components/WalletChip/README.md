# WalletChip

WalletChip shows the connected wallet, its cluster and its session state in the header. It never holds keys: signing happens only in the wallet.

## Props
- `address`: a base58 public key. Without an address, the chip renders a "Connect wallet" button.
- `cluster`: `'devnet' | 'mainnet' | 'localnet'`.
- `session`: `'signed-in' | 'signed-out' | 'expired'`.
- `mismatch`: `true` when the wallet's cluster differs from the app's. Every signing action is then blocked.
- `onConnect`: called by the "Connect wallet" button.

## Rules
- Let people browse markets before connecting. Ask for a connection only when an action needs one.
- Shorten the address to its first 4 and last 4 characters, and show the full address on hover.
- If the wallet or the cluster changes, invalidate any open review.
