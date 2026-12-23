import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { marker } from '../test/marker-fixture';
import { serverProject } from '../test/server-project-fixture';
import {
  createAutosave,
  createDurationSave,
  createProjectSave,
  shouldCorrectDuration,
  type Autosave,
  type SaveStatus,
} from './autosave';
import type { ProjectUpdate, ServerProject } from './types';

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
    const autosave = createAutosave(initial, {
      save: createProjectSave({ saveProject }, initial),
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
  it('never carries duration in a content save, even after a duration change', async () => {
    const saveProject = vi.fn<(id: string, update: ProjectUpdate) => Promise<ServerProject>>(
      async () => initial,
    );
    const initial = serverProject({ publicationStatus: 'published', duration: 0 });
    const save = createProjectSave({ saveProject }, initial);

    // A duration-only change is skipped completely by the content save wire.
    await save({ ...initial, duration: 456.789 });
    expect(saveProject).not.toHaveBeenCalled();

    // Even when real content changes alongside duration, duration stays out.
    await save({ ...initial, name: 'Renamed', duration: 456.789 });
    expect(saveProject).toHaveBeenCalledTimes(1);
    expect(saveProject.mock.calls[0]).toEqual([
      'project-1',
      {
        name: 'Renamed',
        markers: initial.markers,
        movements: initial.movements,
      },
    ]);
    expect(saveProject.mock.calls[0][1]).not.toHaveProperty('duration');
  });

  it('skips the PATCH when a reopened video reports the duration already stored', async () => {
    const saveProject = vi.fn<(id: string, update: ProjectUpdate) => Promise<ServerProject>>(
      async () => initial,
    );
    const initial = serverProject({ publicationStatus: 'published' });
    const save = createProjectSave({ saveProject }, initial);

    // A no-op stamp: the measured duration matches what the record already
    // holds, so nothing should reach the transport.
    await save({ ...initial, duration: initial.duration });

    expect(saveProject).not.toHaveBeenCalled();
  });

  it('writes a real edit, then skips a subsequent no-op save', async () => {
    const saveProject = vi.fn<(id: string, update: ProjectUpdate) => Promise<ServerProject>>(
      async () => initial,
    );
    const initial = serverProject();
    const save = createProjectSave({ saveProject }, initial);

    const renamed = { ...initial, name: 'Renamed' };
    await save(renamed);
    expect(saveProject).toHaveBeenCalledTimes(1);
    expect(saveProject.mock.calls[0]).toEqual([
      'project-1',
      {
        name: 'Renamed',
        markers: initial.markers,
        movements: initial.movements,
      },
    ]);
    expect(saveProject.mock.calls[0][1]).not.toHaveProperty('duration');

    // The rename is on the server now; re-saving the same state must not
    // PATCH again.
    await save(renamed);
    expect(saveProject).toHaveBeenCalledTimes(1);
  });

  it('only carries the client-writable update grant — never identity or review fields', async () => {
    const saveProject = vi.fn<(id: string, update: ProjectUpdate) => Promise<ServerProject>>(
      async () => initial,
    );
    const initial = serverProject();
    const save = createProjectSave({ saveProject }, initial);

    await save({ ...initial, visibility: 'private', publicationStatus: 'pending' });

    expect(saveProject).toHaveBeenCalledTimes(0);
  });

  it('keeps a failed write different from the current record so the next save retries', async () => {
    const saveProject = vi.fn<(id: string, update: ProjectUpdate) => Promise<ServerProject>>(
      async () => {
        throw new Error('the server said no');
      },
    );
    const initial = serverProject();
    const save = createProjectSave({ saveProject }, initial);

    const renamed = { ...initial, name: 'Renamed' };
    await expect(save(renamed)).rejects.toBeInstanceOf(Error);
    expect(saveProject).toHaveBeenCalledTimes(1);

    // The save never landed, so the current record still differs from the
    // server's known state — a retry must PATCH again, not skip.
    saveProject.mockImplementation(async () => initial);
    await save(renamed);
    expect(saveProject).toHaveBeenCalledTimes(2);
  });

  it('starts from the loaded record: an unchanged project never reaches the transport', async () => {
    const saveProject = vi.fn<(id: string, update: ProjectUpdate) => Promise<ServerProject>>(
      async () => initial,
    );
    const initial = serverProject();
    const save = createProjectSave({ saveProject }, initial);

    // Load with zero mutations (e.g. the page's initial autosave flush) is a
    // no-op at the transport, even though the autosave runs its save callback.
    await save(initial);

    expect(saveProject).not.toHaveBeenCalled();
  });

  it('returns the row the server holds after a real write — the demotion rides on it', async () => {
    // The returned row is the truth the save line reads: an edit that the
    // review trigger demoted comes back pending, not the client's guess.
    const saveProject = vi.fn<(id: string, update: ProjectUpdate) => Promise<ServerProject>>(
      async () => serverProject({ publicationStatus: 'pending' }),
    );
    const initial = serverProject();
    const save = createProjectSave({ saveProject }, initial);

    const saved = await save({ ...initial, name: 'Renamed' });

    expect(saveProject).toHaveBeenCalledTimes(1);
    expect(saved.publicationStatus).toBe('pending');
  });

  it('returns the server-confirmed row when the save is skipped — nothing was written', async () => {
    const saveProject = vi.fn<(id: string, update: ProjectUpdate) => Promise<ServerProject>>(
      async () => initial,
    );
    const initial = serverProject();
    const save = createProjectSave({ saveProject }, initial);

    // A reopened video's duration stamp matches what's already stored, so no
    // write happens and no review return can have happened; the answer is the
    // row the server last confirmed (the loaded one).
    const result = await save({ ...initial, duration: initial.duration });

    expect(saveProject).not.toHaveBeenCalled();
    expect(result.publicationStatus).toBe('published');
  });

  it('returns the demoted row on a skip after a demoting save — the review claim survives', async () => {
    // The no-op re-save that lands after a demoting write must not resurrect
    // the loaded publication status: the skipped save answers with the row
    // the server last confirmed (pending), so the save line keeps its "back
    // to review" claim (T52).
    const saveProject = vi.fn<(id: string, update: ProjectUpdate) => Promise<ServerProject>>(
      async () => serverProject({ publicationStatus: 'pending' }),
    );
    const initial = serverProject();
    const save = createProjectSave({ saveProject }, initial);

    const demoted = await save({ ...initial, name: 'Renamed' });
    expect(demoted.publicationStatus).toBe('pending');

    const result = await save({ ...initial, name: 'Renamed' });

    expect(saveProject).toHaveBeenCalledTimes(1);
    expect(result.publicationStatus).toBe('pending');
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
