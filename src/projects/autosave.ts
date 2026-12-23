import { ProjectsError } from './errors';
import { returnsToReview } from './types';
import type {
  ProjectRead,
  ProjectUpdate,
  ProjectVisibility,
  PublicationStatus,
  SaveProjectOptions,
  ServerProject,
} from './types';

/**
 * The save-state line's vocabulary: `dirty` and `saving` both read as
 * "Saving…" in the UI; `saved-review` is a save that returned a public
 * project to the review queue (T52), reading as "back to review"; `error` is
 * a transient write failure with a Retry control; `conflict` (T126) is a real
 * cross-tab or cross-device clash that pauses writes until the owner chooses
 * to load the server's version or keep this page's. In `auto` mode no
 * user-facing save exists — `flush` settles pending writes on session exit,
 * page teardown, and the error card's retry; in `manual` mode the Save control
 * is that flush, and it is the only write there is.
 */
export type SaveStatus =
  | 'idle'
  | 'dirty'
  | 'saving'
  | 'saved'
  | 'saved-review'
  | 'error'
  | 'conflict';

/**
 * Thrown by a conditional content save when a field this session is writing
 * was changed on the server in another tab or device (T126). Carries the
 * server's current row so the owner can choose to load it or overwrite it
 * with this page's changed fields.
 */
export class SaveConflictError extends Error {
  readonly serverProject: ServerProject;

  constructor(serverProject: ServerProject) {
    super('This project was changed in another tab or device.');
    this.name = 'SaveConflictError';
    this.serverProject = serverProject;
  }
}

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

/** Sub-millisecond measurement jitter is ignored so nothing updates or writes. */
export const DURATION_EPSILON = 0.001;

/**
 * Largest gap (in seconds) between a non-zero stored length and the embed's
 * measured length that the client sends back as a duration correction. A wider
 * mismatch means the stored length describes something else: keep the measured
 * value in memory for the session and send nothing (T122).
 */
export const DURATION_CORRECTION_TOLERANCE = 2;

/**
 * Whether a measured recording length should be sent back to the server as a
 * standalone duration correction: the measurement must be finite and positive,
 * outside the 0.001s jitter floor, and either fill a bare project's 0 or sit
 * within 2 seconds of the stored length (T122).
 */
export function shouldCorrectDuration(stored: number, measured: number): boolean {
  if (!Number.isFinite(measured) || measured <= 0) return false;
  if (Math.abs(measured - stored) <= DURATION_EPSILON) return false;
  return stored === 0 || Math.abs(measured - stored) <= DURATION_CORRECTION_TOLERANCE;
}

/**
 * Debounced autosave over one server project: every mutation is applied to
 * the in-memory record immediately and written ~500ms after the last one. At
 * most one write is in flight at a time: a mutation during a save re-saves the
 * newer state once the in-flight write settles; a failed write parks the
 * controller in `error` until the next mutation or a Retry (`flush`). The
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
   * that changes nothing persistable — an edit session that returned to its
   * loaded state — and has nothing pending does not dirty the controller.
   */
  mutate(fn: (current: ServerProject) => ServerProject): ServerProject;
  /**
   * Updates the record's duration in memory without counting it as an unsaved
   * change: never changes status, listeners, save enablement, or exit guards,
   * and never schedules or blocks a content save. When the stored length is 0
   * or within 2 seconds of the measured one (and beyond the 0.001s jitter
   * floor), sends a standalone best-effort duration correction (T122).
   */
  stampDuration(duration: number): ServerProject;
  status(): SaveStatus;
  subscribe(listener: (status: SaveStatus) => void): () => void;
  /** The failure behind an `error` status, if any. */
  error(): Error | null;
  /**
   * Cancels the debounce, waits for any save already in flight, and writes
   * everything still pending. Concurrent callers share the work and see the
   * same outcome: resolves once the newest state is confirmed, rejects if that
   * write fails.
   */
  flush(): Promise<void>;
  /**
   * Drops every pending edit made so far: neither an in-flight write
   * completing nor a later `flush` will write them. An edit made afterwards is
   * a new edit and saves normally. The owner chose to leave the work behind
   * (T83), so the teardown's safety-net retry must not land it anyway. The
   * record itself is untouched — its caller navigates away from it.
   */
  abandonPendingWrite(): void;
  /**
   * Resolves a `conflict` by dropping this page's edits and adopting the
   * server's row, returning to a clean status so future edits save against
   * that version (T126). No-op when not in `conflict`.
   */
  loadServerVersion(): ServerProject;
  /**
   * Resolves a `conflict` by writing this page's changed fields over the
   * server's current row (T126). Resolves once confirmed, or rejects if the
   * overwrite fails or hits another conflict. No-op when not in `conflict`.
   */
  keepLocalVersion(): Promise<void>;
  /** Cancels the pending debounce and stops notifying; in-flight writes finish. */
  dispose(): void;
}

export interface ProjectSaveCallOptions {
  /**
   * The conflicting server row the owner explicitly chose to overwrite via
   * "Keep this version" (T126). Only this page's changed fields are written,
   * conditionally on this row's version.
   */
  overwrite?: ServerProject;
}

/**
 * Callable save wire returned by `createProjectSave`: writes changed content
 * fields conditionally and lets `createAutosave` reset its baseline when the
 * owner chooses "Load that version" (T126).
 */
export interface ProjectSave {
  (record: ServerProject, options?: ProjectSaveCallOptions): Promise<ServerProject>;
  /** Resets the wire's baseline and version to `serverRow` after "Load that version". */
  adopt(serverRow: ServerProject): void;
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
  save: ((record: ServerProject, options?: ProjectSaveCallOptions) => Promise<ServerProject>) & {
    adopt?: (serverRow: ServerProject) => void;
  };
  /**
   * Sends a standalone, best-effort duration correction holding only
   * `duration` (T122). Runs outside the content save queue: failures are
   * swallowed silently and never change status or block content saves.
   */
  correctDuration?: (duration: number) => Promise<unknown>;
  /** Debounce window; defaults to the spec's ~500ms. */
  debounceMs?: number;
  /**
   * How a pending write is settled; defaults to `auto`. `manual` never
   * schedules a write — the caller's `flush` is the only thing that writes.
   */
  mode?: SaveMode;
}

type SaveOutcome =
  | { kind: 'saved'; version: number }
  | { kind: 'conflict'; version: number; error: SaveConflictError }
  | { kind: 'failed'; version: number; error: Error };

export function createAutosave(
  initial: ServerProject,
  { save, correctDuration, debounceMs = 500, mode = 'auto' }: AutosaveOptions,
): Autosave {
  let current = initial;
  /** The duration the server is known to hold — updated only when a correction succeeds. */
  let serverDuration = initial.duration;
  let currentVersion = 0;
  let savedVersion = 0;
  /**
   * The highest version the owner explicitly discarded via `abandonPendingWrite`.
   * Kept separate from `savedVersion` so an in-flight save completing after a
   * discard still records what the server actually holds without lowering the
   * discard watermark or causing discarded edits to be written.
   */
  let abandonedVersion = 0;
  /** The projection the server last confirmed holding — the skip's comparison. */
  let lastSavedProjection = persistedProjection(initial);
  /**
   * The review state the save line compares against: what was loaded, and what
   * the last save's response carried. The server owns publication status — a
   * mutation never rewrites it in the record — so the surface is tracked here,
   * next to the write that changes it.
   */
  let loadedReview = reviewOf(initial);
  let lastSavedReview = loadedReview;
  let status: SaveStatus = 'idle';
  let lastError: Error | null = null;
  /** The server row behind an active `conflict` status, if any (T126). */
  let conflictRow: ServerProject | null = null;
  let conflictError: SaveConflictError | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Whether a debounced save's timer elapsed while another save was already in
   * flight, so a single follow-up write for the latest state runs once it settles.
   */
  let autoSaveQueued = false;
  /** The single save currently in flight, if any. */
  let inFlight: Promise<SaveOutcome> | null = null;
  /** The shared flush currently running, so concurrent callers see one outcome. */
  let activeFlush: Promise<void> | null = null;
  const listeners = new Set<(status: SaveStatus) => void>();

  function hasPendingWork(): boolean {
    return currentVersion > Math.max(savedVersion, abandonedVersion);
  }

  function isSuperseded(version: number): boolean {
    return version < currentVersion || version <= abandonedVersion;
  }

  function settledStatus(): SaveStatus {
    if (savedVersion === 0) return 'idle';
    return returnsToReview(loadedReview, lastSavedReview) ? 'saved-review' : 'saved';
  }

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
    clearPendingTimer();
    timer = setTimeout(() => {
      timer = undefined;
      if (status === 'conflict') return;
      if (inFlight !== null) {
        autoSaveQueued = true;
        return;
      }
      if (!hasPendingWork()) return;
      // A failed write never re-schedules on its own — it waits for the next
      // mutation or an explicit Retry (`flush`), so a failing store is never
      // hammered.
      void startSave();
    }, debounceMs);
  }

  function clearPendingTimer(): void {
    autoSaveQueued = false;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function startSave(overwrite?: ServerProject): Promise<SaveOutcome> {
    let resolveAttempt!: (outcome: SaveOutcome) => void;
    const attempt = new Promise<SaveOutcome>((resolve) => {
      resolveAttempt = resolve;
    });
    inFlight = attempt;
    void performSave(attempt, resolveAttempt, overwrite);
    return attempt;
  }

  /** Writes the current record once; never overlaps another write. */
  async function performSave(
    attempt: Promise<SaveOutcome>,
    resolveAttempt: (outcome: SaveOutcome) => void,
    overwrite?: ServerProject,
  ): Promise<void> {
    const version = currentVersion;
    const record = current;
    setStatus('saving');
    let outcome: SaveOutcome;
    try {
      // The save returns the row the server holds after the write — the truth
      // about whether a published edit went back to the review queue.
      const savedRow = await save(record, overwrite !== undefined ? { overwrite } : undefined);
      if (version > savedVersion) {
        savedVersion = version;
        lastSavedReview = reviewOf(savedRow);
        // The server now holds what was just saved — whether the wire wrote it
        // or skipped it as already-persisted, the known state has caught up.
        lastSavedProjection = persistedProjection(record);
      }
      outcome = { kind: 'saved', version };
    } catch (error) {
      if (error instanceof SaveConflictError) {
        outcome = { kind: 'conflict', version, error };
      } else {
        const err = error instanceof Error ? error : new Error(String(error));
        outcome = { kind: 'failed', version, error: err };
      }
    }

    if (inFlight === attempt) inFlight = null;

    if (outcome.kind === 'conflict') {
      if (version > abandonedVersion) {
        conflictRow = outcome.error.serverProject;
        conflictError = outcome.error;
        lastError = outcome.error;
        clearPendingTimer();
        setStatus('conflict');
      }
    } else if (!isSuperseded(version)) {
      if (outcome.kind === 'saved') {
        lastError = null;
        setStatus(settledStatus());
      } else {
        lastError = outcome.error;
        setStatus('error');
      }
    }

    if (outcome.kind !== 'conflict' && autoSaveQueued && hasPendingWork() && activeFlush === null) {
      autoSaveQueued = false;
      void startSave();
    }

    resolveAttempt(outcome);
  }

  return {
    mode,
    get: () => current,

    mutate(fn) {
      current = fn(current);
      // While a cross-tab conflict is unresolved, further edits stay on the
      // page without scheduling or clearing the alert (T126).
      if (status === 'conflict') {
        currentVersion += 1;
        return current;
      }
      // A mutation that changes nothing persistable — an edit session that
      // returned to its loaded state — must not dirty the controller when
      // nothing is pending or in flight: dirtying would flash Saving…→Saved
      // around a write the wire would skip. While a write is pending or in
      // flight the record may have diverged mid-write, so the version
      // bookkeeping must advance to reconcile.
      if (
        !hasPendingWork() &&
        inFlight === null &&
        sameProjection(persistedProjection(current), lastSavedProjection)
      ) {
        return current;
      }
      currentVersion += 1;
      setStatus('dirty');
      schedule();
      return current;
    },

    stampDuration(duration) {
      if (!Number.isFinite(duration) || duration <= 0) return current;
      if (Math.abs(duration - current.duration) <= DURATION_EPSILON) return current;
      current = { ...current, duration };
      if (correctDuration !== undefined && shouldCorrectDuration(serverDuration, duration)) {
        try {
          void Promise.resolve(correctDuration(duration)).then(
            () => {
              serverDuration = duration;
            },
            () => {},
          );
        } catch {
          // Best effort: a failed correction stays silent and the next visit tries again.
        }
      }
      return current;
    },

    status: () => status,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    error: () => lastError,

    flush() {
      clearPendingTimer();
      if (status === 'conflict' && conflictError !== null) {
        return Promise.reject(conflictError);
      }
      if (activeFlush !== null) return activeFlush;
      if (inFlight === null && !hasPendingWork()) return Promise.resolve();
      let flushPromise: Promise<void> | null = null;
      flushPromise = (async () => {
        try {
          while (true) {
            let outcome: SaveOutcome;
            if (inFlight !== null) {
              outcome = await inFlight;
            } else if (status === 'conflict' && conflictError !== null) {
              throw conflictError;
            } else if (hasPendingWork()) {
              clearPendingTimer();
              outcome = await startSave();
            } else {
              return;
            }
            if (outcome.kind === 'conflict' && outcome.version > abandonedVersion) {
              throw outcome.error;
            }
            if (outcome.kind === 'failed' && !isSuperseded(outcome.version)) {
              throw outcome.error;
            }
          }
        } finally {
          if (activeFlush === flushPromise) activeFlush = null;
        }
      })();
      activeFlush = flushPromise;
      return flushPromise;
    },

    abandonPendingWrite() {
      // Nothing left to write: every edit up to now is permanently dropped, so
      // neither an in-flight save completing nor a later flush will write them.
      clearPendingTimer();
      abandonedVersion = currentVersion;
      conflictRow = null;
      conflictError = null;
      lastError = null;
      setStatus(settledStatus());
    },

    loadServerVersion() {
      if (conflictRow === null) return current;
      const serverRow = conflictRow;
      clearPendingTimer();
      current = {
        ...serverRow,
        duration: current.duration > 0 ? current.duration : serverRow.duration,
      };
      lastSavedProjection = persistedProjection(serverRow);
      loadedReview = reviewOf(serverRow);
      lastSavedReview = loadedReview;
      abandonedVersion = currentVersion;
      savedVersion = 0;
      conflictRow = null;
      conflictError = null;
      lastError = null;
      save.adopt?.(serverRow);
      setStatus('idle');
      return current;
    },

    async keepLocalVersion() {
      if (conflictRow === null || inFlight !== null) return;
      const overwrite = conflictRow;
      clearPendingTimer();
      conflictRow = null;
      conflictError = null;
      lastError = null;
      const outcome = await startSave(overwrite);
      if (outcome.kind === 'conflict' && outcome.version > abandonedVersion) {
        throw outcome.error;
      }
      if (outcome.kind === 'failed' && !isSuperseded(outcome.version)) {
        throw outcome.error;
      }
    },

    dispose() {
      clearPendingTimer();
      listeners.clear();
    },
  };
}

/** The three content fields an owner's save persists — never `duration`, identity, or settings. */
type ContentField = 'name' | 'markers' | 'movements';
const CONTENT_FIELDS: readonly ContentField[] = ['name', 'markers', 'movements'];

interface ContentState {
  name: string;
  markers: ServerProject['markers'];
  movements: ServerProject['movements'];
}

/**
 * The content fields an owner's save persists to the server — name, markers,
 * and movements. Everything else the record carries (including `duration`,
 * which is corrected on its own via `createDurationSave`, the rest of the
 * recording identity, the review state, and stamps) is deliberately absent from
 * a content save (T122).
 */
function persistedProjection(project: ServerProject): ContentState {
  return {
    name: project.name,
    markers: project.markers,
    movements: project.movements,
  };
}

/**
 * Whether two content states match on `field` — markers and movements are the
 * two JSON documents, compared structurally (their fields are plain JSON, so a
 * string compare is exact and order-stable for the shapes the domain builds).
 */
function sameContentField(a: ContentState, b: ContentState, field: ContentField): boolean {
  if (field === 'name') return a.name === b.name;
  return JSON.stringify(a[field]) === JSON.stringify(b[field]);
}

function sameProjection(a: ContentState, b: ContentState): boolean {
  return CONTENT_FIELDS.every((field) => sameContentField(a, b, field));
}

/** The review state a record carries — the save line's comparison key. */
function reviewOf(project: ServerProject): {
  visibility: ProjectVisibility;
  publicationStatus: PublicationStatus;
} {
  return { visibility: project.visibility, publicationStatus: project.publicationStatus };
}

export interface ProjectSaveApi {
  saveProject(
    id: string,
    update: ProjectUpdate,
    options?: SaveProjectOptions,
  ): Promise<ServerProject>;
  getProject(id: string): Promise<ProjectRead>;
}

export interface CreateProjectSaveOptions {
  /** Called once a real content write (or a recovered lost reply) is confirmed on the server. */
  onSaved?: (saved: ServerProject) => void;
}

/** Maximum conditional write attempts when the server version moves for non-clashing reasons. */
const MAX_CONDITIONAL_ATTEMPTS = 3;

/**
 * The autosave's save callback for a server project — sends only the content
 * fields (`name`, `markers`, `movements`) that differ from what the server
 * last confirmed to this session, conditionally on the row's exact `updated_at`
 * version (T126). Never carries `duration` (corrected on its own via
 * `createDurationSave`), and skips when nothing changed.
 *
 * When a conditional write matches no row, it re-reads the row and decides:
 * 1. Gone (`missing` or `not-owned`): rejects with `not-found`.
 * 2. Server already holds the written values (lost reply): succeeds.
 * 3. Every field being written is unchanged on the server, or holds what this
 *    session itself sent in a write whose reply was lost: takes the new version
 *    and retries silently, giving up with `fetch-failed` after 3 tries.
 * 4. A field being written changed elsewhere: rejects with `SaveConflictError`.
 */
export function createProjectSave(
  api: ProjectSaveApi,
  initial: ServerProject,
  options?: CreateProjectSaveOptions,
): ProjectSave {
  let lastPersisted = persistedProjection(initial);
  // The full row the server last confirmed holding. A skipped save returns
  // this — never the caller's record, whose loaded publication status the
  // server's demotion never reconciles into (T52).
  let lastSavedRow = initial;
  let lastVersion = initial.version;
  /**
   * Unwritten content fields that were observed to differ on the server in a
   * previous save's response (e.g. another tab edited `movements` before this
   * session saved `markers`). If this session later edits one of them, we
   * re-read and conflict-check before writing so it is never silently wiped.
   */
  const divergedFields = new Set<ContentField>();
  /**
   * What this session sent and never got an answer to. A write can land and
   * lose its reply; finding it on the server later is this page's own work, not
   * a change made elsewhere, however much has been edited here since.
   */
  let unanswered: ProjectUpdate[] = [];
  /** The fields being written when the last `SaveConflictError` was thrown. */
  let lastConflictFields = new Set<ContentField>();

  function buildDiff(
    next: ServerProject,
    overwrite?: ServerProject,
  ): { diff: ProjectUpdate; fields: ContentField[] } {
    const diff: ProjectUpdate = {};
    const fields: ContentField[] = [];
    for (const field of CONTENT_FIELDS) {
      const changedFromSession = !sameContentField(next, lastPersisted, field);
      const resolvingConflictedField =
        overwrite !== undefined &&
        lastConflictFields.has(field) &&
        !sameContentField(next, overwrite, field);
      // The server may hold what an unanswered write sent, so putting the field
      // back to what was last confirmed is itself a change to write.
      const mayHoldUnanswered = unanswered.some((sent) => sent[field] !== undefined);
      if (changedFromSession || resolvingConflictedField || mayHoldUnanswered) {
        if (field === 'name') diff.name = next.name;
        else if (field === 'markers') diff.markers = next.markers;
        else diff.movements = next.movements;
        fields.push(field);
      }
    }
    return { diff, fields };
  }

  function commitSuccess(
    saved: ServerProject,
    diff: ProjectUpdate,
    fields: readonly ContentField[],
  ): ServerProject {
    const written = new Set(fields);
    lastPersisted = {
      name: diff.name !== undefined ? diff.name : lastPersisted.name,
      markers: diff.markers !== undefined ? diff.markers : lastPersisted.markers,
      movements: diff.movements !== undefined ? diff.movements : lastPersisted.movements,
    };
    for (const field of CONTENT_FIELDS) {
      if (written.has(field)) {
        divergedFields.delete(field);
      } else if (!sameContentField(saved, lastPersisted, field)) {
        divergedFields.add(field);
      } else {
        divergedFields.delete(field);
      }
    }
    lastConflictFields.clear();
    unanswered = [];
    lastSavedRow = saved;
    lastVersion = saved.version;
    options?.onSaved?.(saved);
    return saved;
  }

  /**
   * Re-reads the server row after a version mismatch (or a suspected cross-field
   * divergence) and runs the 4-way decision: throws `not-found` or
   * `SaveConflictError`, returns `{ kind: 'already-saved', row }` on a lost
   * reply, or returns `{ kind: 'retry', version }` when the fields being written
   * are untouched on the server.
   */
  async function reReadAndDecide(
    next: ServerProject,
    fields: readonly ContentField[],
    baseline: ContentState,
  ): Promise<{ kind: 'already-saved'; row: ServerProject } | { kind: 'retry'; version: string }> {
    const read = await api.getProject(next.id);
    if (read.kind !== 'owned') {
      throw new ProjectsError('This project was not found.', 'not-found');
    }
    const serverRow = read.project;
    if (fields.every((field) => sameContentField(serverRow, next, field))) {
      return { kind: 'already-saved', row: serverRow };
    }
    const sentFromHere = (field: ContentField): boolean =>
      unanswered.some(
        (sent) =>
          sent[field] !== undefined && sameContentField(serverRow, { ...baseline, ...sent }, field),
      );
    if (
      fields.some((field) => !sameContentField(serverRow, baseline, field) && !sentFromHere(field))
    ) {
      lastConflictFields = new Set(fields);
      throw new SaveConflictError(serverRow);
    }
    return { kind: 'retry', version: serverRow.version };
  }

  const saveFn = async (
    next: ServerProject,
    callOptions?: ProjectSaveCallOptions,
  ): Promise<ServerProject> => {
    const overwrite = callOptions?.overwrite;
    const { diff, fields } = buildDiff(next, overwrite);
    // A skipped save wrote nothing, so the row the server holds is unchanged —
    // the last confirmed row is the honest answer, and no new review return
    // can have happened.
    if (fields.length === 0) {
      if (overwrite !== undefined) {
        return commitSuccess(overwrite, {}, []);
      }
      return lastSavedRow;
    }

    const baseline: ContentState =
      overwrite !== undefined ? persistedProjection(overwrite) : lastPersisted;
    let attemptVersion = overwrite !== undefined ? overwrite.version : lastVersion;

    // If a prior save's response showed another tab changed one of the fields
    // we are now writing, verify against the live row before sending a write
    // whose version would otherwise match and overwrite that unseen change.
    if (overwrite === undefined && fields.some((field) => divergedFields.has(field))) {
      const decision = await reReadAndDecide(next, fields, baseline);
      if (decision.kind === 'already-saved') {
        return commitSuccess(decision.row, diff, fields);
      }
      attemptVersion = decision.version;
    }

    for (let attempt = 1; attempt <= MAX_CONDITIONAL_ATTEMPTS; attempt += 1) {
      try {
        const saved = await api.saveProject(next.id, diff, {
          expectedVersion: attemptVersion,
        });
        return commitSuccess(saved, diff, fields);
      } catch (error) {
        if (!(error instanceof ProjectsError && error.code === 'version-mismatch')) {
          unanswered.push(diff);
          throw error;
        }
        const decision = await reReadAndDecide(next, fields, baseline);
        if (decision.kind === 'already-saved') {
          return commitSuccess(decision.row, diff, fields);
        }
        attemptVersion = decision.version;
      }
    }

    throw new ProjectsError(
      "The server couldn't save that change. Check your connection and try again.",
      'fetch-failed',
    );
  };

  saveFn.adopt = (serverRow: ServerProject): void => {
    lastPersisted = persistedProjection(serverRow);
    lastSavedRow = serverRow;
    lastVersion = serverRow.version;
    divergedFields.clear();
    lastConflictFields.clear();
    unanswered = [];
  };

  return saveFn;
}

/**
 * The standalone duration-correction callback (T122): sends only `duration`,
 * never content fields, so the server's review-edit trigger and `updated_at`
 * stay untouched.
 */
export function createDurationSave(
  api: Pick<ProjectSaveApi, 'saveProject'>,
  projectId: string,
): (duration: number) => Promise<void> {
  return async (duration: number): Promise<void> => {
    await api.saveProject(projectId, { duration });
  };
}
