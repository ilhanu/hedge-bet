import { useEffect, useState } from 'react';
import { call } from './api';
import { utc } from './format';

interface Control { scenario: string; scenarios: string[]; clockOffsetMs: number; successorMissing: boolean; thinPools: boolean; entriesPaused: boolean; dropNextSubmitResponse: boolean }

/** Fixture-only controls for exercising failure paths. Not present in a devnet or live build. */
export function DevPanel({ serverNow, onChange }: { serverNow: number; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const [c, setC] = useState<Control | null>(null);
  useEffect(() => { if (open) call<Control>('GET', '/fixture/control').then(setC).catch(() => setC(null)); }, [open]);
  const set = async (patch: Partial<Control>) => { setC(await call<Control>('POST', '/fixture/control', patch)); onChange(); };
  const toNextExpiry = (secondsBefore: number) => {
    const nextT = Math.ceil((serverNow / 1000 + 1) / 900) * 900 * 1000;
    return set({ clockOffsetMs: (c?.clockOffsetMs ?? 0) + Math.round(nextT - secondsBefore * 1000 - serverNow) });
  };
  return (
    <aside className={`app-dev ${open ? 'is-open' : ''}`} aria-label="Fixture controls">
      <button type="button" className="app-dev-toggle" onClick={() => setOpen(!open)} aria-expanded={open} data-testid="dev-toggle">Fixture controls</button>
      {open && c && (
        <div className="app-col">
          <span className="hb-caption">Fixture clock {utc(serverNow)}</span>
          <label className="app-select">Next send
            <select value={c.scenario} onChange={e => set({ scenario: e.target.value })} data-testid="dev-scenario">
              {c.scenarios.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
          {([['entriesPaused', 'Pause new entries'], ['successorMissing', 'Next market not seeded'], ['thinPools', 'Thin pools'], ['dropNextSubmitResponse', 'Drop next submit reply (browser)']] as const).map(([k, label]) => (
            <label key={k} className="app-check"><input type="checkbox" checked={c[k]} onChange={e => set({ [k]: e.target.checked })} data-testid={`dev-${k}`} />{label}</label>
          ))}
          <div className="app-row app-wrap">
            <button type="button" onClick={() => set({ clockOffsetMs: c.clockOffsetMs + 60_000 })}>+1 min</button>
            <button type="button" onClick={() => toNextExpiry(60)} data-testid="dev-to-buffer">60 s before expiry</button>
            <button type="button" onClick={() => toNextExpiry(-45)} data-testid="dev-past-expiry">45 s after expiry</button>
            <button type="button" onClick={() => set({ clockOffsetMs: 0 })}>Reset clock</button>
          </div>
        </div>
      )}
    </aside>
  );
}
