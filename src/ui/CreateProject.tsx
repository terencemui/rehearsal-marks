import { useEffect, useId, useRef, useState } from 'react';
import { parseYouTubeLink } from '../domain';
import './createProject.css';

export interface CreateProjectProps {
  /** Called with the pasted link, verbatim; the caller runs the YouTube pipeline. */
  onLink: (url: string) => void;
  /** Called when the link field is edited, so the caller can retire stale guidance. */
  onLinkEdit?: () => void;
  /** Rejection guidance from the last link attempt, if any. */
  linkError: string | null;
  /** True while any workspace pipeline is running; disables the link input and button. */
  busy?: boolean;
  /** True while *this* surface's link create runs — only then does the button report progress. */
  creatingFromLink?: boolean;
  /** True when the user came here through the navbar's New project link (T147); read on mount only. */
  openOnArrival?: boolean;
  /**
   * Optional: the published-project count for a video, shown as a debounced
   * peek under the field once the text parses as a YouTube link (T51). Null
   * or a failed read shows nothing; only a count above zero speaks.
   */
  countPublished?: (videoId: string) => Promise<number>;
}

/** The peek's debounce window — a pause while the user keeps typing. */
const PEEK_DEBOUNCE_MS = 400;

/**
 * The one create surface: paste a YouTube link. Pasting an accepted link
 * creates a project named after the video and opens the player — there is no
 * other way into a project. Closed by default behind a "+ New project"
 * trigger (T109), unless the user came through the navbar's New project link
 * (T147); it opens itself back up on mount when a rejection or an
 * in-flight create is already pending, so guidance is never hidden behind a
 * button nobody pressed.
 *
 * The field's own value is never validated here: the domain module owns what
 * a YouTube link is, and its guidance comes back through `linkError`. A
 * debounced peek runs alongside: once the text reads as a link, the published
 * projects already waiting for that video are announced under the field, so a
 * student about to duplicate a performance's marks sees them before they
 * create a bare project.
 */
export function CreateProject({
  onLink,
  onLinkEdit,
  linkError,
  busy = false,
  creatingFromLink = false,
  openOnArrival = false,
  countPublished,
}: CreateProjectProps) {
  const [url, setUrl] = useState('');
  const [peek, setPeek] = useState<{ videoId: string; count: number } | null>(null);
  // Closed by default (T109): a "+ New project" trigger opens it. A pending
  // rejection or an in-flight create can only exist because the form was
  // already open, so a remount (e.g. a tab switch and back) must restore
  // that same openness rather than hide the guidance behind a button nobody
  // pressed.
  const [isOpen, setIsOpen] = useState(
    () => openOnArrival || linkError !== null || creatingFromLink,
  );
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  /**
   * Move focus only after an explicit Open or Cancel click — the navbar's New
   * project link counts as one (T147) — never on any other mount.
   */
  const pendingFocusRef = useRef<'input' | 'trigger' | null>(openOnArrival ? 'input' : null);
  const inputId = useId();
  const errorId = useId();
  const peekId = useId();

  let currentVideoId: string | null = null;
  try {
    currentVideoId = parseYouTubeLink(url.trim()).videoId;
  } catch {
    currentVideoId = null;
  }

  const peekText =
    peek !== null && currentVideoId !== null && peek.videoId === currentVideoId && peek.count > 0
      ? peek.count === 1
        ? '1 published project for this video'
        : `${peek.count} published projects for this video`
      : null;

  useEffect(() => {
    const target = pendingFocusRef.current;
    if (target === null) return;
    pendingFocusRef.current = null;
    if (target === 'input' && isOpen) inputRef.current?.focus();
    if (target === 'trigger' && !isOpen) triggerRef.current?.focus();
  }, [isOpen]);

  // The peek follows the current video ID: debounced, and cleared as soon as
  // the link names a different video, has zero published projects, or fails to
  // read. A response that lands behind a newer edit is discarded.
  useEffect(() => {
    if (currentVideoId === null || countPublished === undefined) {
      setPeek(null);
      return;
    }
    const videoId = currentVideoId;
    let cancelled = false;
    const timer = setTimeout(() => {
      void countPublished(videoId)
        .then((count) => {
          if (cancelled) return;
          setPeek(count > 0 ? { videoId, count } : null);
        })
        .catch(() => {
          // A peek that fails is nothing the user needs to see — the count is
          // a convenience, and a create still works without it. Clear any
          // prior hint so a stale count never stays under the field.
          if (!cancelled) setPeek(null);
        });
    }, PEEK_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [currentVideoId, countPublished]);

  if (!isOpen) {
    return (
      <section aria-label="Create project">
        <button
          ref={triggerRef}
          type="button"
          className="create-project-trigger"
          aria-expanded={false}
          onClick={() => {
            pendingFocusRef.current = 'input';
            setIsOpen(true);
          }}
        >
          + New project
        </button>
      </section>
    );
  }

  return (
    <section aria-label="Create project">
      <form
        className="create-project-link"
        onSubmit={(event) => {
          event.preventDefault();
          // The field keeps its text through a rejection: the fix for a bad
          // link is usually an edit, not a retype.
          onLink(url);
        }}
      >
        <label htmlFor={inputId}>Paste a YouTube link</label>
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          inputMode="url"
          autoComplete="off"
          placeholder="https://www.youtube.com/watch?v=…"
          value={url}
          disabled={busy}
          aria-invalid={linkError !== null}
          aria-describedby={
            linkError !== null ? errorId : peekText !== null ? peekId : undefined
          }
          onChange={(event) => {
            setUrl(event.target.value);
            // The guidance describes the text that was submitted; once that
            // text changes it is describing something that is no longer there.
            if (linkError !== null) onLinkEdit?.();
          }}
        />
        <button type="submit" disabled={busy || url.trim() === ''}>
          {creatingFromLink ? 'Creating…' : 'Create from link'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            // A dismissed rejection must stay dismissed — otherwise the next
            // remount's "reopen on pending rejection" rule (T109) would spring
            // the form back open on guidance the user just closed.
            if (linkError !== null) onLinkEdit?.();
            pendingFocusRef.current = 'trigger';
            setIsOpen(false);
          }}
        >
          Cancel
        </button>
        {peekText !== null && (
          <p id={peekId} className="create-project-peek">
            {peekText}
          </p>
        )}
        {linkError !== null && (
          <p id={errorId} role="alert" className="upload-error">
            {linkError}
          </p>
        )}
      </form>
    </section>
  );
}
