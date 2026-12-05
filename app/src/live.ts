// Live snapshots from GET /v1/stream (server-sent events read through fetch, so the session token stays
// in the Authorization header). Reconnects with backoff; while disconnected the caller polls instead.
import { useEffect, useRef, useState } from 'react';
import type { Snapshot } from './api';

export interface Live { snapshot: Snapshot | null; connected: boolean; receivedAtMs: number | null; sessionEnded: boolean }

export function useLiveStream(token: string | null, onSessionEnded: () => void): Live {
  const [state, setState] = useState<Live>({ snapshot: null, connected: false, receivedAtMs: null, sessionEnded: false });
  const ended = useRef(onSessionEnded);
  ended.current = onSessionEnded;

  useEffect(() => {
    let stopped = false, attempt = 0, retry: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    setState(s => ({ ...s, snapshot: null, connected: false, sessionEnded: false }));

    async function run() {
      try {
        const res = await fetch('/v1/stream', { headers: token ? { authorization: `Bearer ${token}` } : {}, cache: 'no-store', signal: abort.signal });
        if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
        const reader = res.body.getReader(), dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, i); buf = buf.slice(i + 2);
            const event = /^event: (.*)$/m.exec(frame)?.[1], data = /^data: (.*)$/m.exec(frame)?.[1];
            if (!event || !data) continue; // comments are keep-alives
            if (event === 'snapshot') {
              const snap = JSON.parse(data) as Snapshot;
              // A token the server no longer accepts comes back as an anonymous stream: treat as signed out.
              if (token && !snap.wallet) { setState(s => ({ ...s, sessionEnded: true })); ended.current(); return; }
              attempt = 0;
              setState({ snapshot: snap, connected: true, receivedAtMs: Date.now(), sessionEnded: false });
            } else if (event === 'session-ended') {
              setState(s => ({ ...s, connected: false, sessionEnded: true })); ended.current(); return;
            }
          }
        }
      } catch { /* fall through to reconnect */ }
      if (stopped) return;
      setState(s => ({ ...s, connected: false }));
      retry = setTimeout(run, Math.min(8000, 1000 * 2 ** attempt++));
    }
    run();
    return () => { stopped = true; abort.abort(); clearTimeout(retry); };
  }, [token]);

  return state;
}
