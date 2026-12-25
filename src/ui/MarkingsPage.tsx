import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Navigate, useParams } from 'react-router';
import type { AudioController } from '../audio';
import type { AuthState, NewTabSignInResult } from '../auth';
import {
  activeRowId,
  addMarker,
  addMovement,
  createMarker,
  createMovement,
  errorMessage,
  formatTime,
  formatWholeSeconds,
  FRAME_EPSILON,
  moveMarker,
  moveMovement,
  nudgedTime,
  parseTime,
  removeMarker,
  removeMovement,
  renameMovement,
  setAliases,
} from '../domain';
import type { LabeledMarker, Marker, Movement } from '../domain';
import { createAutosave, createDurationSave, createProjectSave } from '../projects/autosave';
import type { Autosave } from '../projects/autosave';
import type { ProjectsApi } from '../projects/api';
import { ProjectsError } from '../projects/errors';
import { requiresExplicitSave } from '../projects/types';
import { galleryPath } from '../routes';
import { MarkingsAddControls, MarkersHead, MarkersPanel } from './MarkersPanel';
import type { DraftFieldKey, MarkingsAddControlsProps, MarkersAuthoring } from './MarkersPanel';
import { DocumentTitle, pageTitle, SITE_NAME, useDocumentTitle } from './documentTitle';
import { NotFoundPage } from './NotFoundPage';
import { RecordingSurface } from './RecordingSurface';
import { SaveStatusLine } from './SaveStatusLine';
import { Stave } from './Stave';
import { UnsavedChangesDialog } from './UnsavedChangesDialog';
import { useLabeledPlayback } from './useLabeledPlayback';
import { useOwnedProject } from './useOwnedProject';
import { usePlayerKeys } from './playerKeys';
import { tearDownProjectSession, useRecordingSession } from './useRecordingSession';
import { useNavigationBlocker, useTabCloseGuard } from './exitGuards';
import { useShiftHeld } from './useShiftHeld';
import { useSessionAuth } from './useSessionAuth';
import type { ActiveSessionGuard } from './useSessionAuth';
import './markings.css';

/** One markings page session: the autosave over the loaded project and its controller. */
interface MarkingsSession {
  /** The project id this session was built for — keys the surface by project. */
  projectId: string;
  /** The project name as loaded, used when a final exit write fails (T125). */
  projectName: string;
  autosave: Autosave;
  controller: AudioController;
  ownerUserIdRef: { current: string | null };
  wrongUserRef: { current: boolean };
}

/** The outcome reported to the shell when a loaded markings session ends (T125). */
export interface MarkingsExit {
  projectId: string;
  projectName: string;
  failed: boolean;
}

export interface MarkingsPageProps {
  /** The server-project surface — the record is read and written through it. */
  projectsApi: ProjectsApi;
  /** Test seam: the audio controller each page session runs on. */
  controllerFactory: () => AudioController;
  /** The shell's exit channel: called after a session's final write settles (T125). */
  onExit: (exit: MarkingsExit) => void;
  /** Called when a content save for this project succeeds on the server (T125). */
  onSaved: (projectId: string) => void;
  /** The workspace's failure channel — a page whose record cannot be read must be heard. */
  onNotice: (notice: string | null) => void;
  /** The shell's session state — decides the missing-project sign-in prompt and re-read. */
  authState: AuthState;
  /** Starts Google sign-in from the signed-out not-found page. */
  onSignIn: () => void;
  /** Opens Google sign-in in a new tab from the save line without leaving (T127). */
  onSignInInNewTab?: () => Promise<NewTabSignInResult>;
  /** Registers this page's sign-out / account-delete guard with the app shell (T127). */
  onRegisterSessionGuard?: (guard: ActiveSessionGuard | null) => void;
}

/**
 * The markings page (T55): `/projects/:id/markings`, where a project's owner
 * authors what the recording carries (ADR-0007). It is a routed session built
 * like the project page — it reads its project from the server, builds the
 * session over it, owns its own audio controller, and tears the whole thing
 * down on unmount — and it renders the same `RecordingSurface` the practice
 * surface does, so the recording plays here as it does there.
 *
 * Deliberately not part of the practice surface (ADR-0007): that surface stays
 * playback-only and carries no editing affordance, only the markers panel's
 * quiet way through. This page is where a project stops being empty — a mark is
 * placed with `M` at the playhead, named with the student's own word for it, and
 * removed if it was a mistake (T56) — and where a mark that landed wrong is put
 * right: selected, nudged by a tenth of a second or a half, a whole second with
 * `Shift` or through the deck the halves widen in (T71), or given an exact time
 * typed from a score (T57). A mark pressed at the moment a landmark
 * is heard always lands late by human reaction time, so a page that can place
 * marks and not correct them is a page that can only be wrong.
 *
 * Saving follows what the project is (T56, ADR-0007). A private project, or a
 * public one still awaiting review, writes itself as the student works; a
 * published or rejected one writes only when the owner commits, because a write
 * returns it to review and takes it off the public gallery — a consequence the
 * page names before the Save control, not after it.
 *
 * Ownership comes from the projects client's own session (T124): anyone other
 * than the owner opening a published project's markings URL replaces the
 * address with `/gallery/:id` without opening an editing session or sending a
 * write. A project id that names no visible row shows the not-found page (T47)
 * — offering sign-in when the visitor is signed out (T124) — instead of a
 * blank or broken surface; a read that fails (a transient server error, not a
 * missing row) keeps landing on the workspace home with the failure on the
 * workspace's notice line, since "not found" would misdescribe a store that
 * was merely unreachable.
 */
export function MarkingsPage({
  projectsApi,
  controllerFactory,
  onExit,
  onSaved,
  onNotice,
  authState,
  onSignIn,
  onSignInInNewTab,
  onRegisterSessionGuard,
}: MarkingsPageProps) {
  const { id } = useParams();
  const read = useOwnedProject({ id, projectsApi, authState, onNotice });
  const ownedProject = read.kind === 'owned' ? read.project : null;
  const [session, setSession] = useState<MarkingsSession | null>(null);
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const authUserIdRef = useRef<string | null>(
    authState.kind === 'signed-in' ? authState.user.id : null,
  );
  authUserIdRef.current = authState.kind === 'signed-in' ? authState.user.id : null;

  useEffect(() => {
    if (ownedProject === null) {
      setSession(null);
      return;
    }
    const ownerUserIdRef = { current: authUserIdRef.current };
    const wrongUserRef = { current: false };
    const baseSave = createProjectSave(projectsApi, ownedProject, {
      onSaved: () => onSavedRef.current(ownedProject.id),
    });
    const save = Object.assign(
      async (record: Parameters<typeof baseSave>[0], options?: Parameters<typeof baseSave>[1]) => {
        if (wrongUserRef.current) {
          throw new ProjectsError('This project was not found.', 'not-found');
        }
        return baseSave(record, options);
      },
      { adopt: baseSave.adopt },
    );
    const built: MarkingsSession = {
      projectId: ownedProject.id,
      projectName: ownedProject.name,
      ownerUserIdRef,
      wrongUserRef,
      autosave: createAutosave(ownedProject, {
        // Content saves never carry `duration`; the measured length is sent
        // separately as a best-effort duration-only correction (T122).
        // `onSaved` reports only actual content writes (or recovered lost
        // replies) that succeeded — never skipped no-ops or duration
        // corrections (T125, T126).
        save,
        correctDuration: createDurationSave(projectsApi, ownedProject.id),
        // The save-mode rule (T56, ADR-0007), decided once from the project
        // as the server returned it: a published or rejected public project
        // is one a write disturbs, so it waits for a deliberate commit;
        // everything else — private, or public and still in the queue —
        // writes itself as the student works. The mode is fixed for the
        // session: the client never learns the review state a save left the
        // server holding (a demotion is the server's fact, surfaced on the
        // status line), and re-deciding mid-session would swap the save
        // model out from under work already in progress.
        mode: requiresExplicitSave(ownedProject) ? 'manual' : 'auto',
      }),
      controller: controllerFactory(),
    };
    setSession(built);
    return () => {
      tearDownProjectSession({
        autosave: built.autosave,
        controller: built.controller,
        onSettled(failed) {
          onExitRef.current({
            projectId: built.projectId,
            projectName: built.projectName,
            failed,
          });
        },
      });
    };
    // The session is rebuilt only when the loaded owned project, the api, or
    // the seam changes — never on the shell's incidental re-renders or a later
    // sign-out.
  }, [ownedProject, projectsApi, controllerFactory]);

  if (read.kind === 'not-owned') {
    return <Navigate to={galleryPath(read.id)} replace />;
  }
  if (read.kind === 'missing') {
    return (
      <>
        <DocumentTitle title={pageTitle('Not found')} />
        <NotFoundPage onSignIn={read.showSignIn ? onSignIn : undefined} />
      </>
    );
  }
  if (read.kind === 'failed') {
    return <Navigate to="/projects" replace />;
  }
  if (ownedProject === null || session === null || session.projectId !== ownedProject.id) {
    // The record read or session setup is in flight — paint nothing until ready.
    return <DocumentTitle title={SITE_NAME} />;
  }

  // Keyed by project: a fresh recording must start a fresh session — the
  // loaded playback and everything the page holds about it are per-session,
  // never carried across recordings.
  return (
    <MarkingsSurface
      key={session.projectId}
      autosave={session.autosave}
      controller={session.controller}
      authState={authState}
      ownerUserIdRef={session.ownerUserIdRef}
      wrongUserRef={session.wrongUserRef}
      onSignInInNewTab={onSignInInNewTab}
      onRegisterSessionGuard={onRegisterSessionGuard}
    />
  );
}

interface MarkingsSurfaceProps {
  autosave: Autosave;
  controller: AudioController;
  authState: AuthState;
  ownerUserIdRef: { current: string | null };
  wrongUserRef: { current: boolean };
  onSignInInNewTab?: () => Promise<NewTabSignInResult>;
  onRegisterSessionGuard?: (guard: ActiveSessionGuard | null) => void;
}

/**
 * The page's one session, mounted once its record has landed: the recording
 * plays through the shared surface, and the marks the project carries sit
 * beside it, where they can be placed, named, corrected and removed (T56, T57).
 * Split out from the page so the session hooks run in a component keyed by
 * project — the page itself mounts and unmounts around the read, which hooks
 * cannot follow.
 */
function MarkingsSurface({
  autosave,
  controller,
  authState,
  ownerUserIdRef,
  wrongUserRef,
  onSignInInNewTab,
  onRegisterSessionGuard,
}: MarkingsSurfaceProps) {
  const session = useRecordingSession({ autosave, controller });
  const { record, mutate } = session;
  // The playback view of the recording — the shared derivation (T55), the same
  // one the practice surface reads.
  const { playback, labeled, naming, duration, elapsed, passedMarker } = useLabeledPlayback({
    controller,
    record,
  });
  /**
   * The recording's length when this session actually measured it — null when
   * playback failed to load or reported no length. Stored duration is only a
   * soft fact (ADR-0006), so typed times are refused against this alone.
   */
  const measuredDuration =
    session.settled && !session.loadFailed && playback.duration > 0 ? playback.duration : null;
  /**
   * The alias the domain refused, and where it was refused. Held by the row
   * that caused it — an alias rule broken on one mark says nothing about the
   * next — and cleared by the next attempt on that mark, whatever it says.
   */
  const [aliasError, setAliasError] = useState<{ markerId: string; message: string } | null>(null);
  /**
   * The time the domain refused, and where — the twin of `aliasError`, held
   * separately because the two are independent facts about a mark: a time
   * refused says nothing about the alias, and one field's success is no answer
   * to the other's complaint.
   */
  const [timeError, setTimeError] = useState<{ markerId: string; message: string } | null>(null);
  /**
   * Why the last attempt to set a movement boundary was refused (T58). Unlike
   * the two above it is not held by a row, because the attempt that failed left
   * no movement behind: the playhead was already a boundary. The complaint
   * belongs beside the control that made it.
   */
  const [movementAddError, setMovementAddError] = useState<string | null>(null);
  /**
   * The movement name the domain refused, and which header it was refused in —
   * the movement twin of `aliasError`, held the same way and for the same
   * reason: a name refused on one movement says nothing about the next.
   */
  const [movementNameError, setMovementNameError] = useState<{
    movementId: string;
    message: string;
  } | null>(null);
  /**
   * The movement time the domain refused, and which boundary it was refused on
   * (T59) — the movement twin of `timeError`, and held the same way: a time
   * refused on one boundary says nothing about the next. Unlike a mark's, this
   * refusal is not about a nonsense time but about a real one that would put
   * the boundary on or past a neighbour.
   */
  const [movementTimeError, setMovementTimeError] = useState<{
    movementId: string;
    message: string;
  } | null>(null);
  /**
   * Uncommitted text for any row field whose value differs from its stored
   * value (T131). Mirrored in a ref so synchronous sequences (blur into nudge,
   * Save, or Discard) always see the latest text without stale closures.
   */
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const draftsRef = useRef<Record<string, string>>({});
  const hasDraft = Object.keys(drafts).length > 0;

  const setDraftEntry = useCallback(
    (key: DraftFieldKey, value: string, storedValue: string): void => {
      const next = { ...draftsRef.current };
      if (value === storedValue) {
        if (!(key in next)) return;
        delete next[key];
      } else {
        if (next[key] === value) return;
        next[key] = value;
      }
      draftsRef.current = next;
      setDrafts(next);
    },
    [],
  );

  const clearDraftKey = useCallback((key: DraftFieldKey): void => {
    if (!(key in draftsRef.current)) return;
    const next = { ...draftsRef.current };
    delete next[key];
    draftsRef.current = next;
    setDrafts(next);
  }, []);

  const clearDrafts = useCallback((): void => {
    if (Object.keys(draftsRef.current).length === 0) return;
    draftsRef.current = {};
    setDrafts({});
  }, []);

  const clearRowDrafts = useCallback((kind: 'marker' | 'movement', id: string): void => {
    const keys: DraftFieldKey[] =
      kind === 'marker'
        ? [`marker-alias:${id}`, `marker-time:${id}`]
        : [`movement-name:${id}`, `movement-time:${id}`];
    const next = { ...draftsRef.current };
    let changed = false;
    for (const key of keys) {
      if (key in next) {
        delete next[key];
        changed = true;
      }
    }
    if (!changed) return;
    draftsRef.current = next;
    setDrafts(next);
  }, []);

  /**
   * Pointer press tracking for nudge buttons (T131): mouse-down on a nudge
   * button blurs the active field before `click` runs. Until the press finishes
   * that blur neither releases the pin nor commits the field: a commit may add
   * a refusal above the button or re-sort the row, and a button that moves out
   * from under the pointer never gets its click. The nudge commits the text
   * itself, and a press that ends elsewhere commits it then.
   */
  const pressingNudgeIdRef = useRef<string | null>(null);
  const rowBlurredDuringPressRef = useRef(false);
  const cancelNudgeTimerRef = useRef<number | undefined>(undefined);
  const cleanupPressListenersRef = useRef<(() => void) | null>(null);

  const clearNudgePress = useCallback((): void => {
    window.clearTimeout(cancelNudgeTimerRef.current);
    cancelNudgeTimerRef.current = undefined;
    cleanupPressListenersRef.current?.();
    cleanupPressListenersRef.current = null;
    pressingNudgeIdRef.current = null;
    rowBlurredDuringPressRef.current = false;
  }, []);

  useEffect(() => clearNudgePress, [clearNudgePress]);

  const isPressingNudge = useCallback((id: string): boolean => {
    if (pressingNudgeIdRef.current !== id) return false;
    rowBlurredDuringPressRef.current = true;
    return true;
  }, []);

  /**
   * The row the correction block is being held on — the one whose time field
   * the caret is in, by id, or null while no field has the caret (T64). It is
   * the page's one piece of held state about correcting, and it is the
   * exception: the block is on the active row, which is derived and moves with
   * the playhead, and this only says "not this one, that one, until I am done".
   *
   * Nothing else arms it. A nudge-button click is deliberately not a trigger —
   * Safari on macOS does not focus a button on click, so the same gesture would
   * pin there and not in Chrome — and it has nothing left to buy now that a
   * nudge takes the playhead with it.
   */
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  /** The caret entered one of a row's own fields: that row holds the block until `releasePin`. */
  const pin = useCallback((id: string): void => {
    setPinnedId(id);
  }, []);

  /**
   * The caret left the row's fields, or the field left with it — the block goes
   * back to following the playhead. Both are the same fact: no caret is in a
   * field of that row, so there is nothing holding the block still.
   */
  const releasePin = useCallback((): void => {
    setPinnedId(null);
  }, []);

  /**
   * The id a gesture most recently asked for — a click on a row or a band, an
   * arrow walk landing on a mark, or `M` placing one (#220). `activeRowId`
   * cannot break a tie between a mark and a boundary at the same instant,
   * because the playhead alone cannot say which of the two a reader meant; the
   * gesture is the one place that fact exists, so it is kept here rather than
   * re-derived.
   */
  const [chosenId, setChosenId] = useState<string | null>(null);

  const status = useSyncExternalStore(autosave.subscribe, autosave.status);
  /**
   * The row the correction block is on (T64): the row a caret is holding, else
   * the row the playhead is on — the boundary it is sitting on, or the mark it
   * has last passed. Derived from the live playhead every render rather than
   * held, so a correction can never be left aimed at a row that has gone, and
   * placing a mark pays for itself: the mark lands active the instant it
   * exists, with the block already on it and its time ready to be made exact.
   */
  const activeRow = activeRowId(labeled, record.movements, elapsed);
  /**
   * The mark the playhead has last passed, or null before the first one — read
   * once, because two surfaces draw it: the stave fills the box it belongs to
   * (T98) and the panel tints the row, exactly as the practice surface's two
   * do (`Player`).
   */
  const passedId = passedMarker?.id ?? null;
  /**
   * The chosen row, while the playhead is still standing where it was chosen
   * (#220) — null once the recording moves on, or once the row itself is gone.
   * Read off the live record rather than a time captured at choosing time, so
   * a chosen row that is nudged away from under the playhead stops being
   * chosen without anything having to notice and clear it.
   */
  const chosenMarker = labeled.find((marker) => marker.id === chosenId) ?? null;
  const chosenMovement = record.movements.find((movement) => movement.id === chosenId) ?? null;
  const chosenTime = chosenMarker?.time ?? chosenMovement?.start ?? null;
  // A row stored past the end can only bring the playhead to the end, so
  // compare against the clamped instant playback actually lands on.
  const chosenAt = chosenTime === null ? null : Math.min(chosenTime, duration);
  const chosen =
    chosenAt !== null && Math.abs(chosenAt - elapsed) <= FRAME_EPSILON ? chosenId : null;
  // The recording moving on forgets the choice for good, rather than merely
  // ignoring it: without this, a later seek that happens to land back on the
  // same instant — two arrow presses that cancel out, say — would revive a
  // choice no gesture made this time, over the tie-break `activeRowId` would
  // otherwise give it.
  useEffect(() => {
    if (chosenId !== null && chosen === null) setChosenId(null);
  }, [chosenId, chosen]);
  /**
   * What the block is actually on: the pin where a caret holds one, else the
   * row a gesture chose while the playhead still stands on it, else the active
   * row — `activeRowId`'s own tie-break, boundary over mark.
   */
  const blockRow = pinnedId ?? chosen ?? activeRow;
  /**
   * Whether `Shift` is held, read once for the page (T71) and handed to the
   * correction decks. It is read here rather than inside the block because the
   * block changes rows as the student works and is unmounted and mounted again
   * with them, while `Shift` is a fact about the keyboard that no row owns: read
   * per mount, the decks would come back saying `±0.5s` with the key still down.
   * The page stays mounted for as long as the project is open, so this is the
   * one place the reading can live.
   */
  const shiftHeld = useShiftHeld();
  /** The row the correction keys correct, as the record holds it now. */
  const blockMarker = labeled.find((marker) => marker.id === blockRow) ?? null;
  /** The boundary the correction keys correct, when the block is on a movement's row. */
  const blockMovement = record.movements.find((movement) => movement.id === blockRow) ?? null;

  const {
    wrongUser,
    sessionRestored,
    signOutPromptOpen,
    stayFromSignOut,
    discardAndSignOut,
    leavingRef,
  } = useSessionAuth({
    autosave,
    authState,
    ownerUserIdRef,
    wrongUserRef,
    hasDraft,
    onDiscardDrafts: clearDrafts,
    onRegisterGuard: onRegisterSessionGuard,
  });
  // The record's own name, so a version loaded over this one (T126) renames the
  // tab with the heading. A project hidden from another User (T127) is not named.
  useDocumentTitle(wrongUser ? SITE_NAME : pageTitle(`Markings: ${record.name}`));

  // The mode the session was built in, read off the autosave that owns it: this
  // page shows a Save control exactly when the project waits for one.
  const needsCommit = autosave.mode === 'manual';
  /**
   * Whether the server holds something other than what the record holds —
   * `dirty` (waiting), `saving` (asked for, unanswered), `error` (asked for,
   * refused), and `conflict` (changed elsewhere, awaiting the owner's choice,
   * T126) alike. The failure and conflict count because the record is still
   * pending; the in-flight write counts because the commit has been *asked
   * for*, not made, and a rejection arriving after the page is gone would come
   * back to a disposed autosave with nothing left to retry it. This is the
   * tab's own exit's question, in every mode (#136).
   */
  const uncommitted =
    hasDraft ||
    status === 'dirty' ||
    status === 'saving' ||
    status === 'error' ||
    status === 'conflict';
  /**
   * Whether there is a commit for the Save control to make — `hasDraft` or
   * `uncommitted` less the write already in flight, an unresolved conflict
   * (where only Load that version or Keep this version may resolve it, T126),
   * a different signed-in User (T127), and a save refusal that retrying will
   * not fix (`invalid-project`, `banned`, `not-found`, or `not-signed-in`
   * until the same User returns, T127). Save commits any typed text first,
   * then writes waiting work or retries a refused save.
   */
  const saveError = status === 'error' ? autosave.error() : null;
  const saveUnrecoverable =
    saveError instanceof ProjectsError &&
    (saveError.code === 'invalid-project' ||
      saveError.code === 'banned' ||
      saveError.code === 'not-found' ||
      (saveError.code === 'not-signed-in' && !sessionRestored));
  const canCommit =
    !wrongUser &&
    status !== 'conflict' &&
    (hasDraft || status === 'dirty' || (status === 'error' && !saveUnrecoverable));
  /**
   * Whether an in-app exit would cost work only the owner can settle (T60) —
   * uncommitted text still sitting in a field in either save mode (T131),
   * `uncommitted` work in a `manual` record, any failed save (T83), or an
   * unresolved cross-tab conflict (T126). An `auto` record with no draft and a
   * write still pending or in flight does not block because teardown flushes
   * it.
   */
  const hasWorkToLose =
    hasDraft ||
    (uncommitted && (needsCommit || status === 'error' || status === 'conflict'));
  const hasWorkToLoseRef = useRef(hasWorkToLose);
  hasWorkToLoseRef.current = hasWorkToLose;
  const blocker = useNavigationBlocker(() => hasWorkToLoseRef.current && !leavingRef.current);
  useTabCloseGuard(uncommitted);

  /**
   * Places a mark where the recording is — the playhead the student is hearing,
   * never zero and never a guess. The domain derives its label and sorts it into
   * place, so a mark placed out of order still lands in order.
   *
   * The mark it places is the chosen row (#220): a mark landing on a boundary
   * is still the row the controls land on, which is what ADR-0007 promises.
   */
  const addAtPlayhead = useCallback((): void => {
    const placed = createMarker(controller.getCurrentTime());
    mutate((current) => ({
      ...current,
      markers: addMarker(current.markers, placed, current.movements),
    }));
    setChosenId(placed.id);
  }, [controller, mutate]);

  /**
   * Sets a movement boundary where the recording is (T58) — the boundary twin
   * of placing a mark, made the same way and for the same reason: the student
   * hears the movement begin, and presses for it there.
   *
   * A boundary is named as it is placed. The name is provisional and honestly
   * so — "Movement 2" is the second one this student set, not a claim about the
   * score — because the domain has no unnamed movement to place and the student
   * can rename it in the header a moment later. What the provisional name buys
   * is that the movement is a real movement from the instant it exists: the
   * record never holds one the parser would refuse to read back.
   */
  const addMovementAtPlayhead = useCallback((): void => {
    try {
      mutate((current) => ({
        ...current,
        movements: addMovement(
          current.movements,
          createMovement(nextMovementName(current.movements), controller.getCurrentTime()),
        ),
      }));
      // Cleared by the attempt that succeeded, like every other complaint here.
      setMovementAddError(null);
    } catch (error) {
      // The one way this refuses: the playhead sits on a boundary that is
      // already there. The domain says which one, and the student can see it.
      setMovementAddError(errorMessage(error));
    }
  }, [controller, mutate]);

  /**
   * Commits an alias for a marker. Cleared from `drafts` first so controlled
   * inputs settle cleanly on either the normalized text or the stored alias.
   */
  const setAlias = useCallback(
    (marker: Pick<Marker, 'id' | 'aliases'>, alias: string): string => {
      clearDraftKey(`marker-alias:${marker.id}`);
      const text = alias.trim();
      try {
        // The domain is the one that decides: an alias it refuses throws with
        // its own guidance, and the mutation never happens.
        mutate((current) => ({
          ...current,
          markers: setAliases(
            current.markers,
            marker.id,
            text === '' ? [] : [text],
            current.movements,
          ),
        }));
      } catch (error) {
        setAliasError({ markerId: marker.id, message: errorMessage(error) });
        // The refused text is not what the mark holds; the field goes back to
        // the alias it does hold.
        return marker.aliases[0] ?? '';
      }
      // Cleared for this row only: a rule broken on one mark is that mark's
      // complaint, and another row's success says nothing about it.
      setAliasError((current) => (current?.markerId === marker.id ? null : current));
      return text;
    },
    [clearDraftKey, mutate],
  );

  /**
   * Commits a name typed into a movement's header. The domain decides, as it
   * does for an alias: a name it refuses throws with its own guidance and the
   * movement is not renamed, so the refused text is never stored.
   */
  const setMovementName = useCallback(
    (movement: Movement, name: string): string => {
      clearDraftKey(`movement-name:${movement.id}`);
      try {
        mutate((current) => ({
          ...current,
          movements: renameMovement(current.movements, movement.id, name),
        }));
      } catch (error) {
        setMovementNameError({ movementId: movement.id, message: errorMessage(error) });
        // The refused text is not what the movement holds; the field goes back
        // to the name it does hold.
        return movement.name;
      }
      // Cleared for this header only: a name refused on one movement is that
      // movement's complaint, and another header's acceptance says nothing.
      setMovementNameError((current) => (current?.movementId === movement.id ? null : current));
      return name.trim();
    },
    [clearDraftKey, mutate],
  );

  /**
   * Forgets the marker time the domain refused. Called wherever that marker is
   * re-timed, nudged, selected again, or removed.
   */
  const forgetTimeError = useCallback((id: string): void => {
    setTimeError((current) => (current?.markerId === id ? null : current));
  }, []);

  /**
   * Forgets the movement time the domain refused (T59). Called wherever that
   * boundary is re-timed, nudged, selected again, or removed: the complaint was
   * about a boundary as it stood, and a correction left standing over a
   * boundary that has since moved would be an error about nothing.
   *
   * Only the movement named: a refusal belongs to the boundary that earned it,
   * and another boundary's acceptance says nothing of it.
   */
  const forgetMovementTimeError = useCallback((id: string): void => {
    setMovementTimeError((current) => (current?.movementId === id ? null : current));
  }, []);

  /**
   * Re-time a movement to a time typed into its correction field (T59). The
   * domain parses the text and is the one that decides, exactly as it does for
   * a mark's time — and it is a decision with a second edge here: a time can be
   * perfectly real and still be one this boundary cannot take, because it lands
   * on or past a neighbour. That refusal throws with its own guidance naming the
   * movement in the way, and this boundary does not move.
   *
   * A time it accepts is also a seek (T64): a correction moves the recording
   * with it, so the boundary the student has just made exact is the boundary
   * they hear — and the playhead landing back on the written start is what keeps
   * the block on this row as the caret leaves it. A refusal seeks nothing,
   * because the boundary did not move to seek to.
   *
   * It also reports whether the domain refused, so a nudge committing a draft
   * knows whether to preserve the refusal.
   */
  const applyMovementTime = useCallback(
    (movement: Movement, text: string): { value: string; refused: boolean } => {
      clearDraftKey(`movement-time:${movement.id}`);
      let shown: string;
      let written: number;
      try {
        written = parseTime(text);
        assertWithinMeasuredEnd(written, measuredDuration);
        mutate((current) => ({
          ...current,
          movements: moveMovement(current.movements, movement.id, written),
        }));
        shown = formatTime(written, duration);
      } catch (error) {
        setMovementTimeError({ movementId: movement.id, message: errorMessage(error) });
        // The refused text is not where the boundary is; the field goes back to
        // the exact start the movement does hold.
        return { value: formatTime(movement.start, duration), refused: true };
      }
      forgetMovementTimeError(movement.id);
      setChosenId(movement.id);
      controller.seek(written);
      return { value: shown, refused: false };
    },
    [clearDraftKey, controller, duration, forgetMovementTimeError, measuredDuration, mutate],
  );

  const setMovementTime = useCallback(
    (movement: Movement, text: string): string => applyMovementTime(movement, text).value,
    [applyMovementTime],
  );

  /**
   * Applies a typed time to a marker and reports whether the domain refused it,
   * so a nudge committing a draft knows whether to preserve the refusal.
   */
  const applyTime = useCallback(
    (marker: Pick<Marker, 'id' | 'time'>, text: string): { value: string; refused: boolean } => {
      clearDraftKey(`marker-time:${marker.id}`);
      let written: number;
      try {
        written = parseTime(text);
        assertWithinMeasuredEnd(written, measuredDuration);
        mutate((current) => ({
          ...current,
          markers: moveMarker(current.markers, marker.id, written),
        }));
      } catch (error) {
        setTimeError({ markerId: marker.id, message: errorMessage(error) });
        // The refused text is not what the mark holds; the field goes back to
        // the exact time it does hold.
        return { value: formatTime(marker.time, duration), refused: true };
      }
      // Cleared for this mark only: a time refused on one mark is that mark's
      // complaint, and another's acceptance says nothing about it.
      forgetTimeError(marker.id);
      setChosenId(marker.id);
      controller.seek(written);
      return { value: formatTime(written, duration), refused: false };
    },
    [clearDraftKey, controller, duration, forgetTimeError, measuredDuration, mutate],
  );

  const setTime = useCallback(
    (marker: Pick<Marker, 'id' | 'time'>, text: string): string => applyTime(marker, text).value,
    [applyTime],
  );

  /**
   * Commits any pending field drafts (all of them for Save, or one row's before
   * a nudge in Safari where clicking a button does not blur the input). Returns
   * the ids whose typed time was refused so the caller can keep their alerts.
   */
  const commitDraftEntries = useCallback(
    (filter?: (key: DraftFieldKey) => boolean): Set<string> => {
      const refusedTimes = new Set<string>();
      const entries = Object.entries(draftsRef.current);
      if (entries.length === 0) return refusedTimes;
      for (const [rawKey, value] of entries) {
        const key = rawKey as DraftFieldKey;
        if (filter !== undefined && !filter(key)) continue;
        const current = autosave.get();
        if (key.startsWith('marker-alias:')) {
          const markerId = key.slice('marker-alias:'.length);
          const marker = current.markers.find((m) => m.id === markerId);
          if (marker !== undefined) setAlias(marker, value);
          else clearDraftKey(key);
        } else if (key.startsWith('marker-time:')) {
          const markerId = key.slice('marker-time:'.length);
          const marker = current.markers.find((m) => m.id === markerId);
          if (marker !== undefined) {
            if (applyTime(marker, value).refused) refusedTimes.add(markerId);
          } else {
            clearDraftKey(key);
          }
        } else if (key.startsWith('movement-name:')) {
          const movementId = key.slice('movement-name:'.length);
          const movement = current.movements.find((m) => m.id === movementId);
          if (movement !== undefined) setMovementName(movement, value);
          else clearDraftKey(key);
        } else if (key.startsWith('movement-time:')) {
          const movementId = key.slice('movement-time:'.length);
          const movement = current.movements.find((m) => m.id === movementId);
          if (movement !== undefined) {
            if (applyMovementTime(movement, value).refused) refusedTimes.add(movementId);
          } else {
            clearDraftKey(key);
          }
        }
      }
      return refusedTimes;
    },
    [applyMovementTime, applyTime, autosave, clearDraftKey, setAlias, setMovementName],
  );

  /** Follows a press on one of row `id`'s nudge buttons until it ends. */
  const startNudgePress = useCallback(
    (id: string): void => {
      if (pressingNudgeIdRef.current === id) return;
      clearNudgePress();
      pressingNudgeIdRef.current = id;
      const finish = (): void => {
        cleanupPressListenersRef.current?.();
        cleanupPressListenersRef.current = null;
        // Defer past click: if the pointer released on the button, click runs
        // the nudge and clears the press; if it dragged off, the row is left
        // the way an ordinary blur leaves it.
        cancelNudgeTimerRef.current = window.setTimeout(() => {
          if (pressingNudgeIdRef.current !== id) return;
          const blurred = rowBlurredDuringPressRef.current;
          clearNudgePress();
          if (!blurred) return;
          commitDraftEntries((key) => key.endsWith(`:${id}`));
          setPinnedId((current) => (current === id ? null : current));
        }, 0);
      };
      window.addEventListener('mouseup', finish);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
      cleanupPressListenersRef.current = () => {
        window.removeEventListener('mouseup', finish);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
      };
    },
    [clearNudgePress, commitDraftEntries],
  );

  /**
   * Moves a boundary by `delta` seconds — the one correction the block's own
   * controls make, and the movement twin of a mark's nudge. Unlike a mark's it
   * can be refused: the boundary is bounded by its neighbours where a mark is
   * bounded by nothing, so a nudge into the movement next door is a domain
   * refusal rather than a move, and it is reported the way a refused typed time
   * is. A nudge that lands re-seeds the field (it is keyed on the start), which
   * is why the complaint goes with the success — and seeks (T64), as a typed
   * time does: a correction the student cannot hear the result of is a
   * correction they have to go and find. And it drops the pin (T64), for the
   * same reason a mark's nudge does: the field it re-seeds is the one the caret
   * was in, so the caret is not in a field any more.
   */
  const nudgeMovement = useCallback(
    (movement: Movement, delta: number): void => {
      const refused = commitDraftEntries(
        (key) => key === `movement-name:${movement.id}` || key === `movement-time:${movement.id}`,
      );
      clearNudgePress();
      try {
        const next = mutate((current) => {
          // Read from the record being written, not from the render this
          // gesture started in, so a nudge always moves from where the boundary
          // actually is. One that is no longer there moves nothing rather than
          // throwing — its row is gone.
          const held = current.movements.find((m) => m.id === movement.id);
          if (held === undefined) return current;
          return {
            ...current,
            movements: moveMovement(current.movements, movement.id, nudgedTime(held.start, delta)),
          };
        });
        if (!refused.has(movement.id)) forgetMovementTimeError(movement.id);
        // The seek reads the boundary off the record that was just written
        // rather than off the arithmetic above, so what the recording moves to
        // is what the boundary is. A boundary that had already gone moved
        // nothing, and the recording stays where it is.
        const written = next.movements.find((m) => m.id === movement.id);
        if (written !== undefined) {
          setChosenId(written.id);
          controller.seek(written.start);
        }
        releasePin();
      } catch (error) {
        setMovementTimeError({ movementId: movement.id, message: errorMessage(error) });
      }
    },
    [clearNudgePress, commitDraftEntries, controller, forgetMovementTimeError, mutate, releasePin],
  );

  /** Where focus moves after deleting a marker (keyboard) or movement (T132). */
  const pendingFocusRef = useRef<{
    kind: 'marker-seek' | 'movement-delete';
    id: string | null;
  } | null>(null);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null) return;
    pendingFocusRef.current = null;
    if (pending.kind === 'marker-seek') {
      const row = pending.id === null ? null : findRowByData('markerId', pending.id);
      const target =
        row?.querySelector<HTMLButtonElement>('.player-marker-title, .player-marker-time') ??
        document.querySelector<HTMLButtonElement>('.markings-add');
      target?.focus();
    } else {
      const row = pending.id === null ? null : findRowByData('movementId', pending.id);
      const target =
        row?.querySelector<HTMLButtonElement>('.markings-delete') ??
        document.querySelector<HTMLButtonElement>('.markings-add-movement');
      target?.focus();
    }
  }, [labeled, record.movements]);

  /**
   * Removes a movement boundary (T59). Nothing is done to the markers: they are
   * never attached to a movement, so they stay exactly where they are and
   * simply fall into whichever movement now runs over their time — the one
   * before it, or the leading group if it was the first — with their labels
   * drawn again from their new group. The panel asked first, and said so.
   */
  const deleteMovement = useCallback(
    (movement: Movement): void => {
      const at = record.movements.findIndex((m) => m.id === movement.id);
      const prev = at > 0 ? record.movements[at - 1] : null;
      const next =
        at >= 0 && at + 1 < record.movements.length ? record.movements[at + 1] : null;
      pendingFocusRef.current = { kind: 'movement-delete', id: prev?.id ?? next?.id ?? null };
      // The boundary's complaints go with it, and so does its pin: a correction
      // left aimed at a movement that no longer exists is a correction aimed at
      // nothing, and a caret cannot be in a field that has gone.
      forgetMovementTimeError(movement.id);
      setMovementNameError((current) => (current?.movementId === movement.id ? null : current));
      clearRowDrafts('movement', movement.id);
      // The pin goes with it, for the same reason: a caret cannot be in the time
      // field of a row that has gone.
      setPinnedId((current) => (current === movement.id ? null : current));
      mutate((current) => ({
        ...current,
        movements: removeMovement(current.movements, movement.id),
      }));
    },
    [clearRowDrafts, forgetMovementTimeError, mutate, record.movements],
  );

  /**
   * Moves a mark by `delta` seconds — the one correction `[`, `]` and the
   * block's own controls all make, the decks' four steps included (T71). The
   * correction takes the recording with it
   * (T64): the playhead goes to the time just written, so the student hears the
   * mark they have just made exact rather than the one it used to be. Nothing
   * else about playback is touched — a correction while the recording plays
   * corrects it and carries on playing, as it always did.
   *
   * It also drops the pin, and that is not a detail: the nudge re-seeds the time
   * field (it is keyed on the time the mark now holds), so the field the caret
   * was in is gone. In Safari, where a click does not focus a button, nothing
   * else would ever say so — no blur arrives — and the block would be held on
   * this row for good.
   */
  const nudge = useCallback(
    (marker: LabeledMarker, delta: number): void => {
      const refused = commitDraftEntries(
        (key) => key === `marker-alias:${marker.id}` || key === `marker-time:${marker.id}`,
      );
      clearNudgePress();
      const next = mutate((current) => {
        // The mark's time is read from the record being written, not from the
        // render this gesture started in, so a nudge always moves the mark from
        // where it actually is. A mark that is no longer there corrects nothing
        // rather than throwing — its row is gone.
        const held = current.markers.find((m) => m.id === marker.id);
        if (held === undefined) return current;
        return {
          ...current,
          markers: moveMarker(current.markers, marker.id, nudgedTime(held.time, delta)),
        };
      });
      // Read off the record that was just written rather than off the
      // arithmetic above, so the recording moves to the mark's actual time. A
      // mark that had already gone moved nothing, and the recording stays put.
      const written = next.markers.find((m) => m.id === marker.id);
      if (written !== undefined) {
        setChosenId(written.id);
        controller.seek(written.time);
      }
      releasePin();
      // A nudge re-seeds the field with the time the mark now holds, so a time
      // refused earlier is cleared unless this very gesture just refused typed
      // text on the way into the nudge (T131).
      if (!refused.has(marker.id)) forgetTimeError(marker.id);
    },
    [clearNudgePress, commitDraftEntries, controller, forgetTimeError, mutate, releasePin],
  );

  // The playback keys shared with the practice surface — play and pause, seek,
  // and walk the marks — plus this page's own two: `M` places a mark, and `[`/`]`
  // correct the row the playhead is on. Every one of them asks the recording for
  // something — a correction is a seek now (T64) — so all of them wait for the
  // load to settle together, which is where the hook's own gate has them.
  usePlayerKeys({
    controller,
    markers: labeled,
    duration,
    settled: session.settled,
    // The leave prompt takes the keyboard while it is up (T60, T127): a mark
    // placed or a seek made behind the question would be changing the very work
    // the owner is being asked about.
    // Nor for another User, from whom the project is hidden.
    inert: blocker.state === 'blocked' || signOutPromptOpen || wrongUser,
    onAddMarker: addAtPlayhead,
    // The correction keys act on the row the playhead is on and on nothing
    // else, so before the first mark they do nothing at all. Which kind of row
    // that is, is the row's own answer: a boundary is corrected as a mark is —
    // one gesture, two nouns — so the key asks what the block is on rather than
    // the page holding two keys that do the same thing to different rows.
    onNudge: (delta) => {
      if (blockMarker !== null) nudge(blockMarker, delta);
      else if (blockMovement !== null) nudgeMovement(blockMovement, delta);
    },
    // The walk says which mark it reached (#220): it can land on a mark
    // standing on a boundary, and that mark is the row the walk asked for.
    onReachMarker: (marker) => {
      forgetTimeError(marker.id);
      setChosenId(marker.id);
    },
  });

  const authoring: MarkersAuthoring = {
    shiftHeld,
    onAddMarker: addAtPlayhead,
    onAddMovement: addMovementAtPlayhead,
    movementAddError,
    onMovementName: setMovementName,
    movementNameError,
    onMovementTime: setMovementTime,
    movementTimeError,
    onNudgeMovement: nudgeMovement,
    onDeleteMovement: deleteMovement,
    addDisabled: !session.settled,
    onAlias: setAlias,
    aliasError,
    onDelete(marker: LabeledMarker, options?: { fromKeyboard?: boolean }): void {
      if (options?.fromKeyboard) {
        const at = labeled.findIndex((m) => m.id === marker.id);
        const next = at >= 0 && at + 1 < labeled.length ? labeled[at + 1] : null;
        const prev = at > 0 ? labeled[at - 1] : null;
        pendingFocusRef.current = { kind: 'marker-seek', id: next?.id ?? prev?.id ?? null };
      }
      // The mark and its complaints go together.
      setAliasError((current) => (current?.markerId === marker.id ? null : current));
      forgetTimeError(marker.id);
      clearRowDrafts('marker', marker.id);
      // And so does its pin: a caret cannot be in the time field of a row that
      // has gone, and a pin left naming it would hold the block on nothing.
      setPinnedId((current) => (current === marker.id ? null : current));
      mutate((current) => ({
        ...current,
        markers: removeMarker(current.markers, marker.id),
      }));
    },
    onPin: pin,
    onReleasePin: releasePin,
    onNudge: nudge,
    onTime: setTime,
    timeError,
    drafts,
    onDraftChange: setDraftEntry,
    onNudgeStart: startNudgePress,
    isPressingNudge,
    navBlocked: blocker.state === 'blocked' || signOutPromptOpen,
  };

  return (
    <>
      {/* The leave prompt (T60), while the router holds a navigation the owner
          asked for. Rendered inside the page's own tree so the recording it is
          asking about stays behind it, visible and unmoved. */}
      {blocker.state === 'blocked' && (
        <UnsavedChangesDialog
          onStay={blocker.reset}
          onDiscard={() => {
            // The owner chose to leave the work behind (T83): drop any pending
            // text and write before the teardown runs.
            clearDrafts();
            autosave.abandonPendingWrite();
            blocker.proceed();
          }}
        />
      )}
      {signOutPromptOpen && (
        <UnsavedChangesDialog
          intent="sign-out"
          onStay={stayFromSignOut}
          onDiscard={discardAndSignOut}
        />
      )}
      <div className="markings-save-bar">
        <SaveStatusLine
          autosave={autosave}
          onSignInInNewTab={onSignInInNewTab}
          wrongUser={wrongUser}
          sessionRestored={sessionRestored}
          onLoadServerVersion={() => {
            clearDrafts();
            setAliasError(null);
            setTimeError(null);
            setMovementAddError(null);
            setMovementNameError(null);
            setMovementTimeError(null);
            releasePin();
            setChosenId(null);
            autosave.loadServerVersion();
          }}
          onKeepLocalVersion={() => {
            commitDraftEntries();
            void autosave.keepLocalVersion().catch(() => {});
          }}
        />
        {needsCommit && !wrongUser && (
          <button
            type="button"
            className="markings-save"
            disabled={!canCommit}
            // The press leaves the caret where it is: a blur would commit the
            // field on mouse-down, the status line beside this button would
            // change, and the button could move out from under the pointer.
            // The click commits the text itself (T131).
            onMouseDown={(event) => event.preventDefault()}
            // A failed flush rejects; the status line is that failure's own
            // surface, and an unhandled rejection would drown it.
            onClick={() => {
              commitDraftEntries();
              void autosave.flush().catch(() => {});
            }}
          >
            Save changes
          </button>
        )}
        {needsCommit && !wrongUser && <p className="markings-save-note">{RETURN_TO_REVIEW_NOTE}</p>}
      </div>
      {/* Hidden rather than unmounted while another User is signed in (T127):
          the project is not theirs to see, and its owner may yet return to it. */}
      <div hidden={wrongUser}>
        <RecordingSurface
          controller={controller}
          record={record}
          videoRef={session.containerRef}
          settled={session.settled}
          loadFailed={session.loadFailed}
          onRetryLoad={session.retryLoad}
          // The stave (T98): the authoring page hands the shared surface's
          // timeline slot the same strip the practice surface draws (`Player`)
          // — the drawing itself is unchanged, and this is the authoring page
          // handing one over rather than a second one being built.
          timeline={
            <Stave
              markers={labeled}
              naming={naming}
              passedId={passedId}
              movements={record.movements}
              duration={duration}
              currentTime={playback.currentTime}
              onSeek={(time) => controller.seek(time)}
            />
          }
          side={(markersMaxHeight) =>
            // Empty means empty of everything the column holds (T58): a recording
            // with its movements laid out and no marks in them yet is a project
            // being filled, and the panel is what shows the boundaries back.
            labeled.length === 0 && record.movements.length === 0 ? (
              <MarkingsEmptyState
                onAddMarker={addAtPlayhead}
                onAddMovement={addMovementAtPlayhead}
                addDisabled={!session.settled}
                movementAddError={movementAddError}
              />
            ) : (
              // The same panel the practice surface shows: the same rows, the
              // same derived labels, the same movement grouping — and the rows
              // jump the recording when clicked. What changes on this page is
              // only what can be done to them (T56), which the authoring surface
              // supplies.
              <MarkersPanel
                markers={labeled}
                movements={record.movements}
                naming={naming}
                duration={duration}
                passedId={passedId}
                // The row the correction block goes on, and so the row the panel
                // follows (T64) — resolved here, where the pin is held, so the row
                // the panel draws the block in is the row this page corrects. The
                // active row is derived from the playhead rather than picked out by
                // a click, so it is never stale: a mark placed a moment ago is the
                // row the playhead has just passed.
                blockRowId={blockRow}
                onSeek={(marker) => {
                  // The click says which row it asked for (#220): a mark's row,
                  // even one standing on a boundary.
                  forgetTimeError(marker.id);
                  setChosenId(marker.id);
                  controller.seek(marker.time);
                }}
                onSeekMovement={(movement) => {
                  // The click says which row it asked for (#220): the band,
                  // even over a mark standing on it.
                  forgetMovementTimeError(movement.id);
                  setChosenId(movement.id);
                  controller.seek(movement.start);
                }}
                maxHeight={markersMaxHeight ?? undefined}
                authoring={authoring}
              />
            )
          }
        />
      </div>
    </>
  );
}

/** Finds a rendered marker or movement row by its data attribute id. */
function findRowByData(attr: 'markerId' | 'movementId', id: string): HTMLElement | null {
  const selector = attr === 'markerId' ? 'li[data-marker-id]' : 'li[data-movement-id]';
  for (const row of document.querySelectorAll<HTMLElement>(selector)) {
    if (row.dataset[attr] === id) return row;
  }
  return null;
}

/** Half a second of slack past a recording's measured end, for typed times. */
const END_SLACK_SECONDS = 0.5;

/**
 * Refuses a typed time later than the recording's measured end (with half a
 * second of slack). No-op when this session has not measured the recording,
 * since stored duration is only a soft fact (ADR-0006).
 */
function assertWithinMeasuredEnd(time: number, measuredDuration: number | null): void {
  if (measuredDuration !== null && time > measuredDuration + END_SLACK_SECONDS) {
    throw new Error(
      `That time is past the end of the recording (${formatWholeSeconds(measuredDuration, measuredDuration)}).`,
    );
  }
}

/**
 * Picks the lowest provisional "Movement N" not already used in the project,
 * starting from the current count plus one.
 */
function nextMovementName(movements: readonly Movement[]): string {
  const used = new Set(movements.map((movement) => movement.name));
  let n = movements.length + 1;
  while (used.has(`Movement ${n}`)) n += 1;
  return `Movement ${n}`;
}

/**
 * The consequence, named before the write (T56, ADR-0007). A published or
 * rejected public project is one the owner did not ask to disturb: the server's
 * review trigger returns it to the queue on any edit, and a published one leaves
 * the public gallery until a maintainer approves it again. The page says so
 * before the Save control is used, never after it — the consequence is one the
 * owner chose knowingly or not at all.
 *
 * The exception is named too, because the owner cannot tell from here which
 * kind they are: a trusted user's commit stays published, and the server is what
 * decides. The page never asks.
 */
const RETURN_TO_REVIEW_NOTE =
  'This project is public and already reviewed. Saving returns it to review and takes it off ' +
  'the public gallery until a maintainer approves it again. A trusted user’s edits publish ' +
  'immediately.';

/** The empty column's own way to fill itself — the same actions the head offers. */
type MarkingsEmptyStateProps = MarkingsAddControlsProps;

/**
 * The empty first paint (T55): a project with nothing marked on it says the one
 * thing that fills it, rather than showing a blank column beside a recording.
 * The recording is playable either way — that is what makes the first mark
 * placeable at all.
 *
 * Since T56 the prompt names an action that works: marking is wired up, so the
 * copy is an instruction rather than a promise about a later release. It leads
 * with the key, because marking is a listening pass and the key is what keeps
 * the hands on the recording; the control beside it is the same action for a
 * pointer.
 *
 * The head carries the same two controls the filled column's does (T58), so a
 * project can be started at its boundaries as readily as at its marks: a
 * recording whose movements are laid out first is a perfectly ordinary way to
 * work through a symphony. The copy below stays about the marks, which is what
 * the key it names does.
 */
function MarkingsEmptyState({
  onAddMarker,
  onAddMovement,
  addDisabled,
  movementAddError,
}: MarkingsEmptyStateProps) {
  return (
    <section className="markings-empty" aria-label="Markers">
      <MarkersHead>
        <MarkingsAddControls
          onAddMarker={onAddMarker}
          onAddMovement={onAddMovement}
          addDisabled={addDisabled}
          movementAddError={movementAddError}
        />
      </MarkersHead>
      <p className="markings-empty-copy">
        Nothing marked yet. Play the recording and press <kbd>M</kbd> where a landmark goes by —
        the marker falls at the playhead, and you can name it afterwards.
      </p>
    </section>
  );
}
