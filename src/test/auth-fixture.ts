import { vi } from 'vitest';
import { createAuthController } from '../auth';
import type { AuthController, SupabaseAuth, User } from '../auth';

/**
 * Test double for the SupabaseAuth seam — the one seam the auth controller
 * drives, faked the way the audio tests fake `window.YT`. The backend starts
 * anonymous and succeeds by default; `setUser` lets a test publish a session
 * the way the real backend's sign-in round-trip would, and `failNextSignIn` /
 * `failNextSignOut` exercise the degrade-to-anonymous paths.
 */
export interface MockAuthBackend extends SupabaseAuth {
  /** The session as the backend would hold it after a sign-in round-trip. */
  setUser(user: User | null): void;
  /** The next sign-in rejects — a provider or network failure. */
  failNextSignIn(): void;
  /** The next sign-out rejects. */
  failNextSignOut(): void;
  /** The next account deletion rejects — a backend failure. */
  failNextAccountDelete(): void;
  /** Resolves a held getSession restore. */
  resolveRestore(user: User | null): void;
  /** Rejects a held getSession restore. */
  rejectRestore(error?: Error): void;
}

export interface MockAuthOptions {
  /** Hold the initial getSession restore open until resolveRestore/rejectRestore is called. */
  holdRestore?: boolean;
  /** Seed the startup OAuth-error failure notice. */
  signInFailed?: boolean;
}

export function mockAuthBackend(options: MockAuthOptions = {}): MockAuthBackend {
  let user: User | null = null;
  let nextSignInFails = false;
  let nextSignOutFails = false;
  let nextDeleteFails = false;
  let restorePending = Boolean(options.holdRestore);
  let resolveHeldRestore: ((value: User | null) => void) | null = null;
  let rejectHeldRestore: ((error: Error) => void) | null = null;
  const heldRestore = restorePending
    ? new Promise<User | null>((resolve, reject) => {
        resolveHeldRestore = resolve;
        rejectHeldRestore = reject;
      })
    : null;
  const listeners = new Set<(user: User | null) => void>();

  return {
    getSession: vi.fn(async () => {
      if (restorePending && heldRestore !== null) {
        restorePending = false;
        return heldRestore;
      }
      return user;
    }),
    onAuthStateChange: vi.fn((listener) => {
      listeners.add(listener);
      return { unsubscribe: () => listeners.delete(listener) };
    }),
    signInWithGoogle: vi.fn(async () => {
      if (nextSignInFails) {
        nextSignInFails = false;
        throw new Error('google sign-in failed');
      }
      // The real flow redirects away and the session lands through the
      // session events on return; tests drive that with setUser.
    }),
    signInWithGoogleInNewTab: vi.fn(async () => {
      if (nextSignInFails) {
        nextSignInFails = false;
        throw new Error('google sign-in failed');
      }
      return 'opened' as const;
    }),
    signOut: vi.fn(async () => {
      if (nextSignOutFails) {
        nextSignOutFails = false;
        // supabase-js removes the local session (firing SIGNED_OUT) before
        // reporting the API error — mirror that ordering so the controller's
        // failure path is tested against the real shape of a failure.
        user = null;
        for (const listener of listeners) listener(null);
        throw new Error('sign-out failed');
      }
      user = null;
      for (const listener of listeners) listener(null);
    }),
    deleteAccount: vi.fn(async () => {
      if (nextDeleteFails) {
        nextDeleteFails = false;
        // A failed deletion changes nothing server-side: the session stays.
        throw new Error('account deletion failed');
      }
      // The account is gone: the backend's own session is dead, and the
      // controller lands anonymous from its own success path.
      user = null;
      for (const listener of listeners) listener(null);
    }),
    setUser(next) {
      user = next;
      for (const listener of listeners) listener(next);
    },
    failNextSignIn() {
      nextSignInFails = true;
    },
    failNextSignOut() {
      nextSignOutFails = true;
    },
    failNextAccountDelete() {
      nextDeleteFails = true;
    },
    resolveRestore(next) {
      user = next;
      resolveHeldRestore?.(next);
      resolveHeldRestore = null;
      rejectHeldRestore = null;
    },
    rejectRestore(error = new Error('restore failed')) {
      rejectHeldRestore?.(error);
      resolveHeldRestore = null;
      rejectHeldRestore = null;
    },
  };
}

/**
 * A controller over a fresh fake backend, with the backend to drive it. An
 * `initialUser` seeds the backend before the controller restores its session
 * — a test's way to render already signed in, the way a refresh of a
 * restored session does, without a sign-in click.
 */
export function mockAuth(
  initialUser: User | null = null,
  options: MockAuthOptions = {},
): { controller: AuthController; backend: MockAuthBackend } {
  const backend = mockAuthBackend(options);
  if (initialUser !== null && !options.holdRestore) backend.setUser(initialUser);
  return {
    controller: createAuthController(backend, { signInFailed: options.signInFailed }),
    backend,
  };
}
