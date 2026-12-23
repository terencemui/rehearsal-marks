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

import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ProjectsError } from './errors';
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

/** The signed-in half of the `ProjectsApi` — the composed default in `api.ts`
 * adds the anonymous reads from `read.ts` to build the full interface. */
export function createSupabaseProjectsApi(
  env: AuthEnv,
  options?: SupabaseProjectsApiOptions,
): Omit<ProjectsApi, 'listPublishedProjects' | 'listPublishedForVideo' | 'getPublicProject' | 'recordView'> {
  const client = createClient(
    env.url,
    env.anonKey,
    options?.fetch ? { global: { fetch: options.fetch } } : undefined,
  );

  return {
    async listMyProjects() {
      const { id } = await requireSession(client);
      const { data, error } = await client
        .from('projects')
        .select('*')
        .eq('owner_id', id)
        .order('updated_at', { ascending: false });
      if (error) throw postgrestErrorToProjectsError(error);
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
      if (sessionError) throw postgrestErrorToProjectsError(sessionError);
      const userId = sessionData.session?.user.id ?? null;

      if (userId === null) {
        const { data, error } = await client
          .from('projects')
          .select(ANON_PROJECT_SELECT)
          .eq('id', id)
          .maybeSingle();
        if (error) throw postgrestErrorToProjectsError(error);
        if (data === null) return { kind: 'missing' };
        return { kind: 'not-owned' };
      }

      const { data, error } = await client
        .from('projects')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      if (error) throw postgrestErrorToProjectsError(error);
      if (data === null) return { kind: 'missing' };
      if (typeof data.owner_id !== 'string' || data.owner_id !== userId) {
        return { kind: 'not-owned' };
      }
      return { kind: 'owned', project: parseProjectRow(data) };
    },

    async createProject(values) {
      await requireSession(client);
      const { data, error } = await client
        .from('projects')
        .insert(projectValuesToRow(values))
        .select()
        .single();
      if (error) throw postgrestErrorToProjectsError(error);
      return parseProjectRow(data);
    },

    async saveProject(id, update) {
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
      const { data, error } = await client
        .from('projects')
        .update(row)
        .eq('id', id)
        .select()
        .single();
      if (error) throw postgrestErrorToProjectsError(error);
      return parseProjectRow(data);
    },

    async setVisibility(id, visibility) {
      await requireSession(client);
      // Select `id` back so a write matching no row (absent or another User's)
      // rejects with `not-found` instead of succeeding silently.
      const { data, error } = await client
        .from('projects')
        .update({ visibility })
        .eq('id', id)
        .select('id');
      if (error) throw postgrestErrorToProjectsError(error);
      if (!Array.isArray(data) || data.length === 0) throw notFoundError();
    },

    async setNaming(id, naming) {
      await requireSession(client);
      const { data, error } = await client
        .from('projects')
        .update({ naming })
        .eq('id', id)
        .select('id');
      if (error) throw postgrestErrorToProjectsError(error);
      if (!Array.isArray(data) || data.length === 0) throw notFoundError();
    },

    async deleteProject(id) {
      await requireSession(client);
      const { data, error } = await client
        .from('projects')
        .delete()
        .eq('id', id)
        .select('id');
      if (error) throw postgrestErrorToProjectsError(error);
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
  if (error) throw postgrestErrorToProjectsError(error);
  if (data.session === null) {
    throw new ProjectsError('You need to sign in to do that.', 'not-signed-in');
  }
  return { id: data.session.user.id };
}

/**
 * A PostgREST rejection, translated into the app's own vocabulary. The
 * moderation-gate trigger's `BANNED` prefix (pinned by the migration contract
 * test) is the suspension; a missing row is the 404; everything else —
 * network trouble, an RLS refusal, a constraint that should not have fired —
 * is the server failing to do the thing, with a retry message that does not
 * blame one cause.
 */
export function postgrestErrorToProjectsError(error: unknown): ProjectsError {
  const message =
    typeof error === 'object' && error !== null && 'message' in error
      ? String((error as { message: unknown }).message)
      : '';
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : '';

  if (message.startsWith('BANNED')) {
    return new ProjectsError(
      'This account is suspended from editing projects.',
      'banned',
    );
  }
  if (code === 'PGRST116' || code === '404') {
    return notFoundError();
  }
  return new ProjectsError(
    "The server couldn't save that change. Check your connection and try again.",
    'fetch-failed',
  );
}

function notFoundError(): ProjectsError {
  return new ProjectsError('This project was not found.', 'not-found');
}

/** The type guard used by the adapter's row parsers. */
export type { ServerProject };
