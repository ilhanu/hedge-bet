// Same-origin client for the loopback browser API.
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details: Record<string, unknown> = {}) { super(message); }
}
/** The request may or may not have reached the server: never treat as a failure, recover instead. */
export class NetworkError extends Error {}

let token: string | null = null;
export const setToken = (t: string | null) => { token = t; };
export const getToken = () => token;

export async function call<T = any>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch (e) {
    throw new NetworkError('No response from the server');
  }
  let json: any;
  try { json = await res.json(); } catch { throw new NetworkError('Incomplete response from the server'); }
  if (!res.ok) throw new ApiError(res.status, json.code ?? json.state ?? 'error', json.message ?? json.state ?? 'Request failed', json);
  return json as T;
}

// ---- response shapes (subset the UI reads) ----
export interface Terms { version: string; underlying: string; feedId: string; settlementRule: string; observationTs: number; tradingCutoffTs: number; strikeUsd: number; strikeMicro: string; comparator: string; yesMeans: string; noMeans: string; resolver: string }
export interface MarketRow { market: string; role: 'downside' | 'upside'; state: string; endTs: number; secondsRemaining: number; lastEntryTs: number; enterable: boolean; depthMicro: number; terms: Terms }
export interface Markets { atMs: number; cluster: string; entriesPaused: boolean; bufferSeconds: number; markUsd: number; markets: MarketRow[] }
export interface Scenario { label: string; settlementPriceUsd: number; hedgePays: boolean; perpLiquidated: boolean; paperPerpPnlUsd: number; hedgeNetAtMinimumMusdc: number; combinedUsdEquivalent: number }
export interface Quote {
  state: 'quoted'; quoteId: string; kind: 'open' | 'exit' | 'claim'; createdAtMs: number; expiresAtMs: number;
  market: { market: string; endTs: number; secondsRemaining?: number; lastEntryTs?: number; role?: string; outcome: 'yes' | 'no'; outcomeMint: string; terms?: Terms };
  perp?: any; hedge: any; scenarios?: Scenario[]; warnings?: { code: string; message: string }[]; resolution?: any; positionId?: string;
}
export interface Unavailable { state: 'unavailable'; reason: string; message: string; maxLots?: number; achievableCoverageBps?: number; limitedBy?: string; atMs: number }
export type IntentStateName = 'awaiting-signature' | 'submitting' | 'submitted' | 'unknown' | 'confirming' | 'finalized' | 'failed' | 'expired' | 'rejected' | 'needs-review';
export interface Intent {
  intentId: string; clientIntentId: string; quoteId: string; kind: 'open' | 'exit' | 'claim'; positionId: string | null; state: IntentStateName;
  createdAtMs: number; messageB64?: string; reviewHash: string; fields: any; review: { summary: { label: string; value: string }[]; checks: { check: string; ok: boolean }[] };
  simulation: any; quote: { market: Quote['market']; perp: any; hedge: any; input: any }; signature: string | null; receipt: any; failure: any;
  history: { state: string; atMs: number }[]; commitment?: string; slot?: number; finalizedAtMs?: number; submittedAtMs?: number; vsQuote?: any;
  terminal: boolean; safeToRequote: boolean;
}
export interface Position {
  positionId: string; state: string; market: string; endTs: number; outcome: 'yes' | 'no'; terms: Terms; openSignature: string; openedAtMs: number;
  pendingIntentId: string | null; hedge: any; perp: any; exposure: { hedge: boolean; perp: boolean }; live: any; resolution: any;
  money: Money; asOf: { atMs: number; slot: number; sources: Record<string, string> };
}
export interface Money {
  perp: { marginUsd: number; feeUsd: number; inUsd: number; nowUsd: number; basis: 'mark' | 'closed' | 'not-filled' };
  hedge: { inMicro: number; nowMicro: number | null; basis: 'sell-value' | 'payout' | 'awaiting-resolution' | 'sold' | 'claimed' };
}
export interface Snapshot { atMs: number; slot: number; wallet: string | null; markets: Markets; positions?: Position[]; intents?: Intent[] }
