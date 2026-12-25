import { Link } from 'react-router';
import { pageTitle, useDocumentTitle } from './documentTitle';
import { useOpenCreateAsk } from './openCreate';
import './landing.css';

export interface LandingScreenProps {
  /** Starts the Google OAuth flow — the landing's only action. */
  onSignIn: () => void;
  /**
   * A transient failure the anonymous visitor must see — the workspace's
   * notice channel, so a read failure on a project page survives the bounce
   * home (T51): a signed-out user lands here, and the failure is not lost.
   */
  notice?: string | null;
}

/**
 * The signed-out workspace landing (T51): explains what Rehearsal Marks is,
 * notes that creating and saving projects requires signing in, and points
 * visitors who only want to read and play to the public gallery at `/`. There
 * is deliberately no create surface here — creating is a signed-in act now.
 */
export function LandingScreen({ onSignIn, notice = null }: LandingScreenProps) {
  useDocumentTitle(pageTitle('Sign in'));
  // Nothing to open here; taking the ask is what stops it outliving this page.
  useOpenCreateAsk();
  return (
    <section className="landing" aria-label="Welcome">
      {notice !== null && (
        <p role="alert" className="landing-notice">
          {notice}
        </p>
      )}
      <h1 tabIndex={-1}>Mark your rehearsal, save it, come back to it.</h1>
      <p>
        Rehearsal Marks is a practice tool for musicians: you place labeled markers on a YouTube
        recording and jump between them as you play.
      </p>
      <p>
        Creating and saving projects requires signing in with Google. Anyone can read and play
        published projects in the <Link to="/">public gallery</Link>.
      </p>
      <button type="button" className="landing-sign-in" onClick={onSignIn}>
        Sign in with Google
      </button>
    </section>
  );
}
