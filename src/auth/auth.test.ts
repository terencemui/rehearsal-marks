import { describe, expect, it, vi } from 'vitest';
import { createAuthController, userFromUser } from './controller';
import type { SupabaseAuth, User } from './controller';

/**
 * The backend surface the controller drives, faked the way the audio tests
 * fake `window.YT`: the real supabase-js adapter (`supabase.ts`) is the only
 * module that touches the library, and everything above it is driven through
 * this minimal shape.
 */
function fakeBackend(overrides: Partial<SupabaseAuth> = {}): SupabaseAuth {
  return {
    getSession: vi.fn(async () => null),
    onAuthStateChange: vi.fn(() => ({ unsubscribe: vi.fn() })),
    signInWithGoogle: vi.fn(async () => {}),
    signInWithGoogleInNewTab: vi.fn(async () => 'opened' as const),
    signOut: vi.fn(async () => {}),
    deleteAccount: vi.fn(async () => {}),
    ...overrides,
  };
}

const USER: User = {
  id: 'user-1',
  name: 'Ava Cellist',
  email: 'ava@example.com',
};

describe('userFromUser', () => {
  it('takes the display name Google provides', () => {
    expect(
      userFromUser({
        id: 'u1',
        email: 'ava@example.com',
        user_metadata: { full_name: 'Ava Cellist' },
      }),
    ).toEqual({ id: 'u1', name: 'Ava Cellist', email: 'ava@example.com' });
  });

  it('falls back to the email when the provider sends no name', () => {
    expect(userFromUser({ id: 'u1', email: 'ava@example.com', user_metadata: {} })).toEqual({
      id: 'u1',
      name: 'ava@example.com',
      email: 'ava@example.com',
    });
  });

  it('tolerates a blank provider name', () => {
    expect(
      userFromUser({ id: 'u1', email: 'ava@example.com', user_metadata: { full_name: '  ' } }),
    ).toEqual({ id: 'u1', name: 'ava@example.com', email: 'ava@example.com' });
  });
});

describe('createAuthController', () => {
  it('starts restoring before the backend answers', () => {
    const backend = fakeBackend({ getSession: vi.fn(() => new Promise<User | null>(() => {})) });
    const controller = createAuthController(backend);

    expect(controller.getState()).toEqual({ kind: 'restoring' });
    controller.destroy();
  });

  it('ends restoring as anonymous as soon as the restore returns null', async () => {
    const controller = createAuthController(fakeBackend());

    await vi.waitFor(() => {
      expect(controller.getState()).toEqual({ kind: 'anonymous' });
    });
  });

  it('ends restoring at the first session event even when restore has not settled', () => {
    const listeners = new Set<(user: User | null) => void>();
    const backend = fakeBackend({
      getSession: vi.fn(() => new Promise<User | null>(() => {})),
      onAuthStateChange: vi.fn((listener) => {
        listeners.add(listener);
        return { unsubscribe: () => listeners.delete(listener) };
      }),
    });
    const controller = createAuthController(backend);

    expect(controller.getState()).toEqual({ kind: 'restoring' });
    for (const listener of listeners) listener(null);

    expect(controller.getState()).toEqual({ kind: 'anonymous' });
    controller.destroy();
  });

  it('falls back to anonymous after 10 seconds and still accepts a later session event', () => {
    vi.useFakeTimers();
    try {
      const listeners = new Set<(user: User | null) => void>();
      const backend = fakeBackend({
        getSession: vi.fn(() => new Promise<User | null>(() => {})),
        onAuthStateChange: vi.fn((listener) => {
          listeners.add(listener);
          return { unsubscribe: () => listeners.delete(listener) };
        }),
      });
      const controller = createAuthController(backend);

      vi.advanceTimersByTime(9_999);
      expect(controller.getState()).toEqual({ kind: 'restoring' });

      vi.advanceTimersByTime(1);
      expect(controller.getState()).toEqual({ kind: 'anonymous' });

      for (const listener of listeners) listener(USER);
      expect(controller.getState()).toEqual({ kind: 'signed-in', user: USER });
      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the startup sign-in failure notice across the first no-session event', () => {
    const listeners = new Set<(user: User | null) => void>();
    const backend = fakeBackend({
      getSession: vi.fn(() => new Promise<User | null>(() => {})),
      onAuthStateChange: vi.fn((listener) => {
        listeners.add(listener);
        return { unsubscribe: () => listeners.delete(listener) };
      }),
    });
    const controller = createAuthController(backend, { signInFailed: true });

    expect(controller.getState().kind).toBe('restoring');
    expect(controller.getState().notice).toMatch(/didn't work/i);

    for (const listener of listeners) listener(null);

    const state = controller.getState();
    expect(state.kind).toBe('anonymous');
    expect(state.notice).toMatch(/didn't work/i);
    controller.destroy();
  });

  it('restores a signed-in session alongside the startup sign-in failure notice', async () => {
    const backend = fakeBackend({ getSession: vi.fn(async () => USER) });
    const controller = createAuthController(backend, { signInFailed: true });

    await vi.waitFor(() => {
      const state = controller.getState();
      expect(state.kind).toBe('signed-in');
      if (state.kind === 'signed-in') {
        expect(state.user).toEqual(USER);
        expect(state.notice).toMatch(/didn't work/i);
      }
    });
  });

  it('keeps the startup sign-in failure notice when the restore times out', () => {
    vi.useFakeTimers();
    try {
      const backend = fakeBackend({ getSession: vi.fn(() => new Promise<User | null>(() => {})) });
      const controller = createAuthController(backend, { signInFailed: true });

      vi.advanceTimersByTime(10_000);

      const state = controller.getState();
      expect(state.kind).toBe('anonymous');
      expect(state.notice).toMatch(/didn't work/i);
      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the restore timeout on destroy', () => {
    vi.useFakeTimers();
    try {
      const backend = fakeBackend({ getSession: vi.fn(() => new Promise<User | null>(() => {})) });
      const controller = createAuthController(backend);
      const listener = vi.fn();
      controller.subscribe(listener);

      controller.destroy();
      vi.advanceTimersByTime(10_000);

      expect(listener).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores a signed-in session the backend already holds', async () => {
    const backend = fakeBackend({ getSession: vi.fn(async () => USER) });
    const controller = createAuthController(backend);

    // The restore is async; the first snapshot is anonymous, the restore
    // lands as soon as getSession resolves.
    await vi.waitFor(() => {
      expect(controller.getState()).toEqual({ kind: 'signed-in', user: USER });
    });
  });

  it('lands signed-in when the backend publishes a session', async () => {
    const listeners = new Set<(user: User | null) => void>();
    const backend = fakeBackend({
      onAuthStateChange: vi.fn((listener) => {
        listeners.add(listener);
        return { unsubscribe: () => listeners.delete(listener) };
      }),
    });
    const controller = createAuthController(backend);
    const states: unknown[] = [];
    controller.subscribe((state) => states.push(state));

    for (const listener of listeners) listener(USER);

    await vi.waitFor(() => {
      expect(controller.getState()).toEqual({ kind: 'signed-in', user: USER });
      expect(states.at(-1)).toEqual({ kind: 'signed-in', user: USER });
    });
  });

  it('signs in with Google and lands signed-in when the flow completes', async () => {
    const listeners = new Set<(user: User | null) => void>();
    const signIn = vi.fn(async () => {
      // The redirect flow's return: the backend publishes the session
      // through onAuthStateChange, not through the signIn promise.
      for (const listener of listeners) listener(USER);
    });
    const backend = fakeBackend({
      signInWithGoogle: signIn,
      onAuthStateChange: vi.fn((listener) => {
        listeners.add(listener);
        return { unsubscribe: () => listeners.delete(listener) };
      }),
    });
    const controller = createAuthController(backend);

    await controller.signInWithGoogle();

    expect(signIn).toHaveBeenCalledOnce();
    expect(controller.getState()).toEqual({ kind: 'signed-in', user: USER });
  });

  it('a failed restore starts anonymous without rejecting', async () => {
    const backend = fakeBackend({ getSession: vi.fn(async () => { throw new Error('offline'); }) });
    const controller = createAuthController(backend);

    // The restore rejection is swallowed by the degradation path; the app
    // sees the safe default and no unhandled rejection.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(controller.getState()).toEqual({ kind: 'anonymous' });
  });

  it('a failed sign-in attempt never wipes an existing session', async () => {
    const backend = fakeBackend({
      getSession: vi.fn(async () => USER),
      signInWithGoogle: vi.fn(async () => { throw new Error('nope'); }),
    });
    const controller = createAuthController(backend);
    await vi.waitFor(() => {
      expect(controller.getState().kind).toBe('signed-in');
    });

    await controller.signInWithGoogle();

    const state = controller.getState();
    expect(state.kind).toBe('signed-in');
    if (state.kind === 'signed-in') {
      expect(state.user).toEqual(USER);
      expect(state.notice).toMatch(/didn't work/i);
    }
  });

  it('degrades a failed sign-in to anonymous with an honest notice', async () => {
    const backend = fakeBackend({
      signInWithGoogle: vi.fn(async () => {
        throw new Error('nope');
      }),
    });
    const controller = createAuthController(backend);

    await controller.signInWithGoogle();

    const state = controller.getState();
    expect(state.kind).toBe('anonymous');
    if (state.kind === 'anonymous') {
      expect(state.notice).toMatch(/didn't work/i);
      expect(state.notice).toMatch(/anonymous/i);
    }
  });

  it('signs out back to anonymous', async () => {
    const listeners = new Set<(user: User | null) => void>();
    const backend = fakeBackend({
      getSession: vi.fn(async () => USER),
      signOut: vi.fn(async () => {
        for (const listener of listeners) listener(null);
      }),
      onAuthStateChange: vi.fn((listener) => {
        listeners.add(listener);
        return { unsubscribe: () => listeners.delete(listener) };
      }),
    });
    const controller = createAuthController(backend);
    await vi.waitFor(() => {
      expect(controller.getState().kind).toBe('signed-in');
    });

    await controller.signOut();

    expect(controller.getState()).toEqual({ kind: 'anonymous' });
  });

  it('a failed sign-out lands anonymous with a partial notice — the session was removed first', async () => {
    // supabase-js's real ordering: removeCurrentSession fires SIGNED_OUT,
    // then the API error surfaces. The state must reflect what the backend
    // actually did, not what the error alone suggests.
    const listeners = new Set<(user: User | null) => void>();
    const backend = fakeBackend({
      getSession: vi.fn(async () => USER),
      signOut: vi.fn(async () => {
        for (const listener of listeners) listener(null);
        throw new Error('nope');
      }),
      onAuthStateChange: vi.fn((listener) => {
        listeners.add(listener);
        return { unsubscribe: () => listeners.delete(listener) };
      }),
    });
    const controller = createAuthController(backend);
    await vi.waitFor(() => {
      expect(controller.getState().kind).toBe('signed-in');
    });

    await controller.signOut();

    const state = controller.getState();
    expect(state.kind).toBe('anonymous');
    if (state.kind === 'anonymous') {
      expect(state.notice).toMatch(/signed out on this device/i);
    }
  });

  it('a failed sign-out that changed nothing keeps the signed-in state with a notice', async () => {
    // The other real failure: the local session could not even be read, so
    // nothing was removed — the state stays signed-in and honest.
    const backend = fakeBackend({
      getSession: vi.fn(async () => USER),
      signOut: vi.fn(async () => {
        throw new Error('nope');
      }),
    });
    const controller = createAuthController(backend);
    await vi.waitFor(() => {
      expect(controller.getState().kind).toBe('signed-in');
    });

    await controller.signOut();

    const state = controller.getState();
    expect(state.kind).toBe('signed-in');
    if (state.kind === 'signed-in') {
      expect(state.notice).toMatch(/didn't work/i);
    }
  });

  it('deletes the signed-in account and returns to anonymous', async () => {
    const backend = fakeBackend({
      getSession: vi.fn(async () => USER),
      deleteAccount: vi.fn(async () => {}),
    });
    const controller = createAuthController(backend);
    await vi.waitFor(() => {
      expect(controller.getState().kind).toBe('signed-in');
    });

    await controller.deleteAccount();

    expect(backend.deleteAccount).toHaveBeenCalledOnce();
    expect(controller.getState()).toEqual({ kind: 'anonymous' });
  });

  it('a failed account deletion keeps the signed-in state with an honest notice', async () => {
    const backend = fakeBackend({
      getSession: vi.fn(async () => USER),
      deleteAccount: vi.fn(async () => {
        throw new Error('nope');
      }),
    });
    const controller = createAuthController(backend);
    await vi.waitFor(() => {
      expect(controller.getState().kind).toBe('signed-in');
    });

    await controller.deleteAccount();

    const state = controller.getState();
    expect(state.kind).toBe('signed-in');
    if (state.kind === 'signed-in') {
      expect(state.user).toEqual(USER);
      expect(state.notice).toMatch(/didn't work/i);
    }
  });

  it('a delete while anonymous is a no-op — nothing to delete', async () => {
    const deleteAccount = vi.fn(async () => {});
    const backend = fakeBackend({ deleteAccount });
    const controller = createAuthController(backend);
    await vi.waitFor(() => {
      expect(controller.getState()).toEqual({ kind: 'anonymous' });
    });

    await controller.deleteAccount();

    expect(deleteAccount).not.toHaveBeenCalled();
    expect(controller.getState()).toEqual({ kind: 'anonymous' });
  });

  it('stops publishing after destroy', async () => {
    const listeners = new Set<(user: User | null) => void>();
    const backend = fakeBackend({
      onAuthStateChange: vi.fn((listener) => {
        listeners.add(listener);
        return { unsubscribe: () => listeners.delete(listener) };
      }),
    });
    const controller = createAuthController(backend);
    const listener = vi.fn();
    controller.subscribe(listener);
    controller.destroy();

    for (const handler of listeners) handler(USER);

    expect(listener).not.toHaveBeenCalled();
  });

  it('passes through opened and popup-blocked from signInWithGoogleInNewTab', async () => {
    const backend = fakeBackend({
      signInWithGoogleInNewTab: vi
        .fn()
        .mockResolvedValueOnce('opened')
        .mockResolvedValueOnce('popup-blocked'),
    });
    const controller = createAuthController(backend);

    expect(await controller.signInWithGoogleInNewTab()).toBe('opened');
    expect(await controller.signInWithGoogleInNewTab()).toBe('popup-blocked');
  });

  it('returns failed without rejecting or clearing session when signInWithGoogleInNewTab throws', async () => {
    const backend = fakeBackend({
      getSession: vi.fn(async () => USER),
      signInWithGoogleInNewTab: vi.fn(async () => {
        throw new Error('oauth failed');
      }),
    });
    const controller = createAuthController(backend);
    await vi.waitFor(() => {
      expect(controller.getState().kind).toBe('signed-in');
    });

    expect(await controller.signInWithGoogleInNewTab()).toBe('failed');
    expect(controller.getState()).toEqual({ kind: 'signed-in', user: USER });
  });
});
