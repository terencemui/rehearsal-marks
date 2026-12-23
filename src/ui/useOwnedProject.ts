import { useEffect, useRef, useState } from 'react';
import type { AuthState } from '../auth';
import type { ProjectsApi } from '../projects/api';
import type { ServerProject } from '../projects/types';

type ReadState =
  | { kind: 'loading' }
  | { kind: 'owned'; id: string; project: ServerProject }
  | { kind: 'not-owned'; id: string }
  | { kind: 'missing'; id: string; authUserId: string | null }
  | { kind: 'failed'; id: string };

/**
 * The resolved state of an owner-only project route (`/projects/:id` or
 * `/projects/:id/markings`) for the current routed id (T124).
 */
export type OwnedProjectResult =
  | { kind: 'loading' }
  | { kind: 'owned'; project: ServerProject }
  | { kind: 'not-owned'; id: string }
  | { kind: 'missing'; showSignIn: boolean }
  | { kind: 'failed' };

export interface UseOwnedProjectOptions {
  /** The routed project id from `useParams`. */
  id: string | undefined;
  /** The server-project surface — ownership is read from its session. */
  projectsApi: ProjectsApi;
  /** The shell's auth state — used only for the missing-project sign-in prompt and re-read. */
  authState: AuthState;
  /** The workspace's failure channel — reports read failures other than missing. */
  onNotice: (notice: string | null) => void;
}

/**
 * Reads a project for an owner-only page (`ProjectPage` or `MarkingsPage`) and
 * decides whether the caller may open it, should be sent to `/gallery/:id`, or
 * sees the not-found page (T124).
 *
 * Ownership is decided once when the page loads its record, from the projects
 * client's own session rather than from the shell's auth state. Losing or
 * changing the session after the record has opened does not re-read or tear
 * down the open editor; appearing as signed-in while the record is missing
 * re-reads so an owner's private or pending project opens as soon as sign-in
 * settles.
 */
export function useOwnedProject({
  id,
  projectsApi,
  authState,
  onNotice,
}: UseOwnedProjectOptions): OwnedProjectResult {
  const [state, setState] = useState<ReadState>({ kind: 'loading' });
  const [readAttempt, setReadAttempt] = useState(0);

  const authUserId = authState.kind === 'signed-in' ? authState.user.id : null;
  const authUserIdRef = useRef<string | null>(authUserId);
  authUserIdRef.current = authUserId;

  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;

  /**
   * The routed id as of the latest render. A read's resolution is compared
   * against this, not just the effect's `cancelled` flag: the cleanup that
   * flips `cancelled` runs in React's deferred passive-effect flush, so a
   * slow read for the previous id can resolve in the microtask window
   * between the commit of the new id and that flush — and must not settle
   * under the new URL.
   */
  const idRef = useRef(id);
  idRef.current = id;

  useEffect(() => {
    if (id === undefined) return;
    let cancelled = false;
    const startedForUserId = authUserIdRef.current;
    // A new id (or post-sign-in re-read) starts fresh.
    setState({ kind: 'loading' });
    void projectsApi
      .getProject(id)
      .then((result) => {
        if (cancelled || idRef.current !== id) return;
        // The read answered, so an earlier failure to open is over (T128).
        onNoticeRef.current(null);
        if (result.kind === 'missing') {
          setState({ kind: 'missing', id, authUserId: startedForUserId });
          return;
        }
        if (result.kind === 'not-owned') {
          setState({ kind: 'not-owned', id });
          return;
        }
        setState({ kind: 'owned', id, project: result.project });
      })
      .catch(() => {
        if (cancelled || idRef.current !== id) return;
        onNoticeRef.current("Couldn't open that project. Try again.");
        setState({ kind: 'failed', id });
      });
    return () => {
      cancelled = true;
    };
  }, [id, projectsApi, readAttempt]);

  // When a session appears while the page is showing "not found", re-read so a
  // private or pending project owned by that User opens without a manual reload.
  // An open project (`state.kind === 'owned'`) is never disturbed.
  useEffect(() => {
    if (state.kind !== 'missing' || state.id !== id) return;
    if (authUserId === null) {
      if (state.authUserId !== null) {
        setState({ kind: 'missing', id, authUserId: null });
      }
      return;
    }
    if (state.authUserId !== authUserId) {
      setReadAttempt((n) => n + 1);
    }
  }, [state, id, authUserId]);

  if (id === undefined) return { kind: 'failed' };
  // Never expose a previous route's outcome under a new id while the fresh read
  // is still starting.
  if (state.kind === 'loading' || state.id !== id) return { kind: 'loading' };
  if (state.kind === 'failed') return { kind: 'failed' };
  if (state.kind === 'not-owned') return { kind: 'not-owned', id };
  if (state.kind === 'owned') return { kind: 'owned', project: state.project };

  // Missing row: wait for auth restore to settle before painting either
  // message, and hold back while a newly arrived session triggers a re-read.
  if (authState.kind === 'restoring') return { kind: 'loading' };
  if (authUserId !== null && state.authUserId !== authUserId) return { kind: 'loading' };
  return { kind: 'missing', showSignIn: authState.kind === 'anonymous' };
}
