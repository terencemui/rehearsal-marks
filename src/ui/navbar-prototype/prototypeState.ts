// PROTOTYPE. In-memory only; the URL's ?variant= and ?auth= win when present.
import type { AuthState } from '../../auth';

export const VARIANTS = {
  A: 'Create by the logo (as built)',
  B: 'Create by the account',
  C: 'Create with the search',
  D: 'Search on the left',
} as const;
export type Variant = keyof typeof VARIANTS;

export const SESSIONS = {
  in: 'Signed in',
  long: 'Long name',
  out: 'Signed out',
  restoring: 'Restoring',
  notice: 'Sign-in failed',
} as const;
export type Session = keyof typeof SESSIONS;

const params = new URLSearchParams(window.location.search);
export const initialVariant: Variant =
  (params.get('variant') ?? 'A') in VARIANTS ? ((params.get('variant') ?? 'A') as Variant) : 'A';
export const initialSession: Session =
  (params.get('auth') ?? 'in') in SESSIONS ? ((params.get('auth') ?? 'in') as Session) : 'in';

export function authStateOf(session: Session): AuthState {
  if (session === 'out') return { kind: 'anonymous' };
  if (session === 'notice') return { kind: 'anonymous', notice: 'Google sign-in did not finish. Please try again.' };
  if (session === 'restoring') return { kind: 'restoring' };
  const name = session === 'long' ? 'Maximiliana Featherstonehaugh-Cholmondeley' : 'Ava Cellist';
  return { kind: 'signed-in', user: { id: 'u1', name, email: 'ava@example.com' } };
}

let variant = initialVariant;
const listeners = new Set<() => void>();
export const variantStore = {
  get: () => variant,
  set(next: Variant) {
    variant = next;
    listeners.forEach((listener) => listener());
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
};
