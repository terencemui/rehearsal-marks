import { useNavigate, useSearchParams } from 'react-router';
import type { Naming } from '../projects';
import { validateProjectName } from '../projects/summary';
import { ProjectsError } from '../projects/errors';
import type { SaveStatus } from '../projects/autosave';
import { returnsToReview } from '../projects/types';
import type { ProjectSummary } from '../projects/types';
import type { ProjectsApi } from '../projects/api';
import { markingsPath } from '../routes';
import { createProjectFromYouTubeLink } from '../youtube';
import { CreateProject } from './CreateProject';
import { ProjectsScreen } from './ProjectsScreen';

export interface WorkspaceScreenProps {
  /** The server-project surface — every workspace write goes through it. */
  projectsApi: ProjectsApi;
  /**
   * The workspace's rows, newest first — owned by the shell so the list
   * survives this screen's unmounts (tab switches, player visits). Null until
   * the first read succeeds.
   */
  projects: ProjectSummary[] | null;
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
  /** Re-reads the list; the shell owns it so the list state stays durable. */
  refreshProjects: () => Promise<void>;
  /** Test seam for the create pipeline. */
  fetchTitle: (canonicalUrl: string) => Promise<string | null>;
  /**
   * The navigation token — a link create captures it before its slow title
   * lookup and navigates to the new project's markings page only if the user
   * hasn't already moved on (the shell bumps it on every navigation).
   */
  getNavigateToken: () => number;
  /** The serialization lock shared with the workspace's pipelines. */
  workingRef: { current: boolean };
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
 * link-only create, the list, rename, delete, and the visibility toggle, plus
 * the notices and save-status line that accompany them. It owns its pipelines;
 * the shell supplies the durable list/save-state/notice/create-busy state
 * (everything that must survive this screen's unmounts) and the seams. Opening
 * a project is navigation now (T45): the row's open affordance and a landed
 * link create both navigate to a page of the project's own, each a session in
 * its own right — the row to the player, and a create to the markings page,
 * where the project it just made can be filled (T63).
 */
export function WorkspaceScreen({
  projectsApi,
  projects,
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
  linkError,
  onLinkError,
  creatingFromLink,
  onCreatingFromLink,
}: WorkspaceScreenProps) {
  /** The workspace is the routed home page — navigation opens a project. */
  const navigate = useNavigate();
  /** The navbar's workspace-scoped search (T112) — the same `?q=` the gallery reads. */
  const [searchParams] = useSearchParams();
  const query = searchParams.get('q') ?? '';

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
    onDismissSaveFailure?.();
    onCreatingFromLink(true);
    const token = getNavigateToken();
    try {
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
    } catch {
      onLinkError('Something went wrong creating the project. Please try again.');
    } finally {
      workingRef.current = false;
      onCreatingFromLink(false);
    }
  }

  /**
   * The shared list-mutation pipeline — the working lock, the stale-row check,
   * and the refresh that follows every write. Each action runs its own status
   * transitions (saving → saved/error) inside `run`; the shell's bookkeeping is
   * identical for rename, delete, and the visibility toggle.
   */
  async function runProjectMutation(
    id: string,
    run: (project: ProjectSummary) => Promise<void>,
  ): Promise<void> {
    if (workingRef.current) return;
    workingRef.current = true;
    onDismissSaveFailure?.();
    try {
      const current = projects?.find((project) => project.id === id);
      if (current === undefined) {
        // A stale row (another tab deleted it) — quietly re-sync the list.
        await refreshProjects();
        return;
      }
      await run(current);
      await refreshProjects();
    } finally {
      workingRef.current = false;
    }
  }

  async function renameProject(id: string, name: string): Promise<void> {
    await runProjectMutation(id, async (current) => {
      const validation = validateProjectName(name, current.name);
      if (!validation.ok) return;
      onStatus('saving');
      try {
        // The returned row is the server's truth: renaming a published public
        // project sends it back to review (T52), and the save line says so.
        const saved = await projectsApi.saveProject(id, { name: validation.name });
        onStatus(returnsToReview(current, saved) ? 'saved-review' : 'saved');
      } catch {
        onStatus('error');
      }
    });
  }

  async function deleteProject(id: string): Promise<void> {
    await runProjectMutation(id, async () => {
      onStatus('saving');
      try {
        await projectsApi.deleteProject(id);
        onStatus('saved');
      } catch (error) {
        if (error instanceof ProjectsError && error.code === 'not-found') {
          // Already gone (e.g. deleted in another tab) — the owner's intent is
          // met, so show no failure and let the trailing refresh remove the card.
          onStatus('saved');
          return;
        }
        // A delete is not a save — report it as its own thing rather than
        // through the save vocabulary.
        onStatus('idle');
        onNotice('Something went wrong deleting the project. Try again.');
      }
    });
  }

  async function toggleVisibility(id: string): Promise<void> {
    await runProjectMutation(id, async (current) => {
      onStatus('saving');
      try {
        await projectsApi.setVisibility(
          id,
          current.visibility === 'public' ? 'private' : 'public',
        );
        onStatus('saved');
      } catch {
        onStatus('error');
      }
    });
  }

  /**
   * Sets how a project names its marks (T72) — the same pipeline as the
   * visibility flip beside it, and for the same reason: both are writes to a
   * published project's row, and either can send it back to review. The
   * refreshed list is where that shows, on the row's own badge.
   */
  async function setNaming(id: string, naming: Naming): Promise<void> {
    await runProjectMutation(id, async () => {
      onStatus('saving');
      try {
        await projectsApi.setNaming(id, naming);
        onStatus('saved');
      } catch {
        onStatus('error');
      }
    });
  }

  // Every workspace pipeline holds the working lock while it runs; each
  // control must be disabled across all of them, or an action made mid-flight
  // is silently dropped by the lock guard. An open is instant navigation now
  // (T45) — it holds no lock — so the only busy state left is a link create.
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
      onRename={(id, name) => void renameProject(id, name)}
      onDelete={(id) => void deleteProject(id)}
      onToggleVisibility={(id) => void toggleVisibility(id)}
      onSetNaming={(id, naming) => void setNaming(id, naming)}
    />
  );
}
