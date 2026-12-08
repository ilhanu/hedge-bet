import type { Outcome } from './hedge.ts';
import type { PaperAccount, PaperHedge } from './paper.ts';

/** Estimated from the app's recorded buy quotes. Never invent basis for imported tokens. */
export function hedgeBasis(account: PaperAccount | null, market: string, outcome: Outcome, tokens: number): number | null {
  const buys = new Map<string, PaperHedge>();
  for (const h of [...(account?.positions.map(p => p.hedge) ?? []), ...(account?.detachedHedges ?? [])]) {
    if (h?.market === market && h.outcome === outcome && h.tokens > 0) buys.set(h.sig, h);
  }
  const total = [...buys.values()].reduce((s, h) => ({ tokens: s.tokens + h.tokens, premium: s.premium + h.premium }), { tokens: 0, premium: 0 });
  if (!total.tokens || tokens > total.tokens * 1.015 ||
    (buys.size > 1 && tokens < total.tokens * .985)) return null;
  return tokens >= total.tokens * .985 ? total.premium : total.premium * tokens / total.tokens;
}
