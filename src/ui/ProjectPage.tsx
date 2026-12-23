import { useEffect, useRef, useState } from 'react';
import { Navigate, useParams } from 'react-router';
import type { AudioController } from '../audio';
import type { AuthState, NewTabSignInResult } from '../auth';
import { createAutosave, createDurationSave, createProjectSave } from '../projects/autosave';
import type { Autosave } from '../projects/autosave';
import type { ProjectsApi } from '../projects/api';
import { ProjectsError } from '../projects/errors';
import type { SaveStatus } from '../projects/autosave';
import { galleryPath, markingsPath } from '../routes';
import { DocumentTitle, pageTitle, SITE_NAME, useDocumentTitle } from './documentTitle';
import { NotFoundPage } from './NotFoundPage';
import { Player } from './Player';
import { SaveStatusLine } from './SaveStatusLine';
import { UnsavedChangesDialog } from './UnsavedChangesDialog';
import { useOwnedProject } from './useOwnedProject';
import { tearDownProjectSession } from './useRecordingSession';
import { useSessionAuth } from './useSessionAuth';
import type { ActiveSessionGuard } from './useSessionAuth';

/** One project page session: the autosave over the loaded project and its controller. */
interface ProjectSession {
  /** The project id this session was built for — keys the Player by project. */
  projectId: string;
  autosave: Autosave;
  controller: AudioController;
  ownerUserIdRef: { current: string | null };
  wrongUserRef: { current: boolean };
}

export interface ProjectPageProps {
  /** The server-project surface — the record is read and written through it. */
  projectsApi: ProjectsApi;
  /** Test seam: the audio controller each page session runs on. */
  controllerFactory: () => AudioController;
  /**
   * The exit channel: reports the final flush's result when the page is torn
   * down (browser Back, a navbar link, a swap to another project page), so
   * the shell can restore the workspace's save line and re-read the list.
   */
  onExitStatus: (status: SaveStatus) => void;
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
 * The project page (T45): route-as-session. `/projects/:id` serves the
 * project's owner — ownership comes from the projects client's own session
 * (T124). A published project opened by anyone else replaces the address with
 * `/gallery/:id` before any editing session or save line exists. For the
 * owner, the page builds the autosave over the loaded record and the audio
 * controller, and renders the player under a visible save-status line (T51) —
 * the URL is the source of truth, so a refresh restores the same player and
 * browser Back is the exit. There is no App-level open session anymore: each
 * page mounts its own and tears it down on unmount (flushing the session's
 * pending writes and reporting the result), so navigating away closes it
 * cleanly and the next page opens its own.
 *
 * A project id that names no visible row shows the not-found page (T47) —
 * offering sign-in when the visitor is signed out (T124) — instead of a blank
 * or broken surface; a read that fails (a transient server error, not a
 * missing row) keeps landing on the workspace home with the failure on the
 * workspace's notice line, since "not found" would misdescribe a store that
 * was merely unreachable. The workspace lives at `/projects` (T50) — the front
 * door at `/` is the public gallery, which a failed edit's page must not land
 * on.
 */
export function ProjectPage({
  projectsApi,
  controllerFactory,
  onExitStatus,
  onNotice,
  authState,
  onSignIn,
  onSignInInNewTab,
  onRegisterSessionGuard,
}: ProjectPageProps) {
  const { id } = useParams();
  const read = useOwnedProject({ id, projectsApi, authState, onNotice });
  const ownedProject = read.kind === 'owned' ? read.project : null;
  const [session, setSession] = useState<ProjectSession | null>(null);
  // The callback is read from a ref so the session-build effect's deps stay
  // the stable inputs (the loaded project, the api, the seam) — the same
  // mount-only rule the shell applies to its inline controller factories.
  const onExitStatusRef = useRef(onExitStatus);
  onExitStatusRef.current = onExitStatus;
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
    const baseSave = createProjectSave(projectsApi, ownedProject);
    const save = Object.assign(
      async (record: Parameters<typeof baseSave>[0], options?: Parameters<typeof baseSave>[1]) => {
        if (wrongUserRef.current) {
          throw new ProjectsError('This project was not found.', 'not-found');
        }
        return baseSave(record, options);
      },
      { adopt: baseSave.adopt },
    );
    const built: ProjectSession = {
      projectId: ownedProject.id,
      ownerUserIdRef,
      wrongUserRef,
      autosave: createAutosave(ownedProject, {
        // Content saves never carry `duration`; the measured length is sent
        // separately as a best-effort duration-only correction (T122).
        save,
        correctDuration: createDurationSave(projectsApi, ownedProject.id),
      }),
      controller: controllerFactory(),
    };
    setSession(built);
    return () => {
      tearDownProjectSession({
        autosave: built.autosave,
        controller: built.controller,
        onSettled: (failed) => onExitStatusRef.current(failed ? 'error' : 'idle'),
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

  // Keyed by project: a fresh recording must start a fresh player — the zoom
  // level, marker state, and selection are per-session, never carried across
  // recordings. The save-status line rides above the player, a live
  // subscription to the session's autosave.
  return (
    <ProjectSessionView
      key={session.projectId}
      session={session}
      authState={authState}
      onSignInInNewTab={onSignInInNewTab}
      onRegisterSessionGuard={onRegisterSessionGuard}
    />
  );
}

interface ProjectSessionViewProps {
  session: ProjectSession;
  authState: AuthState;
  onSignInInNewTab?: () => Promise<NewTabSignInResult>;
  onRegisterSessionGuard?: (guard: ActiveSessionGuard | null) => void;
}

function ProjectSessionView({
  session,
  authState,
  onSignInInNewTab,
  onRegisterSessionGuard,
}: ProjectSessionViewProps) {
  const { wrongUser, signOutPromptOpen, stayFromSignOut, discardAndSignOut } = useSessionAuth({
    autosave: session.autosave,
    authState,
    ownerUserIdRef: session.ownerUserIdRef,
    wrongUserRef: session.wrongUserRef,
    onRegisterGuard: onRegisterSessionGuard,
  });
  // A project hidden from another User (T127) is not named in their tab either.
  useDocumentTitle(wrongUser ? SITE_NAME : pageTitle(session.autosave.get().name));

  return (
    <>
      {signOutPromptOpen && (
        <UnsavedChangesDialog
          intent="sign-out"
          onStay={stayFromSignOut}
          onDiscard={discardAndSignOut}
        />
      )}
      <SaveStatusLine
        autosave={session.autosave}
        onSignInInNewTab={onSignInInNewTab}
        wrongUser={wrongUser}
      />
      {/* Not another User's to see (T127); mounted still, for its owner's return. */}
      <div hidden={wrongUser}>
        <Player
          autosave={session.autosave}
          controller={session.controller}
          // The markings page's address (T55): the practice surface's one way
          // through to where the marks are authored. It navigates — this surface
          // itself stays playback-only (ADR-0003).
          markingsHref={markingsPath(session.projectId)}
        />
      </div>
    </>
  );
}
