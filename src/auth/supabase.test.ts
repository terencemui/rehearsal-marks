import { beforeEach, describe, expect, it, vi } from 'vitest';

const { signInWithOAuth, getSession, createClient } = vi.hoisted(() => {
  const signInWithOAuth = vi.fn(async () => ({ error: null }));
  const getSession = vi.fn(async () => ({ data: { session: null }, error: null }));
  const createClient = vi.fn(() => ({
    auth: {
      getSession,
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
      signInWithOAuth,
      signOut: vi.fn(async () => ({ error: null })),
    },
    rpc: vi.fn(async () => ({ error: null })),
  }));
  return { signInWithOAuth, getSession, createClient };
});

vi.mock('@supabase/supabase-js', () => ({
  createClient,
}));

import { clearOAuthErrorReturn, createSupabaseAuth, isOAuthErrorReturn, readAuthEnv } from './supabase';

/**
 * The adapter's pure helpers — the pieces of the real supabase-js wiring that
 * are testable without a live project. The eager-throw URL cases are exactly
 * what readAuthEnv must catch (supabase-js throws on those, and a config typo
 * must mean the "not wired up" screen, never a blank app), and the OAuth
 * error-return helpers are the deny-consent recovery: the fragment must not
 * outlive the failed return, or session recovery is skipped on every later load.
 */

const GOOD_ENV = {
  VITE_SUPABASE_URL: 'https://abc.supabase.co',
  VITE_SUPABASE_ANON_KEY: 'anon-key',
};

const GOOD_AUTH_ENV = { url: 'https://abc.supabase.co', anonKey: 'anon-key' };

describe('readAuthEnv', () => {
  it('returns the env when both vars are set', () => {
    expect(readAuthEnv(GOOD_ENV)).toEqual(GOOD_AUTH_ENV);
  });

  it('trims surrounding whitespace', () => {
    expect(readAuthEnv({ ...GOOD_ENV, VITE_SUPABASE_ANON_KEY: '  anon-key  ' })).toEqual(
      GOOD_AUTH_ENV,
    );
  });

  it('returns null when either var is missing or blank', () => {
    expect(readAuthEnv({ VITE_SUPABASE_URL: 'https://abc.supabase.co' })).toBeNull();
    expect(readAuthEnv({ VITE_SUPABASE_URL: '', VITE_SUPABASE_ANON_KEY: 'anon-key' })).toBeNull();
    expect(readAuthEnv({ ...GOOD_ENV, VITE_SUPABASE_ANON_KEY: '   ' })).toBeNull();
    expect(readAuthEnv({})).toBeNull();
  });

  it('returns null for a URL supabase-js would throw on', () => {
    expect(readAuthEnv({ ...GOOD_ENV, VITE_SUPABASE_URL: 'not a url' })).toBeNull();
    expect(readAuthEnv({ ...GOOD_ENV, VITE_SUPABASE_URL: 'ftp://example.com/x' })).toBeNull();
    expect(readAuthEnv({ ...GOOD_ENV, VITE_SUPABASE_URL: 'abc.supabase.co' })).toBeNull();
  });
});

describe('isOAuthErrorReturn', () => {
  it.each(['#error=access_denied', '#error_code=popup_closed', '#error_description=denied'])(
    'flags an OAuth error fragment: %s',
    (hash) => {
      expect(isOAuthErrorReturn(hash)).toBe(true);
    },
  );

  it.each(['', '#notes', '#section-2', '#not-an-error'])(
    'ignores a non-OAuth fragment: %s',
    (hash) => {
      expect(isOAuthErrorReturn(hash)).toBe(false);
    },
  );
});

describe('clearOAuthErrorReturn', () => {
  it('strips an OAuth error return, keeping the path and query', () => {
    window.history.replaceState(null, '', '/?tab=projects#error=access_denied');

    clearOAuthErrorReturn();

    expect(window.location.pathname).toBe('/');
    expect(window.location.search).toBe('?tab=projects');
    expect(window.location.hash).toBe('');
  });

  it('leaves a non-OAuth fragment alone', () => {
    window.history.replaceState(null, '', '/#notes');

    clearOAuthErrorReturn();

    expect(window.location.hash).toBe('#notes');
  });

  it('strips the copy GoTrue writes into the query, keeping the page’s own query', () => {
    window.history.replaceState(
      null,
      '',
      '/gallery/abc?error=access_denied&error_code=x&error_description=denied&x=1#error=access_denied&error_description=denied&sb=',
    );

    expect(clearOAuthErrorReturn()).toBe(true);

    expect(window.location.pathname + window.location.search + window.location.hash).toBe(
      '/gallery/abc?x=1',
    );
  });

  it('keeps an unrelated fragment when only the query carries the error', () => {
    window.history.replaceState(null, '', '/projects?error=access_denied#notes');

    expect(clearOAuthErrorReturn()).toBe(true);

    expect(window.location.pathname + window.location.search + window.location.hash).toBe(
      '/projects#notes',
    );
  });

  it('returns true only when an OAuth error return was cleared', () => {
    window.history.replaceState(null, '', '/projects#error=access_denied&error_description=denied');
    expect(clearOAuthErrorReturn()).toBe(true);
    expect(window.location.pathname).toBe('/projects');
    expect(window.location.hash).toBe('');

    window.history.replaceState(null, '', '/projects#notes');
    expect(clearOAuthErrorReturn()).toBe(false);
    expect(window.location.hash).toBe('#notes');
  });
});

describe('createSupabaseAuth', () => {
  beforeEach(() => {
    createClient.mockClear();
    signInWithOAuth.mockClear();
    getSession.mockClear();
    window.history.replaceState(null, '', '/');
  });

  it('clears an OAuth error return before constructing the Supabase client', () => {
    let hashWhenClientCreated = 'not-called';
    createClient.mockImplementationOnce(() => {
      hashWhenClientCreated = window.location.hash;
      return {
        auth: {
          getSession,
          onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
          signInWithOAuth,
          signOut: vi.fn(async () => ({ error: null })),
        },
        rpc: vi.fn(async () => ({ error: null })),
      };
    });
    window.history.replaceState(null, '', '/projects#error=access_denied&error_description=denied');

    createSupabaseAuth(GOOD_AUTH_ENV);

    expect(hashWhenClientCreated).toBe('');
    expect(window.location.pathname).toBe('/projects');
    expect(window.location.hash).toBe('');
  });

  it('does not carry a failed return into the next sign-in’s redirectTo', async () => {
    window.history.replaceState(
      null,
      '',
      '/gallery/abc?x=1&error=access_denied&error_description=denied#error=access_denied',
    );
    const auth = createSupabaseAuth(GOOD_AUTH_ENV);

    await auth.signInWithGoogle();

    expect(signInWithOAuth).toHaveBeenCalledWith({
      provider: 'google',
      options: { redirectTo: `${window.location.origin}/gallery/abc?x=1` },
    });
  });

  it('passes redirectTo with the current origin, path, and query without the fragment', async () => {
    window.history.replaceState(null, '', '/gallery/abc?x=1#section-2');
    const auth = createSupabaseAuth(GOOD_AUTH_ENV);

    await auth.signInWithGoogle();

    expect(signInWithOAuth).toHaveBeenCalledWith({
      provider: 'google',
      options: {
        redirectTo: `${window.location.origin}/gallery/abc?x=1`,
      },
    });
  });
});
