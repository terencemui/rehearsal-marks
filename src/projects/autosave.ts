import { returnsToReview } from './types';
import type { ProjectVisibility, PublicationStatus, ServerProject, ProjectUpdate } from './types';

/**
 * The save-state line's vocabulary: `dirty` and `saving` both read as
 * "Saving…" in the UI; `saved-review` is a save that returned a public
 * project to the review queue (T52), reading as "back to review"; `error` is
 * the one failure state the user must see. In `auto` mode no user-facing save
 * exists — `flush` settles pending writes on session exit, page teardown, and
 * the error card's retry; in `manual` mode the Save control is that flush, and
 * it is the only write there is.
 */
export type SaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'saved-review' | 'error';

/**
 * How a pending write is settled (ADR-0007). `auto` is the app's everywhere
 * else: the debounce writes ~500ms after the last mutation. `manual` is the
 * markings page's mode for a project the server would return to review — the
 * debounce never schedules, so a mutation only dirties the record and `flush`
 * is the one thing that writes. The mode is fixed for the controller's life,
 * because the project's review state is what chose it.
 *
 * The two modes name what settles a write, and `manual` is the truthful answer
 * for a session that has no writes at all — the read-only view's autosave,
 * whose `flush` is a no-op. `auto` would claim a self-writing record; a third
 * mode would only restate what that session's own `readOnly` guard already
 * decides.
 */
export type SaveMode = 'auto' | 'manual';

/**
 * Debounced autosave over one server project: every mutation is applied to
 * the in-memory record immediately and written ~500ms after the last one.
 * Writes that overlap a mutation re-save the newer state; a failed write
 * parks the controller in `error` until the next mutation retries. The
 * server, not this controller, owns the project's `updated_at` stamp, so a
 * mutation never rewrites it locally.
 */
export interface Autosave {
  /**
   * How this controller settles a pending write. A surface tearing down reads
   * it to decide whether to flush: flushing a `manual` record would be the
   * commit its owner has not made yet.
   */
  readonly mode: SaveMode;
  /** The current in-memory record — the pending state. */
  get(): ServerProject;
  /**
   * Applies a mutation to the current record and schedules a save. A mutation
   * that changes nothing persistable — a duration stamp equal to what the
   * record already holds, or an edit session that returned to its loaded
   * state — and has nothing pending does not dirty the controller.
   */
  mutate(fn: (current: ServerProject) => ServerProject): ServerProject;
  status(): SaveStatus;
  subscribe(listener: (status: SaveStatus) => void): () => void;
  /** The failure behind an `error` status, if any. */
  error(): Error | null;
  /**
   * Cancels the debounce and writes everything pending now. Resolves once
   * the record is settled, rejects with the failure if the write fails.
   */
  flush(): Promise<void>;
  /**
   * Drops the pending write: the next `flush` writes nothing. The owner chose
   * to leave the work behind (T83), so the teardown's safety-net retry must
   * not land it anyway. The record itself is untouched — its caller navigates
   * away from it.
   */
  abandonPendingWrite(): void;
  /** Cancels the pending debounce and stops notifying; in-flight writes finish. */
  dispose(): void;
}

export interface AutosaveOptions {
  /**
   * Writes the record and returns the row the server holds after the write.
   * The return is the truth about the review state: the T49 trigger may have
   * returned a published project to pending, and the controller's status
   * surfaces that (T52). A save that wrote nothing the server can persist
   * still returns the row the server last confirmed, so the caller's contract
   * is uniform.
   */
  save: (record: ServerProject) => Promise<ServerProject>;
  /** Debounce window; defaults to the spec's ~500ms. */
  debounceMs?: number;
  /**
   * How a pending write is settled; defaults to `auto`. `manual` never
   * schedules a write — the caller's `flush` is the only thing that writes.
   */
  mode?: SaveMode;
}

export function createAutosave(
  initial: ServerProject,
  { save, debounceMs = 500, mode = 'auto' }: AutosaveOptions,
): Autosave {
  let current = initial;
  let currentVersion = 0;
  let savedVersion = 0;
  /** The projection the server last confirmed holding — the skip's comparison. */
  let lastSavedProjection = persistedProjection(initial);
  /**
   * The review state the save line compares against: what was loaded, and what
   * the last save's response carried. The server owns publication status — a
   * mutation never rewrites it in the record — so the surface is tracked here,
   * next to the write that changes it.
   */
  const loadedReview = reviewOf(initial);
  let lastSavedReview = loadedReview;
  let status: SaveStatus = 'idle';
  let lastError: Error | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<(status: SaveStatus) => void>();

  function setStatus(next: SaveStatus): void {
    if (next === status) return;
    status = next;
    for (const listener of listeners) listener(next);
  }

  function schedule(): void {
    // A manual controller has no debounce at all: the record waits for its
    // owner's commit, so there is no window of time after which the server is
    // written to. `flush` is the only path to a write.
    if (mode === 'manual') return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      // The timer path retries on success only: a failed write stays failed
      // until the next mutation, so a failing store is never hammered.
      void performSave()
        .then(() => {
          if (currentVersion > savedVersion) schedule();
        })
        .catch(() => {});
    }, debounceMs);
  }

  function clearPendingTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  /** Writes the current record once; never schedules, never swallows errors. */
  async function performSave(): Promise<void> {
    const version = currentVersion;
    setStatus('saving');
    try {
      // The save returns the row the server holds after the write — the truth
      // about whether a published edit went back to the review queue.
      lastSavedReview = reviewOf(await save(current));
      savedVersion = version;
      // The server now holds what was just saved — whether the wire wrote it
      // or skipped it as already-persisted, the known state has caught up.
      lastSavedProjection = persistedProjection(current);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      setStatus('error');
      throw lastError;
    }
    setStatus(
      currentVersion > savedVersion
        ? 'dirty'
        : returnsToReview(loadedReview, lastSavedReview)
          ? 'saved-review'
          : 'saved',
    );
  }

  return {
    mode,
    get: () => current,

    mutate(fn) {
      current = fn(current);
      // A mutation that changes nothing persistable — a duration stamp that
      // matches what was last saved, or an edit session that returned to its
      // loaded state — must not dirty the controller when nothing is pending:
      // dirtying would flash Saving…→Saved around a write the wire would skip.
      // The exception is a pending or in-flight save (currentVersion >
      // savedVersion): there the record may have diverged mid-write, and the
      // version bookkeeping must stay ahead so the pending save's
      // continuation re-runs and reconciles.
      if (
        currentVersion === savedVersion &&
        sameProjection(persistedProjection(current), lastSavedProjection)
      ) {
        return current;
      }
      currentVersion += 1;
      setStatus('dirty');
      schedule();
      return current;
    },

    status: () => status,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    error: () => lastError,

    async flush() {
      clearPendingTimer();
      while (currentVersion > savedVersion) {
        await performSave();
      }
    },

    abandonPendingWrite() {
      // Nothing left to write: the pending work is no longer the server's to
      // receive, so a later flush has nothing to do.
      clearPendingTimer();
      savedVersion = currentVersion;
    },

    dispose() {
      clearPendingTimer();
      listeners.clear();
    },
  };
}

/**
 * The fields an owner may persist to the server — the update grant the T49
 * migration gives the client, plus `duration` (the duration-persistence
 * migration). Everything else the record carries (the rest of the recording
 * identity, the review state, stamps) is not client-writable, so it is
 * deliberately absent from a save.
 */
function persistedProjection(project: ServerProject): ProjectUpdate {
  return {
    name: project.name,
    markers: project.markers,
    movements: project.movements,
    duration: project.duration,
  };
}

/**
 * Whether two persisted projections carry the same content — markers and
 * movements are the two JSON documents, compared structurally (their fields
 * are plain JSON, so a string compare is exact and order-stable for the
 * shapes the domain builds).
 */
function sameProjection(a: ProjectUpdate, b: ProjectUpdate): boolean {
  return (
    a.name === b.name &&
    a.duration === b.duration &&
    JSON.stringify(a.markers) === JSON.stringify(b.markers) &&
    JSON.stringify(a.movements) === JSON.stringify(b.movements)
  );
}

/** The review state a record carries — the save line's comparison key. */
function reviewOf(project: ServerProject): {
  visibility: ProjectVisibility;
  publicationStatus: PublicationStatus;
} {
  return { visibility: project.visibility, publicationStatus: project.publicationStatus };
}

export interface ProjectSaveApi {
  saveProject(id: string, update: ProjectUpdate): Promise<ServerProject>;
}

/**
 * The autosave's save callback for a server project — the wire that decides
 * whether a mutation actually reaches the server. The player's duration stamp
 * now persists (the duration-persistence migration), but a save still skips
 * when it would leave the persisted fields unchanged — a reopened video whose
 * duration already matches the record, or the session's initial flush — so a
 * visit that corrects nothing never PATCHes. The last-known server state
 * advances only on success — a failed write stays different from the current
 * record, so the next mutation (or the error card's retry) re-saves it.
 */
export function createProjectSave(
  api: ProjectSaveApi,
  initial: ServerProject,
): (record: ServerProject) => Promise<ServerProject> {
  let lastPersisted = persistedProjection(initial);
  // The full row the server last confirmed holding. A skipped save returns
  // this — never the caller's record, whose loaded publication status the
  // server's demotion never reconciles into (T52).
  let lastSavedRow = initial;
  return async (next: ServerProject): Promise<ServerProject> => {
    const projection = persistedProjection(next);
    // A skipped save wrote nothing, so the row the server holds is unchanged —
    // the last confirmed row is the honest answer, and no new review return
    // can have happened.
    if (sameProjection(projection, lastPersisted)) return lastSavedRow;
    const saved = await api.saveProject(next.id, projection);
    lastPersisted = projection;
    // The server's own row: the review trigger's demotion, if any, rides here.
    lastSavedRow = saved;
    return saved;
  };
}
