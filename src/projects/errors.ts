/**
 * The projects module's own error vocabulary. The transport translates
 * PostgREST rejections into these codes; the app surfaces the message next to
 * the action that caused it.
 */

export type ProjectsErrorCode =
  | 'not-signed-in'
  | 'fetch-failed'
  | 'banned'
  | 'not-found'
  | 'version-mismatch'
  | 'invalid-response';

export class ProjectsError extends Error {
  readonly code: ProjectsErrorCode;
  readonly timedOut: boolean;

  constructor(message: string, code: ProjectsErrorCode, options?: { timedOut?: boolean }) {
    super(message);
    this.name = 'ProjectsError';
    this.code = code;
    this.timedOut = options?.timedOut ?? false;
  }
}

/**
 * The prefix the projects moderation-gate trigger raises (T49 migration); the
 * transport matches it to translate a PostgREST rejection into the app's own
 * `banned` error. Kept in sync with the trigger by
 * `src/projects/projects-migration.test.ts`, which pins it inside the
 * migration SQL.
 */
export const BANNED_PREFIX = 'BANNED';
