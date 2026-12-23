import { useLayoutEffect } from 'react';

/** The app's name, used alone on the gallery and as the suffix elsewhere. */
export const SITE_NAME = 'Rehearsal Marks';

/** Formats a route's browser tab title, e.g. `Privacy policy · Rehearsal Marks`. */
export function pageTitle(label?: string): string {
  return label ? `${label} · ${SITE_NAME}` : SITE_NAME;
}

/** Sets `document.title` synchronously before paint so stale titles never flash. */
export function useDocumentTitle(title: string): void {
  useLayoutEffect(() => {
    document.title = title;
  }, [title]);
}

/** Route-element helper for resetting the title while a route renders no screen yet. */
export function DocumentTitle({ title }: { title: string }) {
  useDocumentTitle(title);
  return null;
}
