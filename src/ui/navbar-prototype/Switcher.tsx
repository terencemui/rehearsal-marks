// PROTOTYPE: the floating bar. ← and → change the variant. ?bar=0 hides it.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { initialSession, SESSIONS, VARIANTS, variantStore } from './prototypeState';
import type { Session, Variant } from './prototypeState';
import './prototype.css';

const KEYS = Object.keys(VARIANTS) as Variant[];
const hidden = new URLSearchParams(window.location.search).get('bar') === '0';

function writeUrl(key: string, value: string) {
  const url = new URL(window.location.href);
  url.searchParams.set(key, value);
  window.history.replaceState(window.history.state, '', url);
}

export function Switcher({ onSession }: { onSession: (session: Session) => void }) {
  const variant = useSyncExternalStore(variantStore.subscribe, variantStore.get);
  const [session, setSession] = useState<Session>(initialSession);

  function step(by: number) {
    const next = KEYS[(KEYS.indexOf(variantStore.get()) + by + KEYS.length) % KEYS.length];
    variantStore.set(next);
    writeUrl('variant', next);
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.target as HTMLElement).closest('input, textarea, select, [contenteditable]')) return;
      if (event.key === 'ArrowLeft') step(-1);
      if (event.key === 'ArrowRight') step(1);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  if (hidden) return null;
  return (
    <div className="pv-switcher">
      <button type="button" aria-label="Previous variant" onClick={() => step(-1)}>←</button>
      <span className="pv-label">
        {variant}: {VARIANTS[variant]}
      </span>
      <button type="button" aria-label="Next variant" onClick={() => step(1)}>→</button>
      <select
        aria-label="Session"
        value={session}
        onChange={(event) => {
          const next = event.target.value as Session;
          setSession(next);
          onSession(next);
          writeUrl('auth', next);
        }}
      >
        {Object.entries(SESSIONS).map(([key, label]) => (
          <option key={key} value={key}>{label}</option>
        ))}
      </select>
    </div>
  );
}
