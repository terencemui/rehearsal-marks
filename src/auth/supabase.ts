/**
 * The Supabase auth backend — the only module in the app that references the
 * supabase-js library, by the same containment rule the IFrame API has in
 * `src/audio/youtube.ts` ("referenced nowhere outside this module"). Its unit
 * tests drive the `SupabaseAuth` shape the controller defines; this file is
 * the real implementation of that shape and nothing else.
 *
 * The client is built from Vite env vars (`VITE_SUPABASE_URL`,
 * `VITE_SUPABASE_ANON_KEY`) — both are public by design: the anon key is the
 * key the browser ships with, and Row Level Security, not the key, is the
 * authorization boundary (ADR-0001).
 */

import { createClient } from '@supabase/supabase-js';
import { userFromUser } from './controller';
import type { AuthUser, SupabaseAuth, User } from './controller';

/** The env wiring contract — see `supabase/README.md`. */
export interface AuthEnv {
  /** The Supabase project URL (VITE_SUPABASE_URL). */
  url: string;
  /** The project's anon (public) key (VITE_SUPABASE_ANON_KEY). */
  anonKey: string;
}

/**
 * Reads the deployment's auth env. Returns null for every configuration the
 * client could not be built from — a missing var, a blank one, or a URL that
 * is not a parseable http(s) address (supabase-js throws on those eagerly).
 * The unconfigured case the app gates on before rendering anything (T51): a
 * null env means the "not wired up" screen, and this factory is never reached.
 */
export function readAuthEnv(
  env: Record<string, string | undefined> = import.meta.env as Record<string, string | undefined>,
): AuthEnv | null {
  const url = (env.VITE_SUPABASE_URL ?? '').trim();
  const anonKey = (env.VITE_SUPABASE_ANON_KEY ?? '').trim();
  if (url === '' || anonKey === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return { url, anonKey };
}

/** What GoTrue adds to the return address when a sign-in fails. */
const OAUTH_ERROR_PARAMS = ['error', 'error_code', 'error_description'];

/**
 * Whether one part of the address — its query or its fragment — carries an
 * OAuth error return: the provider sends the user back with these when consent
 * is denied or the provider reports an error (e.g. `#error=access_denied`).
 */
export function isOAuthErrorReturn(part: string): boolean {
  const params = new URLSearchParams(part.replace(/^[#?]/, ''));
  return OAUTH_ERROR_PARAMS.some((name) => params.has(name));
}

/**
 * Strips an OAuth error return from the URL. GoTrue writes the error into the
 * query and the fragment alike, and supabase-js reads both: seeing it in
 * either during initialization, it aborts session recovery — a denied consent
 * would otherwise pin an already signed-in user to anonymous — and, since
 * sign-in returns to the current path and query, an error left in the query
 * would come back with the next successful return and fail that one too. The
 * page keeps its path, the rest of its query, and any unrelated fragment.
 * Returns true when an error return was cleared.
 */
export function clearOAuthErrorReturn(): boolean {
  const { pathname, search, hash } = window.location;
  const inQuery = isOAuthErrorReturn(search);
  const inFragment = isOAuthErrorReturn(hash);
  if (!inQuery && !inFragment) return false;
  let query = search;
  if (inQuery) {
    const params = new URLSearchParams(search);
    for (const name of OAUTH_ERROR_PARAMS) params.delete(name);
    const kept = params.toString();
    query = kept === '' ? '' : `?${kept}`;
  }
  history.replaceState(null, '', pathname + query + (inFragment ? '' : hash));
  return true;
}

/**
 * Maps a session to a user, tolerating auth-js's proxy for a stored user that
 * cannot be read (stale or corrupt storage). A session whose user cannot be
 * identified is no session: it degrades to anonymous instead of throwing
 * through the subscriber loop.
 */
function sessionUser(session: { user: AuthUser } | null): User | null {
  if (session === null) return null;
  try {
    return userFromUser(session.user);
  } catch {
    return null;
  }
}

/** The `SupabaseAuth` the controller drives, backed by a real supabase-js client. */
export function createSupabaseAuth(env: AuthEnv): SupabaseAuth {
  // auth-js 2.112.3 absorbs URL OAuth errors during client init without
  // returning them from getSession(), so strip them before constructing it.
  clearOAuthErrorReturn();
  const client = createClient(env.url, env.anonKey);

  return {
    async getSession() {
      const { data, error } = await client.auth.getSession();
      if (error) throw error;
      return sessionUser(data.session);
    },
    onAuthStateChange(listener) {
      // The session arg is null on sign-out and every unsigned-in event; the
      // controller only ever needs the session, not which event fired.
      const { data } = client.auth.onAuthStateChange((_event, session) => {
        listener(sessionUser(session));
      });
      return { unsubscribe: () => data.subscription.unsubscribe() };
    },
    async signInWithGoogle() {
      // Return to the page where sign-in began (origin, path, and query —
      // without the fragment). GoTrue falls back to site_url if the address
      // is not allow-listed. supabase-js reports failures in the result, not
      // as rejections.
      const redirectTo =
        window.location.origin + window.location.pathname + window.location.search;
      const { error } = await client.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo },
      });
      if (error) throw error;
    },
    async signInWithGoogleInNewTab() {
      // Open synchronously inside the click handler before any await, or
      // browsers block the tab. Never pass `noopener` in the features string
      // (that returns null per spec so we could not navigate it afterwards).
      const popup = window.open('about:blank', '_blank');
      if (popup === null) return 'popup-blocked';
      try {
        // Return the new tab to the site root rather than reopening the same
        // editing URL in a second tab; the session reaches the first tab
        // through shared storage.
        const redirectTo = window.location.origin + '/';
        const { data, error } = await client.auth.signInWithOAuth({
          provider: 'google',
          options: { redirectTo, skipBrowserRedirect: true },
        });
        if (error) throw error;
        if (!data?.url) throw new Error('No sign-in URL returned.');
        popup.opener = null;
        popup.location.replace(data.url);
        return 'opened';
      } catch (error) {
        popup.close();
        throw error;
      }
    },
    async signOut() {
      const { error } = await client.auth.signOut();
      if (error) throw error;
    },
    async deleteAccount() {
      // The self-service deletion path (T26): supabase-js's deleteUser is
      // admin-only, so the account is removed through the
      // `delete_my_account` RPC — a security-definer function that deletes
      // the caller's own auth.users row, with the projects FK cascade
      // taking their projects with it.
      const { error } = await client.rpc('delete_my_account');
      if (error) throw error;
      // The account is gone; the stored session is dead. Clear it locally so
      // the next load restores anonymous instead of painting a ghost session
      // that no longer exists server-side. A failure here must not fail the
      // deletion: the account is already gone, and the controller lands
      // anonymous from its own success path — the stale session just gets
      // dropped by the next failed refresh instead.
      try {
        await client.auth.signOut({ scope: 'local' });
      } catch {
        // The deletion succeeded; a dead local session is cosmetic.
      }
    },
  };
}
