import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { marker } from '../test/marker-fixture';
import { serverProject } from '../test/server-project-fixture';
import { ProjectsError } from './errors';
import { fakeProjectsApi } from '../test/projects-fixture';
import {
  SaveConflictError,
  createAutosave,
  createDurationSave,
  createProjectSave,
  shouldCorrectDuration,
  type Autosave,
  type SaveStatus,
} from './autosave';
import type { ProjectRead, ProjectUpdate, SaveProjectOptions, ServerProject } from './types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createAutosave', () => {
  beforeEach(() => {
    // Fake only setTimeout — the save callback resolves on microtasks, which
    // the default fake-timer set would also freeze.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('applies a mutation in memory immediately, without touching the server stamp', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (record) => record);
    const autosave = createAutosave(serverProject({ updatedAt: 1_700_000_000_000 }), { save });

    const next = autosave.mutate((current) => ({ ...current, name: 'Renamed' }));

    expect(next.name).toBe('Renamed');
    // The server owns updated_at; a local mutation must not rewrite it.
    expect(next.updatedAt).toBe(1_700_000_000_000);
    expect(autosave.get().name).toBe('Renamed');
    expect(save).not.toHaveBeenCalled();
  });

  it('debounces rapid mutations into a single save of the final state', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (record) => record);
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'First' }));
    await vi.advanceTimersByTimeAsync(300);
    autosave.mutate((c) => ({ ...c, name: 'Second' }));
    await vi.advanceTimersByTimeAsync(300);
    autosave.mutate((c) => ({ ...c, name: 'Third' }));
    expect(save).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].name).toBe('Third');
  });

  it('walks idle → dirty → saving → saved across a save', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (record) => record);
    const autosave = createAutosave(serverProject(), { save });
    const seen: SaveStatus[] = [];
    autosave.subscribe((status) => seen.push(status));

    autosave.mutate((c) => ({ ...c, name: 'Renamed' }));
    await vi.advanceTimersByTimeAsync(500);

    expect(seen).toEqual(['dirty', 'saving', 'saved']);
    expect(autosave.status()).toBe('saved');
  });

  it('surfaces in its status a save that returned a published project to the queue', async () => {
    // The T49 review trigger returns an owner's edit of a published public
    // project to pending; the save line must say so (T52). The save callback
    // answers with the row the server holds after the write.
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async () =>
      serverProject({ publicationStatus: 'pending' }),
    );
    const autosave = createAutosave(serverProject(), { save });
    const seen: SaveStatus[] = [];
    autosave.subscribe((status) => seen.push(status));

    autosave.mutate((c) => ({ ...c, name: 'Renamed' }));
    await vi.advanceTimersByTimeAsync(500);

    expect(seen).toEqual(['dirty', 'saving', 'saved-review']);
    expect(autosave.status()).toBe('saved-review');
  });

  it('keeps the review claim when the re-save after a demotion skips', async () => {
    // The rename's write returns the demoted row; a no-op re-save that lands
    // behind it is skipped, and the skip must answer with the server's last
    // confirmed state, not the stale loaded record — otherwise the save line
    // reverts to plain "Saved" for a project the server just returned to
    // review (T52). The page wires exactly this: the real createProjectSave
    // over the API, under the controller's debounce.
    const saveProject = vi.fn<(id: string, update: ProjectUpdate) => Promise<ServerProject>>(
      async () => serverProject({ publicationStatus: 'pending' }),
    );
    let releaseFirstSave: () => void = () => undefined;
    saveProject.mockImplementationOnce(
      () =>
        new Promise<ServerProject>((resolve) => {
          releaseFirstSave = () => resolve(serverProject({ publicationStatus: 'pending' }));
        }),
    );
    const initial = serverProject();
    const getProject = vi.fn<(id: string) => Promise<ProjectRead>>(async () => ({
      kind: 'owned',
      project: initial,
    }));
    const autosave = createAutosave(initial, {
      save: createProjectSave({ saveProject, getProject }, initial),
    });
    const seen: SaveStatus[] = [];
    autosave.subscribe((status) => seen.push(status));

    autosave.mutate((c) => ({ ...c, name: 'Renamed' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(saveProject).toHaveBeenCalledTimes(1);

    // A mutation that changes nothing new lands while the rename's write is
    // in flight.
    autosave.mutate((c) => ({ ...c }));
    releaseFirstSave();
    await vi.advanceTimersByTimeAsync(500);

    // The re-save is a skip — no second wire write — but its answer must still
    // carry the demotion, so the line's "back to review" claim survives.
    expect(saveProject).toHaveBeenCalledTimes(1);
    expect(autosave.status()).toBe('saved-review');
    expect(seen.at(-1)).toBe('saved-review');
  });

  it('keeps plain Saved when the server kept the edited project published — a trusted edit', async () => {
    // A trusted owner's edit stays published (the server's exception); a save
    // line claiming a return to review would lie about it.
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async () =>
      serverProject(),
    );
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'Renamed' }));
    await vi.advanceTimersByTimeAsync(500);

    expect(autosave.status()).toBe('saved');
  });

  it('does not claim a return to review for a project that was already pending', async () => {
    // A pending project stays pending on edit — nothing was "returned".
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async () =>
      serverProject({ publicationStatus: 'pending' }),
    );
    const autosave = createAutosave(serverProject({ publicationStatus: 'pending' }), { save });

    autosave.mutate((c) => ({ ...c, name: 'Renamed' }));
    await vi.advanceTimersByTimeAsync(500);

    expect(autosave.status()).toBe('saved');
  });

  it('stays idle on a mutation that changes nothing persisted — no Saving flash for a no-op stamp', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (record) => record);
    const initial = serverProject();
    const autosave = createAutosave(initial, { save });
    const seen: SaveStatus[] = [];
    autosave.subscribe((status) => seen.push(status));

    // A reopened video reports the same duration the record already holds;
    // nothing persistable changed, so the controller must not claim a save is
    // happening.
    autosave.mutate((c) => ({ ...c, duration: initial.duration }));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(seen).toEqual([]);
    expect(autosave.status()).toBe('idle');
    expect(save).not.toHaveBeenCalled();
  });

  it('reconciles a revert that lands while a save is in flight', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (record) => record);
    let releaseFirstSave: () => void = () => undefined;
    save.mockImplementationOnce(
      () =>
        new Promise<ServerProject>((resolve) => {
          releaseFirstSave = () => resolve(serverProject());
        }),
    );
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'Interim' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledTimes(1);

    // The user reverts the rename while the first write is in flight: the
    // record returns to its loaded projection, but the in-flight save wrote
    // the interim name — the version bookkeeping must stay ahead so the
    // pending save's continuation re-runs and persists the revert.
    autosave.mutate((c) => ({ ...c, name: 'Brahms Op. 118 No. 2' }));
    releaseFirstSave();
    await vi.advanceTimersByTimeAsync(500);

    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].name).toBe('Brahms Op. 118 No. 2');
    expect(autosave.status()).toBe('saved');
  });

  it('flush saves immediately and cancels the pending debounce', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (record) => record);
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'Renamed' }));
    await autosave.flush();

    expect(save).toHaveBeenCalledTimes(1);
    expect(autosave.status()).toBe('saved');

    await vi.advanceTimersByTimeAsync(5_000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('re-saves when a mutation lands while a save is in flight', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (record) => record);
    let releaseFirstSave: () => void = () => undefined;
    save.mockImplementationOnce(
      () =>
        new Promise<ServerProject>((resolve) => {
          releaseFirstSave = () => resolve(serverProject());
        }),
    );
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'Before save' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledTimes(1);

    // Mutated while the first write is still in flight.
    autosave.mutate((c) => ({ ...c, name: 'During save' }));
    releaseFirstSave();
    await vi.advanceTimersByTimeAsync(500);

    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].name).toBe('During save');
    expect(autosave.status()).toBe('saved');
  });

  it('surfaces a write failure as error, then recovers on the next save', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async () => {
      throw new Error('the server said no');
    });
    const autosave = createAutosave(serverProject(), { save });
    const seen: SaveStatus[] = [];
    autosave.subscribe((status) => seen.push(status));

    autosave.mutate((c) => ({ ...c, name: 'Too big' }));
    await vi.advanceTimersByTimeAsync(500);

    expect(seen).toEqual(['dirty', 'saving', 'error']);
    expect(autosave.status()).toBe('error');
    expect(autosave.error()).toBeInstanceOf(Error);

    // The next mutation must retry and succeed.
    save.mockImplementation(async (record) => record);
    autosave.mutate((c) => ({ ...c, name: 'Fits now' }));
    await vi.advanceTimersByTimeAsync(500);

    expect(autosave.status()).toBe('saved');
    expect(seen.at(-1)).toBe('saved');
  });

  it('reports a non-transportable write failure as error', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async () => {
      throw 'bare string';
    });
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'Renamed' }));
    await vi.advanceTimersByTimeAsync(500);

    expect(autosave.status()).toBe('error');
    expect(autosave.error()).toBeInstanceOf(Error);
    expect(autosave.error()?.message).toContain('bare string');
  });

  it('dispose cancels a pending save and silences listeners', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (record) => record);
    const autosave = createAutosave(serverProject(), { save });
    const seen: SaveStatus[] = [];
    const unsubscribe = autosave.subscribe((status) => seen.push(status));

    autosave.mutate((c) => ({ ...c, name: 'Renamed' }));
    unsubscribe();
    autosave.dispose();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(save).not.toHaveBeenCalled();
    expect(seen).toEqual(['dirty']);
  });

  it('flush rejects with the write failure instead of hanging', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async () => {
      throw new Error('the server said no');
    });
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'Too big' }));
    await expect(autosave.flush()).rejects.toBeInstanceOf(Error);
    expect(autosave.status()).toBe('error');
  });

  it('abandons a pending write, so a later flush writes nothing', async () => {
    // The owner chose to leave the work behind (T83); the teardown's flush
    // must not retry it.
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (record) => record);
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'Renamed' }));
    autosave.abandonPendingWrite();
    await autosave.flush();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(save).not.toHaveBeenCalled();
  });

  it('never overlaps saves when a debounce fires during a slow save, then writes the newest edit once', async () => {
    const first = deferred<ServerProject>();
    const second = deferred<ServerProject>();
    const save = vi
      .fn<(record: ServerProject) => Promise<ServerProject>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'v1' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].name).toBe('v1');

    // Edit again and let the debounce elapse while v1 is still in flight.
    autosave.mutate((c) => ({ ...c, name: 'v2' }));
    await vi.advanceTimersByTimeAsync(500);
    // At most one save in flight: no second request until the first settles.
    expect(save).toHaveBeenCalledTimes(1);

    // Another edit during the same slow save folds into that single follow-up.
    autosave.mutate((c) => ({ ...c, name: 'v3' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledTimes(1);

    // Once v1 settles, exactly one follow-up save starts with the newest state.
    first.resolve(serverProject({ name: 'v1' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].name).toBe('v3');
    expect(autosave.status()).toBe('saving');

    second.resolve(serverProject({ name: 'v3' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(autosave.status()).toBe('saved');

    // No stray timer fires afterwards.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('flush waits for a save in flight, writes the newest edit once, and resolves only when confirmed', async () => {
    const first = deferred<ServerProject>();
    const second = deferred<ServerProject>();
    const save = vi
      .fn<(record: ServerProject) => Promise<ServerProject>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'v1' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledTimes(1);

    autosave.mutate((c) => ({ ...c, name: 'v2' }));
    let flushed = false;
    const flushing = autosave.flush().then(() => {
      flushed = true;
    });

    // Flushing while v1 is in flight does not start an overlapping write.
    expect(save).toHaveBeenCalledTimes(1);
    expect(flushed).toBe(false);

    // Settling v1 is not enough: v2 is still pending.
    first.resolve(serverProject({ name: 'v1' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].name).toBe('v2');
    expect(flushed).toBe(false);

    // Only once v2 is confirmed does flush resolve.
    second.resolve(serverProject({ name: 'v2' }));
    await flushing;
    expect(flushed).toBe(true);
    expect(autosave.status()).toBe('saved');
  });

  it('flush during a save rejects if that newest write fails', async () => {
    const first = deferred<ServerProject>();
    const save = vi
      .fn<(record: ServerProject) => Promise<ServerProject>>()
      .mockImplementationOnce(() => first.promise);
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'v1' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledTimes(1);

    // No newer edits: v1 is the newest content, so flush shares its failure.
    const flushing = autosave.flush();
    expect(save).toHaveBeenCalledTimes(1);

    first.reject(new Error('network down'));
    await expect(flushing).rejects.toThrow('network down');
    expect(save).toHaveBeenCalledTimes(1);
    expect(autosave.status()).toBe('error');
  });

  it('flush during a save rejects if the follow-up write for a newer edit fails', async () => {
    const first = deferred<ServerProject>();
    const second = deferred<ServerProject>();
    const save = vi
      .fn<(record: ServerProject) => Promise<ServerProject>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'v1' }));
    await vi.advanceTimersByTimeAsync(500);

    autosave.mutate((c) => ({ ...c, name: 'v2' }));
    const flushing = autosave.flush();

    first.resolve(serverProject({ name: 'v1' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(2);

    second.reject(new Error('v2 rejected'));
    await expect(flushing).rejects.toThrow('v2 rejected');
    expect(autosave.status()).toBe('error');
    expect(autosave.error()?.message).toBe('v2 rejected');
  });

  it('two callers flushing together share the work and both see the same outcome', async () => {
    const first = deferred<ServerProject>();
    const save = vi
      .fn<(record: ServerProject) => Promise<ServerProject>>()
      .mockImplementationOnce(() => first.promise);
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'v1' }));
    const a = autosave.flush();
    const b = autosave.flush();
    expect(save).toHaveBeenCalledTimes(1);

    first.resolve(serverProject({ name: 'v1' }));
    await Promise.all([a, b]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(autosave.status()).toBe('saved');

    // Both also see the same failure when the shared write rejects.
    const second = deferred<ServerProject>();
    save.mockImplementationOnce(() => second.promise);
    autosave.mutate((c) => ({ ...c, name: 'v2' }));
    const c = autosave.flush();
    const d = autosave.flush();
    expect(save).toHaveBeenCalledTimes(2);

    second.reject(new Error('server rejected'));
    await expect(c).rejects.toThrow('server rejected');
    await expect(d).rejects.toThrow('server rejected');
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('does not flip status to error or set error() when a superseded save fails, and saves the newer edit', async () => {
    const first = deferred<ServerProject>();
    const second = deferred<ServerProject>();
    const save = vi
      .fn<(record: ServerProject) => Promise<ServerProject>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const autosave = createAutosave(serverProject(), { save });
    const seen: SaveStatus[] = [];
    autosave.subscribe((status) => seen.push(status));

    autosave.mutate((c) => ({ ...c, name: 'v1' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledTimes(1);

    // Edit to v2 and let its debounce elapse while v1 is still in flight.
    autosave.mutate((c) => ({ ...c, name: 'v2' }));
    await vi.advanceTimersByTimeAsync(500);

    // v1 fails, but v2 already superseded it: neither status nor error changes,
    // and the queued v2 write starts immediately.
    first.reject(new Error('stale failure'));
    await Promise.resolve();
    await Promise.resolve();
    expect(seen).not.toContain('error');
    expect(autosave.error()).toBeNull();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].name).toBe('v2');

    second.resolve(serverProject({ name: 'v2' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(autosave.status()).toBe('saved');
    expect(autosave.error()).toBeNull();
  });

  it('clears error() when Retry (flush) succeeds after a real failure', async () => {
    const save = vi
      .fn<(record: ServerProject) => Promise<ServerProject>>()
      .mockRejectedValueOnce(new Error('temporary outage'))
      .mockImplementationOnce(async (record) => record);
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'v1' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(autosave.status()).toBe('error');
    expect(autosave.error()?.message).toBe('temporary outage');

    // Retry via flush sends a request and clears the error on success.
    await autosave.flush();
    expect(save).toHaveBeenCalledTimes(2);
    expect(autosave.status()).toBe('saved');
    expect(autosave.error()).toBeNull();
  });

  it('flush writes the newer edit and resolves even when the superseded in-flight save fails', async () => {
    const first = deferred<ServerProject>();
    const second = deferred<ServerProject>();
    const save = vi
      .fn<(record: ServerProject) => Promise<ServerProject>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'v1' }));
    await vi.advanceTimersByTimeAsync(500);

    autosave.mutate((c) => ({ ...c, name: 'v2' }));
    const flushing = autosave.flush();

    first.reject(new Error('stale failure'));
    await Promise.resolve();
    await Promise.resolve();
    expect(autosave.status()).not.toBe('error');
    expect(autosave.error()).toBeNull();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].name).toBe('v2');

    second.resolve(serverProject({ name: 'v2' }));
    await flushing;
    expect(autosave.status()).toBe('saved');
    expect(autosave.error()).toBeNull();
  });

  it('abandonPendingWrite drops edits made before it even when an in-flight save settles later', async () => {
    const first = deferred<ServerProject>();
    const save = vi
      .fn<(record: ServerProject) => Promise<ServerProject>>()
      .mockImplementationOnce(() => first.promise);
    const autosave = createAutosave(serverProject(), { save, mode: 'manual' });

    // Save v1, edit to v2 while v1 is in flight, then abandon.
    autosave.mutate((c) => ({ ...c, name: 'v1' }));
    const flushing = autosave.flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].name).toBe('v1');

    autosave.mutate((c) => ({ ...c, name: 'v2' }));
    autosave.abandonPendingWrite();

    // v1 completing must not lower savedVersion or trigger a write of v2.
    first.resolve(serverProject({ name: 'v1' }));
    await flushing;
    await autosave.flush();

    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].name).toBe('v1');
  });

  it('does not retry or surface an error when an in-flight save fails after abandonPendingWrite', async () => {
    const first = deferred<ServerProject>();
    const save = vi
      .fn<(record: ServerProject) => Promise<ServerProject>>()
      .mockImplementationOnce(() => first.promise);
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'v1' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledTimes(1);

    autosave.mutate((c) => ({ ...c, name: 'v2' }));
    autosave.abandonPendingWrite();

    first.reject(new Error('dropped write failed'));
    await Promise.resolve();
    await Promise.resolve();
    await autosave.flush();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(save).toHaveBeenCalledTimes(1);
    expect(autosave.status()).not.toBe('error');
    expect(autosave.error()).toBeNull();
  });

  it('saves a new edit made after abandonPendingWrite normally', async () => {
    const first = deferred<ServerProject>();
    const second = deferred<ServerProject>();
    const save = vi
      .fn<(record: ServerProject) => Promise<ServerProject>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'v1' }));
    await vi.advanceTimersByTimeAsync(500);
    autosave.mutate((c) => ({ ...c, name: 'v2' }));
    autosave.abandonPendingWrite();

    // A brand-new edit after abandoning saves normally once v1 settles.
    autosave.mutate((c) => ({ ...c, name: 'v3' }));
    first.resolve(serverProject({ name: 'v1' }));
    await vi.advanceTimersByTimeAsync(500);

    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].name).toBe('v3');

    second.resolve(serverProject({ name: 'v3' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(autosave.status()).toBe('saved');
  });

  it('does not surface error or retry when the sole in-flight save fails after abandonPendingWrite', async () => {
    const first = deferred<ServerProject>();
    const save = vi
      .fn<(record: ServerProject) => Promise<ServerProject>>()
      .mockImplementationOnce(() => first.promise);
    const autosave = createAutosave(serverProject(), { save });

    autosave.mutate((c) => ({ ...c, name: 'v1' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledTimes(1);

    // Owner discards while v1 itself is in flight (no newer edit).
    autosave.abandonPendingWrite();

    first.reject(new Error('network failed after discard'));
    await Promise.resolve();
    await Promise.resolve();
    await autosave.flush();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(save).toHaveBeenCalledTimes(1);
    expect(autosave.status()).not.toBe('error');
    expect(autosave.error()).toBeNull();
  });

  it('tracks what an in-flight save actually persisted after abandonPendingWrite, so a later edit back to the initial value saves', async () => {
    const first = deferred<ServerProject>();
    const save = vi
      .fn<(record: ServerProject) => Promise<ServerProject>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(async (record) => record);
    const initial = serverProject({ name: 'Original' });
    const autosave = createAutosave(initial, { save });

    autosave.mutate((c) => ({ ...c, name: 'v1' }));
    await vi.advanceTimersByTimeAsync(500);
    autosave.mutate((c) => ({ ...c, name: 'v2' }));
    autosave.abandonPendingWrite();

    // v1 actually lands on the server (so the server now holds 'v1').
    first.resolve(serverProject({ name: 'v1' }));
    await Promise.resolve();
    await Promise.resolve();

    // A new edit after abandoning back to 'Original' must be treated as a real
    // change against the server's 'v1' and save normally.
    autosave.mutate((c) => ({ ...c, name: 'Original' }));
    await vi.advanceTimersByTimeAsync(500);

    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].name).toBe('Original');
    expect(autosave.status()).toBe('saved');
  });
});

describe('createAutosave in manual mode', () => {
  it('never schedules a write, however long the record stays dirty', async () => {
    // The markings page's explicit-save mode (T56): a published project's
    // edits wait for a deliberate commit, so the debounce must not exist —
    // there is no window of time after which the server is written to.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (record) => record);
    const autosave = createAutosave(serverProject(), { save, mode: 'manual' });

    autosave.mutate((c) => ({ ...c, name: 'Renamed' }));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(save).not.toHaveBeenCalled();
    // Dirty, not saved: the status line says there is something to commit.
    expect(autosave.status()).toBe('dirty');
    expect(autosave.mode).toBe('manual');
    vi.useRealTimers();
  });

  it('writes on flush, and the status line walks dirty → saving → saved', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (record) => record);
    const autosave = createAutosave(serverProject(), { save, mode: 'manual' });
    const seen: SaveStatus[] = [];
    autosave.subscribe((status) => seen.push(status));

    autosave.mutate((c) => ({ ...c, markers: [...c.markers, marker('m3', 30)] }));
    expect(save).not.toHaveBeenCalled();

    await autosave.flush();

    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].markers).toHaveLength(3);
    expect(seen).toEqual(['dirty', 'saving', 'saved']);
  });

  it('surfaces a committed save that returned the project to the queue', async () => {
    // Manual mode is the published project's mode, so this is the case the
    // "back to review" state was built for: the commit demotes, and the line
    // must say so rather than claim a plain save.
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async () =>
      serverProject({ publicationStatus: 'pending' }),
    );
    const autosave = createAutosave(serverProject(), { save, mode: 'manual' });

    autosave.mutate((c) => ({ ...c, name: 'Renamed' }));
    await autosave.flush();

    expect(autosave.status()).toBe('saved-review');
  });

  it('parks a failed commit in error, keeping the record to retry', async () => {
    // A save that fails must say so rather than appear to have succeeded.
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async () => {
      throw new Error('the server said no');
    });
    const autosave = createAutosave(serverProject(), { save, mode: 'manual' });

    autosave.mutate((c) => ({ ...c, name: 'Renamed' }));
    await expect(autosave.flush()).rejects.toBeInstanceOf(Error);

    expect(autosave.status()).toBe('error');
    expect(autosave.error()).toBeInstanceOf(Error);
    // The commit never landed, so the record is still dirty — a retry writes.
    save.mockImplementation(async (record) => record);
    await autosave.flush();
    expect(save).toHaveBeenCalledTimes(2);
    expect(autosave.status()).toBe('saved');
  });

  it('writes nothing on dispose — an uncommitted record is discarded, not saved', async () => {
    // The whole point of the mode: leaving without committing must not write.
    // The surface's teardown reads `mode` to decide whether to flush.
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (record) => record);
    const autosave = createAutosave(serverProject(), { save, mode: 'manual' });

    autosave.mutate((c) => ({ ...c, name: 'Renamed' }));
    autosave.dispose();

    expect(autosave.mode).toBe('manual');
    expect(save).not.toHaveBeenCalled();
  });

  it('defaults to autosave mode', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (record) => record);
    const autosave = createAutosave(serverProject(), { save });

    expect(autosave.mode).toBe('auto');
    autosave.mutate((c) => ({ ...c, name: 'Renamed' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});

describe('createProjectSave', () => {
  function mockApi(
    initial: ServerProject,
    saveProject = vi.fn<
      (id: string, update: ProjectUpdate, options?: SaveProjectOptions) => Promise<ServerProject>
    >(async () => initial),
    getProject = vi.fn<(id: string) => Promise<ProjectRead>>(async () => ({
      kind: 'owned',
      project: initial,
    })),
  ) {
    return { saveProject, getProject };
  }

  it('never carries duration in a content save, even after a duration change', async () => {
    const initial = serverProject({ publicationStatus: 'published', duration: 0 });
    const api = mockApi(initial);
    const save = createProjectSave(api, initial);

    // A duration-only change is skipped completely by the content save wire.
    await save({ ...initial, duration: 456.789 });
    expect(api.saveProject).not.toHaveBeenCalled();

    // Even when real content changes alongside duration, duration stays out,
    // and only the changed field is sent with the expected version.
    await save({ ...initial, name: 'Renamed', duration: 456.789 });
    expect(api.saveProject).toHaveBeenCalledTimes(1);
    expect(api.saveProject.mock.calls[0]).toEqual([
      'project-1',
      { name: 'Renamed' },
      { expectedVersion: initial.version },
    ]);
    expect(api.saveProject.mock.calls[0][1]).not.toHaveProperty('duration');
  });

  it('skips the PATCH when a reopened video reports the duration already stored', async () => {
    const initial = serverProject({ publicationStatus: 'published' });
    const api = mockApi(initial);
    const save = createProjectSave(api, initial);

    // A no-op stamp: the measured duration matches what the record already
    // holds, so nothing should reach the transport.
    await save({ ...initial, duration: initial.duration });

    expect(api.saveProject).not.toHaveBeenCalled();
  });

  it('writes a real edit (changed fields only), then skips a subsequent no-op save', async () => {
    const initial = serverProject();
    const api = mockApi(initial);
    const save = createProjectSave(api, initial);

    const renamed = { ...initial, name: 'Renamed' };
    await save(renamed);
    expect(api.saveProject).toHaveBeenCalledTimes(1);
    expect(api.saveProject.mock.calls[0]).toEqual([
      'project-1',
      { name: 'Renamed' },
      { expectedVersion: initial.version },
    ]);
    expect(api.saveProject.mock.calls[0][1]).not.toHaveProperty('duration');

    // The rename is on the server now; re-saving the same state must not
    // PATCH again.
    await save(renamed);
    expect(api.saveProject).toHaveBeenCalledTimes(1);
  });

  it('sends only markers when one marker changes — neither name nor movements', async () => {
    const initial = serverProject({
      version: '2026-08-28T12:00:00.123456+00:00',
    });
    const api = mockApi(initial);
    const save = createProjectSave(api, initial);

    const nextMarkers = [...initial.markers, marker('m3', 30)];
    await save({ ...initial, markers: nextMarkers });

    expect(api.saveProject).toHaveBeenCalledTimes(1);
    expect(api.saveProject).toHaveBeenCalledWith(
      'project-1',
      { markers: nextMarkers },
      { expectedVersion: '2026-08-28T12:00:00.123456+00:00' },
    );
    expect(api.saveProject.mock.calls[0][1]).not.toHaveProperty('name');
    expect(api.saveProject.mock.calls[0][1]).not.toHaveProperty('movements');
  });

  it('sends only movements when movements change — neither name nor markers', async () => {
    const initial = serverProject();
    const api = mockApi(initial);
    const save = createProjectSave(api, initial);

    const nextMovements = [{ id: 'mv1', name: 'I. Allegro', start: 0 }];
    await save({ ...initial, movements: nextMovements });

    expect(api.saveProject).toHaveBeenCalledTimes(1);
    expect(api.saveProject).toHaveBeenCalledWith(
      'project-1',
      { movements: nextMovements },
      { expectedVersion: initial.version },
    );
    expect(api.saveProject.mock.calls[0][1]).not.toHaveProperty('name');
    expect(api.saveProject.mock.calls[0][1]).not.toHaveProperty('markers');
  });

  it('only carries the client-writable update grant — never identity or review fields', async () => {
    const initial = serverProject();
    const api = mockApi(initial);
    const save = createProjectSave(api, initial);

    await save({ ...initial, visibility: 'private', publicationStatus: 'pending' });

    expect(api.saveProject).toHaveBeenCalledTimes(0);
  });

  it('keeps a failed write different from the current record so the next save retries', async () => {
    const initial = serverProject();
    const api = mockApi(
      initial,
      vi.fn(async () => {
        throw new Error('the server said no');
      }),
    );
    const save = createProjectSave(api, initial);

    const renamed = { ...initial, name: 'Renamed' };
    await expect(save(renamed)).rejects.toBeInstanceOf(Error);
    expect(api.saveProject).toHaveBeenCalledTimes(1);

    // The save never landed, so the current record still differs from the
    // server's known state — a retry must PATCH again, not skip.
    api.saveProject.mockImplementation(async () => initial);
    await save(renamed);
    expect(api.saveProject).toHaveBeenCalledTimes(2);
  });

  it('starts from the loaded record: an unchanged project never reaches the transport', async () => {
    const initial = serverProject();
    const api = mockApi(initial);
    const save = createProjectSave(api, initial);

    // Load with zero mutations (e.g. the page's initial autosave flush) is a
    // no-op at the transport, even though the autosave runs its save callback.
    await save(initial);

    expect(api.saveProject).not.toHaveBeenCalled();
  });

  it('returns the row the server holds after a real write — the demotion rides on it', async () => {
    // The returned row is the truth the save line reads: an edit that the
    // review trigger demoted comes back pending, not the client's guess.
    const initial = serverProject();
    const api = mockApi(
      initial,
      vi.fn(async () => serverProject({ publicationStatus: 'pending' })),
    );
    const save = createProjectSave(api, initial);

    const saved = await save({ ...initial, name: 'Renamed' });

    expect(api.saveProject).toHaveBeenCalledTimes(1);
    expect(saved.publicationStatus).toBe('pending');
  });

  it('returns the server-confirmed row when the save is skipped — nothing was written', async () => {
    const initial = serverProject();
    const api = mockApi(initial);
    const save = createProjectSave(api, initial);

    // A reopened video's duration stamp matches what's already stored, so no
    // write happens and no review return can have happened; the answer is the
    // row the server last confirmed (the loaded one).
    const result = await save({ ...initial, duration: initial.duration });

    expect(api.saveProject).not.toHaveBeenCalled();
    expect(result.publicationStatus).toBe('published');
  });

  it('returns the demoted row on a skip after a demoting save — the review claim survives', async () => {
    // The no-op re-save that lands after a demoting write must not resurrect
    // the loaded publication status: the skipped save answers with the row
    // the server last confirmed (pending), so the save line keeps its "back
    // to review" claim (T52).
    const initial = serverProject();
    const api = mockApi(
      initial,
      vi.fn(async () => serverProject({ publicationStatus: 'pending' })),
    );
    const save = createProjectSave(api, initial);

    const demoted = await save({ ...initial, name: 'Renamed' });
    expect(demoted.publicationStatus).toBe('pending');

    const result = await save({ ...initial, name: 'Renamed' });

    expect(api.saveProject).toHaveBeenCalledTimes(1);
    expect(result.publicationStatus).toBe('pending');
  });

  describe('conditional writes and conflict decisions (T126)', () => {
    it('rejects with not-found when a version mismatch re-read finds the row missing or not-owned', async () => {
      for (const kind of ['missing', 'not-owned'] as const) {
        const initial = serverProject();
        const api = mockApi(
          initial,
          vi.fn(async () => {
            throw new ProjectsError('stale', 'version-mismatch');
          }),
          vi.fn(async () => ({ kind })),
        );
        const save = createProjectSave(api, initial);

        await expect(save({ ...initial, markers: [marker('m1', 15)] })).rejects.toSatisfy(
          (err: unknown) => err instanceof ProjectsError && err.code === 'not-found',
        );
      }
    });

    it('treats a lost reply whose retry sees the written values already on the server as a success', async () => {
      const fake = fakeProjectsApi();
      const initial = serverProject({ visibility: 'private' });
      fake.seed(initial);
      const onSaved = vi.fn();
      const save = createProjectSave(fake, initial, { onSaved });

      const editedMarkers = [...initial.markers, marker('m3', 30)];

      // First call lands on the server, then its reply is lost on the wire.
      const realSave = vi.mocked(fake.saveProject).getMockImplementation()!;
      vi.mocked(fake.saveProject).mockImplementationOnce(async (id, update, options) => {
        await realSave(id, update, options);
        throw new ProjectsError('network drop', 'fetch-failed');
      });

      await expect(save({ ...initial, markers: editedMarkers })).rejects.toMatchObject({
        code: 'fetch-failed',
      });
      expect(onSaved).not.toHaveBeenCalled();

      // Retry: expectedVersion is stale, re-read finds markers already persisted -> success.
      const confirmed = await save({ ...initial, markers: editedMarkers });
      expect(confirmed.markers).toEqual(editedMarkers);
      expect(onSaved).toHaveBeenCalledTimes(1);
      // Subsequent identical save skips.
      const before = vi.mocked(fake.saveProject).mock.calls.length;
      await save({ ...initial, markers: editedMarkers });
      expect(vi.mocked(fake.saveProject).mock.calls.length).toBe(before);
    });

    describe('after a write that landed but lost its reply', () => {
      async function lostReply() {
        const fake = fakeProjectsApi();
        const initial = serverProject({ visibility: 'private' });
        fake.seed(initial);
        const save = createProjectSave(fake, initial);
        const first = [...initial.markers, marker('m3', 30)];
        const realSave = vi.mocked(fake.saveProject).getMockImplementation()!;
        vi.mocked(fake.saveProject).mockImplementationOnce(async (id, update, options) => {
          await realSave(id, update, options);
          throw new ProjectsError('reply lost', 'fetch-failed');
        });
        await expect(save({ ...initial, markers: first })).rejects.toThrow('reply lost');
        return { fake, initial, save, first };
      }

      it('saves an edit made since, rather than calling this page’s own write a conflict', async () => {
        const { fake, initial, save, first } = await lostReply();
        const second = [...first, marker('m4', 40)];
        await save({ ...initial, markers: second });
        expect(fake.get(initial.id)?.markers).toEqual(second);
      });

      it('writes the undo of it, rather than reporting saved over what landed', async () => {
        const { fake, initial, save } = await lostReply();
        await save({ ...initial });
        expect(fake.get(initial.id)?.markers).toEqual(initial.markers);
      });

      it('still reports a conflict when another tab has changed the markers since', async () => {
        const { fake, initial, save, first } = await lostReply();
        const theirs = [marker('other', 5)];
        await fake.saveProject(initial.id, { markers: theirs });
        await expect(
          save({ ...initial, markers: [...first, marker('m4', 40)] }),
        ).rejects.toBeInstanceOf(SaveConflictError);
        expect(fake.get(initial.id)?.markers).toEqual(theirs);
      });
    });

    it('silently retries when the server version moved for a non-clashing change (rename, visibility, naming, maintainer status)', async () => {
      const fake = fakeProjectsApi();
      const initial = serverProject({ visibility: 'public', publicationStatus: 'pending' });
      fake.seed(initial);
      const save = createProjectSave(fake, initial);

      // Rename in My Projects moves updated_at without touching markers.
      await fake.saveProject(initial.id, { name: 'Renamed in Workspace' });
      const m3 = [...initial.markers, marker('m3', 30)];
      const afterRename = await save({ ...initial, markers: m3 });
      expect(afterRename.name).toBe('Renamed in Workspace');
      expect(afterRename.markers).toEqual(m3);

      // Maintainer publishes the project while the session is open.
      fake.moderate(initial.id, 'published');
      const m4 = [...m3, marker('m4', 40)];
      const afterPublish = await save({ ...initial, markers: m4 });
      expect(afterPublish.name).toBe('Renamed in Workspace');
      expect(afterPublish.markers).toEqual(m4);

      // Visibility and naming changes in My Projects also cause no conflict.
      await fake.setVisibility(initial.id, 'private');
      await fake.setNaming(initial.id, 'numbers');
      const m5 = [...m4, marker('m5', 50)];
      const afterSettings = await save({ ...initial, markers: m5 });
      expect(afterSettings.visibility).toBe('private');
      expect(afterSettings.naming).toBe('numbers');
      expect(afterSettings.markers).toEqual(m5);
    });

    it('gives up with an ordinary save failure after three non-clashing retry attempts', async () => {
      const initial = serverProject({ version: '2026-08-28T12:00:00.000001+00:00' });
      let readCount = 0;
      const saveProject = vi.fn<
        (id: string, update: ProjectUpdate, options?: SaveProjectOptions) => Promise<ServerProject>
      >(async () => {
        throw new ProjectsError('stale', 'version-mismatch');
      });
      const getProject = vi.fn(async (): Promise<ProjectRead> => {
        readCount += 1;
        return {
          kind: 'owned',
          project: {
            ...initial,
            name: `Renamed ${readCount}`,
            version: `2026-08-28T12:00:00.00000${readCount + 1}+00:00`,
          },
        };
      });
      const save = createProjectSave({ saveProject, getProject }, initial);

      await expect(save({ ...initial, markers: [marker('m1', 15)] })).rejects.toSatisfy(
        (err: unknown) => err instanceof ProjectsError && err.code === 'fetch-failed',
      );
      expect(saveProject).toHaveBeenCalledTimes(3);
      expect(saveProject.mock.calls[0][2]).toEqual({
        expectedVersion: '2026-08-28T12:00:00.000001+00:00',
      });
      expect(saveProject.mock.calls[1][2]).toEqual({
        expectedVersion: '2026-08-28T12:00:00.000002+00:00',
      });
      expect(saveProject.mock.calls[2][2]).toEqual({
        expectedVersion: '2026-08-28T12:00:00.000003+00:00',
      });
    });

    it('throws SaveConflictError with the server row when a field being written changed elsewhere', async () => {
      const fake = fakeProjectsApi();
      const initial = serverProject({ visibility: 'private' });
      fake.seed(initial);
      const save = createProjectSave(fake, initial);

      // Another tab saves different markers.
      const otherMarkers = [...initial.markers, marker('other', 99)];
      const otherSaved = await fake.saveProject(initial.id, { markers: otherMarkers });

      const localMarkers = [...initial.markers, marker('local', 45)];
      const err = await save({ ...initial, markers: localMarkers }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(SaveConflictError);
      expect((err as SaveConflictError).serverProject).toEqual(otherSaved);
      // Server still holds the other tab's work.
      expect(fake.get(initial.id)?.markers).toEqual(otherMarkers);
    });

    it('detects a conflict if another tab changed movements before this session saved markers and later edited movements', async () => {
      const fake = fakeProjectsApi();
      const initial = serverProject({ visibility: 'private', movements: [] });
      fake.seed(initial);
      const save = createProjectSave(fake, initial);

      // Tab 1 adds a movement.
      const tab1Movements = [{ id: 'mv-other', name: 'I. Allegro', start: 0 }];
      await fake.saveProject(initial.id, { movements: tab1Movements });

      // Tab 2 saves markers: non-clashing, succeeds, Tab 1's movements survive on server.
      const tab2Markers = [...initial.markers, marker('m3', 30)];
      const saved = await save({ ...initial, markers: tab2Markers });
      expect(saved.movements).toEqual(tab1Movements);

      // Later Tab 2 edits movements (on top of its original empty movements): must conflict, never wipe mv-other!
      const tab2Movements = [{ id: 'mv-local', name: 'Movement 1', start: 5 }];
      await expect(
        save({ ...initial, markers: tab2Markers, movements: tab2Movements }),
      ).rejects.toBeInstanceOf(SaveConflictError);
      expect(fake.get(initial.id)?.movements).toEqual(tab1Movements);
    });
  });
});

describe('createAutosave — cross-tab conflict lifecycle (T126)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('parks in conflict, keeps further edits local without writing, and blocks flush until resolved', async () => {
    const fake = fakeProjectsApi();
    const initial = serverProject({ visibility: 'private' });
    fake.seed(initial);
    const autosave = createAutosave(initial, { save: createProjectSave(fake, initial) });

    // Tab 1 changes markers.
    const tab1Markers = [...initial.markers, marker('tab1', 80)];
    await fake.saveProject(initial.id, { markers: tab1Markers });

    // Tab 2 edits markers and debounces into a conflict.
    autosave.mutate((c) => ({ ...c, markers: [...c.markers, marker('tab2', 40)] }));
    await vi.advanceTimersByTimeAsync(500);

    expect(autosave.status()).toBe('conflict');
    expect(fake.get(initial.id)?.markers).toEqual(tab1Markers);
    const callsAtConflict = vi.mocked(fake.saveProject).mock.calls.length;

    // Further edits stay on the page and trigger no write.
    autosave.mutate((c) => ({ ...c, markers: [...c.markers, marker('tab2-extra', 55)] }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(autosave.status()).toBe('conflict');
    expect(autosave.get().markers.map((m) => m.id)).toEqual(['m1', 'm2', 'tab2', 'tab2-extra']);
    expect(vi.mocked(fake.saveProject).mock.calls.length).toBe(callsAtConflict);

    // Explicit flush writes nothing and rejects while unresolved.
    await expect(autosave.flush()).rejects.toBeInstanceOf(SaveConflictError);
    expect(vi.mocked(fake.saveProject).mock.calls.length).toBe(callsAtConflict);
  });

  it('loadServerVersion drops local edits, adopts the server row with clean status, and lets later edits save', async () => {
    const fake = fakeProjectsApi();
    const initial = serverProject({ visibility: 'private' });
    fake.seed(initial);
    const autosave = createAutosave(initial, { save: createProjectSave(fake, initial) });

    const tab1Markers = [...initial.markers, marker('tab1', 80)];
    await fake.saveProject(initial.id, { name: 'Renamed', markers: tab1Markers });

    autosave.mutate((c) => ({ ...c, markers: [...c.markers, marker('tab2', 40)] }));
    await vi.advanceTimersByTimeAsync(500);
    expect(autosave.status()).toBe('conflict');

    const loaded = autosave.loadServerVersion();
    expect(loaded.name).toBe('Renamed');
    expect(loaded.markers).toEqual(tab1Markers);
    expect(autosave.get().markers).toEqual(tab1Markers);
    expect(autosave.status()).toBe('idle');
    expect(autosave.error()).toBeNull();

    // A later edit saves cleanly against the server's new version.
    autosave.mutate((c) => ({ ...c, markers: [...c.markers, marker('after-load', 90)] }));
    await vi.advanceTimersByTimeAsync(500);
    expect(autosave.status()).toBe('saved');
    expect(fake.get(initial.id)?.markers.map((m) => m.id)).toEqual([
      'm1',
      'm2',
      'tab1',
      'after-load',
    ]);
  });

  it('keepLocalVersion writes only this page’s changed fields (including edits made during conflict) and preserves server changes to other fields', async () => {
    const fake = fakeProjectsApi();
    const initial = serverProject({ visibility: 'private' });
    fake.seed(initial);
    const autosave = createAutosave(initial, { save: createProjectSave(fake, initial) });

    // Tab 1 renames AND edits markers.
    await fake.saveProject(initial.id, {
      name: 'Renamed Elsewhere',
      markers: [...initial.markers, marker('tab1', 80)],
    });

    // Tab 2 edits markers -> conflict -> makes one more marker edit -> chooses Keep this version.
    autosave.mutate((c) => ({ ...c, markers: [...c.markers, marker('tab2', 40)] }));
    await vi.advanceTimersByTimeAsync(500);
    expect(autosave.status()).toBe('conflict');

    autosave.mutate((c) => ({ ...c, markers: [...c.markers, marker('tab2-extra', 55)] }));
    await autosave.keepLocalVersion();

    expect(autosave.status()).toBe('saved');
    expect(fake.get(initial.id)?.name).toBe('Renamed Elsewhere');
    expect(fake.get(initial.id)?.markers.map((m) => m.id)).toEqual([
      'm1',
      'm2',
      'tab2',
      'tab2-extra',
    ]);
  });

  it('keepLocalVersion still overwrites a conflicting field if the owner edited back to the initial value during conflict', async () => {
    const fake = fakeProjectsApi();
    const initial = serverProject({ visibility: 'private' });
    fake.seed(initial);
    const autosave = createAutosave(initial, { save: createProjectSave(fake, initial) });

    await fake.saveProject(initial.id, {
      name: 'Renamed Elsewhere',
      markers: [...initial.markers, marker('tab1', 80)],
    });

    autosave.mutate((c) => ({ ...c, markers: [...c.markers, marker('tab2', 40)] }));
    await vi.advanceTimersByTimeAsync(500);
    expect(autosave.status()).toBe('conflict');

    // Revert markers back to initial while conflict is up, then Keep this version.
    autosave.mutate((c) => ({ ...c, markers: initial.markers }));
    await autosave.keepLocalVersion();

    expect(autosave.status()).toBe('saved');
    expect(fake.get(initial.id)?.name).toBe('Renamed Elsewhere');
    expect(fake.get(initial.id)?.markers).toEqual(initial.markers);
  });

  it('manual mode enters conflict on flush, blocks further flushes, and resolves via Load or Keep', async () => {
    const fake = fakeProjectsApi();
    const initial = serverProject({ visibility: 'public', publicationStatus: 'published' });
    fake.seed(initial);
    const autosave = createAutosave(initial, {
      save: createProjectSave(fake, initial),
      mode: 'manual',
    });

    await fake.saveProject(initial.id, { markers: [...initial.markers, marker('tab1', 80)] });

    autosave.mutate((c) => ({ ...c, markers: [...c.markers, marker('tab2', 40)] }));
    await expect(autosave.flush()).rejects.toBeInstanceOf(SaveConflictError);
    expect(autosave.status()).toBe('conflict');

    const calls = vi.mocked(fake.saveProject).mock.calls.length;
    await expect(autosave.flush()).rejects.toBeInstanceOf(SaveConflictError);
    expect(vi.mocked(fake.saveProject).mock.calls.length).toBe(calls);

    await autosave.keepLocalVersion();
    // Demoted to pending because the project was published and public.
    expect(autosave.status()).toBe('saved-review');
    expect(fake.get(initial.id)?.markers.map((m) => m.id)).toEqual(['m1', 'm2', 'tab2']);
  });

  it('abandonPendingWrite clears a conflict so a teardown flush writes nothing', async () => {
    const fake = fakeProjectsApi();
    const initial = serverProject({ visibility: 'private' });
    fake.seed(initial);
    const autosave = createAutosave(initial, { save: createProjectSave(fake, initial) });

    const tab1Markers = [...initial.markers, marker('tab1', 80)];
    await fake.saveProject(initial.id, { markers: tab1Markers });

    autosave.mutate((c) => ({ ...c, markers: [...c.markers, marker('tab2', 40)] }));
    await vi.advanceTimersByTimeAsync(500);
    expect(autosave.status()).toBe('conflict');

    const calls = vi.mocked(fake.saveProject).mock.calls.length;
    autosave.abandonPendingWrite();
    await expect(autosave.flush()).resolves.toBeUndefined();
    expect(vi.mocked(fake.saveProject).mock.calls.length).toBe(calls);
    expect(fake.get(initial.id)?.markers).toEqual(tab1Markers);
  });

  it('re-enters conflict if another tab changes the same field again before keepLocalVersion runs, and retries silently if only another field changed', async () => {
    const fake = fakeProjectsApi();
    const initial = serverProject({ visibility: 'private' });
    fake.seed(initial);
    const autosave = createAutosave(initial, { save: createProjectSave(fake, initial) });

    // Tab 1 changes markers -> Tab 2 conflicts.
    await fake.saveProject(initial.id, { markers: [...initial.markers, marker('tab1-a', 80)] });
    autosave.mutate((c) => ({ ...c, markers: [...c.markers, marker('tab2', 40)] }));
    await vi.advanceTimersByTimeAsync(500);
    expect(autosave.status()).toBe('conflict');

    // Tab 1 changes markers AGAIN before Tab 2 clicks Keep -> re-conflicts with the newer row.
    const tab1Second = [...initial.markers, marker('tab1-a', 80), marker('tab1-b', 90)];
    await fake.saveProject(initial.id, { markers: tab1Second });
    await expect(autosave.keepLocalVersion()).rejects.toBeInstanceOf(SaveConflictError);
    expect(autosave.status()).toBe('conflict');
    expect(fake.get(initial.id)?.markers).toEqual(tab1Second);

    // Only a non-clashing rename happens before the next Keep -> succeeds and preserves the rename.
    await fake.saveProject(initial.id, { name: 'Renamed Again' });
    await autosave.keepLocalVersion();
    expect(autosave.status()).toBe('saved');
    expect(fake.get(initial.id)?.name).toBe('Renamed Again');
    expect(fake.get(initial.id)?.markers.map((m) => m.id)).toEqual(['m1', 'm2', 'tab2']);
  });

  it('ends as saved when a save whose reply was lost is retried via flush', async () => {
    const fake = fakeProjectsApi();
    const initial = serverProject({ visibility: 'private' });
    fake.seed(initial);
    const autosave = createAutosave(initial, { save: createProjectSave(fake, initial) });

    const realSave = vi.mocked(fake.saveProject).getMockImplementation()!;
    vi.mocked(fake.saveProject).mockImplementationOnce(async (id, update, options) => {
      await realSave(id, update, options);
      throw new ProjectsError('reply lost', 'fetch-failed');
    });

    autosave.mutate((c) => ({ ...c, markers: [...c.markers, marker('m3', 30)] }));
    await vi.advanceTimersByTimeAsync(500);
    expect(autosave.status()).toBe('error');

    await autosave.flush();
    expect(autosave.status()).toBe('saved');
    expect(autosave.error()).toBeNull();
    expect(fake.get(initial.id)?.markers.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
  });

  it('enters conflict and keeps a newer edit local if an edit landed while a conflicting save was in flight', async () => {
    const fake = fakeProjectsApi();
    const initial = serverProject({ visibility: 'private' });
    fake.seed(initial);
    const autosave = createAutosave(initial, { save: createProjectSave(fake, initial) });

    // Tab 1 changes markers.
    const tab1Markers = [...initial.markers, marker('tab1', 80)];
    await fake.saveProject(initial.id, { markers: tab1Markers });

    // Hold Tab 2's save in flight so a second edit lands before conflict settles.
    const realSave = vi.mocked(fake.saveProject).getMockImplementation()!;
    const gate = deferred<void>();
    vi.mocked(fake.saveProject).mockImplementationOnce(async (id, update, options) => {
      await gate.promise;
      return realSave(id, update, options);
    });

    autosave.mutate((c) => ({ ...c, markers: [...c.markers, marker('tab2-a', 40)] }));
    await vi.advanceTimersByTimeAsync(500);

    // Second edit lands while the first save is still in flight and its debounce elapses.
    autosave.mutate((c) => ({ ...c, markers: [...c.markers, marker('tab2-b', 50)] }));
    await vi.advanceTimersByTimeAsync(500);

    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    // Let microtasks for getProject settle.
    await Promise.resolve();
    await Promise.resolve();

    expect(autosave.status()).toBe('conflict');
    expect(autosave.get().markers.map((m) => m.id)).toEqual(['m1', 'm2', 'tab2-a', 'tab2-b']);
    expect(fake.get(initial.id)?.markers).toEqual(tab1Markers);
  });
});

describe('duration correction (T122)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('applies the 0.001s floor and 2s tolerance (with 0 always eligible)', () => {
    expect(shouldCorrectDuration(0, 0)).toBe(false);
    expect(shouldCorrectDuration(0, 0.0005)).toBe(false);
    expect(shouldCorrectDuration(0, 0.001)).toBe(false);
    expect(shouldCorrectDuration(0, 372.5)).toBe(true);
    expect(shouldCorrectDuration(372, 372.0005)).toBe(false);
    expect(shouldCorrectDuration(372, 372.001)).toBe(false);
    expect(shouldCorrectDuration(372, 372.741)).toBe(true);
    expect(shouldCorrectDuration(372, 374)).toBe(true);
    expect(shouldCorrectDuration(372, 370)).toBe(true);
    expect(shouldCorrectDuration(372, 374.001)).toBe(false);
    expect(shouldCorrectDuration(372, 369.9)).toBe(false);
    expect(shouldCorrectDuration(372, 400)).toBe(false);
    expect(shouldCorrectDuration(372, Number.NaN)).toBe(false);
    expect(shouldCorrectDuration(372, Number.POSITIVE_INFINITY)).toBe(false);
    expect(shouldCorrectDuration(372, -1)).toBe(false);
  });

  it('createDurationSave sends only duration', async () => {
    const saveProject = vi.fn<(id: string, update: ProjectUpdate) => Promise<ServerProject>>(
      async () => serverProject({ duration: 372.741 }),
    );
    const correct = createDurationSave({ saveProject }, 'project-1');

    await correct(372.741);

    expect(saveProject).toHaveBeenCalledTimes(1);
    expect(saveProject).toHaveBeenCalledWith('project-1', { duration: 372.741 });
  });

  it('updates duration in memory without changing status, notifying listeners, or triggering a content save', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (r) => r);
    const correctDuration = vi.fn<(duration: number) => Promise<void>>(async () => {});
    const seen: SaveStatus[] = [];

    for (const mode of ['auto', 'manual'] as const) {
      save.mockClear();
      correctDuration.mockClear();
      seen.length = 0;

      const autosave = createAutosave(serverProject({ duration: 372 }), {
        save,
        correctDuration,
        mode,
      });
      autosave.subscribe((status) => seen.push(status));

      const next = autosave.stampDuration(372.741);
      expect(next.duration).toBe(372.741);
      expect(autosave.get().duration).toBe(372.741);
      expect(autosave.status()).toBe('idle');
      expect(seen).toEqual([]);
      expect(correctDuration).toHaveBeenCalledTimes(1);
      expect(correctDuration).toHaveBeenCalledWith(372.741);

      // A duplicate stamp with the same value does not send a second request.
      autosave.stampDuration(372.741);
      expect(correctDuration).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5_000);
      await autosave.flush();
      expect(save).not.toHaveBeenCalled();
    }
  });

  it('keeps a large mismatch in memory without calling correctDuration, and ignores sub-millisecond noise', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (r) => r);
    const correctDuration = vi.fn<(duration: number) => Promise<void>>(async () => {});
    const autosave = createAutosave(serverProject({ duration: 372 }), {
      save,
      correctDuration,
    });

    const noisy = autosave.stampDuration(372.0005);
    expect(noisy.duration).toBe(372);
    expect(correctDuration).not.toHaveBeenCalled();

    const mismatched = autosave.stampDuration(400);
    expect(mismatched.duration).toBe(400);
    expect(autosave.get().duration).toBe(400);
    expect(autosave.status()).toBe('idle');
    expect(correctDuration).not.toHaveBeenCalled();
  });

  it('swallows a failed duration correction without entering error, and lets later edits save normally', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (r) => r);
    const correctDuration = vi.fn<(duration: number) => Promise<void>>(async () => {
      throw new Error('correction rejected');
    });
    const autosave = createAutosave(serverProject({ duration: 372 }), {
      save,
      correctDuration,
    });

    autosave.stampDuration(372.741);
    await Promise.resolve();
    await Promise.resolve();

    expect(correctDuration).toHaveBeenCalledTimes(1);
    expect(autosave.status()).toBe('idle');
    expect(autosave.error()).toBeNull();

    autosave.mutate((c) => ({ ...c, name: 'After failure' }));
    await autosave.flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].name).toBe('After failure');
    expect(autosave.status()).toBe('saved');
  });

  it('does not block or dirty a content save when stampDuration lands while a save is in flight', async () => {
    const correction = deferred<void>();
    const content = deferred<ServerProject>();
    const save = vi
      .fn<(record: ServerProject) => Promise<ServerProject>>()
      .mockImplementationOnce(() => content.promise);
    const correctDuration = vi
      .fn<(duration: number) => Promise<void>>()
      .mockImplementationOnce(() => correction.promise);
    const autosave = createAutosave(serverProject({ duration: 372 }), {
      save,
      correctDuration,
    });

    // Slow correction in flight: content save starts and finishes without waiting.
    autosave.stampDuration(372.741);
    autosave.mutate((c) => ({ ...c, name: 'During correction' }));
    const flushing = autosave.flush();
    expect(save).toHaveBeenCalledTimes(1);

    // A second duration update mid-save does not re-dirty or queue a follow-up content save.
    autosave.stampDuration(373.0);
    content.resolve(serverProject({ name: 'During correction', duration: 372 }));
    await flushing;

    expect(save).toHaveBeenCalledTimes(1);
    expect(autosave.status()).toBe('saved');
    expect(autosave.get().duration).toBe(373.0);

    correction.reject(new Error('late correction failure'));
    await Promise.resolve();
    await Promise.resolve();
    expect(autosave.status()).toBe('saved');
    expect(autosave.error()).toBeNull();
  });

  it('ignores a synchronous throw from correctDuration and leaves the controller healthy', async () => {
    const save = vi.fn<(record: ServerProject) => Promise<ServerProject>>(async (r) => r);
    const correctDuration = vi.fn<(duration: number) => Promise<void>>(() => {
      throw new Error('sync boom');
    });
    const autosave = createAutosave(serverProject({ duration: 372 }), {
      save,
      correctDuration,
    });

    expect(() => autosave.stampDuration(372.741)).not.toThrow();
    expect(autosave.get().duration).toBe(372.741);
    expect(autosave.status()).toBe('idle');
    expect(autosave.error()).toBeNull();
  });
});

// The Autosave type import keeps the module's public surface checked.
export type { Autosave };
