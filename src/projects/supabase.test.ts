import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectsError } from './errors';
import { createFetchWithTimeout, createSupabaseProjectsApi, postgrestErrorToProjectsError } from './supabase';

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
  signal: AbortSignal | null | undefined;
}

/**
 * Builds a real supabase-js projects adapter with a scripted `fetch` and an
 * unexpired session seeded in localStorage for `userId` (or anonymous when
 * `userId` is null).
 */
function setupAdapter(
  responder: (req: RecordedRequest) => Response | Promise<Response>,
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
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const recorded: RecordedRequest = { url: new URL(rawUrl), method, headers, body, signal };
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
  vi.useRealTimers();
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

  it('saveProject sends only the provided fields and an exact updated_at filter (microseconds included) when conditional', async () => {
    const rawVersion = '2026-08-28T12:00:00.123456+00:00';
    const nextVersion = '2026-08-28T12:00:05.654321+00:00';
    const markers = [{ id: 'm1', time: 15, aliases: [], createdAt: 1 }];
    const { api, requests } = setupAdapter(() =>
      jsonResponse([projectRow({ id: projectId, markers, updated_at: nextVersion })]),
    );

    const saved = await api.saveProject(projectId, { markers }, { expectedVersion: rawVersion });

    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('PATCH');
    expect(requests[0].url.searchParams.get('id')).toBe(`eq.${projectId}`);
    expect(requests[0].url.searchParams.get('updated_at')).toBe(`eq.${rawVersion}`);
    expect(requests[0].headers.get('prefer')).toContain('return=representation');
    expect(JSON.parse(requests[0].body!)).toEqual({ markers });
    expect(saved.version).toBe(nextVersion);
    expect(saved.markers).toEqual(markers);
  });

  it('saveProject rejects with version-mismatch when a conditional write matches no row', async () => {
    const rawVersion = '2026-08-28T12:00:00.123456+00:00';
    const { api, requests } = setupAdapter(() => jsonResponse([]));

    await expect(
      api.saveProject(projectId, { markers: [] }, { expectedVersion: rawVersion }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ProjectsError && err.code === 'version-mismatch',
    );
    expect(requests[0].url.searchParams.get('updated_at')).toBe(`eq.${rawVersion}`);
  });

  it('saveProject sends no updated_at filter when unconditional, and rejects with not-found when no row matched', async () => {
    const ok = setupAdapter(() => jsonResponse([projectRow({ id: projectId, name: 'Renamed' })]));
    const saved = await ok.api.saveProject(projectId, { name: 'Renamed' });
    expect(ok.requests).toHaveLength(1);
    expect(ok.requests[0].url.searchParams.get('id')).toBe(`eq.${projectId}`);
    expect(ok.requests[0].url.searchParams.get('updated_at')).toBeNull();
    expect(JSON.parse(ok.requests[0].body!)).toEqual({ name: 'Renamed' });
    expect(saved.name).toBe('Renamed');

    const missing = setupAdapter(() => jsonResponse([]));
    await expect(missing.api.saveProject(projectId, { name: 'Renamed' })).rejects.toSatisfy(
      (err: unknown) => err instanceof ProjectsError && err.code === 'not-found',
    );
  });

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

    const full = setupAdapter(() =>
      jsonResponse({ message: 'PROJECT_LIMIT: too many projects', code: 'P0001' }, 400),
    );
    await expect(
      full.api.createProject({
        name: 'x',
        recordingTitle: 'r',
        videoId: 'dQw4w9WgXcQ',
        duration: 0,
        markers: [],
        movements: [],
      }),
    ).rejects.toMatchObject({
      code: 'project-limit',
      message: expect.stringMatching(/limit of 200 projects/),
    });

    const failed = setupAdapter(() => jsonResponse({ message: 'boom', code: '500' }, 500));
    await expect(failed.api.deleteProject(projectId)).rejects.toMatchObject({
      code: 'fetch-failed',
    });
  });

  it('maps HTTP 401 and PostgREST PGRST301–PGRST303 to not-signed-in', async () => {
    const http401 = setupAdapter(() => jsonResponse({ message: 'JWT expired' }, 401));
    await expect(http401.api.listMyProjects()).rejects.toMatchObject({
      code: 'not-signed-in',
    });

    for (const code of ['PGRST301', 'PGRST302', 'PGRST303']) {
      const adapter = setupAdapter(() =>
        jsonResponse({ message: 'Invalid JWT', code }, 403),
      );
      await expect(adapter.api.setVisibility(projectId, 'private')).rejects.toMatchObject({
        code: 'not-signed-in',
      });
    }
  });

  it('tells a session the server will not renew from a server it cannot reach', async () => {
    const expire = (): void => {
      const key = Object.keys(localStorage).find((name) => name.endsWith('-auth-token'))!;
      const session = JSON.parse(localStorage.getItem(key)!) as Record<string, unknown>;
      localStorage.setItem(key, JSON.stringify({ ...session, expires_at: 1 }));
    };

    const refused = setupAdapter(() =>
      jsonResponse({ code: 'refresh_token_not_found', message: 'Invalid Refresh Token' }, 400),
    );
    expire();
    await expect(refused.api.setNaming(projectId, 'letters')).rejects.toMatchObject({
      code: 'not-signed-in',
    });

    localStorage.clear();
    vi.useFakeTimers();
    const unreachable = setupAdapter(() => {
      throw new TypeError('Failed to fetch');
    });
    expire();
    const outcome = expect(unreachable.api.setNaming(projectId, 'letters')).rejects.toMatchObject({
      code: 'fetch-failed',
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await outcome;
  });

  it('uses distinct read and write fetch-failed wording, and reads never mention saving', async () => {
    const readFail = setupAdapter(() => jsonResponse({ message: 'boom', code: '500' }, 500));
    const readErr = await readFail.api.listMyProjects().catch((err: unknown) => err);
    expect(readErr).toBeInstanceOf(ProjectsError);
    expect((readErr as ProjectsError).code).toBe('fetch-failed');
    expect((readErr as ProjectsError).message).not.toMatch(/sav/i);

    const writeFail = setupAdapter(() => jsonResponse({ message: 'boom', code: '500' }, 500));
    const writeErr = await writeFail.api.setVisibility(projectId, 'private').catch((err: unknown) => err);
    expect(writeErr).toBeInstanceOf(ProjectsError);
    expect((writeErr as ProjectsError).code).toBe('fetch-failed');
    expect((writeErr as ProjectsError).message).not.toBe((readErr as ProjectsError).message);

    // Direct helper check for getProject / read wording.
    const helperRead = postgrestErrorToProjectsError(
      { message: 'boom', code: '500' },
      { status: 500, operation: 'read' },
    );
    expect(helperRead.message).not.toMatch(/sav/i);
  });
});

describe('createSupabaseProjectsApi timeout', () => {
  const projectId = 'a5cff0b4-0000-4000-8000-000000000001';

  it('aborts a stalled request after 15 seconds as a timed-out fetch-failed error, and lets the next request succeed', async () => {
    vi.useFakeTimers();
    let call = 0;
    const { api, requests } = setupAdapter((req) => {
      call += 1;
      if (call === 1) {
        return new Promise<Response>((_, reject) => {
          req.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      }
      return jsonResponse([{ id: projectId }]);
    });

    const first = api.setVisibility(projectId, 'private');
    const caught = first.catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(15_000);
    const err = await caught;

    expect(requests[0].signal).toBeInstanceOf(AbortSignal);
    expect(requests[0].signal?.aborted).toBe(true);
    expect(err).toBeInstanceOf(ProjectsError);
    expect((err as ProjectsError).code).toBe('fetch-failed');
    expect((err as ProjectsError).timedOut).toBe(true);
    expect(call).toBe(1);

    await expect(api.setVisibility(projectId, 'private')).resolves.toBeUndefined();
    expect(call).toBe(2);
  });

  it('ends a request whose headers arrived but whose body never does', async () => {
    vi.useFakeTimers();
    const { api, requests } = setupAdapter(
      () =>
        new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    const outcome = expect(api.listMyProjects()).rejects.toMatchObject({
      code: 'fetch-failed',
      timedOut: true,
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await outcome;
    expect(requests).toHaveLength(1);
  });

  it('ends a stalled read within 15 seconds without retrying or mentioning saving', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const { api } = setupAdapter(() => {
      calls += 1;
      // Intentionally ignore signal to verify the timeout still terminates the call.
      return new Promise<Response>(() => {});
    });

    const pending = api.listMyProjects().catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(15_000);
    const err = await pending;

    expect(err).toBeInstanceOf(ProjectsError);
    expect((err as ProjectsError).code).toBe('fetch-failed');
    expect((err as ProjectsError).timedOut).toBe(true);
    expect((err as ProjectsError).message).not.toMatch(/sav/i);
    expect(calls).toBe(1);
  });

  it('preserves an existing abort signal set by the caller without waiting 15 seconds', async () => {
    vi.useFakeTimers();
    let seenSignal: AbortSignal | undefined;
    const baseFetch: typeof globalThis.fetch = async (_input, init) => {
      seenSignal = init?.signal ?? undefined;
      return new Promise<Response>((_, reject) => {
        seenSignal?.addEventListener('abort', () => {
          reject(seenSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
        });
      });
    };

    const timedFetch = createFetchWithTimeout(baseFetch, 15_000);
    const caller = new AbortController();
    const requestPromise = timedFetch('https://example.com', { signal: caller.signal });
    const caught = requestPromise.catch((err: unknown) => err);

    const callerReason = new DOMException('Cancelled by caller', 'AbortError');
    caller.abort(callerReason);
    const err = await caught;

    expect(seenSignal?.aborted).toBe(true);
    expect(err).toBe(callerReason);
  });
});

describe('createSupabaseProjectsApi check constraint errors', () => {
  const projectId = 'a5cff0b4-0000-4000-8000-000000000001';

  it.each([
    ['projects_name_length_check', /200/],
    ['projects_name_non_blank_check', /blank/i],
    ['projects_name_check', /blank/i],
    ['projects_recording_title_length_check', /500/],
    ['projects_recording_title_non_blank_check', /blank/i],
    ['projects_recording_title_check', /blank/i],
    ['projects_markers_valid_check', /marker/i],
    ['projects_movements_valid_check', /movement/i],
    ['projects_other_check', /limit|valid|saved/i],
  ])(
    'translates PostgREST check violation %s into invalid-project without blaming the connection',
    async (constraint, expectedMessage) => {
      const response = () =>
        jsonResponse(
          {
            code: '23514',
            message: `new row for relation "projects" violates check constraint "${constraint}"`,
          },
          400,
        );

      const onSave = setupAdapter(response);
      await expect(onSave.api.saveProject(projectId, { name: 'x' })).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ProjectsError &&
          err.code === 'invalid-project' &&
          expectedMessage.test(err.message) &&
          !/check your connection/i.test(err.message),
      );

      const onCreate = setupAdapter(response);
      await expect(
        onCreate.api.createProject({
          name: 'x',
          recordingTitle: 'r',
          videoId: 'dQw4w9WgXcQ',
          duration: 0,
          markers: [],
          movements: [],
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ProjectsError &&
          err.code === 'invalid-project' &&
          expectedMessage.test(err.message) &&
          !/check your connection/i.test(err.message),
      );
    },
  );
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
