// Durable client side of an intent. The clientIntentId is written to localStorage before the
// first request, so a reload, a second tab or a lost response always resumes the original
// intent instead of creating another trade.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, NetworkError, call, type Intent, type Quote } from './api';
import { randomId } from './format';
import { signTransaction, type FixtureWallet } from './wallet';

interface Stored { clientIntentId: string; quoteId: string; kind: Quote['kind']; intentId?: string; signedAtMs?: number }
const keyFor = (owner: string) => `hb.active-intent.${owner}`;
const read = (owner: string): Stored | null => { try { return JSON.parse(localStorage.getItem(keyFor(owner)) ?? 'null'); } catch { return null; } };
const write = (owner: string, v: Stored | null) => (v ? localStorage.setItem(keyFor(owner), JSON.stringify(v)) : localStorage.removeItem(keyFor(owner)));

export interface IntentFlow {
  intent: Intent | null;
  /** The browser sent the signed transaction but never saw the reply. */
  responseLost: boolean;
  busy: boolean;
  error: ApiError | null;
  begin(q: Quote): Promise<void>;
  approve(): Promise<void>;
  reject(): Promise<void>;
  check(): Promise<void>;
  dismiss(): void;
}

export function useIntentFlow(owner: string | null, wallet: FixtureWallet | null, onUnauthorized: () => void): IntentFlow {
  const [intent, setIntent] = useState<Intent | null>(null);
  const [responseLost, setLost] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const sending = useRef(false);

  const handle = useCallback((e: unknown) => {
    if (e instanceof ApiError) { if (e.status === 401) onUnauthorized(); setError(e); return; }
    if (e instanceof NetworkError) { setError(new ApiError(0, 'network', 'No response from the local server. Check status before doing anything else.')); return; }
    throw e;
  }, [onUnauthorized]);

  const check = useCallback(async () => {
    if (!owner) return;
    const stored = read(owner);
    if (!stored) return;
    setError(null);
    try {
      const it = await call<Intent>('GET', `/v1/intents/by-client/${stored.clientIntentId}`);
      setIntent(it); setLost(false);
      if (it.intentId !== stored.intentId) write(owner, { ...stored, intentId: it.intentId });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'intent-not-found') { write(owner, null); setIntent(null); setLost(false); return; }
      handle(e);
    }
  }, [owner, handle]);

  // Resume on sign-in or reload: the stored client id first, then anything pending on the server.
  useEffect(() => {
    setIntent(null); setLost(false); setError(null);
    if (!owner) return;
    (async () => {
      if (read(owner)) return check();
      try {
        const { intents } = await call<{ intents: Intent[] }>('GET', '/v1/intents/pending');
        const it = intents[0];
        if (it) { write(owner, { clientIntentId: it.clientIntentId, quoteId: it.quoteId, kind: it.kind, intentId: it.intentId }); setIntent(it); }
      } catch (e) { handle(e); }
    })();
  }, [owner, check, handle]);

  // Other tabs: follow the same stored intent.
  useEffect(() => {
    if (!owner) return;
    const onStorage = (ev: StorageEvent) => {
      if (ev.key !== keyFor(owner)) return;
      if (ev.newValue) void check(); else { setIntent(null); setLost(false); }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [owner, check]);

  // Poll the original intent while the chain is deciding. "unknown" waits for an explicit check.
  useEffect(() => {
    if (!intent || intent.terminal || responseLost || ['awaiting-signature', 'unknown'].includes(intent.state)) return;
    const t = setInterval(async () => {
      try { setIntent(await call<Intent>('GET', `/v1/intents/${intent.intentId}`)); } catch (e) { if (!(e instanceof NetworkError)) handle(e); }
    }, 1000);
    return () => clearInterval(t);
  }, [intent, responseLost, handle]);

  const begin = useCallback(async (q: Quote) => {
    if (!owner) return;
    const existing = read(owner);
    if (existing && intent && !intent.terminal) { setError(new ApiError(409, 'intent-active', 'Finish or check the current intent first.')); return; }
    const stored: Stored = { clientIntentId: randomId(), quoteId: q.quoteId, kind: q.kind };
    write(owner, stored); // durable before the request
    setBusy(true); setError(null);
    try {
      const it = await call<Intent>('POST', '/v1/intents', { clientIntentId: stored.clientIntentId, quoteId: q.quoteId });
      write(owner, { ...stored, intentId: it.intentId });
      setIntent(it); setLost(false);
    } catch (e) {
      if (e instanceof ApiError) write(owner, null);
      handle(e);
      if (e instanceof NetworkError) await check();
    } finally { setBusy(false); }
  }, [owner, intent, handle, check]);

  const approve = useCallback(async () => {
    if (!owner || !wallet || !intent?.messageB64 || sending.current) return;
    sending.current = true; setBusy(true); setError(null);
    try {
      const signedTransaction = signTransaction(wallet, intent.messageB64);
      const stored = read(owner);
      if (stored) write(owner, { ...stored, signedAtMs: Date.now() });
      setIntent(await call<Intent>('POST', `/v1/intents/${intent.intentId}/signed`, { signedTransaction }));
    } catch (e) {
      if (e instanceof NetworkError) setLost(true); // not a failure: the original may have landed
      else handle(e);
    } finally { sending.current = false; setBusy(false); }
  }, [owner, wallet, intent, handle]);

  const reject = useCallback(async () => {
    if (!intent) return;
    try { setIntent(await call<Intent>('POST', `/v1/intents/${intent.intentId}/reject`, {})); } catch (e) { handle(e); }
  }, [intent, handle]);

  const dismiss = useCallback(() => {
    if (!owner || (intent && !intent.terminal) || responseLost) return;
    write(owner, null); setIntent(null); setError(null);
  }, [owner, intent, responseLost]);

  return { intent, responseLost, busy, error, begin, approve, reject, check, dismiss };
}
