import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import type { Naming } from '../projects';
import { validateProjectName } from '../projects/summary';
import { ProjectsError } from '../projects/errors';
import type { SaveStatus } from '../projects/autosave';
import { returnsToReview } from '../projects/types';
import type { ProjectSummary, ProjectVisibility } from '../projects/types';
import type { ProjectsApi } from '../projects/api';
import { asksToOpenCreate, markingsPath } from '../routes';
import { createProjectFromYouTubeLink } from '../youtube';
import { CreateProject } from './CreateProject';
import { pageTitle, useDocumentTitle } from './documentTitle';
import { ProjectsScreen } from './ProjectsScreen';

type MutationOutcome = 'saved' | 'saved-review' | 'error' | 'notice' | 'skipped';

/** Durable FIFO queue state for workspace mutations — owned by the shell so unmounts never split the queue. */
export interface MutationQueueState {
  tail: Promise<void>;
  pending: number;
  sawReview: boolean;
  sawError: boolean;
  lastOutcome: MutationOutcome | null;
}

function isDirectReasonError(error: unknown): error is ProjectsError {
  return (
    error instanceof ProjectsError &&
    (error.code === 'banned' ||
      error.code === 'not-signed-in' ||
      error.code === 'not-found' ||
      error.code === 'invalid-project' ||
      error.code === 'project-limit')
  );
}

export interface WorkspaceScreenProps {
  /** The server-project surface — every workspace write goes through it. */
  projectsApi: ProjectsApi;
  /**
   * The workspace's rows, newest first — owned by the shell so the list
   * survives this screen's unmounts (tab switches, player visits). Null until
   * the first read succeeds.
   */
  projects: ProjectSummary[] | null;
  /** Synchronous mirror of `projects` so queued mutations always check the latest list. */
  projectsRef: { current: ProjectSummary[] | null };
  /** The save-state line for list mutations (rename, delete, visibility) — lifted for the same reason. */
  status: SaveStatus;
  /** A transient failure the user must see — lifted for the same reason. */
  notice: string | null;
  /** Durable alert for a Markings page write that failed after leaving (T125). */
  saveAlert?: string | null;
  onStatus: (status: SaveStatus) => void;
  onNotice: (notice: string | null) => void;
  /** Dismisses the markings save-failure alert when a new workspace action starts (T125). */
  onDismissSaveFailure?: () => void;
  /** Re-reads the list; returns the fresh rows on success, or null on failure. */
  refreshProjects: () => Promise<ProjectSummary[] | null>;
  /** Test seam for the create pipeline. */
  fetchTitle: (canonicalUrl: string) => Promise<string | null>;
  /**
   * The navigation token — a link create captures it before its slow title
   * lookup and navigates to the new project's markings page only if the user
   * hasn't already moved on (the shell bumps it on every navigation).
   */
  getNavigateToken: () => number;
  /** Held while a link create runs, so a second submit cannot start another. */
  workingRef: { current: boolean };
  /** The FIFO queue shared across workspace mutation calls (rename, visibility, naming, delete). */
  mutationQueueRef: { current: MutationQueueState };
  /**
   * The create surface's rejection guidance beside the input — owned by the
   * shell so a rejection survives a tab switch or player visit.
   */
  linkError: string | null;
  onLinkError: (error: string | null) => void;
  /**
   * True while a link create runs — owned by the shell so the surface's
   * buttons stay inert across its unmounts (the in-flight create holds the
   * shared working lock).
   */
  creatingFromLink: boolean;
  onCreatingFromLink: (busy: boolean) => void;
}

/**
 * The workspace surface (T43): the signed-in Projects home's content — the
 * link-only create, the list, rename, delete, visibility, and naming, plus
 * the notices and save-status line that accompany them. It owns its pipelines;
 * the shell supplies the durable list/save-state/notice/queue/create-busy state
 * (everything that must survive this screen's unmounts) and the seams. Opening
 * a project is navigation now (T45): the row's open affordance and a landed
 * link create both navigate to a page of the project's own, each a session in
 * its own right — the row to the player, and a create to the markings page,
 * where the project it just made can be filled (T63).
 */
export function WorkspaceScreen({
  projectsApi,
  projects,
  projectsRef,
  status,
  notice,
  saveAlert = null,
  onStatus,
  onNotice,
  onDismissSaveFailure,
  refreshProjects,
  fetchTitle,
  getNavigateToken,
  workingRef,
  mutationQueueRef,
  linkError,
  onLinkError,
  creatingFromLink,
  onCreatingFromLink,
}: WorkspaceScreenProps) {
  useDocumentTitle(pageTitle('My Projects'));
  /** The workspace is the routed home page — navigation opens a project. */
  const navigate = useNavigate();
  /** The navbar's workspace-scoped search (T112) — the same `?q=` the gallery reads. */
  const [searchParams] = useSearchParams();
  const query = searchParams.get('q') ?? '';
  /**
   * The navbar's New project link asks for the create form to be open (T147).
   * The ask is read once, on mount, then cleared from the history entry, which
   * would otherwise reopen a cancelled form on reload or Back.
   */
  const location = useLocation();
  const createAsked = asksToOpenCreate(location.state);
  const [openCreateOnArrival] = useState(createAsked);
  useEffect(() => {
    if (!createAsked) return;
    void navigate(
      { pathname: location.pathname, search: location.search },
      { replace: true, state: null, preventScrollReset: true },
    );
  }, [createAsked, location.pathname, location.search, navigate]);

  /**
   * The create surface's one input: a pasted YouTube link becomes a bare
   * server project and navigates to its markings page, where the marking
   * starts (T63). Nothing decodes and nothing is hashed — there is no audio
   * here — so the whole path is the link rules plus one title lookup.
   */
  async function handleLink(url: string): Promise<void> {
    if (workingRef.current) return;
    workingRef.current = true;
    onLinkError(null);
    onNotice(null);
    onDismissSaveFailure?.();
    onCreatingFromLink(true);
    const token = getNavigateToken();
    try {
      // Actions already made on the cards finish first; the cards are inert
      // from here on, so none can join behind this one.
      await mutationQueueRef.current.tail;
      const outcome = await createProjectFromYouTubeLink(url, {
        fetchTitle,
        create: (values) => projectsApi.createProject(values),
      });
      if (!outcome.ok) {
        onLinkError(outcome.guidance);
        return;
      }
      if (token !== getNavigateToken()) {
        // The user navigated away while the title lookup ran (up to ten
        // seconds) — the project is saved and waiting in the list, but
        // yanking them off the page they chose is not ours to do.
        await refreshProjects();
        return;
      }
      // The list must show the new project when the user returns — refresh
      // it before the navigation leaves this surface.
      await refreshProjects();
      // The markings page, not the player (T63). A project is created to be
      // filled, and this is the only surface that can fill it — the player is
      // playback-only by design (ADR-0003), and its one way through to the
      // authoring page lives in the markers column, which paints nothing at
      // all on a project with no markers and no movements. That is exactly
      // what this navigation is about to open, so a create landing there
      // would arrive somewhere with no door in it.
      navigate(markingsPath(outcome.project.id));
    } catch (error) {
      if (isDirectReasonError(error)) {
        onLinkError(error.message);
      } else if (error instanceof ProjectsError && error.timedOut) {
        onLinkError(
          'Creating the project timed out. It may still have been created — check My Projects before trying again.',
        );
        await refreshProjects();
      } else {
        onLinkError('Something went wrong creating the project. Please try again.');
      }
    } finally {
      workingRef.current = false;
      onCreatingFromLink(false);
    }
  }

  /**
   * Queues a list mutation (rename, visibility, naming, delete) so actions
   * run strictly one at a time in the order the owner made them (T128).
   * Each queued action checks the latest list when its turn arrives and is
   * skipped if its project is already gone. Status reads "Saving…" until the
   * entire queue drains.
   */
  function enqueueProjectMutation(
    id: string,
    run: (project: ProjectSummary) => Promise<MutationOutcome>,
  ): void {
    const queue = mutationQueueRef.current;
    onNotice(null);
    onDismissSaveFailure?.();
    queue.pending += 1;
    if (queue.pending === 1) {
      queue.sawReview = false;
      queue.sawError = false;
      queue.lastOutcome = null;
    }
    onStatus('saving');

    queue.tail = queue.tail.then(async () => {
      try {
        const current = projectsRef.current?.find((project) => project.id === id);
        if (current === undefined) {
          // Gone by the time this queued action ran (e.g. deleted earlier in
          // the queue or in another tab) — skip it without error.
          return;
        }
        const outcome = await run(current);
        if (outcome === 'skipped') return;
        if (outcome === 'saved-review') queue.sawReview = true;
        if (outcome === 'error') queue.sawError = true;
        queue.lastOutcome = outcome;
        await refreshProjects();
      } catch (error) {
        queue.lastOutcome = 'notice';
        onNotice(
          error instanceof ProjectsError
            ? error.message
            : 'Something went wrong saving that change. Try again.',
        );
      } finally {
        queue.pending -= 1;
        if (queue.pending === 0) {
          if (queue.sawError) {
            onStatus('error');
          } else if (queue.sawReview) {
            onStatus('saved-review');
          } else if (queue.lastOutcome === 'notice' || queue.lastOutcome === null) {
            // A notice says it, or every action was skipped and nothing was saved.
            onStatus('idle');
          } else {
            onStatus('saved');
          }
          queue.sawReview = false;
          queue.sawError = false;
          queue.lastOutcome = null;
        }
      }
    });
  }

  function renameProject(id: string, name: string): void {
    enqueueProjectMutation(id, async (current) => {
      const validation = validateProjectName(name, current.name);
      if (!validation.ok) return 'skipped';
      try {
        // The returned row is the server's truth: renaming a published public
        // project sends it back to review (T52), and the save line says so.
        const saved = await projectsApi.saveProject(id, { name: validation.name });
        return returnsToReview(current, saved) ? 'saved-review' : 'saved';
      } catch (error) {
        if (isDirectReasonError(error)) {
          onNotice(error.message);
          return 'notice';
        }
        return 'error';
      }
    });
  }

  function deleteProject(id: string): void {
    enqueueProjectMutation(id, async () => {
      try {
        await projectsApi.deleteProject(id);
        return 'saved';
      } catch (error) {
        if (error instanceof ProjectsError && error.code === 'not-found') {
          // Already gone (e.g. deleted in another tab) — the owner's intent is
          // met, so show no failure and let the trailing refresh remove the card.
          return 'saved';
        }
        if (isDirectReasonError(error)) {
          onNotice(error.message);
          return 'notice';
        }
        // A delete is not a save — report it as its own thing rather than
        // through the save vocabulary.
        onNotice(
          error instanceof ProjectsError && error.timedOut
            ? error.message
            : 'Something went wrong deleting the project. Try again.',
        );
        return 'notice';
      }
    });
  }

  function setVisibility(id: string, visibility: ProjectVisibility): void {
    enqueueProjectMutation(id, async () => {
      try {
        await projectsApi.setVisibility(id, visibility);
        return 'saved';
      } catch (error) {
        if (isDirectReasonError(error)) {
          onNotice(error.message);
          return 'notice';
        }
        return 'error';
      }
    });
  }

  /**
   * Sets how a project names its marks (T72) — the same pipeline as the
   * visibility change beside it, and for the same reason: both are writes to a
   * published project's row, and either can send it back to review. The
   * refreshed list is where that shows, on the row's own badge.
   */
  function setNaming(id: string, naming: Naming): void {
    enqueueProjectMutation(id, async () => {
      try {
        await projectsApi.setNaming(id, naming);
        return 'saved';
      } catch (error) {
        if (isDirectReasonError(error)) {
          onNotice(error.message);
          return 'notice';
        }
        return 'error';
      }
    });
  }

  // While a link create runs, the cards stay inert. List mutations (rename,
  // visibility, naming, delete) queue in order rather than dropping clicks.
  return (
    <ProjectsScreen
      projects={projects}
      status={status}
      notice={notice}
      saveAlert={saveAlert}
      query={query}
      busy={creatingFromLink}
      // The "Projects" heading's own row (T114) — the create trigger sits
      // beside it rather than in its own section above the grid.
      createControl={
        <CreateProject
          onLink={(url) => void handleLink(url)}
          onLinkEdit={() => onLinkError(null)}
          linkError={linkError}
          busy={creatingFromLink}
          creatingFromLink={creatingFromLink}
          openOnArrival={openCreateOnArrival}
          countPublished={(videoId) =>
            projectsApi.listPublishedForVideo(videoId).then((rows) => rows.length)
          }
        />
      }
      onOpen={(id) => navigate(`/projects/${id}`)}
      // The marks panel's own address (T61): the panel shows this same
      // path as its link, so the row and the panel open one page by two
      // ways in.
      onOpenMarkings={(id) => navigate(markingsPath(id))}
      onRename={renameProject}
      onDelete={deleteProject}
      onSetVisibility={setVisibility}
      onSetNaming={setNaming}
    />
  );
}
