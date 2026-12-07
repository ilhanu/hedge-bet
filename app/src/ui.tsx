// Small app-level UI primitives: icons, toasts, status dot, menus. Design tokens come from the
// design system; these fill the gaps (account menu, toasts, modal) the DS bundle does not cover.
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

const PATHS: Record<string, ReactNode> = {
  wallet: <><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H18a1 1 0 0 1 1 1v2" /><path d="M3 7.5v10A2.5 2.5 0 0 0 5.5 20H20a1 1 0 0 0 1-1v-9a1 1 0 0 0-1-1H5.5A2.5 2.5 0 0 1 3 7.5Z" /><circle cx="16.5" cy="14.5" r="1.2" fill="currentColor" stroke="none" /></>,
  copy: <><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h8" /></>,
  external: <><path d="M14 4h6v6" /><path d="M20 4 11 13" /><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" /></>,
  logout: <><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3" /><path d="M10 16l-4-4 4-4" /><path d="M6 12h10" /></>,
  chevron: <path d="m6 9 6 6 6-6" />,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  x: <><path d="M6 6l12 12" /><path d="M18 6 6 18" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5" /><path d="M12 8h.01" /></>,
  alert: <><path d="M12 3 2.5 20h19L12 3Z" /><path d="M12 10v4" /><path d="M12 17h.01" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>,
  moon: <path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z" />,
  drop: <path d="M12 3s6 6.4 6 11a6 6 0 0 1-12 0c0-4.6 6-11 6-11Z" />,
  github: <path d="M9 19c-4 1.3-4-2-6-2.5m12 4.5v-3.4a3 3 0 0 0-.8-2.3c2.7-.3 5.5-1.3 5.5-6a4.7 4.7 0 0 0-1.3-3.2 4.3 4.3 0 0 0-.1-3.2s-1-.3-3.4 1.3a11.6 11.6 0 0 0-6 0C6.5 2.6 5.5 2.9 5.5 2.9a4.3 4.3 0 0 0-.1 3.2A4.7 4.7 0 0 0 4 9.3c0 4.6 2.8 5.7 5.5 6a3 3 0 0 0-.8 2.3V21" />,
  shield: <><path d="M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6L12 3Z" /><path d="m9 12 2 2 4-4" /></>,
  spark: <path d="M3 17l5-5 4 4 8-8M15 8h5v5" />,
};
export function Icon({ name, size = 16, className }: { name: keyof typeof PATHS | string; size?: number; className?: string }) {
  return (
    <svg className={'ui-icon ' + (className ?? '')} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}
export const Spinner = ({ size = 14 }: { size?: number }) => <span className="ui-spin" style={{ width: size, height: size }} aria-hidden="true" />;

/* ---------- Toasts ---------- */
export type ToastTone = 'success' | 'error' | 'info';
export interface Toast { id: number; tone: ToastTone; title: string; body?: string; href?: string; hrefLabel?: string }
let toasts: Toast[] = [];
let seq = 0;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
export function toast(t: Omit<Toast, 'id'>, ms = t.tone === 'error' ? 12_000 : 7_000) {
  const id = ++seq;
  toasts = [...toasts.slice(-3), { ...t, id }]; emit();
  if (ms > 0) setTimeout(() => dismiss(id), ms);
  return id;
}
export function dismiss(id: number) { toasts = toasts.filter((t) => t.id !== id); emit(); }
const subscribeToasts = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
const getToasts = () => toasts;
export function Toaster() {
  const list = useSyncExternalStore(subscribeToasts, getToasts);
  return (
    <div className="ui-toasts" role="region" aria-label="Notifications">
      {list.map((t) => (
        <div key={t.id} className={'ui-toast is-' + t.tone} role={t.tone === 'error' ? 'alert' : 'status'}>
          <Icon name={t.tone === 'success' ? 'check' : t.tone === 'error' ? 'alert' : 'info'} size={18} className="ui-toast-icon" />
          <div className="ui-toast-text">
            <strong>{t.title}</strong>
            {t.body && <span>{t.body}</span>}
            {t.href && <a href={t.href} target="_blank" rel="noreferrer">{t.hrefLabel ?? 'View transaction'} <Icon name="external" size={12} /></a>}
          </div>
          <button className="ui-iconbtn" onClick={() => dismiss(t.id)} aria-label="Dismiss"><Icon name="x" size={14} /></button>
        </div>
      ))}
    </div>
  );
}

/* ---------- Status dot ---------- */
export function StatusDot({ status, label }: { status: 'live' | 'connecting' | 'reconnecting' | 'offline'; label?: string }) {
  const text = label ?? (status === 'live' ? 'Live' : status === 'offline' ? 'Offline' : status === 'connecting' ? 'Connecting' : 'Reconnecting');
  return <span className={'ui-status is-' + status}><i aria-hidden="true" />{text}</span>;
}

/* ---------- Popover menu ---------- */
export function useDismiss<T extends HTMLElement>(open: boolean, close: () => void) {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) close(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('pointerdown', onDown); document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, close]);
  return ref;
}

/** Copy to clipboard with a short-lived "copied" flag. */
export function useCopy(): [boolean, (text: string) => void] {
  const [done, setDone] = useState(false);
  return [done, (text: string) => { navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }).catch(() => {}); }];
}

/** Deterministic two-colour avatar from an address. */
export function Avatar({ seed, size = 22 }: { seed: string; size?: number }) {
  let h = 0; for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const a = h % 360, b = (a + 70 + (h >> 9) % 100) % 360;
  return <span className="ui-avatar" style={{ width: size, height: size, background: 'linear-gradient(135deg, hsl(' + a + ' 70% 58%), hsl(' + b + ' 70% 42%))' }} aria-hidden="true" />;
}
