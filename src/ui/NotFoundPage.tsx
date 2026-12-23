import { Link } from 'react-router';
import { FOCUS_HEADING_STATE } from './useRouteFocus';
import './not-found.css';

export interface NotFoundPageProps {
  /**
   * Where the back link points — the Projects list by default, and the
   * gallery for the public read-only view (T50), whose "not found" surfaces
   * belong to a different list than the owner's own.
   */
  backTo?: string;
  /** The back link's label, naming the surface it leads back to. */
  backLabel?: string;
  /**
   * Present when a signed-out visitor lands on a missing owner project URL
   * (T124): the project may be private or pending review, so the copy says so
   * and offers Sign in with Google, which returns to this address.
   */
  onSignIn?: () => void;
}

/**
 * The not-found page (T47): the routed surface a project URL that names no
 * record lands on — a project deleted in another tab, a stale link, a
 * hand-edited address, or (when signed out) an owner's private or pending
 * project (T124). The plain statement replaces the blank or broken surface,
 * and the page itself carries the way back to the list — plus Sign in with
 * Google when signed out on an owner URL — so a reader reaching a dead or
 * private project URL is never stranded with no exit but the navbar.
 * The default leads back to the owner's Projects list; the public read-only
 * view (T50) points it at the gallery instead.
 */
export function NotFoundPage({
  backTo = '/projects',
  backLabel = 'Back to Projects',
  onSignIn,
}: NotFoundPageProps) {
  return (
    <section className="not-found">
      <h1 tabIndex={-1}>This project could not be found</h1>
      <p className="not-found-copy">
        {onSignIn !== undefined
          ? 'This project may be private, or it may have been deleted. Sign in to open your own projects.'
          : 'It may have been deleted, or the link may be out of date.'}
      </p>
      {onSignIn !== undefined ? (
        <div className="not-found-actions">
          <button type="button" className="not-found-sign-in" onClick={onSignIn}>
            Sign in with Google
          </button>
          <Link to={backTo} replace state={FOCUS_HEADING_STATE} className="not-found-back">
            {backLabel}
          </Link>
        </div>
      ) : (
        <Link to={backTo} replace state={FOCUS_HEADING_STATE} className="not-found-back">
          {backLabel}
        </Link>
      )}
    </section>
  );
}
