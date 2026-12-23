/**
 * The client's view of a server-side project (ADR-0006): one row of the
 * `projects` table, its snake_case columns mapped to the app's camelCase
 * vocabulary, with markers and movements parsed through the domain's own
 * rules. This is the shape every server read returns and every write path
 * carries.
 *
 * `recordingTitle` is the canonical recording title, fetched once from
 * YouTube at creation and never editable; `name` is the user's own label. The
 * recording identity is `videoId` (with `duration` as a soft check); the
 * review surface is `visibility` + `publicationStatus`; `naming` is how the
 * project's own score names its marks (T72).
 */

import { NAMINGS, isVideoId, parseMarkers, parseMovements } from '../domain';
import type { Marker, Movement, Naming } from '../domain';
import { ProjectsError } from './errors';

/** Whether a project's markings are visible to anonymous readers. */
export type ProjectVisibility = 'public' | 'private';

/** The review surface, meaningful for public projects only (CONTEXT.md). */
export type PublicationStatus = 'pending' | 'published' | 'rejected';

export const PROJECT_VISIBILITIES: readonly ProjectVisibility[] = ['public', 'private'];
export const PUBLICATION_STATUSES: readonly PublicationStatus[] = [
  'pending',
  'published',
  'rejected',
];

/** The schema's key shape — the id a `projects` row can carry. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `id` has the UUID shape the `projects` table keys on. */
export function isUuid(id: string): boolean {
  return UUID_PATTERN.test(id);
}

/**
 * The outcome of reading a single project for an owner surface (T124):
 * - `owned` — the current session owns the row; open it for the owner.
 * - `not-owned` — a published public row exists for this id, owned by someone
 *   else (or read without a session); redirect to `/gallery/:id`.
 * - `missing` — no row is visible to the current session, or the id is not a UUID.
 */
export type ProjectRead =
  | { kind: 'owned'; project: ServerProject }
  | { kind: 'not-owned' }
  | { kind: 'missing' };

/**
 * A server project as the app reads it: the row's content, identity, review
 * state, and stamps. `playerMode` is deliberately absent — the first-open
 * posture is derived from what the project carries, never stored (T51).
 */
export interface ServerProject {
  id: string;
  /** The user's editable project name — never the recording's title. */
  name: string;
  /** The canonical recording title, fixed at creation. */
  recordingTitle: string;
  /** The 11-character YouTube video ID — the recording identity. */
  videoId: string;
  /** Seconds, float — the soft check of recording identity. */
  duration: number;
  markers: Marker[];
  /** The recording's movements (ADR-0005); empty means one flat sequence. */
  movements: Movement[];
  /** How this project's score names its marks (T72) — a fact about the project. */
  naming: Naming;
  visibility: ProjectVisibility;
  publicationStatus: PublicationStatus;
  /** Epoch ms. */
  createdAt: number;
  /** Epoch ms. */
  updatedAt: number;
  /**
   * The row's server version: the exact `updated_at` timestamp text as
   * PostgREST returned it (microseconds included), used as the equality
   * condition on conditional content writes (T126).
   */
  version: string;
}

/** The workspace list's row: content facts plus the review state. */
export interface ProjectSummary {
  id: string;
  name: string;
  recordingTitle: string;
  /** The 11-character YouTube video ID — backs the row's thumbnail. */
  videoId: string;
  /** Seconds, float. */
  duration: number;
  markerCount: number;
  /** How this project's score names its marks (T72) — the row's own control reads it. */
  naming: Naming;
  visibility: ProjectVisibility;
  publicationStatus: PublicationStatus;
  /** Epoch ms. */
  updatedAt: number;
}

/** The create payload. Ownership, status, and stamps come from the server. */
export interface ProjectValues {
  name: string;
  recordingTitle: string;
  videoId: string;
  duration: number;
  markers: Marker[];
  movements: Movement[];
}

/**
 * The fields a project save writes — the project's own substance (name,
 * markers, movements). The update grant covers more than this, but the
 * settings on it each have an operation of their own: `visibility` (and, since
 * T72, `naming`) are project decisions written through `setVisibility` /
 * `setNaming`, never smuggled in on a markings save (ADR-0007's save split).
 * Ownership and review status are never client-settable at all. `duration` is
 * the one exception to "recording identity is fixed at creation", and it is
 * always written on its own as `{ duration }` (never alongside content) by a
 * best-effort correction when the embed's measured length fills a bare
 * project's 0 or differs from the stored one by at most 2 seconds (see T122
 * and T143). The database bounds `duration` to 0–86,400 seconds (24 hours),
 * exempts only those corrections from review and from moving `updated_at`, and
 * treats any larger change — or a correction combined with a content edit — as
 * a content edit.
 */
export interface ProjectUpdate {
  name?: string;
  markers?: Marker[];
  movements?: Movement[];
  duration?: number;
}

/** Options for `ProjectsApi.saveProject` (T126). */
export interface SaveProjectOptions {
  /**
   * Optimistic-concurrency condition: when set, the update applies only if the
   * row's `updated_at` matches this exact timestamp text as returned by the
   * server (microseconds included). If no row matches, the call rejects with a
   * `version-mismatch` `ProjectsError`. Omit for deliberate single-field writes
   * (rename, duration correction) that stay unconditional.
   */
  expectedVersion?: string;
}

/**
 * Whether a save returned a public project to the review queue — the review
 * surface the save indicator shows (T52). The server, via the T49 review
 * trigger, is the only writer of publication status; the caller compares the
 * review state it loaded against the state the save's response carries. Only a
 * *public* project that was not pending can re-enter review: a trusted owner's
 * edit stays published, and an already-pending project stays pending, so
 * neither is a return.
 */
export function returnsToReview(
  loaded: { visibility: ProjectVisibility; publicationStatus: PublicationStatus },
  saved: { visibility: ProjectVisibility; publicationStatus: PublicationStatus },
): boolean {
  return (
    saved.visibility === 'public' &&
    saved.publicationStatus === 'pending' &&
    loaded.visibility === 'public' &&
    loaded.publicationStatus !== 'pending'
  );
}

/**
 * Whether a project's edits wait for a deliberate commit — the markings page's
 * save-mode rule (ADR-0007). True exactly when the project is public and its
 * publication status is anything but pending: the two states, published and
 * rejected, where an owner's write has a consequence they did not ask for —
 * the server's review trigger returns the project to the queue, and a
 * published one leaves the public gallery until a maintainer approves it
 * again. A private project, and a public one still awaiting review, autosave.
 *
 * Derived from the project's own review state alone: whether the owner is a
 * trusted user is the server's fact, and the client never asks.
 */
export function requiresExplicitSave(project: {
  visibility: ProjectVisibility;
  publicationStatus: PublicationStatus;
}): boolean {
  return project.visibility === 'public' && project.publicationStatus !== 'pending';
}

/**
 * Parses one `projects` row as PostgREST returns it, mapping snake_case to
 * the app's camelCase and routing the content documents through the domain's
 * own parsers — the same rule every document boundary applies: a row no
 * reader can consume is the database's fault, thrown loudly, and the
 * transport's boundary is what catches it.
 */
export function parseProjectRow(value: unknown): ServerProject {
  const row = assertObject(value, 'projects row');

  const name = assertNonEmptyString(row.name, 'name');
  const recordingTitle = assertNonEmptyString(row.recording_title, 'recording_title');
  const videoId = assertString(row.video_id, 'video_id');
  if (!isVideoId(videoId)) throw invalidRow(`video_id "${videoId}" is not a video ID shape.`);

  const duration = assertFiniteNumber(row.duration, 'duration');
  if (duration < 0) throw invalidRow(`duration ${duration} is negative.`);

  let markers: Marker[];
  let movements: Movement[];
  try {
    markers = parseMarkers(row.markers);
    movements = parseMovements(row.movements);
  } catch (error) {
    // The domain's parsers throw neutral DomainErrors; a row that cannot be
    // consumed is rebranded as the store's fault.
    throw invalidRow(error instanceof Error ? error.message : 'invalid content document');
  }

  const visibility = assertOneOf(row.visibility, PROJECT_VISIBILITIES, 'visibility');
  const naming = assertOneOf(row.naming, NAMINGS, 'naming');
  const publicationStatus = assertOneOf(
    row.publication_status,
    PUBLICATION_STATUSES,
    'publication_status',
  );

  const updatedAtRaw = assertTimestampText(row.updated_at, 'updated_at');

  return {
    id: assertString(row.id, 'id'),
    name,
    recordingTitle,
    videoId,
    duration,
    markers,
    movements,
    naming,
    visibility,
    publicationStatus,
    createdAt: assertTimestamp(row.created_at, 'created_at'),
    updatedAt: Date.parse(updatedAtRaw),
    version: updatedAtRaw,
  };
}

/** The list row derived from a parsed project — the workspace's summary. */
export function summarizeProject(project: ServerProject): ProjectSummary {
  return {
    id: project.id,
    name: project.name,
    recordingTitle: project.recordingTitle,
    videoId: project.videoId,
    duration: project.duration,
    markerCount: project.markers.length,
    naming: project.naming,
    visibility: project.visibility,
    publicationStatus: project.publicationStatus,
    updatedAt: project.updatedAt,
  };
}

/** A PostgREST row that no reader could consume. */
function invalidRow(reason: string): ProjectsError {
  return new ProjectsError(
    `A project row was unreadable (${reason}).`,
    'invalid-response',
  );
}

function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidRow(`${label} is not an object.`);
  }
  return value as Record<string, unknown>;
}

function assertString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw invalidRow(`${label} is not a string.`);
  return value;
}

/** A string that is non-empty after trimming — the table's own btrim rule. */
function assertNonEmptyString(value: unknown, label: string): string {
  const text = assertString(value, label);
  if (text.trim() === '') throw invalidRow(`${label} is blank.`);
  return text;
}

function assertFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidRow(`${label} is not a finite number.`);
  }
  return value;
}

function assertOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  const text = assertString(value, label);
  if (!(allowed as readonly string[]).includes(text)) {
    throw invalidRow(`${label} "${text}" is not one of ${allowed.join(', ')}.`);
  }
  return text as T;
}

/** A Postgres timestamptz — PostgREST returns ISO-8601 — validated and kept verbatim. */
function assertTimestampText(value: unknown, label: string): string {
  const text = assertString(value, label);
  const epochMs = Date.parse(text);
  if (!Number.isFinite(epochMs)) throw invalidRow(`${label} "${text}" is not a timestamp.`);
  return text;
}

/** A Postgres timestamptz — PostgREST returns ISO-8601 — as epoch ms. */
function assertTimestamp(value: unknown, label: string): number {
  return Date.parse(assertTimestampText(value, label));
}
