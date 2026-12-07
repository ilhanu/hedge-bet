// Market discovery: Hedge Bet creates no markets. It lists open pm-AMM markets in the cluster's USDC
// and only offers a market as a hedge when its name states a clear SOL price condition.
import type { Kind } from './hedge.ts';
import { PM_AMM_PROGRAM, type HedgeMarket, type PmAmm } from './pmamm.ts';

export interface Terms { kind: Kind; strike: number }
export interface Market extends HedgeMarket { terms: Terms | null; poolUsd: number }

const NUM = String.raw`\$?\s*([0-9][0-9,]*(?:\.[0-9]+)?)`;
// Words need a word boundary; symbols must not have one ("SOL > $67" has a space before '>').
const BELOW = new RegExp(String.raw`(?:\b(?:below|under|less than)\s*|(?:<=?|≤)\s*)` + NUM, 'i');
const ABOVE = new RegExp(String.raw`(?:\b(?:above|over|more than)\s*|(?:>=?|≥)\s*)` + NUM, 'i');
// Compact machine names, e.g. "TW:SOL>=65.21:2026-12-07T16:00Z".
const CODE = /^[A-Z]{1,6}:(SOL|BTC)(>=|<=|>|<)([0-9]+(?:\.[0-9]+)?):\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;
const AMBIGUOUS = /%|\bby\b|\btouch|\bhits?\b|\breach|\bever\b|\bany ?time\b|\bbetween\b|\band\b|\bor\b/i;

/**
 * Strict parser for SOL price markets. Accepts e.g. "SOL > $67 on Dec 7 20:00 UTC", "SOL below $58",
 * "Will SOL close above $70 on Dec 8?", "SOL ≥ $52 at 2026-12-17", "TW:SOL<=59:2026-12-07T16:00Z".
 * Rejects relative, path-dependent or ambiguous names ("-5%", "by Jan 31", "touch", "hit", two
 * conditions) and other assets, so the app never guesses what a market pays on.
 */
export type Asset = "SOL" | "BTC";
export function parseTerms(name: string, asset: Asset = "SOL"): Terms | null {
  const n = name.trim();
  const code = n.match(CODE);
  if (code) return code[1] === asset && Number(code[3]) > 0 ? { kind: code[2].startsWith('<') ? 'below' : 'above', strike: Number(code[3]) } : null;
  if (!new RegExp('^(will\\s+)?' + asset + '(/usd)?\\b', 'i').test(n) || AMBIGUOUS.test(n)) return null;
  const b = n.match(BELOW), a = n.match(ABOVE);
  if (!!b === !!a) return null;
  const strike = Number((b ?? a)![1].replace(/,/g, ''));
  return strike > 0 && strike < (asset === "BTC" ? 10_000_000 : 100_000) ? { kind: b ? 'below' : 'above', strike } : null;
}

// Market account layout (Anchor, 443 bytes): authority @8, collateralMint @48, endTs @184 (i64),
// resolved @312 (bool), name @315 (64 bytes, NUL padded). Verified against the SDK coder.
const OFF_COLLATERAL = 48n, OFF_RESOLVED = 312n, OFF_NAME = 315n;
export const marketPrefixes = (asset: Asset) => [asset, 'Will ' + asset, 'TW:' + asset];
const b64 = (s: string) => btoa(s);

/**
 * Unresolved SOL markets in the given collateral: one getProgramAccounts per name prefix, filtered
 * on chain by collateral mint, resolved = false and name prefix, so we never download the ~11k
 * other markets. Pool size comes from each vault.
 */
export type Scan = (prefix: string) => Promise<{ pubkey: string; account: { data: [string, string] } }[]>;

export async function discoverMarkets(rpc: any, pm: PmAmm, collateralMint: string, scan?: Scan, asset: Asset = "SOL"): Promise<Market[]> {
  const seen = new Map<string, Uint8Array>();
  for (const prefix of marketPrefixes(asset)) {
    const cached = scan ? await scan(prefix).catch(() => null) : null;
    const rows = cached ?? await rpc.getProgramAccounts(PM_AMM_PROGRAM, {
      encoding: 'base64',
      filters: [
        { dataSize: 443n },
        { memcmp: { offset: OFF_COLLATERAL, bytes: collateralMint, encoding: 'base58' } },
        { memcmp: { offset: OFF_RESOLVED, bytes: '1', encoding: 'base58' } }, // base58('\x00')
        { memcmp: { offset: OFF_NAME, bytes: b64(prefix), encoding: 'base64' } },
      ],
    }).send();
    for (const r of rows) seen.set(r.pubkey, Uint8Array.from(atob(r.account.data[0]), (c) => c.charCodeAt(0)));
  }
  const markets = pm.decodeRaw([...seen].map(([address, data]) => ({ address, data })));
  const pools = await pm.vaultBalances(markets);
  return markets.map((m, i) => ({ ...m, terms: parseTerms(m.name, asset), poolUsd: pools[i] / 1e6 }));
}
