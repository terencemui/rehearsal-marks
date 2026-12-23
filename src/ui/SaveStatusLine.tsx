import { useEffect, useState, useSyncExternalStore } from 'react';
import type { NewTabSignInResult } from '../auth';
import type { Autosave } from '../projects/autosave';
import { ProjectsError } from '../projects/errors';
import { MANUAL_STATUS_TEXT, STATUS_TEXT } from './status';
import './saveStatusLine.css';

export const NOT_SIGNED_IN_SAVE_ERROR =
  "You've been signed out. Sign in to save your changes.";
export const BANNED_SAVE_ERROR = 'This account is suspended from editing projects.';
export const NOT_FOUND_SAVE_ERROR =
  "This project no longer exists, or isn't yours to edit.";
const POPUP_BLOCKED_SIGN_IN =
  'Your browser blocked the sign-in tab. Allow pop-ups for this site and try again.';
const NEW_TAB_SIGN_IN_FAILED = "Google sign-in didn't open. Try again.";

export interface SaveStatusLineProps {
  /** The page's autosave — the line is a live subscription to its state. */
  autosave: Autosave;
  /**
   * Optional hook run instead of `autosave.loadServerVersion()` when the owner
   * chooses Load that version, so a surface with field drafts or inline errors
   * can clear them alongside adopting the server's row (T126).
   */
  onLoadServerVersion?: () => void;
  /**
   * Optional hook run instead of `autosave.keepLocalVersion()` when the owner
   * chooses Keep this version, so a surface with uncommitted field drafts can
   * commit them before overwriting the server's row (T126).
   */
  onKeepLocalVersion?: () => void;
  /**
   * Opens Google sign-in in a new tab without leaving this page (T127).
   * Must open the tab synchronously before any `await`; resolves with
   * `'popup-blocked'` if the browser refused the tab or `'failed'` if OAuth
   * could not start.
   */
  onSignInInNewTab?: () => Promise<NewTabSignInResult>;
  /**
   * True when a different User than the project's owner signed in while this
   * page was open (T127): shows the `not-found` wording with no action.
   */
  wrongUser?: boolean;
  /**
   * True when the same User returned after a `not-signed-in` failure in manual
   * mode (T127): shows `Unsaved changes` until the owner commits again.
   */
  sessionRestored?: boolean;
}

/**
 * The project page's save-state line (T51): every edit is autosaved, so the
 * line is the only way to know a write is in flight, landed, or failed. The
 * interactive states are a cross-tab or cross-device clash (`conflict`, T126,
 * offering Load that version and Keep this version), a lost session
 * (`not-signed-in`, T127, offering new-tab Sign in), and a retryable failure
 * (offering Retry). Non-retryable refusals (`banned`, `not-found`,
 * `invalid-project`) explain why with no action button.
 *
 * Under a manual autosave (T56) the line says the same things about the same
 * states, but a dirty record reads as unsaved work rather than as a write in
 * flight — the mode is the autosave's own, so the line reads it rather than
 * being told.
 */
export function SaveStatusLine({
  autosave,
  onLoadServerVersion,
  onKeepLocalVersion,
  onSignInInNewTab,
  wrongUser = false,
  sessionRestored = false,
}: SaveStatusLineProps) {
  const status = useSyncExternalStore(autosave.subscribe, autosave.status);
  const text = autosave.mode === 'manual' ? MANUAL_STATUS_TEXT : STATUS_TEXT;
  const [signInNotice, setSignInNotice] = useState<string | null>(null);
  const error = status === 'error' ? autosave.error() : null;
  const errorCode = error instanceof ProjectsError ? error.code : null;

  useEffect(() => {
    if (wrongUser || sessionRestored || status !== 'error' || errorCode !== 'not-signed-in') {
      setSignInNotice(null);
    }
  }, [wrongUser, sessionRestored, status, errorCode]);

  if (wrongUser) {
    return (
      <p role="alert" className="save-status save-status-error">
        {NOT_FOUND_SAVE_ERROR}
      </p>
    );
  }

  if (status === 'conflict') {
    return (
      <p role="alert" className="save-status save-status-error">
        {STATUS_TEXT.conflict}
        <button
          type="button"
          className="save-status-action"
          // Leave focus untouched on mouse-down so an active field's blur
          // neither commits a draft being dropped nor shifts layout before click.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (onLoadServerVersion !== undefined) onLoadServerVersion();
            else autosave.loadServerVersion();
          }}
        >
          Load that version
        </button>
        <button
          type="button"
          className="save-status-action"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (onKeepLocalVersion !== undefined) onKeepLocalVersion();
            else void autosave.keepLocalVersion().catch(() => {});
          }}
        >
          Keep this version
        </button>
      </p>
    );
  }

  if (status === 'error') {
    if (errorCode === 'not-signed-in') {
      if (sessionRestored && autosave.mode === 'manual') {
        return (
          <p role="status" data-save-status="dirty" className="save-status">
            {text.dirty}
          </p>
        );
      }
      return (
        <p role="alert" className="save-status save-status-error">
          {NOT_SIGNED_IN_SAVE_ERROR}
          {onSignInInNewTab !== undefined && (
            <button
              type="button"
              className="save-status-action"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setSignInNotice(null);
                void onSignInInNewTab().then((result) => {
                  if (result === 'popup-blocked') setSignInNotice(POPUP_BLOCKED_SIGN_IN);
                  else if (result === 'failed') setSignInNotice(NEW_TAB_SIGN_IN_FAILED);
                });
              }}
            >
              Sign in
            </button>
          )}
          {signInNotice !== null && <span className="save-status-note"> {signInNotice}</span>}
        </p>
      );
    }
    if (errorCode === 'banned') {
      return (
        <p role="alert" className="save-status save-status-error">
          {BANNED_SAVE_ERROR}
        </p>
      );
    }
    if (errorCode === 'not-found') {
      return (
        <p role="alert" className="save-status save-status-error">
          {NOT_FOUND_SAVE_ERROR}
        </p>
      );
    }
    if (error instanceof ProjectsError && error.code === 'invalid-project') {
      return (
        <p role="alert" className="save-status save-status-error">
          {error.message}
        </p>
      );
    }
    return (
      <p role="alert" className="save-status save-status-error">
        Save failed.
        <button
          type="button"
          className="save-status-retry"
          // A failed flush rejects; the line is the retry's own surface, and
          // an unhandled rejection would drown the failure it is showing.
          onClick={() => void autosave.flush().catch(() => {})}
        >
          Retry
        </button>
      </p>
    );
  }

  return (
    <p role="status" data-save-status={status} className="save-status">
      {text[status]}
    </p>
  );
}
