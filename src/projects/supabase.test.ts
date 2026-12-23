import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectsError } from './errors';
import { createSupabaseProjectsApi } from './supabase';

/** Sequence number so each test client gets its own hostname and storage key. */
let clientSeq = 0;

/** A valid PostgREST row as `select *` returns it — snake_case, ISO timestamps. */
function projectRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'a5cff0b4-0000-4000-8000-000000000001',
    owner_id: 'user-a',
    name: 'Brahms Op. 118 No. 2',
    recording_title: 'Brahms: Klavierstücke, Op. 118',
    video_id: 'dQw4w9WgXcQ',
    duration: 123.456,
    markers: [{ id: 'm1', time: 10, aliases: ['Recap'], createdAt: 1 }],
    movements: [],
    naming: 'letters',
    visibility: 'public',
    publication_status: 'published',
    created_at: '2026-08-28T12:00:00Z',
    updated_at: '2026-08-28T12:00:00Z',
    ...overrides,
  };
}

interface RecordedRequest {
  url: URL;
  method: string;
  headers: Headers;
  body: string | null;
}

/**
 * Builds a real supabase-js projects adapter with a scripted `fetch` and an
 * unexpired session seeded in localStorage for `userId` (or anonymous when
 * `userId` is null).
 */
function setupAdapter(
  responder: (req: RecordedRequest) => Response,
  userId: string | null = 'user-a',
) {
  const ref = `test${++clientSeq}`;
  const url = `https://${ref}.supabase.co`;
  const storageKey = `sb-${ref}-auth-token`;

  if (userId !== null) {
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        access_token: 'test-access-token',
        refresh_token: 'test-refresh-token',
        token_type: 'bearer',
        expires_in: 3600,
        expires_at: expiresAt,
        user: {
          id: userId,
          aud: 'authenticated',
          role: 'authenticated',
          app_metadata: {},
          user_metadata: {},
          created_at: '2026-01-01T00:00:00.000Z',
        },
      }),
    );
  }

  const requests: RecordedRequest[] = [];
  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = typeof init?.body === 'string' ? init.body : null;
    const recorded: RecordedRequest = { url: new URL(rawUrl), method, headers, body };
    requests.push(recorded);
    return responder(recorded);
  };

  const api = createSupabaseProjectsApi({ url, anonKey: 'anon-key' }, { fetch: fakeFetch });
  return { api, requests };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('createSupabaseProjectsApi.listMyProjects', () => {
  it('filters on owner_id equal to the session User and keeps updated_at descending order', async () => {
    const { api, requests } = setupAdapter(() => jsonResponse([projectRow()]), 'user-42');

    const projects = await api.listMyProjects();

    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('GET');
    expect(requests[0].url.searchParams.get('owner_id')).toBe('eq.user-42');
    expect(requests[0].url.searchParams.get('order')).toBe('updated_at.desc');
    expect(projects).toHaveLength(1);
    expect(projects[0].id).toBe('a5cff0b4-0000-4000-8000-000000000001');
  });

  it('skips rows the client cannot parse with a console.warn and returns the rest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const healthy = projectRow({ id: 'a5cff0b4-0000-4000-8000-000000000001', name: 'Healthy' });
    const badMarkers = projectRow({ id: 'a5cff0b4-0000-4000-8000-000000000002', markers: {} });
    const badMovements = projectRow({ id: 'a5cff0b4-0000-4000-8000-000000000003', movements: null });
    const blankName = projectRow({ id: 'a5cff0b4-0000-4000-8000-000000000004', name: '\t' });
    const { api } = setupAdapter(() =>
      jsonResponse([healthy, badMarkers, badMovements, blankName]),
    );

    const projects = await api.listMyProjects();

    expect(projects.map((p) => p.id)).toEqual([healthy.id]);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('rejects with not-signed-in when there is no session', async () => {
    const { api, requests } = setupAdapter(() => jsonResponse([]), null);

    await expect(api.listMyProjects()).rejects.toMatchObject({ code: 'not-signed-in' });
    expect(requests).toHaveLength(0);
  });
});

describe('createSupabaseProjectsApi writes', () => {
  const projectId = 'a5cff0b4-0000-4000-8000-000000000001';

  it('setVisibility resolves when a row changed and rejects with not-found when no row matched', async () => {
    const ok = setupAdapter(() => jsonResponse([{ id: projectId }]));
    await ok.api.setVisibility(projectId, 'private');
    expect(ok.requests).toHaveLength(1);
    expect(ok.requests[0].method).toBe('PATCH');
    expect(ok.requests[0].url.searchParams.get('id')).toBe(`eq.${projectId}`);
    expect(ok.requests[0].url.searchParams.get('select')).toBe('id');
    expect(ok.requests[0].headers.get('prefer')).toContain('return=representation');
    expect(JSON.parse(ok.requests[0].body!)).toEqual({ visibility: 'private' });

    const noop = setupAdapter(() => jsonResponse([]));
    await expect(noop.api.setVisibility(projectId, 'private')).rejects.toSatisfy(
      (err: unknown) => err instanceof ProjectsError && err.code === 'not-found',
    );
  });

  it('setNaming resolves when a row changed and rejects with not-found when no row matched', async () => {
    const ok = setupAdapter(() => jsonResponse([{ id: projectId }]));
    await ok.api.setNaming(projectId, 'measures');
    expect(ok.requests).toHaveLength(1);
    expect(ok.requests[0].method).toBe('PATCH');
    expect(ok.requests[0].url.searchParams.get('id')).toBe(`eq.${projectId}`);
    expect(ok.requests[0].url.searchParams.get('select')).toBe('id');
    expect(ok.requests[0].headers.get('prefer')).toContain('return=representation');
    expect(JSON.parse(ok.requests[0].body!)).toEqual({ naming: 'measures' });

    const noop = setupAdapter(() => jsonResponse([]));
    await expect(noop.api.setNaming(projectId, 'measures')).rejects.toSatisfy(
      (err: unknown) => err instanceof ProjectsError && err.code === 'not-found',
    );
  });

  it('deleteProject resolves when a row was deleted and rejects with not-found when no row matched', async () => {
    const ok = setupAdapter(() => jsonResponse([{ id: projectId }]));
    await ok.api.deleteProject(projectId);
    expect(ok.requests).toHaveLength(1);
    expect(ok.requests[0].method).toBe('DELETE');
    expect(ok.requests[0].url.searchParams.get('id')).toBe(`eq.${projectId}`);
    expect(ok.requests[0].url.searchParams.get('select')).toBe('id');
    expect(ok.requests[0].headers.get('prefer')).toContain('return=representation');

    const noop = setupAdapter(() => jsonResponse([]));
    await expect(noop.api.deleteProject(projectId)).rejects.toSatisfy(
      (err: unknown) => err instanceof ProjectsError && err.code === 'not-found',
    );
  });

  it('translates PostgREST errors on writes into ProjectsError codes', async () => {
    const banned = setupAdapter(() =>
      jsonResponse({ message: 'BANNED: account suspended', code: 'P0001' }, 400),
    );
    await expect(banned.api.setVisibility(projectId, 'public')).rejects.toMatchObject({
      code: 'banned',
    });

    const failed = setupAdapter(() => jsonResponse({ message: 'boom', code: '500' }, 500));
    await expect(failed.api.deleteProject(projectId)).rejects.toMatchObject({
      code: 'fetch-failed',
    });
  });
});

describe('createSupabaseProjectsApi.getProject', () => {
  const projectId = 'a5cff0b4-0000-4000-8000-000000000001';

  it('returns missing without making a request when id is not a UUID', async () => {
    const signedIn = setupAdapter(() => jsonResponse([projectRow()]), 'user-a');
    expect(await signedIn.api.getProject('not-a-uuid')).toEqual({ kind: 'missing' });
    expect(signedIn.requests).toHaveLength(0);

    const anonymous = setupAdapter(() => jsonResponse([projectRow()]), null);
    expect(await anonymous.api.getProject('not-a-uuid')).toEqual({ kind: 'missing' });
    expect(anonymous.requests).toHaveLength(0);
  });

  it('returns owned with the parsed project when the session User owns the row', async () => {
    const { api, requests } = setupAdapter(
      () => jsonResponse([projectRow({ id: projectId, owner_id: 'user-a' })]),
      'user-a',
    );

    const result = await api.getProject(projectId);

    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('GET');
    expect(requests[0].url.searchParams.get('id')).toBe(`eq.${projectId}`);
    expect(result.kind).toBe('owned');
    if (result.kind === 'owned') {
      expect(result.project.id).toBe(projectId);
      expect(result.project.name).toBe('Brahms Op. 118 No. 2');
    }
  });

  it('returns not-owned when a signed-in caller reads another User’s published row', async () => {
    const { api, requests } = setupAdapter(
      () => jsonResponse([projectRow({ id: projectId, owner_id: 'user-a' })]),
      'user-b',
    );

    const result = await api.getProject(projectId);

    expect(requests).toHaveLength(1);
    expect(result).toEqual({ kind: 'not-owned' });
  });

  it('returns missing when no row is visible to the signed-in caller', async () => {
    const { api, requests } = setupAdapter(() => jsonResponse([]), 'user-a');

    expect(await api.getProject(projectId)).toEqual({ kind: 'missing' });
    expect(requests).toHaveLength(1);
  });

  it('selects named public columns rather than * when there is no session', async () => {
    const { api, requests } = setupAdapter(() => jsonResponse([{ id: projectId }]), null);

    const result = await api.getProject(projectId);

    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('GET');
    expect(requests[0].url.searchParams.get('id')).toBe(`eq.${projectId}`);
    const select = requests[0].url.searchParams.get('select') ?? '';
    expect(select).not.toBe('*');
    expect(select).not.toContain('*');
    expect(select).not.toContain('owner_id');
    expect(select).toContain('id');
    expect(result).toEqual({ kind: 'not-owned' });
  });

  it('returns missing without a session when no published row exists', async () => {
    const { api, requests } = setupAdapter(() => jsonResponse([]), null);

    expect(await api.getProject(projectId)).toEqual({ kind: 'missing' });
    expect(requests).toHaveLength(1);
  });

  it('translates PostgREST read failures into ProjectsError', async () => {
    const { api } = setupAdapter(() => jsonResponse({ message: 'down', code: '500' }, 500), 'user-a');

    await expect(api.getProject(projectId)).rejects.toSatisfy(
      (err: unknown) => err instanceof ProjectsError && err.code === 'fetch-failed',
    );
  });
});
