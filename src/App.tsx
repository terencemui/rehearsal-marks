import { useEffect, useRef, useState } from 'react';
import { Navigate, Route, Routes, ScrollRestoration, useLocation, useNavigate } from 'react-router';
import { createAudioController } from './audio';
import type { AudioController } from './audio';
import { clearOAuthErrorReturn, createDefaultAuthController, readAuthEnv, SIGN_IN_FAILED } from './auth';
import type { AuthController, AuthControllerOptions, AuthState, NewTabSignInResult } from './auth';
import { createDefaultProjectsApi } from './projects/api';
import type { ProjectsApi } from './projects/api';
import type { SaveStatus } from './projects/autosave';
import { ProjectsError } from './projects/errors';
import type { ProjectSummary } from './projects/types';
import { isOwnerProjectPath, MARKINGS_ROUTE, PROJECT_ROUTE } from './routes';
import { fetchYouTubeTitle } from './youtube';
import { DocumentTitle, SITE_NAME } from './ui/documentTitle';
import { GalleryScreen } from './ui/GalleryScreen';
import { LandingScreen } from './ui/LandingScreen';
import { PrivacyPolicy, TermsOfService } from './ui/Legal';
import { MarkingsPage } from './ui/MarkingsPage';
import type { MarkingsExit } from './ui/MarkingsPage';
import { Navbar } from './ui/Navbar';
import { NotWiredUpScreen } from './ui/NotWiredUpScreen';
import { ProjectPage } from './ui/ProjectPage';
import { PublicProjectView } from './ui/PublicProjectView';
import { LegalLine } from './ui/UserControl';
import type { ActiveSessionGuard } from './ui/useSessionAuth';
import { useRouteFocus } from './ui/useRouteFocus';
import { WorkspaceScreen } from './ui/WorkspaceScreen';
import type { MutationQueueState } from './ui/WorkspaceScreen';
import './ui/app.css';

type NoticeSource = 'list-read' | 'open' | 'action';

interface WorkspaceNotice {
  source: NoticeSource;
  message: string;
}

export interface AppProps {
  /** Test seam: overrides the audio controller. */
  controllerFactory?: () => AudioController;
  /** Test seam: the video-title lookup, so component tests never touch the network. */
  fetchTitle?: (canonicalUrl: string) => Promise<string | null>;
  /** Test seam: the server-project surface, so component tests never build a supabase-js client. */
  projectsApiFactory?: () => ProjectsApi;
  /**
   * Test seam: the Google sign-in surface, so component tests never construct
   * a supabase-js client — the same containment the audio tests get from
   * faking `window.YT`.
   */
  authFactory?: (options?: AuthControllerOptions) => AuthController;
}

/**
 * The app's env gate (T51): an unconfigured deployment — no Supabase project
 * wired up — renders the whole-app "not wired up" screen and builds no
 * controller, no auth client, no projects client. Everything that needs the
 * env lives in `WiredApp`, below, so this gate can render before any hook and
 * the two never violate the rules of hooks.
 */
export function App({
  controllerFactory,
  fetchTitle,
  projectsApiFactory,
  authFactory,
}: AppProps = {}) {
  if (readAuthEnv() === null) return <NotWiredUpScreen />;
  return (
    <WiredApp
      controllerFactory={controllerFactory}
      fetchTitle={fetchTitle}
      // createDefaultProjectsApi() returns null only when the env is
      // unconfigured — which App's gate has just ruled out — so the default
      // is non-null here.
      projectsApiFactory={projectsApiFactory ?? (() => createDefaultProjectsApi()!)}
      authFactory={authFactory}
    />
  );
}

export interface WiredAppProps {
  controllerFactory?: () => AudioController;
  fetchTitle?: (canonicalUrl: string) => Promise<string | null>;
  projectsApiFactory?: () => ProjectsApi;
  authFactory?: (options?: AuthControllerOptions) => AuthController;
}

/**
 * The app shell (T43, T44, T45, T50, T51): owns the server-project surface,
 * the auth controller, and the workspace's durable state (the list, the save
 * line, the notices, the create surface's rejection and busy state —
 * everything that must survive the page surfaces' unmounts), and coordinates
 * the four separable modules — the workspace surface (create, list, rename,
 * delete, visibility), the public gallery, the legal pages, and the routed
 * project page. The app is served by a history-mode router (T44): `/` is the
 * front door — the public gallery (T50), or the "not wired up" screen without
 * a configured backend — `/projects` the owner's workspace (the anonymous
 * landing when signed out, T51), `/privacy` and `/terms` the legal documents,
 * `/projects/:id` the editable project page, `/gallery/:id` the read-only
 * view over a published public project, and any unknown path falls back to
 * `/`. A persistent navbar — the wordmark and the account control (T86) —
 * renders on every page, inside the shared page rail. Opening a project is
 * navigation now (T45): the page is its own session, restored by a refresh of
 * its URL, and browser Back — or the wordmark — is the exit, flushing the
 * session's pending autosave before the list is re-read, so the workspace
 * never shows stale data.
 */
function WiredApp({
  controllerFactory = createAudioController,
  fetchTitle = fetchYouTubeTitle,
  // Only reachable when App's env gate passed, so the API is never null here.
  projectsApiFactory = () => createDefaultProjectsApi()!,
  authFactory = createDefaultAuthController,
}: WiredAppProps = {}) {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const projectsRef = useRef<ProjectSummary[] | null>(null);
  const [status, setStatus] = useState<SaveStatus>('idle');
  /**
   * The routed page — the location is the shell's page: navigation swaps the
   * workspace surface for a legal page or a project page, and bumps the
   * navigation token that a slow create reads before it lands.
   */
  const location = useLocation();
  const pageRef = useRef<HTMLDivElement>(null);
  useRouteFocus(pageRef);
  const navigate = useNavigate();
  const pathnameRef = useRef(location.pathname);
  pathnameRef.current = location.pathname;
  /** The mounted owner-only project session's sign-out / delete guard (T127). */
  const sessionGuardRef = useRef<ActiveSessionGuard | null>(null);
  const [notice, setNotice] = useState<WorkspaceNotice | null>(null);
  /** Durable alert for a Markings page write that failed after leaving (T125). */
  const [saveFailure, setSaveFailure] = useState<{ projectId: string; message: string } | null>(
    null,
  );
  /** The user session — starts restoring until the first event, answer, or timeout. */
  const [authState, setAuthState] = useState<AuthState>({ kind: 'restoring' });
  const authKindRef = useRef<AuthState['kind']>('restoring');
  authKindRef.current = authState.kind;
  /**
   * Remembers an OAuth error return cleared before the auth client was built,
   * surviving React StrictMode's dev effect replay and test doubles that ignore
   * `authFactory` options.
   */
  const oauthErrorRef = useRef<boolean | null>(null);
  const [oauthError, setOauthError] = useState(false);
  const prevAuthKindRef = useRef<AuthState['kind']>('restoring');
  /**
   * The link field's own failure channel: the create surface shows each
   * rejection beside the input that caused it. Lifted with the rest of the
   * workspace's durable state — a create rejection must survive a tab
   * switch, or the guidance vanishes from under the bad input it explains.
   */
  const [linkError, setLinkError] = useState<string | null>(null);
  /**
   * True while a link create runs — the create surface's busy line. Lifted
   * so the surface's buttons stay inert across its unmounts: an in-flight
   * create holds the working lock, and re-enabling the button mid-flight
   * would only produce a second action the lock silently drops.
   */
  const [creatingFromLink, setCreatingFromLink] = useState(false);

  /**
   * Held while a link create runs, so a second submit cannot start another. A
   * create waits for the actions already queued on the cards, and the cards are
   * inert until it ends — so the two never overlap, and neither is dropped.
   */
  const workingRef = useRef(false);
  /** FIFO mutation queue for rename, visibility, naming, and delete — survives workspace unmounts. */
  const mutationQueueRef = useRef<MutationQueueState>({
    tail: Promise.resolve(),
    pending: 0,
    sawReview: false,
    sawError: false,
    lastOutcome: null,
  });
  /**
   * The session controller for the app's lifetime — created on mount,
   * destroyed on unmount. Auth state lives here in App state only: it never
   * touches the project surface, so signing in or out cannot disturb a
   * project being read.
   */
  const authRef = useRef<AuthController | null>(null);
  /** The server-project surface for the app's lifetime — created on mount like the auth controller. */
  const projectsApiRef = useRef<ProjectsApi | null>(null);

  /** Records an action notice (or clears any notice when null). */
  function handleActionNotice(message: string | null): void {
    setNotice(message === null ? null : { source: 'action', message });
  }

  /** Records an open failure, or clears only a stale open failure on the next successful open. */
  function handleOpenNotice(message: string | null): void {
    setNotice((current) => {
      if (message === null) {
        return current?.source === 'open' ? null : current;
      }
      return { source: 'open', message };
    });
  }

  /** Re-reads the workspace list; clears a prior list-read error on success, never an unrelated notice. */
  async function refreshProjects(): Promise<ProjectSummary[] | null> {
    const api = projectsApiRef.current;
    if (api === null) return null;
    try {
      const next = await api.listMyProjects();
      projectsRef.current = next;
      setProjects(next);
      setNotice((current) => (current?.source === 'list-read' ? null : current));
      return next;
    } catch (error) {
      const message =
        error instanceof ProjectsError &&
        (error.code === 'not-signed-in' || error.code === 'banned')
          ? error.message
          : 'Something went wrong reading the project list. Please reload.';
      setNotice({ source: 'list-read', message });
      return null;
    }
  }

  // Runs once per mount, never per render: an inline `authFactory` from a
  // re-rendering parent can't recycle the controller mid-mount and drop
  // in-flight session events — the first factory wins for the mount.
  // (StrictMode's effect replay destroys and re-creates the controller,
  // which is exactly the fresh start a dev remount wants.)
  useEffect(() => {
    if (oauthErrorRef.current === null) {
      oauthErrorRef.current = clearOAuthErrorReturn();
    }
    if (oauthErrorRef.current) setOauthError(true);
    const controller = authFactory({ signInFailed: oauthErrorRef.current });
    authRef.current = controller;
    const unsubscribe = controller.subscribe(setAuthState);
    // The snapshot, not the first subscription callback: a restored session
    // must be painted before the backend's own event arrives.
    setAuthState(controller.getState());
    return () => {
      authRef.current = null;
      unsubscribe();
      controller.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only by design
  }, []);

  // The same mount-only rule as the auth controller: an inline factory from
  // a re-rendering parent must not recycle the surface mid-mount. The
  // projects surface holds no subscriptions, so there is nothing to destroy;
  // it is dropped on unmount the same way.
  useEffect(() => {
    projectsApiRef.current = projectsApiFactory();
    return () => {
      projectsApiRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only by design
  }, []);

  // The workspace list follows the session: loaded on every sign-in
  // (including a restored one), cleared on sign-out. The list is a
  // convenience — a failed read surfaces as a notice, never a crash. The rows
  // live here, not in the workspace surface, so they survive its unmounts.
  useEffect(() => {
    // Keep a startup OAuth-failure notice across restoring -> anonymous and
    // restoring -> signed-in; clear it once the session subsequently changes
    // (a sign-out, account delete, or later successful sign-in).
    if (
      (prevAuthKindRef.current === 'signed-in' && authState.kind === 'anonymous') ||
      (prevAuthKindRef.current === 'anonymous' && authState.kind === 'signed-in')
    ) {
      setOauthError(false);
    }
    prevAuthKindRef.current = authState.kind;
    if (authState.kind !== 'signed-in') {
      projectsRef.current = null;
      setProjects(null);
      setStatus('idle');
      setNotice(null);
      setSaveFailure(null);
      return;
    }
    void refreshProjects();
  }, [authState.kind]);

  /**
   * The navigation token (T45): a link create captures it before its slow title
   * lookup and navigates to the new project's markings page only if the user hasn't
   * already moved on. Bumped on every pathname change — an in-flight create
   * that lands behind a navigation the user made must save the project and let
   * them find it in the list, never yank them off the page they chose.
   */
  const navigateTokenRef = useRef(0);
  // Bumped on every pathname change — a slow create reads it before it lands.
  useEffect(() => {
    navigateTokenRef.current += 1;
  }, [location.pathname]);

  /** Starts the Google OAuth flow; the session lands when the flow returns. */
  function handleSignIn(): void {
    void authRef.current?.signInWithGoogle();
  }

  /** Opens Google sign-in in a new tab without leaving an editing page (T127). */
  function handleSignInInNewTab(): Promise<NewTabSignInResult> {
    if (authRef.current === null) return Promise.resolve('failed');
    return authRef.current.signInWithGoogleInNewTab();
  }

  function handleRegisterSessionGuard(guard: ActiveSessionGuard | null): void {
    sessionGuardRef.current = guard;
  }

  /** Performs the actual sign-out and leaves an owner-only route for `/projects` (T127). */
  function performSignOut(): void {
    const controller = authRef.current;
    if (controller === null) return;
    void controller.signOut().then(() => {
      if (controller.getState().kind === 'anonymous') {
        sessionGuardRef.current?.discardAfterSignOut();
        if (isOwnerProjectPath(pathnameRef.current)) navigate('/projects', { replace: true });
      } else {
        sessionGuardRef.current?.cancelLeave();
      }
    });
  }

  /** Ends the session after settling or prompting on any open editing session (T127). */
  function handleSignOut(): void {
    const guard = sessionGuardRef.current;
    if (guard !== null) {
      guard.prepareSignOut(performSignOut);
      return;
    }
    performSignOut();
  }

  /**
   * Deletes the signed-in user's account and its projects (T26). Drops any
   * pending editing work first without a second prompt so nothing is written
   * during or after deletion (T127).
   */
  function handleDeleteAccount(): void {
    sessionGuardRef.current?.discardForAccountDelete();
    const controller = authRef.current;
    if (controller === null) return;
    void controller.deleteAccount().then(() => {
      if (controller.getState().kind === 'anonymous') {
        if (isOwnerProjectPath(pathnameRef.current)) navigate('/projects', { replace: true });
      } else {
        sessionGuardRef.current?.cancelLeave();
      }
    });
  }

  /**
   * The project page's exit channel (T45): when a page unmounts (browser Back,
   * a navbar link, a swap to another project page), it reports the final flush's
   * result, and the shell restores the workspace's save line and re-reads the
   * list — an edit landed during the visit is persisted before the list reads
   * it, so the workspace never shows stale data. (Signed out, there is no list
   * to re-read — the landing owns the workspace home then.)
   */
  function handleExitStatus(exitStatus: SaveStatus): void {
    setStatus(exitStatus);
    if (authKindRef.current === 'signed-in') void refreshProjects();
  }

  /**
   * The markings page's exit channel (T125): waits for the final write (if any)
   * before re-reading the list, and raises a durable alert naming the project
   * if that write failed. Signed out, neither the alert nor the list read runs.
   */
  function handleMarkingsExit({ projectId, projectName, failed }: MarkingsExit): void {
    if (authKindRef.current !== 'signed-in') return;
    if (failed) {
      setSaveFailure({
        projectId,
        message: `Your last changes to "${projectName}" couldn't be saved.`,
      });
    }
    void refreshProjects();
  }

  /** A later successful content save dismisses the alert for that project only (T125). */
  function handleProjectSaved(projectId: string): void {
    setSaveFailure((current) => (current?.projectId === projectId ? null : current));
  }

  /** A new workspace action dismisses any lingering markings save failure alert (T125). */
  function handleDismissSaveFailure(): void {
    setSaveFailure(null);
  }

  /**
   * The one frame the navbar and the routed page both take (T84): the
   * player's wide, viewport-derived rail, on every route. It used to follow
   * the route — wide on the player pages, a 1600px reading rail on the text
   * pages — which moved the frame under the navbar whenever the user
   * navigated. Text surfaces keep the measures they declare inside this frame
   * (app.css); only the frame is shared.
   */
  const railClass = 'page-rail';

  const effectiveAuthState: AuthState =
    oauthError && authState.notice === undefined
      ? { ...authState, notice: SIGN_IN_FAILED }
      : authState;

  return (
    <>
      <ScrollRestoration />
      <main>
        <Navbar
          railClass={railClass}
          authState={effectiveAuthState}
          onSignIn={handleSignIn}
          onSignOut={handleSignOut}
          onDeleteAccount={handleDeleteAccount}
        />
        <div className={`${railClass} app-page`} ref={pageRef}>
          <Routes>
            {/* The front door (T50): the public gallery. The api is created on
                mount (T51's "first factory wins" rule); the null guard below is
                the same "not ready" gate the storage-first shell had. */}
            <Route
              path="/"
              element={
                projectsApiRef.current === null ? null : (
                  <GalleryScreen api={projectsApiRef.current} />
                )
              }
            />
            {/* The owner's workspace lives at /projects (T50) — server-backed
                now (T51): while auth is restoring, paint neither the landing nor
                the workspace; once settled, show the signed-in workspace or the
                anonymous landing pointing at sign-in. */}
            <Route
              path="/projects"
              element={
                authState.kind === 'restoring' ? (
                  <DocumentTitle title={SITE_NAME} />
                ) : authState.kind === 'signed-in' ? (
                  projectsApiRef.current === null ? null : (
                    <WorkspaceScreen
                      projectsApi={projectsApiRef.current}
                      projects={projects}
                      projectsRef={projectsRef}
                      status={status}
                      notice={notice?.message ?? null}
                      saveAlert={saveFailure?.message ?? null}
                      onStatus={setStatus}
                      onNotice={handleActionNotice}
                      onDismissSaveFailure={handleDismissSaveFailure}
                      refreshProjects={refreshProjects}
                      fetchTitle={fetchTitle}
                      getNavigateToken={() => navigateTokenRef.current}
                      workingRef={workingRef}
                      mutationQueueRef={mutationQueueRef}
                      linkError={linkError}
                      onLinkError={setLinkError}
                      creatingFromLink={creatingFromLink}
                      onCreatingFromLink={setCreatingFromLink}
                    />
                  )
                ) : (
                  <LandingScreen onSignIn={handleSignIn} notice={notice?.message ?? null} />
                )
              }
            />
            {/* The legal documents as their own addresses (T85), so Privacy and
                Terms can be linked and bookmarked rather than found inside a
                reference page. */}
            <Route path="/privacy" element={<PrivacyPolicy />} />
            <Route path="/terms" element={<TermsOfService />} />
            <Route
              path={PROJECT_ROUTE}
              element={
                projectsApiRef.current === null ? null : (
                  <ProjectPage
                    projectsApi={projectsApiRef.current}
                    controllerFactory={controllerFactory}
                    onExitStatus={handleExitStatus}
                    onNotice={handleOpenNotice}
                    authState={authState}
                    onSignIn={handleSignIn}
                    onSignInInNewTab={handleSignInInNewTab}
                    onRegisterSessionGuard={handleRegisterSessionGuard}
                  />
                )
              }
            />
            {/* Where a project's markings are authored (T55, ADR-0007) — the
                markers panel's quiet way through, on the project's owner's own
                URL. Like the project page, it checks ownership against the
                projects client's session (T124): anyone else opening a published
                project is sent to `/gallery/:id` without opening an editor. */}
            <Route
              path={MARKINGS_ROUTE}
              element={
                projectsApiRef.current === null ? null : (
                  <MarkingsPage
                    projectsApi={projectsApiRef.current}
                    controllerFactory={controllerFactory}
                    onExit={handleMarkingsExit}
                    onSaved={handleProjectSaved}
                    onNotice={handleOpenNotice}
                    authState={authState}
                    onSignIn={handleSignIn}
                    onSignInInNewTab={handleSignInInNewTab}
                    onRegisterSessionGuard={handleRegisterSessionGuard}
                  />
                )
              }
            />
            {/* The read-only view over a published public project (T50). */}
            <Route
              path="/gallery/:id"
              element={
                projectsApiRef.current === null ? null : (
                  <PublicProjectView
                    api={projectsApiRef.current}
                    controllerFactory={controllerFactory}
                  />
                )
              }
            />
            {/* A URL nobody recognises lands on the front door, the gallery (T44). */}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </div>
      </main>
      {/* Privacy and Terms for a rail too narrow to hold them in the navbar
          (T134). Only once the visitor is known to be anonymous: signed in,
          they are in the account menu, and while the session is still being
          restored neither place is drawn yet. */}
      {authState.kind === 'anonymous' && (
        <footer className="app-footer">
          <div className={`${railClass} app-footer-inner`}>
            <div className="app-footer-legal">
              <LegalLine />
            </div>
          </div>
        </footer>
      )}
    </>
  );
}

export default App;
