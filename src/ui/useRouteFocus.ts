import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { useLocation, useNavigationType } from 'react-router';

/**
 * Router state passed by explicit in-app links that use `replace` (such as
 * `NotFoundPage`'s back link), distinguishing them from redirects that replace
 * the address without a user clicking through.
 */
export const FOCUS_HEADING_STATE = { focusHeading: true } as const;

function hasFocusHeadingState(state: unknown): boolean {
  return (
    typeof state === 'object' &&
    state !== null &&
    'focusHeading' in state &&
    (state as { focusHeading?: unknown }).focusHeading === true
  );
}

/**
 * Moves focus to the new page's `<h1>` after a change of pathname once the
 * page has content, so screen-reader users hear that the page changed (T136).
 *
 * Skips the first load, query-only changes (typing in search), and `REPLACE`
 * redirects that do not carry `FOCUS_HEADING_STATE`. Leaves focus untouched if
 * something inside the new page — or the user elsewhere while loading — has
 * already taken it. Uses `preventScroll: true` so moving focus never scrolls
 * the page or undoes a restored scroll position.
 */
export function useRouteFocus(pageRef: RefObject<HTMLElement | null>): void {
  const location = useLocation();
  const navigationType = useNavigationType();
  const prevPathnameRef = useRef(location.pathname);
  const pendingRef = useRef(false);
  const initialActiveRef = useRef<Element | null>(null);

  useEffect(() => {
    if (location.pathname !== prevPathnameRef.current) {
      prevPathnameRef.current = location.pathname;
      if (navigationType === 'REPLACE' && !hasFocusHeadingState(location.state)) {
        pendingRef.current = false;
        return;
      }
      pendingRef.current = true;
      initialActiveRef.current = document.activeElement;
    }

    if (!pendingRef.current) return;
    const page = pageRef.current;
    if (page === null) return;

    function tryFocusHeading(): boolean {
      const container = pageRef.current;
      if (container === null) return false;
      const active = document.activeElement;
      if (active !== null && container.contains(active)) {
        pendingRef.current = false;
        return true;
      }
      if (
        active !== null &&
        active !== document.body &&
        active !== document.documentElement &&
        active !== initialActiveRef.current
      ) {
        pendingRef.current = false;
        return true;
      }
      const heading = container.querySelector<HTMLElement>('h1');
      if (heading === null) return false;
      if (!heading.hasAttribute('tabindex')) {
        heading.setAttribute('tabindex', '-1');
      }
      heading.focus({ preventScroll: true });
      pendingRef.current = false;
      return true;
    }

    if (tryFocusHeading()) return;

    const observer = new MutationObserver(() => {
      if (tryFocusHeading()) {
        observer.disconnect();
      }
    });
    observer.observe(page, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [location.pathname, location.state, navigationType, pageRef]);
}
