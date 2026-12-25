/**
 * The app's routes that more than one place has to name (T63).
 *
 * A route can be spelled two ways and they must agree: the pattern the route
 * table matches and the address a link or a navigation builds. The markings
 * page is the one where both exist — the row's action, the create that lands
 * there, and the player's own way through all build its address — so its
 * pattern is written once here and read from everywhere else.
 *
 * Routes with a single author stay in `App.tsx` beside their element, where the
 * reader can see them whole.
 */

import { matchPath } from 'react-router';

/** The markings page's pattern, as the route table and the rail check spell it. */
export const MARKINGS_ROUTE = '/projects/:id/markings';

/** The project page's pattern — owner-only like the markings page (T124, T127). */
export const PROJECT_ROUTE = '/projects/:id';

/** Whether `pathname` is a page only a project's owner may use (T127). */
export function isOwnerProjectPath(pathname: string): boolean {
  return matchPath(PROJECT_ROUTE, pathname) !== null || matchPath(MARKINGS_ROUTE, pathname) !== null;
}

/**
 * The markings page's address for one project — the pattern with its id filled
 * in. Written out rather than derived from the pattern: a reader should not have
 * to know that `:id` is the one thing in it that varies.
 */
export function markingsPath(projectId: string): string {
  return `/projects/${projectId}/markings`;
}

/**
 * Router state asking `/projects` to open its create form on arrival — carried
 * by the navbar's "New project" link (T147). The workspace clears it once read,
 * so a reload or a return to the same history entry finds the form closed.
 */
export const OPEN_CREATE_STATE = { openCreate: true } as const;

/** Whether a location's router state is `OPEN_CREATE_STATE`'s ask. */
export function asksToOpenCreate(state: unknown): boolean {
  return (
    typeof state === 'object' &&
    state !== null &&
    'openCreate' in state &&
    state.openCreate === true
  );
}

/** The read-only view's address for one published project. */
export function galleryPath(projectId: string): string {
  return `/gallery/${projectId}`;
}
