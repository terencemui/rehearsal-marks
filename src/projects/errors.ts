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
  | 'invalid-response'
  | 'invalid-project'
  | 'project-limit';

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

/**
 * The prefix and cap the project-count trigger enforces (T145 migration). Kept
 * in sync with the trigger by `src/projects/projects-migration.test.ts`.
 */
export const PROJECT_LIMIT_PREFIX = 'PROJECT_LIMIT';
export const MAX_PROJECTS_PER_USER = 200;

/**
 * Check constraint names enforced on `public.projects` by the row-limits
 * migration (T141). Kept in sync with the migration SQL by
 * `src/projects/projects-migration.test.ts`, so the transport's error messages
 * cannot silently drift from the database.
 */
export const PROJECT_ROW_CHECK_CONSTRAINTS = {
  nameLength: 'projects_name_length_check',
  nameNonBlank: 'projects_name_non_blank_check',
  recordingTitleLength: 'projects_recording_title_length_check',
  recordingTitleNonBlank: 'projects_recording_title_non_blank_check',
  markersValid: 'projects_markers_valid_check',
  movementsValid: 'projects_movements_valid_check',
} as const;
