/**
 * The server-project backend's signed-in half — the only module besides
 * `auth/supabase.ts` that references the supabase-js library, by the same
 * containment rule. The `ProjectsApi` surface in `api.ts` is the seam; this
 * file is its implementation of the session-bearing operations, and `read.ts`
 * is the anonymous half the composed default wires beside it.
 *
 * The write path rides the session: each call restores it from the shared
 * storage first, so a signed-out client fails with a clean `not-signed-in`
 * error instead of a token-less request RLS would refuse. `getProject` reads
 * the client's own session too (T124), so it can tell whether the caller owns
 * the row without trusting a possibly stale auth state in the shell; without a
 * session it selects only named public columns. The gallery's anonymous reads
 * live in `read.ts`.
 */

import { createClient, isAuthRetryableFetchError } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  MAX_PROJECTS_PER_USER,
  PROJECT_LIMIT_PREFIX,
  PROJECT_ROW_CHECK_CONSTRAINTS,
  ProjectsError,
} from './errors';
import { PROJECT_NAME_MAX_LENGTH, RECORDING_TITLE_MAX_LENGTH } from './summary';
import type { ProjectsApi } from './api';
import { isUuid, parseProjectRow, summarizeProject } from './types';
import type { ProjectRead, ProjectSummary, ProjectValues, ServerProject } from './types';
import type { AuthEnv } from '../auth';

/**
 * The column projection `getProject` asks for when there is no session (T124).
 * An anonymous caller can never own a row, so the read only needs to know
 * whether a published public row exists (to redirect to `/gallery/:id`); naming
 * `id` rather than `*` ensures public reads depend only on what the public page
 * needs, never on owner-only columns like `owner_id`.
 */
const ANON_PROJECT_SELECT = 'id';

/** Injectable options for `createSupabaseProjectsApi` — lets tests stub fetch. */
export interface SupabaseProjectsApiOptions {
  /** Custom fetch forwarded to supabase-js's `global.fetch`. */
  fetch?: typeof globalThis.fetch;
}

/** Per-request timeout for every signed-in request (T128). */
const REQUEST_TIMEOUT_MS = 15_000;
const TIMEOUT_MESSAGE = 'Request timed out.';
const AUTH_ERROR_CODES = new Set(['PGRST301', 'PGRST302', 'PGRST303']);

/**
 * Wraps `fetch` so every signed-in request ends within `timeoutMs`. Preserves
 * any `AbortSignal` supabase-js already passed (on `init.signal` or a `Request`
 * input) and aborts with an `AbortError` — so postgrest-js never retries a
 * timed-out read. Also races the promise so a fetch ignoring `signal` still
 * settles within the limit. The limit covers the body too: headers can arrive
 * and the rest stall, so the answer is read whole before it is handed on.
 */
export function createFetchWithTimeout(
  baseFetch: typeof globalThis.fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
): typeof globalThis.fetch {
  return async (input, init) => {
    const controller = new AbortController();
    const existingSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

    let onExistingAbort: (() => void) | undefined;
    if (existingSignal) {
      if (existingSignal.aborted) {
        controller.abort(existingSignal.reason);
      } else {
        onExistingAbort = () => controller.abort(existingSignal.reason);
        existingSignal.addEventListener('abort', onExistingAbort, { once: true });
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeoutError = new DOMException(TIMEOUT_MESSAGE, 'AbortError');
    const timerPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(timeoutError);
        reject(timeoutError);
      }, timeoutMs);
    });

    try {
      const fetchPromise = baseFetch(input, { ...init, signal: controller.signal }).then(readWhole);
      // Prevent an unhandled rejection if the underlying fetch rejects after
      // the timeout has already won the race.
      fetchPromise.catch(() => {});
      return await Promise.race([fetchPromise, timerPromise]);
    } catch (error) {
      if (timedOut) throw timeoutError;
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (existingSignal && onExistingAbort) {
        existingSignal.removeEventListener('abort', onExistingAbort);
      }
    }
  };
}

/** The same response with its body already received. */
async function readWhole(response: Response): Promise<Response> {
  if (response.body === null) return response;
  const { status, statusText, headers } = response;
  return new Response(await response.arrayBuffer(), { status, statusText, headers });
}

/** The signed-in half of the `ProjectsApi` — the composed default in `api.ts`
 * adds the anonymous reads from `read.ts` to build the full interface. */
export function createSupabaseProjectsApi(
  env: AuthEnv,
  options?: SupabaseProjectsApiOptions,
): Omit<ProjectsApi, 'listPublishedProjects' | 'listPublishedForVideo' | 'getPublicProject' | 'recordView'> {
  const baseFetch: typeof globalThis.fetch =
    options?.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const client = createClient(env.url, env.anonKey, {
    global: { fetch: createFetchWithTimeout(baseFetch) },
  });

  return {
    async listMyProjects() {
      const { id } = await requireSession(client);
      const { data, error, status } = await client
        .from('projects')
        .select('*')
        .eq('owner_id', id)
        .order('updated_at', { ascending: false });
      if (error) throw postgrestErrorToProjectsError(error, { status, operation: 'read' });
      // Tolerant list: a row the client cannot parse is skipped with a warning
      // rather than emptying the rest of the workspace (mirrors read.ts's
      // parseSummaryRows).
      const summaries: ProjectSummary[] = [];
      for (const row of data) {
        try {
          summaries.push(summarizeProject(parseProjectRow(row)));
        } catch (parseError) {
          console.warn('Skipping unreadable project row:', parseError);
        }
      }
      return summaries;
    },

    async getProject(id): Promise<ProjectRead> {
      if (!isUuid(id)) return { kind: 'missing' };
      const { data: sessionData, error: sessionError } = await client.auth.getSession();
      if (sessionError) throw sessionErrorToProjectsError(sessionError);
      const userId = sessionData.session?.user.id ?? null;

      if (userId === null) {
        const { data, error, status } = await client
          .from('projects')
          .select(ANON_PROJECT_SELECT)
          .eq('id', id)
          .maybeSingle();
        if (error) throw postgrestErrorToProjectsError(error, { status, operation: 'read' });
        if (data === null) return { kind: 'missing' };
        return { kind: 'not-owned' };
      }

      const { data, error, status } = await client
        .from('projects')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      if (error) throw postgrestErrorToProjectsError(error, { status, operation: 'read' });
      if (data === null) return { kind: 'missing' };
      if (typeof data.owner_id !== 'string' || data.owner_id !== userId) {
        return { kind: 'not-owned' };
      }
      return { kind: 'owned', project: parseProjectRow(data) };
    },

    async createProject(values) {
      await requireSession(client);
      const { data, error, status } = await client
        .from('projects')
        .insert(projectValuesToRow(values))
        .select()
        .single();
      if (error) throw postgrestErrorToProjectsError(error, { status, operation: 'write' });
      return parseProjectRow(data);
    },

    async saveProject(id, update, options) {
      await requireSession(client);
      // The update grant only: name, markers, movements, duration. Anything
      // the caller did not set stays absent, so a partial edit never resets
      // siblings.
      const row: Record<string, unknown> = {};
      if (update.name !== undefined) row.name = update.name;
      if (update.markers !== undefined) row.markers = update.markers;
      if (update.movements !== undefined) row.movements = update.movements;
      if (update.duration !== undefined) row.duration = update.duration;
      // Return the row the server holds after the write — the review trigger
      // may have demoted a published edit to pending, and the caller surfaces
      // that (T52). The owner's own select grant covers the returned row.
      let query = client.from('projects').update(row).eq('id', id);
      if (options?.expectedVersion !== undefined) {
        query = query.eq('updated_at', options.expectedVersion);
      }
      const { data, error, status } = await query.select();
      if (error) throw postgrestErrorToProjectsError(error, { status, operation: 'write' });
      if (!Array.isArray(data) || data.length === 0) {
        if (options?.expectedVersion !== undefined) {
          throw new ProjectsError(
            'This project was changed in another tab or device.',
            'version-mismatch',
          );
        }
        throw notFoundError();
      }
      return parseProjectRow(data[0]);
    },

    async setVisibility(id, visibility) {
      await requireSession(client);
      // Select `id` back so a write matching no row (absent or another User's)
      // rejects with `not-found` instead of succeeding silently.
      const { data, error, status } = await client
        .from('projects')
        .update({ visibility })
        .eq('id', id)
        .select('id');
      if (error) throw postgrestErrorToProjectsError(error, { status, operation: 'write' });
      if (!Array.isArray(data) || data.length === 0) throw notFoundError();
    },

    async setNaming(id, naming) {
      await requireSession(client);
      const { data, error, status } = await client
        .from('projects')
        .update({ naming })
        .eq('id', id)
        .select('id');
      if (error) throw postgrestErrorToProjectsError(error, { status, operation: 'write' });
      if (!Array.isArray(data) || data.length === 0) throw notFoundError();
    },

    async deleteProject(id) {
      await requireSession(client);
      const { data, error, status } = await client
        .from('projects')
        .delete()
        .eq('id', id)
        .select('id');
      if (error) throw postgrestErrorToProjectsError(error, { status, operation: 'write' });
      if (!Array.isArray(data) || data.length === 0) throw notFoundError();
    },
  };
}

/** The create payload, snake_case — the insert grant's columns exactly. */
function projectValuesToRow(values: ProjectValues): Record<string, unknown> {
  return {
    name: values.name,
    recording_title: values.recordingTitle,
    video_id: values.videoId,
    duration: values.duration,
    markers: values.markers,
    movements: values.movements,
  };
}

/**
 * Restores the session into the client (and verifies it exists) before a
 * write, returning the signed-in user. The restore also makes the postgrest
 * client's own token attachment deterministic.
 */
async function requireSession(client: SupabaseClient): Promise<{ id: string }> {
  const { data, error } = await client.auth.getSession();
  if (error) throw sessionErrorToProjectsError(error);
  if (data.session === null) {
    throw new ProjectsError('You need to sign in to do that.', 'not-signed-in');
  }
  return { id: data.session.user.id };
}

/**
 * Why the stored session could not be used (T127). supabase-js reports a session
 * the server will no longer renew — expired, revoked, signed out elsewhere — as
 * an error, not as an absent one; only an unreachable server is worth a retry.
 */
function sessionErrorToProjectsError(error: unknown): ProjectsError {
  if (isAuthRetryableFetchError(error)) {
    return postgrestErrorToProjectsError(error, { operation: 'read' });
  }
  return new ProjectsError('Your session expired. Sign in again to do that.', 'not-signed-in');
}

export interface PostgrestErrorContext {
  /** HTTP status returned alongside the PostgREST error (sibling field). */
  status?: number;
  /** Whether the request was a read or a write, for accurate `fetch-failed` wording. */
  operation?: 'read' | 'write';
}

/**
 * Postgres check-constraint names on `public.projects` mapped to plain-language
 * explanations. Includes both the T141 named constraints and the baseline
 * blank-check names so the adapter works the same against databases with or
 * without the T141 migration.
 */
const CHECK_CONSTRAINT_MESSAGES: ReadonlyArray<readonly [string, string]> = [
  [
    PROJECT_ROW_CHECK_CONSTRAINTS.nameLength,
    `Project name must be at most ${PROJECT_NAME_MAX_LENGTH} characters.`,
  ],
  [PROJECT_ROW_CHECK_CONSTRAINTS.nameNonBlank, 'Project name must not be blank.'],
  ['projects_name_check', 'Project name must not be blank.'],
  [
    PROJECT_ROW_CHECK_CONSTRAINTS.recordingTitleLength,
    `Recording title must be at most ${RECORDING_TITLE_MAX_LENGTH} characters.`,
  ],
  [PROJECT_ROW_CHECK_CONSTRAINTS.recordingTitleNonBlank, 'Recording title must not be blank.'],
  ['projects_recording_title_check', 'Recording title must not be blank.'],
  [
    PROJECT_ROW_CHECK_CONSTRAINTS.markersValid,
    'Markers exceed the project size limit or contain an invalid entry.',
  ],
  [
    PROJECT_ROW_CHECK_CONSTRAINTS.movementsValid,
    'Movements exceed the project size limit or contain an invalid entry.',
  ],
];

/**
 * A PostgREST rejection, translated into the app's own vocabulary. The
 * moderation-gate trigger's `BANNED` prefix (pinned by the migration contract
 * test) is the suspension; `PROJECT_LIMIT` is a create past the cap; HTTP 401 or `PGRST301`–`PGRST303` is an expired or
 * invalid session; a missing row is the 404; a Postgres check violation
 * (`23514`) is an `invalid-project` refusal whose message explains what broke
 * instead of blaming the connection; timeouts and everything else — network
 * trouble, an RLS refusal, an unexpected 5xx — become `fetch-failed` with
 * read- or write-specific wording.
 */
export function postgrestErrorToProjectsError(
  error: unknown,
  context?: PostgrestErrorContext,
): ProjectsError {
  const message =
    typeof error === 'object' && error !== null && 'message' in error
      ? String((error as { message: unknown }).message)
      : '';
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : '';
  const status =
    context?.status ??
    (typeof error === 'object' && error !== null && 'status' in error
      ? Number((error as { status: unknown }).status)
      : undefined);
  const operation = context?.operation ?? 'write';

  if (message.startsWith('BANNED')) {
    return new ProjectsError(
      'This account is suspended from editing projects.',
      'banned',
    );
  }
  if (message.startsWith(PROJECT_LIMIT_PREFIX)) {
    return new ProjectsError(
      `You've reached the limit of ${MAX_PROJECTS_PER_USER} projects. Delete one to make room for another.`,
      'project-limit',
    );
  }
  if (status === 401 || AUTH_ERROR_CODES.has(code)) {
    return new ProjectsError(
      'Your session expired. Sign in again to do that.',
      'not-signed-in',
    );
  }
  if (code === 'PGRST116' || code === '404') {
    return notFoundError();
  }
  if (code === '23514') {
    for (const [constraint, reason] of CHECK_CONSTRAINT_MESSAGES) {
      if (message.includes(constraint)) {
        return new ProjectsError(reason, 'invalid-project');
      }
    }
    return new ProjectsError(
      'This project could not be saved because its data is outside the allowed limits.',
      'invalid-project',
    );
  }
  if (message === `AbortError: ${TIMEOUT_MESSAGE}`) {
    return new ProjectsError(
      operation === 'read'
        ? 'The request timed out while loading. Check your connection and try again.'
        : 'The request timed out. Check your connection and try again.',
      'fetch-failed',
      { timedOut: true },
    );
  }
  return new ProjectsError(
    operation === 'read'
      ? "The server couldn't load that. Check your connection and try again."
      : "The server couldn't save that change. Check your connection and try again.",
    'fetch-failed',
  );
}

function notFoundError(): ProjectsError {
  return new ProjectsError('This project was not found.', 'not-found');
}

/** The type guard used by the adapter's row parsers. */
export type { ServerProject };
