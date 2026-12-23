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
   * Drops what is left unsaved, once the session really has ended. Not before:
   * a sign-out can fail, and the owner is then still on the page with their work.
   */
  discardAfterSignOut(): void;
  /**
   * Discards pending drafts and writes without prompting so nothing is written
   * during or after account deletion.
   */
  discardForAccountDelete(): void;
  /**
   * Puts the page back in charge of its work when a sign-out or an account
   * deletion fails: the exit guards apply again, and edits a failed deletion had
   * dropped count as unsaved again rather than being shown as if they were safe.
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
  /** Drops any uncommitted field drafts on sign-out or account deletion. */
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
 * - Detects when a different User signs in (`wrongUser`) so nothing is written,
 *   the save line shows the `not-found` wording, and the page hides the project,
 *   which is not theirs to see. It stays mounted: the owner signing back in
 *   finds the unsaved work where it was.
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
  /** Whether edits still on the page were dropped for an account deletion. */
  const droppedForDeleteRef = useRef(false);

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
      // Still waiting: the owner may yet sign back in over this User.
      awaitingSignInRef.current = true;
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
    proceed?.();
  }, []);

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
            // Text can be typed into a field while the write is settling.
            if (hasDraftRef.current) {
              pendingSignOutRef.current = proceed;
              setSignOutPromptOpen(true);
              return;
            }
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
      discardAfterSignOut() {
        leavingRef.current = true;
        onDiscardDraftsRef.current?.();
        autosave.abandonPendingWrite();
      },
      discardForAccountDelete() {
        leavingRef.current = true;
        droppedForDeleteRef.current = true;
        pendingSignOutRef.current = null;
        setSignOutPromptOpen(false);
        onDiscardDraftsRef.current?.();
        autosave.abandonPendingWrite();
      },
      cancelLeave() {
        leavingRef.current = false;
        if (!droppedForDeleteRef.current) return;
        droppedForDeleteRef.current = false;
        // Dirties the record only where it differs from what the server holds.
        autosave.mutate((current) => ({ ...current }));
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
