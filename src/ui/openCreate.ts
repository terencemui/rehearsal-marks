import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';

/**
 * Router state asking `/projects` to open its create form on arrival — carried
 * by the navbar's New project link (T147).
 */
export const OPEN_CREATE_STATE = { openCreate: true } as const;

function asksToOpenCreate(state: unknown): boolean {
  return (
    typeof state === 'object' &&
    state !== null &&
    'openCreate' in state &&
    state.openCreate === true
  );
}

/**
 * Whether the user arrived through the New project link: read once, on mount,
 * then cleared from the history entry, which would otherwise reopen a cancelled
 * form on reload or Back. Everything `/projects` settles on takes the ask — the
 * signed-out landing too, so one made while the session was still being
 * restored does not wait there and open the form at a later sign-in.
 */
export function useOpenCreateAsk(): boolean {
  const navigate = useNavigate();
  const { pathname, search, state } = useLocation();
  const asked = asksToOpenCreate(state);
  const [askedOnArrival] = useState(asked);
  useEffect(() => {
    if (!asked) return;
    void navigate({ pathname, search }, { replace: true, state: null, preventScrollReset: true });
  }, [asked, navigate, pathname, search]);
  return askedOnArrival;
}
