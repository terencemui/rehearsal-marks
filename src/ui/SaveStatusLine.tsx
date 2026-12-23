import { useSyncExternalStore } from 'react';
import type { Autosave } from '../projects/autosave';
import { ProjectsError } from '../projects/errors';
import { MANUAL_STATUS_TEXT, STATUS_TEXT } from './status';
import './saveStatusLine.css';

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
}

/**
 * The project page's save-state line (T51): every edit is autosaved, so the
 * line is the only way to know a write is in flight, landed, or failed. The
 * two interactive states are a failed save (`error`, offering Retry) and a
 * cross-tab or cross-device clash (`conflict`, T126, offering Load that
 * version and Keep this version). A write the database refused for breaking row
 * limits or document shape (`invalid-project`) is not cured by retrying the same
 * payload, so it shows its own message without Retry.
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
}: SaveStatusLineProps) {
  const status = useSyncExternalStore(autosave.subscribe, autosave.status);
  const text = autosave.mode === 'manual' ? MANUAL_STATUS_TEXT : STATUS_TEXT;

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
    const error = autosave.error();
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
