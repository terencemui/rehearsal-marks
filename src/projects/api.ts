/**
 * The app's server-project surface (ADR-0006) — the seam component tests fake
 * the way `mockAuth` fakes `SupabaseAuth`. Two adapters implement it:
 * `supabase.ts` is the signed-in surface (the session-restored write ops and
 * the owner's reads) and `read.ts` is the anonymous read surface (the gallery
 * and the read-only view, over the anon key); `createDefaultProjectsApi`
 * composes both. Everything above the interface drives the shape.
 *
 * Anonymous reads and signed-in writes share one surface: the server decides,
 * via RLS, what a given session may read and write. The write operations
 * restore the session first and fail with the app's own `not-signed-in` error
 * when there is none.
 */

import { readAuthEnv } from '../auth';
import { createSupabaseProjectsApi } from './supabase';
import {
  fetchProjectsText,
  getPublicProject as fetchPublicProject,
  listPublishedForVideo as fetchPublishedForVideo,
  listPublishedProjects as fetchPublishedProjects,
  postProjectsJson,
  recordView as fetchRecordView,
  readProjectsConfig,
} from './read';
import type { Marker, Movement, Naming } from '../domain';
import type {
  ProjectRead,
  ProjectSummary,
  ProjectUpdate,
  ProjectValues,
  ProjectVisibility,
  SaveProjectOptions,
  ServerProject,
} from './types';

/** A published public project as the read surface returns it — the gallery's entry. */
export interface PublicProjectSummary {
  /** The project row's id — the read-only view's address. */
  id: string;
  /** The owner's editable project name — the entry's label. */
  name: string;
  /**
   * The canonical recording title, fetched once from YouTube at creation and
   * never editable (ADR-0006) — the gallery groups by this, never by `name`,
   * so a user's rename never mislabels the recording.
   */
  recordingTitle: string;
  /** The 11-character video ID — the recording a gallery group collapses on. */
  videoId: string;
  /** Seconds, float — the recording's known duration. */
  duration: number;
  /** How many markers the project carries — one of the gallery entry's facts. */
  markerCount: number;
  /** Epoch ms — the gallery's "newest first" sort. */
  createdAt: number;
  /** Page loads of the read-only view, undeduped (T101) — carried, not yet shown. */
  viewCount: number;
}

/**
 * A single public project opened read-only: the summary plus its content.
 *
 * It carries `naming` (T72) where the summary deliberately does not: the
 * gallery lists no marks, so it has nothing to name, while the read-only view
 * renders the same rows the owner sees and must name them the same way — which
 * is the whole reason the setting lives on the project rather than in a
 * viewer's preference (ADR-0005).
 */
export interface PublicProject extends PublicProjectSummary {
  markers: Marker[];
  movements: Movement[];
  naming: Naming;
}

/**
 * The project data surface — the seam the app and its tests share: the signed
 * in workspace's list, reads, and writes, plus the anonymous reads the gallery
 * and the read-only view run on. One PostgREST-backed implementation composes
 * the two transports; every test above this seam fakes the interface.
 */
export interface ProjectsApi {
  /**
   * The signed-in User's own projects, newest first — the workspace list.
   * Requires a session and filters to rows owned by that User; a row the
   * client cannot parse is skipped with a warning rather than emptying the
   * rest of the list.
   */
  listMyProjects(): Promise<ProjectSummary[]>;
  /**
   * One project by id, with ownership determined from the projects client's
   * own session (T124): `owned` when the current session owns the row,
   * `not-owned` when a published public row exists for someone else (or
   * without a session), and `missing` when no row is visible or `id` is not a
   * UUID.
   */
  getProject(id: string): Promise<ProjectRead>;
  /**
   * Creates a project; the server owns ownership, status (pending), and the
   * stamps. Returns the created row so the pipeline can open it.
   */
  createProject(values: ProjectValues): Promise<ServerProject>;
  /**
   * Edits the client-writable fields only — the update grant (name, markers,
   * movements, duration); visibility and naming have their own operations.
   * Identity, ownership, and review status are never settable here. Returns
   * the row the server holds after the write: the T49 review trigger may have
   * returned a published project to the queue, and the save indicator surfaces
   * that (T52). When `options.expectedVersion` is set, the write applies only
   * if the row's `updated_at` matches that exact server timestamp text, and
   * rejects with `version-mismatch` when no row matches (T126).
   */
  saveProject(
    id: string,
    update: ProjectUpdate,
    options?: SaveProjectOptions,
  ): Promise<ServerProject>;
  /**
   * The visibility toggle; making a private project public re-enters review.
   * Rejects with `not-found` when no row owned by the signed-in User matches
   * `id`.
   */
  setVisibility(id: string, visibility: ProjectVisibility): Promise<void>;
  /**
   * How the project names its marks (T72). Its own operation, beside the
   * visibility toggle, because it is a project-level setting and not a
   * marking: a markings save must never carry it (ADR-0007's save split).
   *
   * The review trigger is row-level, not column-aware, so setting this on a
   * published public project returns it to review and off the public gallery —
   * the same rule a rename already obeys (ADR-0006, T56). The row's badge is
   * where that consequence surfaces. Rejects with `not-found` when no row
   * owned by the signed-in User matches `id`.
   */
  setNaming(id: string, naming: Naming): Promise<void>;
  /**
   * Deletes the signed-in User's own project. Rejects with `not-found` when
   * no row owned by the signed-in User matches `id`.
   */
  deleteProject(id: string): Promise<void>;
  /** Every published public project, newest first — the gallery's source. */
  listPublishedProjects(): Promise<PublicProjectSummary[]>;
  /**
   * The published public projects for a video — the create screen's count
   * peek. Explicitly filtered to published public regardless of the caller's
   * session, so a signed-in owner's own pending/private projects are not
   * counted.
   */
  listPublishedForVideo(videoId: string): Promise<PublicProjectSummary[]>;
  /** One published public project, or null when it doesn't exist or isn't visible. */
  getPublicProject(id: string): Promise<PublicProject | null>;
  /**
   * Counts one view of a published public project (T101). The server ignores
   * any other id without saying so; callers treat a rejection as nothing to
   * surface — a view that fails to record never costs anyone the page.
   */
  recordView(id: string): Promise<void>;
}

/** One recording's group in the gallery: the canonical title and its projects, newest first. */
export interface GalleryGroup {
  videoId: string;
  recordingTitle: string;
  /** Seconds — the recording's duration, the newest project's. */
  duration: number;
  projects: PublicProjectSummary[];
}

/**
 * Collapses a newest-first project list into recording groups. The server
 * returns projects ordered by creation (newest first); a recording's group
 * lands where its newest project sits in that flat order, and the projects
 * inside a group keep the newest-first order. Grouping is by video ID — the
 * recording identity every accepted link form collapses to — and the group
 * carries the canonical recording title and the newest project's duration.
 */
export function groupGalleryProjects(projects: readonly PublicProjectSummary[]): GalleryGroup[] {
  const groups: GalleryGroup[] = [];
  const byVideo = new Map<string, GalleryGroup>();
  for (const project of projects) {
    const group = byVideo.get(project.videoId);
    if (group === undefined) {
      const next: GalleryGroup = {
        videoId: project.videoId,
        recordingTitle: project.recordingTitle,
        duration: project.duration,
        projects: [project],
      };
      byVideo.set(project.videoId, next);
      groups.push(next);
    } else {
      group.projects.push(project);
    }
  }
  return groups;
}

/**
 * The gallery search's rule (T91): a trimmed, case-insensitive substring match
 * over any of a recording's project names and its title. The search finds
 * recordings, so a match — title or project name — keeps the whole group
 * unchanged; a group with no match drops.
 */
export function filterGalleryGroups(
  groups: readonly GalleryGroup[],
  query: string,
): GalleryGroup[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [...groups];
  return groups.filter((group) =>
    // Any member's fields, not just the newest's: a recording retitled on
    // YouTube leaves older rows carrying the old title.
    group.projects.some(
      (project) =>
        project.recordingTitle.toLowerCase().includes(needle) ||
        project.name.toLowerCase().includes(needle),
    ),
  );
}

/**
 * The workspace search's rule (T112): a trimmed, case-insensitive substring
 * match over a project's own name or its recording's title — the same two
 * fields `filterGalleryGroups` matches, but per-project and ungrouped, since
 * the workspace shows one card per project rather than one per recording.
 */
export function filterProjects(
  projects: readonly ProjectSummary[],
  query: string,
): ProjectSummary[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [...projects];
  return projects.filter(
    (project) =>
      project.name.toLowerCase().includes(needle) ||
      project.recordingTitle.toLowerCase().includes(needle),
  );
}

/** A card's age: the date of its newest published project. */
function age(group: GalleryGroup): number {
  return Math.max(...group.projects.map((project) => project.createdAt));
}

/** A card's views: the sum over all its published projects. */
function views(group: GalleryGroup): number {
  return group.projects.reduce((sum, project) => sum + project.viewCount, 0);
}

/** Reddit's trending score, tuned for low traffic: a week of age is worth a 10× view count. */
function trendingScore(group: GalleryGroup): number {
  return Math.log10(Math.max(views(group), 1)) + age(group) / 1000 / 604_800;
}

/** The gallery's orders; every one ranks recording cards, never single projects. */
export type GallerySort = 'trending' | 'newest' | 'oldest' | 'popular';

/**
 * Orders recording cards. Newest orders by age — the date of the card's newest
 * published project — and Oldest is exactly its reverse; Trending and Most popular
 * rank by score and views, and every tie falls back to newest first. Trending's
 * score is absolute, so it needs no clock. Runs after grouping and filtering.
 */
export function sortGalleryGroups(
  groups: readonly GalleryGroup[],
  sort: GallerySort,
): GalleryGroup[] {
  const newestFirst = [...groups].sort((a, b) => age(b) - age(a));
  if (sort === 'newest') return newestFirst;
  if (sort === 'oldest') return newestFirst.reverse();
  // Array.sort is stable, so equal keys keep their newest-first order.
  const key = sort === 'trending' ? trendingScore : views;
  return newestFirst.sort((a, b) => key(b) - key(a));
}

/**
 * The default API for the real app, built from the deployment env, or null
 * when the app is not wired to a Supabase project — the signal the app's env
 * gate renders its "not wired up" screen on. Auth, the write surface, and the
 * anonymous read surface share the same env, so a null here is an entirely
 * unconfigured app, not a partial one.
 */
export function createDefaultProjectsApi(
  env: Record<string, string | undefined> = import.meta.env,
): ProjectsApi | null {
  const authEnv = readAuthEnv(env);
  if (authEnv === null) return null;
  const config = readProjectsConfig(env);
  if (config === null) return null;
  const api = createSupabaseProjectsApi(authEnv);
  const readDeps = { config, fetchText: fetchProjectsText };
  return {
    ...api,
    listPublishedProjects: () => fetchPublishedProjects(readDeps),
    listPublishedForVideo: (videoId) => fetchPublishedForVideo(videoId, readDeps),
    getPublicProject: (id) => fetchPublicProject(id, readDeps),
    recordView: (id) => fetchRecordView(id, { config, postJson: postProjectsJson }),
  };
}
