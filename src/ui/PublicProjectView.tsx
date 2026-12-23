import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import type { AudioController } from '../audio';
import type { Autosave } from '../projects/autosave';
import type { PublicProject, ProjectsApi } from '../projects';
import type { ServerProject } from '../projects/types';
import { pageTitle, SITE_NAME, useDocumentTitle } from './documentTitle';
import { NotFoundPage } from './NotFoundPage';
import { Player } from './Player';
import './public-project.css';

export interface PublicProjectViewProps {
  /** The anonymous read surface — the one way a public project is opened. */
  api: ProjectsApi;
  /** Test seam: the audio controller the read-only session runs on. */
  controllerFactory: () => AudioController;
}

/**
 * A public project opened read-only (T50): `/gallery/:id`. The row is read
 * through the anonymous `ProjectsApi`, mapped into the player's record shape,
 * and rendered by the same playback-only `Player` an editing visit uses — but
 * as a read-only session: no duration stamp, no unmount flush, no edit or
 * copy affordance anywhere. A project that isn't visible (not published, not
 * public, missing) is the not-found page with the way back to the gallery; a
 * read that fails is its own error surface — "not found" would misdescribe a
 * backend that was merely unreachable.
 *
 * The session is built per id in the route-as-session pattern (T45): the URL
 * is the source of truth, the player is keyed by the id so a swap never
 * carries another project's player state, and teardown releases the session.
 */
export function PublicProjectView({ api, controllerFactory }: PublicProjectViewProps) {
  const { id } = useParams();
  /** The read-only session — the player's autosave and controller, once the row lands. */
  const [session, setSession] = useState<{ autosave: Autosave; controller: AudioController } | null>(
    null,
  );
  const [status, setStatus] = useState<
    { id: string; kind: 'not-found' | 'error' | 'ready' } | { kind: 'loading' }
  >({ kind: 'loading' });
  const state =
    id === undefined
      ? 'not-found'
      : status.kind !== 'loading' && status.id === id
        ? status.kind
        : 'loading';
  const currentProject =
    state === 'ready' && session !== null && session.autosave.get().id === id
      ? session.autosave.get()
      : null;
  useDocumentTitle(
    state === 'not-found'
      ? pageTitle('Not found')
      : currentProject !== null
        ? pageTitle(currentProject.name)
        : SITE_NAME,
  );
  /**
   * The routed id as of the latest render. A read's resolution is compared
   * against this, not just the effect's `cancelled` flag: the cleanup that
   * flips `cancelled` runs in React's deferred passive-effect flush, so a
   * slow read for the previous id can resolve in the microtask window
   * between the commit of the new id and that flush — and must not build its
   * session under the new URL.
   */
  const idRef = useRef(id);
  idRef.current = id;

  useEffect(() => {
    if (id === undefined) {
      setStatus({ kind: 'loading' });
      return;
    }
    let cancelled = false;
    let built: { autosave: Autosave; controller: AudioController } | null = null;
    // A new id is a fresh view: drop the old session, then read the row.
    setSession(null);
    setStatus({ kind: 'loading' });
    void api
      .getPublicProject(id)
      .then((project) => {
        // The read belongs to this id still? A stale read must never mount
        // its player (or its not-found) under a URL it no longer names.
        if (cancelled || idRef.current !== id) return;
        if (project === null) {
          setStatus({ id, kind: 'not-found' });
          return;
        }
        const autosave = readOnlyAutosave(projectRecordFrom(project));
        const controller = controllerFactory();
        built = { autosave, controller };
        setSession(built);
        setStatus({ id, kind: 'ready' });
        // Fire-and-forget: a failed count never costs the visitor the page.
        void api.recordView(id).catch(() => {});
      })
      .catch(() => {
        if (cancelled || idRef.current !== id) return;
        setStatus({ id, kind: 'error' });
      });
    return () => {
      cancelled = true;
      // The player's own teardown destroys its controller and disposes its
      // autosave (the read-only path skips the flush); releasing here is the
      // same safety net the project page keeps.
      built?.controller.destroy();
      built?.autosave.dispose();
    };
    // The session is rebuilt only when the routed id, the api, or the seam
    // changes — never on the shell's incidental re-renders.
  }, [id, api, controllerFactory]);

  if (state === 'not-found' || id === undefined) {
    return <NotFoundPage backTo="/" backLabel="Back to Gallery" />;
  }
  if (state === 'error') {
    return (
      <section className="public-project-error" role="alert">
        <h1 tabIndex={-1}>Couldn’t open that project</h1>
        <p className="public-project-error-copy">
          The gallery couldn’t be reached. Check your connection and try again.
        </p>
        <Link to="/" className="public-project-back">
          Back to Gallery
        </Link>
      </section>
    );
  }
  // The row read is in flight — the view paints nothing until it lands.
  if (session === null || currentProject === null) return null;

  return (
    <div className="public-project">
      {/* No way back above the player (T75): a shared link is a way in, and a
          visitor's first sight of it should be the recording they came for.
          The surfaces whose whole job is to get someone out — the error card
          above, the not-found page — keep theirs. */}
      {/* Keyed by the session's own project, not the routed id: during a
          gallery-id swap the old session is still in state, and a player
          keyed by the new id would mount on the old session's record. The
          session's identity keeps the player on the project it belongs to
          until the next read replaces it. */}
      <Player
        key={session.autosave.get().id}
        readOnly
        autosave={session.autosave}
        controller={session.controller}
      />
    </div>
  );
}

/**
 * A public project mapped into the player's record shape — the server row the
 * read returned, trimmed of the update story a viewer never touches. The
 * player's posture is playback-only in a read-only session, decided by the
 * `readOnly` prop, never derived from what the row carries.
 */
function projectRecordFrom(project: PublicProject): ServerProject {
  return {
    id: project.id,
    name: project.name,
    recordingTitle: project.recordingTitle,
    // A published row has no update story a viewer needs; its creation stamp
    // is the honest `updatedAt` for a session that will never write.
    createdAt: project.createdAt,
    updatedAt: project.createdAt,
    version: new Date(project.createdAt).toISOString(),
    videoId: project.videoId,
    duration: project.duration,
    markers: project.markers,
    movements: project.movements,
    // The owner's own naming travels with the row, so a stranger reading the
    // project sees its marks named the way its owner sees them (T72) — the
    // point of holding naming on the project rather than on the viewer.
    naming: project.naming,
    // The anonymous read only ever returns a published public row, so the
    // status fields the server shape carries are fixed — the session will
    // never write them.
    visibility: 'public',
    publicationStatus: 'published',
  };
}

/**
 * The read-only session's autosave: a fixed record with every write surface a
 * no-op. The player reads `get` and, in a read-only session, never mutates or
 * flushes — the guards in Player make these unreachable, and the shape keeps
 * the read-only view satisfying the same `Autosave` interface the editing
 * pages do. A mutation is refused by returning the record unchanged, exactly
 * as `get` reports it: nothing about a stranger's project may be changed, so
 * the session never diverges from what it holds.
 */
function readOnlyAutosave(record: ServerProject): Autosave {
  return {
    // Nothing here settles itself, because nothing here writes at all — the
    // reading session's own guard, alongside the readOnly prop.
    mode: 'manual',
    get: () => record,
    mutate: () => record,
    stampDuration: () => record,
    status: () => 'idle',
    subscribe: () => () => {},
    error: () => null,
    flush: async () => {},
    abandonPendingWrite: () => {},
    loadServerVersion: () => record,
    keepLocalVersion: async () => {},
    dispose: () => {},
  };
}
