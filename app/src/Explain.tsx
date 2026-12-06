import { PAPER_PERPS } from './config';

/** Plain-language walkthrough of what happens behind "Open". */
export function Explain() {
  const steps = PAPER_PERPS ? [
    ['Price the perp', 'We read the live Phoenix SOL order book and walk it for your size to estimate the fill price, taker fee, margin and liquidation price.'],
    ['Find a hedge', 'We scan pm-AMM markets on Solana devnet for open SOL markets with clear terms (for example "SOL > $58 on Dec 8 20:00 UTC") and enough liquidity, and pick one whose strike protects your side: a long is protected if SOL falls below the strike, a short if it rises above it.'],
    ['Size the hedge', 'Your hedge % of the perp loss at the strike sets how many outcome tokens to buy. Each token pays 1 mUSDC if the hedge wins. The quote is exact and includes the 2% pool fee; a minimum output protects you against slippage.'],
    ['You sign one devnet transaction', 'It creates your YES/NO token accounts if needed and buys the outcome tokens with mUSDC. We simulate it first: if it would fail, nothing is sent.'],
    ['The perp is recorded', 'Phoenix only runs on mainnet, so the perp is simulated in your browser against your 10,000 USD paper balance. It is only recorded after the hedge transaction confirms; if the hedge fails, no perp is opened.'],
    ['Closing and expiry', 'Close sells your hedge tokens back to the pool (a devnet transaction) and closes the perp at the live Phoenix price. Hedges you keep resolve at expiry by the market creator; winning tokens are claimed for 1 mUSDC each.'],
  ] : [
    ['Price the perp', 'We walk the live Phoenix SOL order book for your size: fill price, taker fee, margin, liquidation price.'],
    ['Find a hedge', 'We scan pm-AMM for open SOL markets with clear terms and liquidity whose strike protects your side.'],
    ['Build one transaction', 'It moves your margin into a fresh isolated Phoenix subaccount, places an immediate-or-cancel order that must fill your full size within your price limit, and buys the outcome tokens with a minimum output.'],
    ['All or nothing', 'Solana executes the whole transaction or none of it: if the perp cannot fill completely or the hedge price moves past your limit, everything reverts and you only pay the network fee. We simulate before you sign.'],
    ['Closing and expiry', 'Close is again one transaction: reduce-only order for the full size, margin back to your main Phoenix account, hedge sold back to the pool. Hedges you keep are claimed after the market creator resolves them.'],
  ];
  return (
    <details className="app-card app-explain">
      <summary><strong>What happens when you open a trade?</strong></summary>
      <ol>{steps.map(([t, d]) => <li key={t}><strong>{t}.</strong> {d}</li>)}</ol>
      <p className="hb-caption">Non-custodial: every step that moves funds is a transaction you sign in your wallet. Hedge markets are third-party pm-AMM markets; Hedge Bet only lists those whose terms it can read unambiguously.</p>
    </details>
  );
}
