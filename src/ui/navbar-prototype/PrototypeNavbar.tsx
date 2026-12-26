// PROTOTYPE: a copy of Navbar.tsx whose render is split into parts and reordered per variant.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import { Link, useLocation, useMatch, useNavigate } from 'react-router';
import type { AuthState } from '../../auth';
import { OPEN_CREATE_STATE } from '../openCreate';
import { UserControl } from '../UserControl';
import { variantStore } from './prototypeState';
import '../navbar.css';
import './prototype.css';

export interface NavbarProps {
  /**
   * The frame the page under this navbar takes (T84) — the shell's own class
   * string, handed in rather than decided here, so the navbar and the page it
   * heads are the same width on every route. The rail itself is defined in
   * the shell stylesheet (app.css); nothing in navbar.css may cap it.
   */
  railClass: string;
  /** The user session — the same state the workspace's create gate reads. */
  authState: AuthState;
  onSignIn: () => void;
  onSignOut: () => void;
  /** Requests the signed-in user's account deletion (T26). */
  onDeleteAccount: () => void;
}

/**
 * The gallery's address for a query: `/?q=` for text, `/` for none — the one
 * spelling both the gallery's live URL and Enter-from-elsewhere use.
 */
function galleryPath(query: string): string {
  return query === '' ? '/' : `/?${new URLSearchParams({ q: query }).toString()}`;
}

/** The workspace's own address for a query (T112) — `galleryPath`'s analogue for `/projects`. */
function projectsPath(query: string): string {
  return query === '' ? '/projects' : `/projects?${new URLSearchParams({ q: query }).toString()}`;
}

/** The search glyph: the magnifier, or the close mark while the panel is open. */
function SearchGlyph({ close = false }: { close?: boolean }) {
  return (
    <svg
      className="app-nav-search-icon"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      aria-hidden="true"
      focusable="false"
    >
      {close ? (
        <path d="M3 3l10 10M13 3L3 13" fill="none" stroke="currentColor" strokeWidth="1.5" />
      ) : (
        <>
          <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M10.5 10.5L14 14" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </>
      )}
    </svg>
  );
}

/**
 * The one global navbar (T44): the wordmark, the New project link, the search
 * and the account control, and nothing else (T86, T87, T147). The Gallery, Projects, and Help links are gone: the
 * wordmark is the way home, the account menu is the way to the workspace and
 * the account actions, and the legal documents are linked from the account
 * control in both auth states. Renders on every routed page, including the
 * project page (T45).
 *
 * The wordmark wears the direction (T76): the name is set in the document's
 * face with the rehearsal mark in its box in front of it, and it is the
 * navbar's way home — a link rather than a label, so the identity is also a
 * control. The box is markup carrying `aria-hidden`, not a decorative
 * pseudo-element as it was on the prototype, since the mark is no longer
 * throwaway and only a real element can be kept out of the accessible name:
 * the wordmark is announced as the app's name alone, and the box that draws
 * its initial adds nothing to read.
 *
 * The New project link (T147) leads to the workspace's one create form, and
 * asks for it to be open; signed out, it leads to the same address's landing,
 * which explains that creating needs an account. The link is absent on `/projects`
 * itself, which has the form's own trigger or the prompt to sign in. It sits beside
 * the wordmark, not the account control, and is drawn while the session is
 * still being restored, so nothing moves it when the account control appears.
 *
 * The gallery search (T87, T93) is the field in the middle. On the gallery its
 * value is the URL's `?q=`, written with history replace so Back leaves the
 * gallery rather than stepping through partial queries; everywhere else it is
 * an empty draft. Enter and the magnifier button share one submit path, which
 * trims the draft and carries it to the gallery, replacing when already there.
 * When the rail is too narrow to hold the full field, it collapses into a
 * magnifier trigger whose panel drops below the navbar.
 *
 * Signed in at `/projects` (T112), the field is scoped to the workspace
 * instead: it writes that route's own `?q=` the same way, searching the
 * owner's own projects rather than the gallery. Signed out at the same
 * address, or on any other page, it falls back to the gallery behaviour above.
 */
export function Navbar({
  railClass,
  authState,
  onSignIn,
  onSignOut,
  onDeleteAccount,
}: NavbarProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const pathname = location.pathname;
  const onGallery = pathname === '/';
  const onProjects = useMatch('/projects') !== null;
  /**
   * The search override (T112): signed in at `/projects`, the field searches
   * the owner's own projects instead of the gallery — writing that route's
   * own `?q=`. Signed out at the same address, or anywhere else, it keeps
   * searching the gallery.
   */
  const scopedToWorkspace = onProjects && authState.kind === 'signed-in';
  const urlQuery = new URLSearchParams(location.search).get('q') ?? '';
  const [draft, setDraft] = useState(urlQuery);
  const [searchOpen, setSearchOpen] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // The field follows the URL on the gallery and on the workspace-scoped
  // `/projects`, and is empty on every other page — including one page to
  // the next, where neither flag nor the search changes. Typing keeps the
  // draft locally, so a keystroke never waits on a navigation.
  useEffect(() => {
    setDraft(onGallery || scopedToWorkspace ? urlQuery : '');
  }, [onGallery, scopedToWorkspace, urlQuery, pathname]);

  // The narrow trigger's disclosure: the field takes focus when it opens, and
  // a press anywhere outside the form puts the panel away.
  useEffect(() => {
    if (searchOpen) inputRef.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    if (!searchOpen) return;
    function handlePointerDown(event: PointerEvent): void {
      if (!formRef.current?.contains(event.target as Node)) setSearchOpen(false);
    }
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [searchOpen]);

  // Escape closes the panel from wherever focus has wandered, not only from
  // inside the form, and gives the trigger the focus back.
  useEffect(() => {
    if (!searchOpen) return;
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      setSearchOpen(false);
      triggerRef.current?.focus();
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [searchOpen]);

  function handleChange(event: ChangeEvent<HTMLInputElement>): void {
    const next = event.target.value;
    setDraft(next);
    if (scopedToWorkspace) {
      void navigate(projectsPath(next), { replace: true, preventScrollReset: true });
      return;
    }
    if (!onGallery) return;
    void navigate(galleryPath(next), { replace: true, preventScrollReset: true });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (searchOpen) {
      setSearchOpen(false);
      triggerRef.current?.focus();
    }
    const trimmed = draft.trim();
    if (scopedToWorkspace) {
      void navigate(projectsPath(trimmed), { replace: true, preventScrollReset: true });
      return;
    }
    // One path for Enter and the button: trim, and replace on the gallery so
    // Back still leaves it rather than stepping through submissions.
    void navigate(galleryPath(trimmed), { replace: onGallery, preventScrollReset: onGallery });
  }

  const variant = useSyncExternalStore(variantStore.subscribe, variantStore.get);
  const name = (
          <div className="app-name">
            <Link to="/" className="app-name-link">
              <span className="app-mark" aria-hidden="true">R</span>
              <span className="app-name-text">Rehearsal Marks</span>
            </Link>
          </div>
  );
  const create = onProjects ? null : (
            <Link
              to="/projects"
              state={authState.kind === 'anonymous' ? undefined : OPEN_CREATE_STATE}
              className="app-nav-create"
            >
              <span aria-hidden="true">+</span>
              <span className="app-nav-create-text">New project</span>
            </Link>
  );
  const search = (
        <form
          ref={formRef}
          className="app-nav-search"
          role="search"
          data-open={searchOpen ? 'true' : 'false'}
          onSubmit={handleSubmit}
        >
          <button
            ref={triggerRef}
            type="button"
            className="app-nav-search-trigger"
            aria-label={searchOpen ? 'Close search' : 'Open search'}
            aria-expanded={searchOpen}
            aria-controls="app-nav-search-panel"
            onClick={() => setSearchOpen((open) => !open)}
          >
            {searchOpen ? <SearchGlyph close /> : <SearchGlyph />}
          </button>
          <div className="app-nav-search-panel" id="app-nav-search-panel">
            <input
              ref={inputRef}
              type="search"
              className="app-nav-search-input"
              aria-label={scopedToWorkspace ? 'Search your projects' : 'Search the gallery'}
              placeholder={scopedToWorkspace ? 'Search your projects' : 'Search the gallery'}
              value={draft}
              onChange={handleChange}
            />
            <button type="submit" className="app-nav-search-submit" aria-label="Search">
              <SearchGlyph />
            </button>
          </div>
        </form>
  );
  const auth = (
        <div className="app-nav-auth">
          <UserControl
            state={authState}
            onSignIn={onSignIn}
            onSignOut={onSignOut}
            onDeleteAccount={onDeleteAccount}
          />
        </div>
  );

  return (
    <nav className={`app-nav pv-${variant}`} aria-label="Primary">
      <div className={`${railClass} app-nav-inner`}>
        {variant === 'A' && (
          <>
            <div className="app-nav-start">{name}{create}</div>
            {search}
            {auth}
          </>
        )}
        {variant === 'B' && (
          <>
            {name}
            {search}
            <div className="pv-end">{create}{auth}</div>
          </>
        )}
        {variant === 'C' && (
          <>
            {name}
            <div className="pv-middle">{search}{create}</div>
            {auth}
          </>
        )}
        {variant === 'D' && (
          <>
            {name}
            {search}
            {create}
            {auth}
          </>
        )}
      </div>
    </nav>
  );
}
