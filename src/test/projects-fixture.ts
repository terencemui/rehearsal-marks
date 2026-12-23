import { vi } from 'vitest';
import { ProjectsError } from '../projects/errors';
import type { ProjectsApi, PublicProject, PublicProjectSummary } from '../projects/api';
import { summarizeProject } from '../projects/types';
import type {
  ProjectRead,
  ProjectSummary,
  ProjectUpdate,
  ProjectValues,
  SaveProjectOptions,
  ServerProject,
} from '../projects/types';
import type { ProjectVisibility, PublicationStatus } from '../projects/types';
import type { Naming } from '../projects';

/**
 * The fake's default owner and initial current User — matches `App.test.tsx`'s
 * default signed-in User so existing tests that call `fakeProjectsApi()` and
 * `api.seed(project)` without naming an owner keep working unchanged.
 */
export const DEFAULT_OWNER = 'u1';

/**
 * Test double for the ProjectsApi seam — the in-memory counterpart of the
 * composed PostgREST adapters, faked the way `mockAuth` fakes `SupabaseAuth`.
 * Every operation is a `vi.fn` so tests can assert calls or override behavior;
 * `failNext` makes the named operation reject once with the transport's
 * fetch-failed error, exercising the UI's failure paths without a network.
 *
 * Each seeded project has an owner (`DEFAULT_OWNER` unless specified), and the
 * fake holds a current User (`DEFAULT_OWNER` by default, `null` for anonymous):
 * - `listMyProjects` returns only the current User's own projects.
 * - `getProject` follows the RLS read policy and reports ownership from
 *   `currentUser`: `owned` for the current User's own rows in every status and
 *   visibility, `not-owned` for another owner's published public rows (or
 *   while anonymous), and `missing` otherwise.
 * - Writes (`saveProject`, `setVisibility`, `setNaming`, `deleteProject`)
 *   refuse missing rows and another User's rows with `not-found`.
 * - The anonymous reads (the gallery, the peek, the read-only view) read
 *   published public rows across all owners.
 */
export interface FakeProjectsApi extends ProjectsApi {
  /** Inserts a project into the fake store, owned by `ownerId` (default `DEFAULT_OWNER`). */
  seed(project: ServerProject, ownerId?: string): void;
  /** Sets the current session User (`null` for anonymous). */
  setCurrentUser(userId: string | null): void;
  /** The current stored project, for asserting post-operation state. */
  get(id: string): ServerProject | undefined;
  /** A project's recorded views — 0 for one never viewed or never stored. */
  viewCount(id: string): number;
  /** The next call to this operation rejects with a fetch-failed error. */
  failNext(method: keyof ProjectsApi): void;
  /**
   * Simulates a maintainer changing a project's publication status, advancing
   * its version just as `projects_set_updated_at` does on the server (T126).
   */
  moderate(id: string, publicationStatus: PublicationStatus): void;
}

export function fakeProjectsApi(initialUser: string | null = DEFAULT_OWNER): FakeProjectsApi {
  const projects = new Map<string, ServerProject>();
  const owners = new Map<string, string>();
  const views = new Map<string, number>();
  const failing = new Set<keyof ProjectsApi>();
  let currentUser: string | null = initialUser;
  let versionSeq = 0;

  /**
   * Produces a strictly advancing microsecond-precision ISO timestamp,
   * matching PostgREST's `updated_at` format so every real write advances the
   * row's version even when multiple writes happen within one millisecond.
   */
  function nextVersion(prev?: ServerProject): { updatedAt: number; version: string } {
    versionSeq += 1;
    const updatedAt = Math.max(Date.now(), (prev?.updatedAt ?? 0) + 1);
    const micro = String(versionSeq % 1000).padStart(3, '0');
    const version = new Date(updatedAt).toISOString().replace(/Z$/, `${micro}+00:00`);
    return { updatedAt, version };
  }

  function requireSignedIn(): string {
    if (currentUser === null) {
      throw new ProjectsError('You need to sign in to do that.', 'not-signed-in');
    }
    return currentUser;
  }

  function isPublishedPublic(project: ServerProject): boolean {
    return project.visibility === 'public' && project.publicationStatus === 'published';
  }

  function requireOwnedProject(id: string): ServerProject {
    const userId = requireSignedIn();
    const project = projects.get(id);
    if (project === undefined || owners.get(id) !== userId) {
      throw new ProjectsError('This project was not found.', 'not-found');
    }
    return project;
  }

  function throwIfFailing(method: keyof ProjectsApi): void {
    if (failing.has(method)) {
      failing.delete(method);
      throw new ProjectsError(
        "The server couldn't save that change. Check your connection and try again.",
        'fetch-failed',
      );
    }
  }

  function newestFirst(list: ServerProject[]): ProjectSummary[] {
    return [...list].sort((a, b) => b.updatedAt - a.updatedAt).map(summarizeProject);
  }

  /** The published public rows, newest first — the anonymous reads' RLS-filtered view. */
  function publishedRows(): ServerProject[] {
    return [...projects.values()]
      .filter(isPublishedPublic)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** A server row as the gallery read returns it — the entry the read-only view opens. */
  function gallerySummary(project: ServerProject): PublicProjectSummary {
    return {
      id: project.id,
      name: project.name,
      recordingTitle: project.recordingTitle,
      videoId: project.videoId,
      duration: project.duration,
      markerCount: project.markers.length,
      createdAt: project.createdAt,
      viewCount: views.get(project.id) ?? 0,
    };
  }

  /**
   * The T49 review trigger's general rule, for the fakes that write: any
   * write to a public project that was not already pending returns it to the
   * queue — an edit, a rename, or, since T72, a naming change. A duration
   * correction is the one exception (the duration-persistence migration):
   * `saveProject` below only calls this when real content changed. The server
   * enforces a second exception the fake has no notion of: a trusted owner's
   * write stays published.
   */
  function afterWrite(project: ServerProject): PublicationStatus {
    return project.visibility === 'public' && project.publicationStatus !== 'pending'
      ? 'pending'
      : project.publicationStatus;
  }

  function publicProject(project: ServerProject): PublicProject {
    return {
      ...gallerySummary(project),
      markers: project.markers,
      movements: project.movements,
      // The read-only view renders the owner's marks, so it carries the
      // project's naming — the gallery summary beside it does not (T72).
      naming: project.naming,
    };
  }

  const api: ProjectsApi = {
    listMyProjects: vi.fn(async (): Promise<ProjectSummary[]> => {
      throwIfFailing('listMyProjects');
      const userId = requireSignedIn();
      return newestFirst([...projects.values()].filter((p) => owners.get(p.id) === userId));
    }),

    getProject: vi.fn(async (id: string): Promise<ProjectRead> => {
      throwIfFailing('getProject');
      const project = projects.get(id);
      if (project === undefined) return { kind: 'missing' };
      if (currentUser !== null && owners.get(id) === currentUser) {
        return { kind: 'owned', project };
      }
      if (isPublishedPublic(project)) return { kind: 'not-owned' };
      return { kind: 'missing' };
    }),

    createProject: vi.fn(async (values: ProjectValues): Promise<ServerProject> => {
      throwIfFailing('createProject');
      const userId = requireSignedIn();
      const stamp = nextVersion();
      const project: ServerProject = {
        id: `project-${crypto.randomUUID()}`,
        name: values.name,
        recordingTitle: values.recordingTitle,
        videoId: values.videoId,
        duration: values.duration,
        markers: values.markers,
        movements: values.movements,
        // A new project is always the column default — creation carries no
        // naming (T72).
        naming: 'letters',
        visibility: 'public',
        publicationStatus: 'pending',
        createdAt: stamp.updatedAt,
        updatedAt: stamp.updatedAt,
        version: stamp.version,
      };
      projects.set(project.id, project);
      owners.set(project.id, userId);
      return project;
    }),

    saveProject: vi.fn(
      async (
        id: string,
        update: ProjectUpdate,
        options?: SaveProjectOptions,
      ): Promise<ServerProject> => {
        throwIfFailing('saveProject');
        const project = requireOwnedProject(id);
        if (options?.expectedVersion !== undefined && project.version !== options.expectedVersion) {
          throw new ProjectsError(
            'This project was changed in another tab or device.',
            'version-mismatch',
          );
        }
        // A duration correction is not content — mirrors the migration's
        // `content_changed` guard, which is what keeps it from moving a
        // project through the queue or bumping updated_at by itself.
        const contentChanged =
          (update.name !== undefined && update.name !== project.name) ||
          (update.markers !== undefined &&
            JSON.stringify(update.markers) !== JSON.stringify(project.markers)) ||
          (update.movements !== undefined &&
            JSON.stringify(update.movements) !== JSON.stringify(project.movements));
        const stamp = contentChanged
          ? nextVersion(project)
          : { updatedAt: project.updatedAt, version: project.version };
        const next: ServerProject = {
          ...project,
          name: update.name ?? project.name,
          markers: update.markers ?? project.markers,
          movements: update.movements ?? project.movements,
          duration: update.duration ?? project.duration,
          updatedAt: stamp.updatedAt,
          version: stamp.version,
        };
        // See afterWrite: the returned row and the list badge both reflect the
        // demotion an edit to a published public project causes.
        next.publicationStatus = contentChanged ? afterWrite(project) : project.publicationStatus;
        projects.set(id, next);
        return next;
      },
    ),

    setVisibility: vi.fn(async (id: string, visibility: ProjectVisibility): Promise<void> => {
      throwIfFailing('setVisibility');
      const project = requireOwnedProject(id);
      // Making a private project public re-enters review, like the trigger.
      const publicationStatus =
        visibility === 'public' && project.visibility === 'private'
          ? 'pending'
          : project.publicationStatus;
      const changed =
        visibility !== project.visibility || publicationStatus !== project.publicationStatus;
      const stamp = changed
        ? nextVersion(project)
        : { updatedAt: project.updatedAt, version: project.version };
      projects.set(id, {
        ...project,
        visibility,
        publicationStatus,
        updatedAt: stamp.updatedAt,
        version: stamp.version,
      });
    }),

    setNaming: vi.fn(async (id: string, naming: Naming): Promise<void> => {
      throwIfFailing('setNaming');
      const project = requireOwnedProject(id);
      const publicationStatus = afterWrite(project);
      const changed =
        naming !== project.naming || publicationStatus !== project.publicationStatus;
      const stamp = changed
        ? nextVersion(project)
        : { updatedAt: project.updatedAt, version: project.version };
      // See afterWrite: a naming change demotes exactly as a rename does, and
      // the row's badge is where that surfaces.
      projects.set(id, {
        ...project,
        naming,
        publicationStatus,
        updatedAt: stamp.updatedAt,
        version: stamp.version,
      });
    }),

    deleteProject: vi.fn(async (id: string): Promise<void> => {
      throwIfFailing('deleteProject');
      // Deleting an absent or non-owned row rejects with `not-found`, matching
      // the adapter's `.select('id')` check.
      requireOwnedProject(id);
      projects.delete(id);
      owners.delete(id);
    }),

    listPublishedProjects: vi.fn(async (): Promise<PublicProjectSummary[]> => {
      throwIfFailing('listPublishedProjects');
      return publishedRows().map(gallerySummary);
    }),

    listPublishedForVideo: vi.fn(async (videoId: string): Promise<PublicProjectSummary[]> => {
      throwIfFailing('listPublishedForVideo');
      return publishedRows()
        .filter((p) => p.videoId === videoId)
        .map(gallerySummary);
    }),

    getPublicProject: vi.fn(async (id: string): Promise<PublicProject | null> => {
      throwIfFailing('getPublicProject');
      const project = projects.get(id);
      if (project === undefined) return null;
      if (project.visibility !== 'public' || project.publicationStatus !== 'published') {
        return null;
      }
      return publicProject(project);
    }),

    recordView: vi.fn(async (id: string): Promise<void> => {
      throwIfFailing('recordView');
      const project = projects.get(id);
      // Like the function: published public rows count, anything else is a silent no-op.
      if (project?.visibility === 'public' && project.publicationStatus === 'published') {
        views.set(id, (views.get(id) ?? 0) + 1);
      }
    }),
  };

  return {
    ...api,
    seed(project, ownerId = DEFAULT_OWNER) {
      projects.set(project.id, project);
      owners.set(project.id, ownerId);
    },
    setCurrentUser(userId) {
      currentUser = userId;
    },
    get(id) {
      return projects.get(id);
    },
    viewCount(id) {
      return views.get(id) ?? 0;
    },
    failNext(method) {
      failing.add(method);
    },
    moderate(id, publicationStatus) {
      const project = projects.get(id);
      if (project === undefined || project.publicationStatus === publicationStatus) return;
      const stamp = nextVersion(project);
      projects.set(id, {
        ...project,
        publicationStatus,
        updatedAt: stamp.updatedAt,
        version: stamp.version,
      });
    },
  };
}
