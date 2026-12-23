import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { RefObject } from 'react';
import type { AuthState } from '../auth';
import type { Autosave } from '../projects/autosave';
import { ProjectsError } from '../projects/errors';

/**
 * Coordinates sign-out and account deletion with an open owner-only project
 * session (`ProjectPage` or `MarkingsPage`, T127).
 */
export interface ActiveSessionGuard {
  /**
   * Prepares to sign out: settles any pending/in-flight autosave first, or opens
   * the sign-out leave prompt if there is work the owner would lose (or settling
   * failed). Calls `proceed` only when sign-out should go ahead.
   */
  prepareSignOut(proceed: () => void): void;
  /**
   * Discards pending drafts and writes without prompting so nothing is written
   * during or after account deletion.
   */
  discardForAccountDelete(): void;
  /**
   * Clears the leave bypass when a sign-out or account deletion fails without
   * leaving the signed-in state.
   */
  cancelLeave(): void;
}

export interface UseSessionAuthOptions {
  autosave: Autosave;
  authState: AuthState;
  /** Mutable owner user ID captured when the session opened (survives sign-out). */
  ownerUserIdRef: RefObject<string | null>;
  /** Shared ref read synchronously by the autosave write guard to block wrong-user writes. */
  wrongUserRef: RefObject<boolean>;
  /** Whether the surface holds uncommitted field drafts that count as work to lose. */
  hasDraft?: boolean;
  /** Drops any uncommitted field drafts before leaving on discard or delete. */
  onDiscardDrafts?: () => void;
  /** Registers this session's guard with the app shell while mounted. */
  onRegisterGuard?: (guard: ActiveSessionGuard | null) => void;
}

export interface SessionAuthResult {
  wrongUser: boolean;
  sessionRestored: boolean;
  signOutPromptOpen: boolean;
  stayFromSignOut: () => void;
  discardAndSignOut: () => void;
  /** Ref set synchronously before programmatic sign-out/delete navigation so useBlocker never intercepts it. */
  leavingRef: RefObject<boolean>;
}

/**
 * Tracks session ownership, loss, and return for an open owner-only editing
 * session (T127):
 * - Detects when a different User signs in (`wrongUser`) so nothing is written
 *   and the save line shows the `not-found` wording.
 * - Detects when the same User returns after a `not-signed-in` error: in `auto`
 *   mode retries `autosave.flush()` automatically; in `manual` mode marks
 *   `sessionRestored` so Save changes becomes available again.
 * - Registers the sign-out / delete-account guard with the app shell.
 */
export function useSessionAuth({
  autosave,
  authState,
  ownerUserIdRef,
  wrongUserRef,
  hasDraft = false,
  onDiscardDrafts,
  onRegisterGuard,
}: UseSessionAuthOptions): SessionAuthResult {
  const status = useSyncExternalStore(autosave.subscribe, autosave.status);
  const error = status === 'error' ? autosave.error() : null;
  const isNotSignedIn = error instanceof ProjectsError && error.code === 'not-signed-in';

  const [sessionRestored, setSessionRestored] = useState(false);
  const [signOutPromptOpen, setSignOutPromptOpen] = useState(false);
  const pendingSignOutRef = useRef<(() => void) | null>(null);
  const settlingSignOutRef = useRef(false);
  const mountedRef = useRef(true);
  const leavingRef = useRef(false);
  const awaitingSignInRef = useRef(false);

  const hasDraftRef = useRef(hasDraft);
  hasDraftRef.current = hasDraft;
  const onDiscardDraftsRef = useRef(onDiscardDrafts);
  onDiscardDraftsRef.current = onDiscardDrafts;

  // Capture the owner id once if the session was still restoring at mount (and
  // before any not-signed-in failure).
  if (ownerUserIdRef.current === null && authState.kind === 'signed-in' && !isNotSignedIn) {
    ownerUserIdRef.current = authState.user.id;
  }

  const wrongUser =
    ownerUserIdRef.current !== null &&
    authState.kind === 'signed-in' &&
    authState.user.id !== ownerUserIdRef.current;
  wrongUserRef.current = wrongUser;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Track session loss during/before a not-signed-in failure, and react once
  // the same User returns.
  useEffect(() => {
    if (status !== 'error' || !isNotSignedIn) {
      awaitingSignInRef.current = false;
      setSessionRestored(false);
      return;
    }
    if (authState.kind !== 'signed-in') {
      awaitingSignInRef.current = true;
      setSessionRestored(false);
      return;
    }
    if (wrongUser) {
      awaitingSignInRef.current = false;
      setSessionRestored(false);
      return;
    }
    if (!awaitingSignInRef.current) return;
    awaitingSignInRef.current = false;
    if (autosave.mode === 'auto') {
      void autosave.flush().catch(() => {});
    } else {
      setSessionRestored(true);
    }
  }, [autosave, authState.kind, isNotSignedIn, status, wrongUser]);

  const stayFromSignOut = useCallback((): void => {
    pendingSignOutRef.current = null;
    setSignOutPromptOpen(false);
  }, []);

  const discardAndSignOut = useCallback((): void => {
    const proceed = pendingSignOutRef.current;
    pendingSignOutRef.current = null;
    setSignOutPromptOpen(false);
    leavingRef.current = true;
    onDiscardDraftsRef.current?.();
    autosave.abandonPendingWrite();
    proceed?.();
  }, [autosave]);

  useEffect(() => {
    if (onRegisterGuard === undefined) return;
    const guard: ActiveSessionGuard = {
      prepareSignOut(proceed) {
        if (settlingSignOutRef.current) return;
        const currentStatus = autosave.status();
        const uncommitted =
          hasDraftRef.current ||
          currentStatus === 'dirty' ||
          currentStatus === 'saving' ||
          currentStatus === 'error' ||
          currentStatus === 'conflict';
        const needsPrompt =
          hasDraftRef.current ||
          (uncommitted &&
            (autosave.mode === 'manual' ||
              currentStatus === 'error' ||
              currentStatus === 'conflict'));
        if (needsPrompt) {
          pendingSignOutRef.current = proceed;
          setSignOutPromptOpen(true);
          return;
        }
        settlingSignOutRef.current = true;
        void autosave.flush().then(
          () => {
            settlingSignOutRef.current = false;
            if (!mountedRef.current) return;
            leavingRef.current = true;
            proceed();
          },
          () => {
            settlingSignOutRef.current = false;
            if (!mountedRef.current) return;
            pendingSignOutRef.current = proceed;
            setSignOutPromptOpen(true);
          },
        );
      },
      discardForAccountDelete() {
        leavingRef.current = true;
        pendingSignOutRef.current = null;
        setSignOutPromptOpen(false);
        onDiscardDraftsRef.current?.();
        autosave.abandonPendingWrite();
      },
      cancelLeave() {
        leavingRef.current = false;
      },
    };
    onRegisterGuard(guard);
    return () => {
      onRegisterGuard(null);
    };
  }, [autosave, onRegisterGuard]);

  return {
    wrongUser,
    sessionRestored,
    signOutPromptOpen,
    stayFromSignOut,
    discardAndSignOut,
    leavingRef,
  };
}
